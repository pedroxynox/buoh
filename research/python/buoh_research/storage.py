"""Los buckets de R2 del motor (ADR-0023 §4 y §7; PR 4d2 de su §14).

El motor lee `buoh-captura` con el token `motor-lectura`, de solo lectura, y escribe en
`buoh-investigacion` con `motor-investigacion`. Cada bucket tiene su clase, con lo que hace su
token: `CaptureReader` solo lee, y `ResearchBucket` escribe objetos nuevos y lee los suyos, para
seguir una búsqueda desde su punto de control (PR 4d3). Ninguna borra ni reescribe nada.

Un objeto que no está o pasa de su tope es `ObjectReadError`, con su motivo (`not_found` o
`too_large`), como el `ObjectReadError` de TypeScript. Otra respuesta 4xx de R2, como un token sin
permiso, es `StorageRejectedError`, y cualquier otro fallo, `StorageUnavailableError`, con los
códigos de `RESEARCH_ENGINE_ERRORS` (`storage_rejected` y `storage_unavailable`). Ninguno lleva el
mensaje de R2: puede llevar el endpoint o el bucket, que son secretos
(`.kiro/steering/entorno-sandbox-kiro.md`, «Secretos en el sandbox»).

Cada objeto de `buoh-investigacion` se nombra con su SHA-256 y se escribe con `If-None-Match: *`; un
412 de esa condición o un 409 de la regla de bloqueo cuentan como que ya existe (ADR-0023 §7). Una
copia dentro de R2 lleva la misma condición en la cabecera `cf-copy-destination-if-none-match`, la
que R2 acepta en `CopyObject`.
"""

import datetime
import re
import urllib.parse
from dataclasses import dataclass
from typing import Any, Final, Literal, Protocol

import boto3
import botocore.config
import botocore.exceptions

#: Una clave de un objeto: segmentos de letras, cifras, `.`, `_`, `:` y `-`, como `manifest_key`.
_KEY: Final = re.compile(r"[A-Za-z0-9._:-]+(?:/[A-Za-z0-9._:-]+)*\Z", re.ASCII)
_KEY_MAX_BYTES: Final = 512
#: El nombre de un bucket de R2.
_BUCKET: Final = re.compile(r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\Z", re.ASCII)
#: Un host: letras, cifras, `.` y `-`, sin usuario, puerto, ruta ni consulta.
_HOST: Final = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?\Z", re.ASCII)
_ALREADY_EXISTS: Final = frozenset({409, 412})
#: Los objetos de un listado, como mucho: el estado de cada hora y los puntos de control de 7 días
#: caben de sobra.
LIST_MAX_OBJECTS: Final = 100_000
_EPOCH: Final = datetime.datetime(1970, 1, 1, tzinfo=datetime.UTC)
_MILLISECOND: Final = datetime.timedelta(milliseconds=1)

ReadFailure = Literal["not_found", "too_large"]


class ObjectReadError(Exception):
    """Un objeto que no está o que pasa de su tope."""

    def __init__(self, reason: ReadFailure) -> None:
        super().__init__(reason)
        self.reason: Final = reason


class StorageUnavailableError(Exception):
    """R2 no respondió o respondió con un error suyo. Solo lleva la operación, nunca el mensaje."""

    code: str = "storage_unavailable"

    def __init__(self, operation: str) -> None:
        super().__init__(operation)
        self.operation: Final = operation


class StorageRejectedError(StorageUnavailableError):
    """R2 rechazó la petición con un 4xx que no es de los datos, como un token sin permiso."""

    code = "storage_rejected"


class ObjectReader(Protocol):
    """Lo que lee el motor: un objeto por su clave, con un tope de bytes."""

    def get(self, key: str, max_bytes: int) -> bytes:
        """Los bytes de `key`, o `ObjectReadError` si no está o pasa de `max_bytes`."""
        ...


class ObjectWriter(Protocol):
    """Lo que escribe el motor: objetos nuevos, sin reescribir ni borrar ninguno."""

    def put_if_absent(self, key: str, data: bytes) -> bool:
        """Escribe `data` en `key` si no existe; `False` si ya existía."""
        ...

    def copy_if_absent(self, source_key: str, key: str) -> bool:
        """Copia `source_key` a `key`, dentro del bucket, si `key` no existe; `False` si existía."""
        ...


def check_key(key: str) -> str:
    """`key` si es una clave de objeto, sin segmentos vacíos, `.` ni `..`; si no, `ValueError`."""
    if (
        not isinstance(key, str)
        or len(key.encode()) > _KEY_MAX_BYTES
        or _KEY.match(key) is None
        or any(segment in {".", ".."} for segment in key.split("/"))
    ):
        raise ValueError("La clave no es la de un objeto.")
    return key


def _check_bucket(bucket: str) -> str:
    if not isinstance(bucket, str) or _BUCKET.match(bucket) is None:
        raise ValueError("El nombre del bucket no es el de un bucket de R2.")
    return bucket


def check_endpoint(endpoint: str) -> str:
    """`endpoint` si es `https://<host>`, sin usuario, puerto, ruta, consulta ni fragmento."""
    parts = urllib.parse.urlsplit(endpoint) if isinstance(endpoint, str) else None
    if (
        parts is None
        or parts.scheme != "https"
        or parts.hostname is None
        or _HOST.match(parts.netloc) is None
        or parts.path not in {"", "/"}
        or parts.query
        or parts.fragment
    ):
        raise ValueError("El endpoint de R2 es https://<host>, sin más.")
    return f"https://{parts.netloc}"


def s3_client(
    endpoint: str,
    access_key_id: str,
    secret_access_key: str,
    *,
    connect_timeout: float = 10.0,
    read_timeout: float = 60.0,
) -> Any:
    """Un cliente de S3 para R2, con su endpoint y una credencial, como `createS3Client` en
    TypeScript: la región `auto`, las rutas con el bucket (`path`), un solo intento y las sumas de
    comprobación solo cuando la operación las pide, porque R2 no admite las que boto3 añade por su
    cuenta. Un reintento lo decide el servicio, no el cliente."""
    config = botocore.config.Config(
        signature_version="s3v4",
        s3={"addressing_style": "path"},
        retries={"total_max_attempts": 1, "mode": "standard"},
        request_checksum_calculation="when_required",
        response_checksum_validation="when_required",
        connect_timeout=connect_timeout,
        read_timeout=read_timeout,
    )
    return boto3.session.Session().client(
        "s3",
        endpoint_url=check_endpoint(endpoint),
        region_name="auto",
        aws_access_key_id=access_key_id,
        aws_secret_access_key=secret_access_key,
        config=config,
    )


def _status(error: botocore.exceptions.ClientError) -> int | None:
    metadata = error.response.get("ResponseMetadata", {})
    status = metadata.get("HTTPStatusCode")
    return status if isinstance(status, int) else None


def _is_not_found(error: botocore.exceptions.ClientError) -> bool:
    code = error.response.get("Error", {}).get("Code")
    return _status(error) == 404 or code in {"404", "NoSuchKey", "NotFound"}


def _failure(error: botocore.exceptions.ClientError, operation: str) -> StorageUnavailableError:
    """El error de un fallo de R2 que no es de los datos: rechazado si es un 4xx."""
    status = _status(error)
    if status is not None and 400 <= status < 500:
        return StorageRejectedError(operation)
    return StorageUnavailableError(operation)


def _get(client: Any, bucket: str, key: str, max_bytes: int) -> bytes:
    """Los bytes de `key`, con `max_bytes` como mucho: primero la cabecera, con su tamaño, y
    después el objeto, leído hasta un byte más que el tope."""
    check_key(key)
    if not isinstance(max_bytes, int) or isinstance(max_bytes, bool) or max_bytes < 0:
        raise ValueError("El tope es un entero no negativo.")
    try:
        head = client.head_object(Bucket=bucket, Key=key)
        size = head.get("ContentLength")
        if not isinstance(size, int) or size > max_bytes:
            raise ObjectReadError("too_large")
        response = client.get_object(Bucket=bucket, Key=key)
        body = response["Body"]
        try:
            data = body.read(max_bytes + 1)
        finally:
            body.close()
    except botocore.exceptions.ClientError as error:
        if _is_not_found(error):
            raise ObjectReadError("not_found") from None
        raise _failure(error, "get") from None
    except botocore.exceptions.BotoCoreError, OSError:
        raise StorageUnavailableError("get") from None
    if not isinstance(data, bytes) or len(data) > max_bytes:
        raise ObjectReadError("too_large")
    return data


class CaptureReader:
    """`buoh-captura`, con el token `motor-lectura` (ADR-0023 §4 y §7). Solo lee: no tiene ningún
    método que escriba, copie o borre."""

    def __init__(self, client: Any, bucket: str) -> None:
        self._client: Final = client
        self._bucket: Final = _check_bucket(bucket)

    def get(self, key: str, max_bytes: int) -> bytes:
        """Los bytes de `key`, con `max_bytes` como mucho: primero la cabecera, con su tamaño, y
        después el objeto, leído hasta un byte más que el tope."""
        return _get(self._client, self._bucket, key, max_bytes)


@dataclass(frozen=True, slots=True)
class ListedObject:
    """Un objeto de un listado: su clave, su tamaño y la hora de su escritura, en milisegundos."""

    key: str
    size: int
    modified_ms: int


def _copy_destination_if_none_match(params: Any, **_: Any) -> None:
    """La condición de `If-None-Match: *` en una copia de R2."""
    params["headers"]["cf-copy-destination-if-none-match"] = "*"


class ResearchBucket:
    """`buoh-investigacion`, con el token `motor-investigacion` (ADR-0023 §7). Solo escribe objetos
    nuevos, sin reescribir ni borrar ninguno, y lee lo que escribió: un objeto, con su tope, y el
    listado de un prefijo, para encontrar el último punto de control de una búsqueda en un VPS
    reconstruido (PR 4d3 de ADR-0023 §14)."""

    def __init__(self, client: Any, bucket: str) -> None:
        self._client: Final = client
        self._bucket: Final = _check_bucket(bucket)
        client.meta.events.register(
            "before-call.s3.CopyObject",
            _copy_destination_if_none_match,
            unique_id="buoh-copy-if-none-match",
        )

    def get(self, key: str, max_bytes: int) -> bytes:
        """Los bytes de `key`, con `max_bytes` como mucho, como `CaptureReader.get`."""
        return _get(self._client, self._bucket, key, max_bytes)

    def list_prefix(
        self, prefix: str, max_objects: int = LIST_MAX_OBJECTS, *, delimiter: bool = False
    ) -> tuple[ListedObject, ...]:
        """Los objetos de `prefix` (por ejemplo, `estado/`), en el orden de sus claves, con
        `max_objects` como mucho: con más, `ObjectReadError` (`too_large`), para no leer sin
        tope. Con `delimiter`, solo los de su raíz, sin los de sus carpetas, como las notas de
        `estado/notas/` (ADR-0027 §2)."""
        check_key(prefix.removesuffix("/"))
        if not prefix.endswith("/"):
            raise ValueError("Un prefijo termina en /.")
        listed: list[ListedObject] = []
        token: str | None = None
        try:
            while True:
                arguments: dict[str, Any] = {"Bucket": self._bucket, "Prefix": prefix}
                if delimiter:
                    arguments["Delimiter"] = "/"
                if token is not None:
                    arguments["ContinuationToken"] = token
                page = self._client.list_objects_v2(**arguments)
                for item in page.get("Contents", ()):
                    key, size, modified = (
                        item.get("Key"),
                        item.get("Size"),
                        item.get("LastModified"),
                    )
                    if (
                        not isinstance(key, str)
                        or not isinstance(size, int)
                        or not isinstance(modified, datetime.datetime)
                        or modified.tzinfo is None
                    ):
                        raise StorageUnavailableError("list")
                    listed.append(ListedObject(key, size, (modified - _EPOCH) // _MILLISECOND))
                    if len(listed) > max_objects:
                        raise ObjectReadError("too_large")
                if not page.get("IsTruncated"):
                    break
                token = page.get("NextContinuationToken")
                if not isinstance(token, str):
                    raise StorageUnavailableError("list")
        except botocore.exceptions.ClientError as error:
            raise _failure(error, "list") from None
        except botocore.exceptions.BotoCoreError, OSError:
            raise StorageUnavailableError("list") from None
        return tuple(listed)

    def put_if_absent(self, key: str, data: bytes) -> bool:
        check_key(key)
        if not isinstance(data, bytes):
            raise TypeError("El objeto son bytes.")
        try:
            self._client.put_object(
                Bucket=self._bucket,
                Key=key,
                Body=data,
                ContentLength=len(data),
                IfNoneMatch="*",
            )
        except botocore.exceptions.ClientError as error:
            if _status(error) in _ALREADY_EXISTS:
                return False
            raise _failure(error, "put") from None
        except botocore.exceptions.BotoCoreError, OSError:
            raise StorageUnavailableError("put") from None
        return True

    def copy_if_absent(self, source_key: str, key: str) -> bool:
        check_key(source_key)
        check_key(key)
        try:
            self._client.copy_object(
                Bucket=self._bucket,
                Key=key,
                CopySource={"Bucket": self._bucket, "Key": source_key},
            )
        except botocore.exceptions.ClientError as error:
            if _status(error) in _ALREADY_EXISTS:
                return False
            raise _failure(error, "copy") from None
        except botocore.exceptions.BotoCoreError, OSError:
            raise StorageUnavailableError("copy") from None
        return True
