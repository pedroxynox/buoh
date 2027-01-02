"""El cliente de la API del motor (ADR-0023 §5 y §6; PR 4d2 de su §14).

Habla solo con las rutas de `/api/v1/investigacion/`, también, desde el PR 1b de ADR-0033 §9, con
la de los datasets de la medición, y, desde el PR de la agenda de su §14, con
`GET /api/v2/investigacion/datasets` (`DATASETS_PATH`), con la credencial del motor en
`Authorization: Bearer`, y solo con el origen de su configuración: `UrllibTransport` abre su
conexión con ese host y ese puerto, no sigue redirecciones ni reintenta (ADR-0023 §8). Nunca manda
`Origin`, que la API rechaza en estas rutas.

Valida cada respuesta con el JSON Schema de su mensaje, que genera `packages/contracts`, y con las
reglas entre campos de las que depende el motor: que el registro es el de la especificación que
mandó, que sus manifiestos son los del conjunto, en su orden y de la secuencia de su serie, y que la
identidad del conjunto es la de su JCS (`checkRegistration` en `packages/contracts/src/api.ts`).

Una respuesta de error de la API es `ApiRejectedError`, con su estado, su código y, si los lleva, su
motivo y los segundos que hay que esperar; no tener una respuesta que se pueda usar es
`ApiUnavailableError`. Sus códigos son los de `RESEARCH_ENGINE_ERRORS` (`api_rejected` y
`api_unavailable`). Ninguno lleva el token ni el cuerpo de la respuesta. Reintentar lo decide el
servicio.
"""

import functools
import hashlib
import json
import re
import urllib.parse
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Final, Literal, Protocol

import urllib3

from buoh_research.contracts import ContractValidator, canonical_json, load_validator

#: Las rutas del motor (ADR-0023 §5), salvo la de `DATASETS_PATH`.
API_PREFIX: Final = "/api/v1/investigacion/"
#: La ruta de la versión 2 de los datos del motor, con el último dataset de cada secuencia
#: (precisión del PR de la agenda en ADR-0023 §14).
DATASETS_PATH: Final = "/api/v2/investigacion/datasets"
#: El cuerpo de una petición del motor tiene 64 KiB como mucho (ADR-0023 §5).
BODY_MAX_BYTES: Final = 64 * 1024
#: Una respuesta, como mucho: un registro con 10 000 datasets ocupa unos 6,4 MiB.
RESPONSE_MAX_BYTES: Final = 16 * 1024 * 1024
#: Un conjunto tiene 10 000 datasets como mucho (`RESEARCH_DATASET_SET_MAX`).
_DATASET_SET_MAX: Final = 10_000

_TOKEN: Final = re.compile(r"buoh_motor_[A-Za-z0-9_-]{43}\Z", re.ASCII)
_SEARCH_ID: Final = re.compile(r"sha256:[0-9a-f]{64}\Z", re.ASCII)
_HOST: Final = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?\Z", re.ASCII)

Unavailable = Literal["network", "response_invalid", "response_too_large"]


class ApiRejectedError(Exception):
    """La API respondió con un error (ADR-0019 §6)."""

    code: Final = "api_rejected"

    def __init__(
        self,
        status: int,
        error: str,
        *,
        reason: str | None = None,
        retry_after_seconds: int | None = None,
    ) -> None:
        super().__init__(status, error, reason)
        self.status: Final = status
        self.error: Final = error
        self.reason: Final = reason
        self.retry_after_seconds: Final = retry_after_seconds


class ApiUnavailableError(Exception):
    """La API no dio una respuesta que se pueda usar: no respondió, o su respuesta no es la de su
    contrato o pasa del tope."""

    code: Final = "api_unavailable"

    def __init__(self, cause: Unavailable) -> None:
        super().__init__(cause)
        self.cause: Final = cause


@dataclass(frozen=True, slots=True)
class Response:
    status: int
    body: bytes


class Transport(Protocol):
    """Lo que manda una petición al origen de la API y devuelve su respuesta, con un tope."""

    def request(
        self, method: str, path: str, *, headers: Mapping[str, str], body: bytes | None
    ) -> Response:
        """La respuesta de `method` en `path`, o `ApiUnavailableError` si no la hay."""
        ...


def check_origin(origin: str) -> tuple[str, int]:
    """El host y el puerto de `origin`, que es `https://<host>` o `https://<host>:<puerto>`, sin
    usuario, ruta, consulta ni fragmento; si no, `ValueError`."""
    if not isinstance(origin, str):
        raise ValueError("El origen de la API es un texto.")
    parts = urllib.parse.urlsplit(origin)
    try:
        port = parts.port
    except ValueError:
        raise ValueError("El puerto del origen no es un número.") from None
    host = parts.hostname
    if (
        parts.scheme != "https"
        or host is None
        or _HOST.match(host) is None
        or parts.netloc not in {host, f"{host}:{port}"}
        or parts.path not in {"", "/"}
        or parts.query
        or parts.fragment
    ):
        raise ValueError("El origen de la API es https://<host>, con su puerto si hace falta.")
    return host, 443 if port is None else port


class UrllibTransport:
    """Las peticiones por HTTPS con urllib3, con TLS verificado, sus plazos, sin redirecciones ni
    reintentos y siempre al host y al puerto de `origin`."""

    def __init__(
        self, origin: str, *, connect_timeout: float = 10.0, read_timeout: float = 60.0
    ) -> None:
        host, port = check_origin(origin)
        self._pool: Final = urllib3.HTTPSConnectionPool(
            host,
            port=port,
            retries=False,
            timeout=urllib3.Timeout(connect=connect_timeout, read=read_timeout),
            maxsize=1,
        )

    @property
    def host(self) -> str:
        return str(self._pool.host)

    @property
    def port(self) -> int:
        return int(self._pool.port or 443)

    def request(
        self, method: str, path: str, *, headers: Mapping[str, str], body: bytes | None
    ) -> Response:
        if (
            not (path.startswith(API_PREFIX) or path == DATASETS_PATH)
            or "?" in path
            or "#" in path
            or "%" in path
            or any(segment in {".", ".."} for segment in path.split("/"))
        ):
            raise ValueError("Solo las rutas del motor.")
        try:
            response = self._pool.urlopen(
                method,
                path,
                body=body,
                headers=dict(headers),
                redirect=False,
                retries=False,
                assert_same_host=True,
                preload_content=False,
                decode_content=False,
            )
            try:
                data = response.read(RESPONSE_MAX_BYTES + 1)
            except BaseException:
                response.close()
                raise
            if len(data) > RESPONSE_MAX_BYTES:
                # La conexión no vuelve al grupo con una respuesta a medio leer.
                response.close()
                raise ApiUnavailableError("response_too_large")
            response.release_conn()
        except urllib3.exceptions.HTTPError, OSError:
            raise ApiUnavailableError("network") from None
        return Response(int(response.status), data)


@functools.cache
def _validator(name: str) -> ContractValidator:
    return load_validator(name)


def _sha256_id(document: object) -> str:
    return f"sha256:{hashlib.sha256(canonical_json(document)).hexdigest()}"


def registration_errors(registration: Mapping[str, Any]) -> list[str]:
    """Las reglas entre campos de un registro que ya cumple su JSON Schema: las del conjunto
    (`researchDatasetSetSchema`) y las de `checkRegistration`."""
    errors: list[str] = []
    series = registration["dataset_set"]["series"]
    sequences = [item["sequence"] for item in series]
    if sequences != sorted(set(sequences)):
        errors.append("series va en orden de sequence, sin repetirla.")
    ids = [dataset_id for item in series for dataset_id in item["dataset_ids"]]
    if len(ids) > _DATASET_SET_MAX or len(set(ids)) != len(ids):
        errors.append("El conjunto tiene como mucho 10 000 datasets, sin repetir ninguno.")
    datasets = registration["datasets"]
    if ids != [item["dataset_id"] for item in datasets]:
        errors.append("Los manifiestos son los del conjunto, en su orden.")
    expected = [item["sequence"] for item in series for _ in item["dataset_ids"]]
    for index, item in enumerate(datasets):
        # El JSON Schema admite `1.0` como entero; la API, que es JavaScript, nunca lo escribe así.
        if any(
            type(item[field]) is not int
            for field in ("log_number", "first_segment", "last_segment")
        ):
            errors.append(f"El lugar del manifiesto {index} no son enteros.")
        elif (
            index >= len(expected)
            or item["sequence"] != expected[index]
            or item["last_segment"] < item["first_segment"]
        ):
            errors.append(
                f"El manifiesto {index} no es de su serie o sus segmentos no van en orden."
            )
    if _sha256_id(registration["dataset_set"]) != registration["dataset_set_id"]:
        errors.append("dataset_set_id es la identidad del conjunto.")
    return errors


class ApiClient:
    """Las rutas del motor, con su credencial (ADR-0023 §5)."""

    def __init__(self, transport: Transport, token: str) -> None:
        if not isinstance(token, str) or _TOKEN.match(token) is None:
            raise ValueError("La credencial del motor es buoh_motor_ y 43 caracteres de base64url.")
        self._transport: Final = transport
        self._headers: Final = {
            "Accept": "application/json",
            "Accept-Encoding": "identity",
            "Authorization": f"Bearer {token}",
        }

    def __repr__(self) -> str:
        return "ApiClient()"

    def _call(
        self, method: str, path: str, body: object | None, ok: frozenset[int], schema: str
    ) -> tuple[int, Any]:
        headers = dict(self._headers)
        data = None
        if body is not None:
            data = canonical_json(body)
            if len(data) > BODY_MAX_BYTES:
                raise ValueError("El cuerpo pasa de 64 KiB.")
            headers["Content-Type"] = "application/json"
        response = self._transport.request(method, path, headers=headers, body=data)
        document = _json(response.body)
        if response.status not in ok:
            raise _rejection(response.status, document)
        if document is None or not _validator(schema).is_valid(document):
            raise ApiUnavailableError("response_invalid")
        return response.status, document

    def datasets(self) -> Mapping[str, Any]:
        """`GET /api/v2/investigacion/datasets`: los tramos de cada secuencia, con su último dataset
        (`ResearchDatasetCoverage`). Solo comprueba su JSON Schema."""
        _, document = self._call(
            "GET", DATASETS_PATH, None, frozenset({200}), "research-dataset-coverage"
        )
        return document  # type: ignore[no-any-return]

    def dataset_selection(self, query: Mapping[str, Any]) -> Mapping[str, Any]:
        """`POST /api/v1/investigacion/datasets/seleccion`: los datasets publicados y verificados
        que la API registraría para una búsqueda con las series y el período de `query`
        (`ResearchDatasetQuery`), con sus manifiestos (`ResearchDatasetSelection`), sin registrar
        nada (ADR-0033 §7, «Los datos», precisión del PR 1a). Comprueba las reglas del conjunto,
        como en un registro, y que cada secuencia del conjunto es de una serie de `query`. Unas
        series que los datasets no dan en ese período son `ApiRejectedError` con
        `search_rejected` y su motivo, como `datasets_not_covered`."""
        if _validator("research-dataset-query").errors(query):
            raise ValueError("La consulta no cumple su contrato.")
        _, document = self._call(
            "POST",
            f"{API_PREFIX}datasets/seleccion",
            query,
            frozenset({200}),
            "research-dataset-selection",
        )
        asked = {name for item in query["series"] for name in item["sequences"]}
        if registration_errors(document) or any(
            item["sequence"] not in asked for item in document["dataset_set"]["series"]
        ):
            raise ApiUnavailableError("response_invalid")
        return document  # type: ignore[no-any-return]

    def register_search(self, spec: Mapping[str, Any]) -> tuple[Mapping[str, Any], bool]:
        """`POST /api/v1/investigacion/busquedas`: el registro de `spec`
        (`ResearchSearchRegistration`) y si es nuevo (201) o ya estaba (200)."""
        status, document = self._call(
            "POST",
            f"{API_PREFIX}busquedas",
            spec,
            frozenset({200, 201}),
            "research-search-registration",
        )
        if document["search_id"] != _sha256_id(spec) or registration_errors(document):
            raise ApiUnavailableError("response_invalid")
        return document, status == 201

    def search(self, search_id: str) -> Mapping[str, Any]:
        """`GET /api/v1/investigacion/busquedas/{id}`: la búsqueda registrada (`ResearchSearch`),
        para seguir tras un reinicio. Una que la cuenta no tiene es `ApiRejectedError` con
        `not_found`."""
        _, document = self._call(
            "GET",
            f"{API_PREFIX}busquedas/{_check_search_id(search_id)}",
            None,
            frozenset({200}),
            "research-search",
        )
        if (
            document["search_id"] != search_id
            or _sha256_id(document["spec"]) != search_id
            or registration_errors(document)
        ):
            raise ApiUnavailableError("response_invalid")
        return document  # type: ignore[no-any-return]

    def register_summary(
        self, search_id: str, summary: Mapping[str, Any]
    ) -> tuple[Mapping[str, Any], bool]:
        """`POST /api/v1/investigacion/busquedas/{id}/resumen`: el registro de `summary`
        (`ResearchSearchSummaryRegistration`) y si es nuevo (201) o ya estaba (200)."""
        status, document = self._call(
            "POST",
            f"{API_PREFIX}busquedas/{_check_search_id(search_id)}/resumen",
            summary,
            frozenset({200, 201}),
            "research-search-summary-registration",
        )
        if document["search_id"] != search_id or document["summary_id"] != _sha256_id(summary):
            raise ApiUnavailableError("response_invalid")
        return document, status == 201

    def search_summary(self, search_id: str) -> Mapping[str, Any]:
        """`GET /api/v1/investigacion/busquedas/{id}/resumen`: el resumen registrado de la búsqueda
        (`ResearchSearchSummary`), con el que el motor confirma una búsqueda resumida antes, que ya
        no guarda (ADR-0033 §1; precisión del PR 4a de su §9). Una búsqueda que la cuenta no tiene,
        o sin su resumen, es `ApiRejectedError` con `not_found`."""
        _, document = self._call(
            "GET",
            f"{API_PREFIX}busquedas/{_check_search_id(search_id)}/resumen",
            None,
            frozenset({200}),
            "research-search-summary",
        )
        if document["search_id"] != search_id:
            raise ApiUnavailableError("response_invalid")
        return document  # type: ignore[no-any-return]

    def register_confirmation(self, spec: Mapping[str, Any]) -> tuple[Mapping[str, Any], bool]:
        """`POST /api/v1/investigacion/confirmaciones`: el registro de la confirmación en ticks de
        `spec` (`ResearchConfirmationRegistration`; ADR-0033 §3), con el conjunto de datasets de su
        serie de ticks, y si es nuevo (201) o ya estaba (200). Un rechazo es `ApiRejectedError` con
        `confirmation_rejected` o `search_rejected` y su motivo."""
        if _validator("research-confirmation-spec").errors(spec):
            raise ValueError("La confirmación no cumple su contrato.")
        status, document = self._call(
            "POST",
            f"{API_PREFIX}confirmaciones",
            spec,
            frozenset({200, 201}),
            "research-confirmation-registration",
        )
        if (
            document["confirmation_id"] != _sha256_id(spec)
            or document["search_id"] != spec["search_id"]
            or registration_errors(document)
            or any(
                item["sequence"] not in spec["series"]["sequences"]
                for item in document["dataset_set"]["series"]
            )
        ):
            raise ApiUnavailableError("response_invalid")
        return document, status == 201

    def register_confirmation_summary(
        self, confirmation_id: str, summary: Mapping[str, Any]
    ) -> tuple[Mapping[str, Any], bool]:
        """`POST /api/v1/investigacion/confirmaciones/{id}/resumen`: el registro de lo que midió
        la confirmación (`ResearchConfirmationSummaryRegistration`; ADR-0033 §4), con sus
        estadísticos `consistent` o `inconsistent`, y si es nuevo (201) o ya estaba (200)."""
        if _validator("research-confirmation-summary").errors(summary):
            raise ValueError("El resumen de la confirmación no cumple su contrato.")
        status, document = self._call(
            "POST",
            f"{API_PREFIX}confirmaciones/{_check_search_id(confirmation_id)}/resumen",
            summary,
            frozenset({200, 201}),
            "research-confirmation-summary-registration",
        )
        if document["confirmation_id"] != confirmation_id or document["summary_id"] != _sha256_id(
            summary
        ):
            raise ApiUnavailableError("response_invalid")
        return document, status == 201

    def confirmation_family(self, confirmation_id: str) -> Mapping[str, Any]:
        """`GET /api/v1/investigacion/familias/{id}` con la identidad de una confirmación: la
        familia unida de sus finalistas (`ResearchConfirmationFamily`; ADR-0033 §5). Solo comprueba
        su JSON Schema y que es la de la confirmación."""
        _, document = self._call(
            "GET",
            f"{API_PREFIX}familias/{_check_search_id(confirmation_id)}",
            None,
            frozenset({200}),
            "research-confirmation-family",
        )
        if document["confirmation_id"] != confirmation_id:
            raise ApiUnavailableError("response_invalid")
        return document  # type: ignore[no-any-return]

    def register_backtest(self, body: Mapping[str, Any]) -> tuple[Mapping[str, Any], bool]:
        """`POST /api/v1/investigacion/backtests`: el registro de la repetición de una finalista
        (`ResearchBacktest`; PR 5d de ADR-0024 §12) y si es nuevo (201) o ya estaba (200)."""
        if _validator("research-backtest").errors(body):
            raise ValueError("El registro de un backtest no cumple su contrato.")
        status, document = self._call(
            "POST",
            f"{API_PREFIX}backtests",
            body,
            frozenset({200, 201}),
            "research-backtest-registration",
        )
        if any(
            document[name] != body[name]
            for name in ("search_id", "backtest_id", "result_sha256", "parity")
        ):
            raise ApiUnavailableError("response_invalid")
        return document, status == 201

    def family(self, search_id: str) -> Mapping[str, Any]:
        """`GET /api/v1/investigacion/familias/{busqueda}`: los estadísticos de la familia de cada
        serie de la búsqueda (`ResearchFamilyStats`; ADR-0025 §3). Solo comprueba su JSON Schema
        y que es la de la búsqueda."""
        _, document = self._call(
            "GET",
            f"{API_PREFIX}familias/{_check_search_id(search_id)}",
            None,
            frozenset({200}),
            "research-family-stats",
        )
        if document["search_id"] != search_id:
            raise ApiUnavailableError("response_invalid")
        return document  # type: ignore[no-any-return]

    def freeze(self, body: Mapping[str, Any]) -> tuple[Mapping[str, Any], bool]:
        """`POST /api/v1/investigacion/congelaciones`: el registro de la congelación de una
        finalista (`ResearchCandidateFreezeRegistration`; ADR-0025 §5) y si es nueva (201) o ya
        estaba (200). Un rechazo es `ApiRejectedError` con `freeze_rejected` y su motivo."""
        if _validator("research-candidate-freeze").errors(body):
            raise ValueError("La congelación no cumple su contrato.")
        status, document = self._call(
            "POST",
            f"{API_PREFIX}congelaciones",
            body,
            frozenset({200, 201}),
            "research-candidate-freeze-registration",
        )
        if (
            document["search_id"] != body["search_id"]
            or document["candidate_number"] != body["candidate_number"]
            or document["version_id"] != body["strategy_version_id"]
            or document["freeze_id"] != _sha256_id(body)
            or document["demonstration"] != body["demonstration"]
        ):
            raise ApiUnavailableError("response_invalid")
        return document, status == 201


def _check_search_id(search_id: str) -> str:
    if not isinstance(search_id, str) or _SEARCH_ID.match(search_id) is None:
        raise ValueError("La identidad de una búsqueda es sha256: y 64 cifras hexadecimales.")
    return search_id


def _json(body: bytes) -> Any:
    """El JSON de una respuesta, o `None` si no lo es."""
    try:
        return json.loads(body.decode("utf-8", errors="strict"))
    except UnicodeDecodeError, ValueError:
        return None


def _rejection(status: int, document: Any) -> Exception:
    """El error de una respuesta que no es de éxito: `ApiRejectedError` con un cuerpo de error
    válido (`ApiError`); si no, la API no dio una respuesta que se pueda usar."""
    if document is None or not _validator("api-error").is_valid(document):
        return ApiUnavailableError("response_invalid")
    error = document["error"]
    # Un entero de 1 a 3600, también si llega escrito `30.0`.
    retry = error.get("retry_after_seconds")
    return ApiRejectedError(
        status,
        error["code"],
        reason=error.get("reason"),
        retry_after_seconds=None if retry is None else int(retry),
    )
