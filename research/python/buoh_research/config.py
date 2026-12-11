"""La configuración del servicio y sus tres credenciales (ADR-0023 §5, §7, §8 y §13; PR 4d3 de su
§14).

La configuración es un archivo JSON con una lista cerrada de claves, ninguna secreta salvo el
endpoint de R2, que no abre nada pero nombra la cuenta de Cloudflare: la cuenta de la credencial del
motor, el origen de la API, el endpoint de R2, las carpetas de la caché, del estado, del trabajo, de
los encargos de la vista, que comparte con `buoh-backtest` (ADR-0024 §9), y del actualizador, con
las versiones instaladas (`buoh_research.updater`), y los procesos. Cualquier otra clave es un
error, así que la configuración no puede llevar ninguna credencial.

Las credenciales llegan en una carpeta, la de `LoadCredentialEncrypted` de systemd (ADR-0023 §8),
con tres archivos y ninguno más:

- `api-motor`: la credencial del motor en la API (`buoh_motor_…`), en una línea;
- `r2-motor-lectura`: el token `motor-lectura`, de solo lectura de `buoh-captura`;
- `r2-motor-investigacion`: el token `motor-investigacion`, de `buoh-investigacion`.

Cada token de R2 es un objeto JSON con `access_key_id` y `secret_access_key`, sin más claves, y los
dos son distintos. Con otro archivo en la carpeta, sin uno de los tres o con uno que no es lo que
debe, el servicio no arranca. Cada credencial va solo a su cliente (`engine_clients`): el motor no
tiene ninguna que escriba en la captura, en los datasets ni en la base, ni ninguna de un bróker
(`F2-RESEARCH-001`). Ningún error lleva un valor de la configuración ni de una credencial, y ningún
`repr` lleva una credencial ni el endpoint de R2.
"""

import json
import re
import stat
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Final

from buoh_research import storage
from buoh_research.api_client import ApiClient, Transport, UrllibTransport, check_origin

#: Las claves de la configuración, todas obligatorias.
CONFIG_KEYS: Final = frozenset(
    {
        "account_id",
        "api_origin",
        "cache_dir",
        "jobs_dir",
        "processes",
        "r2_endpoint",
        "state_dir",
        "versions_dir",
        "work_dir",
    }
)
#: La cuenta de la credencial del motor, el responsable de sus candidatas (ADR-0023 §6), como la
#: escribe `StrategyDefinition`: un UUID v7.
_ACCOUNT: Final = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\Z", re.ASCII
)
#: Los archivos de la carpeta de las credenciales, y ninguno más.
API_CREDENTIAL: Final = "api-motor"
CAPTURE_CREDENTIAL: Final = "r2-motor-lectura"
RESEARCH_CREDENTIAL: Final = "r2-motor-investigacion"
CREDENTIAL_FILES: Final = frozenset({API_CREDENTIAL, CAPTURE_CREDENTIAL, RESEARCH_CREDENTIAL})
#: Los buckets del motor (ADR-0023 §4 y §7).
CAPTURE_BUCKET: Final = "buoh-captura"
RESEARCH_BUCKET: Final = "buoh-investigacion"
CONFIG_MAX_BYTES: Final = 64 * 1024
CREDENTIAL_MAX_BYTES: Final = 4096
#: Los procesos de evaluación: uno por vCore (ADR-0023 §3), con margen para un VPS mayor.
MAX_PROCESSES: Final = 64
#: Un identificador o un secreto de un token de R2: letras y cifras.
_R2_VALUE: Final = re.compile(r"[A-Za-z0-9]{16,128}\Z", re.ASCII)


class ConfigError(ValueError):
    """La configuración o las credenciales no son las del motor. El mensaje no lleva valores."""


@dataclass(frozen=True, slots=True)
class EngineConfig:
    account_id: str
    api_origin: str
    r2_endpoint: str = field(repr=False)
    cache_dir: Path
    state_dir: Path
    work_dir: Path
    processes: int
    jobs_dir: Path
    versions_dir: Path


@dataclass(frozen=True, slots=True)
class R2Key:
    """Un token de R2, como lo pide S3: su identificador y su secreto."""

    access_key_id: str = field(repr=False)
    secret_access_key: str = field(repr=False)


@dataclass(frozen=True, slots=True)
class EngineCredentials:
    """Las tres credenciales del motor, y ninguna más."""

    api_token: str = field(repr=False)
    capture: R2Key = field(repr=False)
    research: R2Key = field(repr=False)


@dataclass(frozen=True, slots=True)
class EngineClients:
    """Los clientes del motor, cada uno con su credencial."""

    api: ApiClient
    capture: storage.CaptureReader
    research: storage.ResearchBucket


def _read(path: Path, max_bytes: int, what: str) -> bytes:
    try:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode):
            raise ConfigError(f"{what} no es un archivo.")
        if info.st_size > max_bytes:
            raise ConfigError(f"{what} pasa de {max_bytes} bytes.")
        data = path.read_bytes()
    except OSError:
        raise ConfigError(f"No se puede leer {what}.") from None
    if len(data) > max_bytes:
        raise ConfigError(f"{what} pasa de {max_bytes} bytes.")
    return data


def _json_object(data: bytes, what: str) -> Mapping[str, Any]:
    try:
        document = json.loads(data.decode("utf-8"))
    except UnicodeDecodeError, json.JSONDecodeError:
        raise ConfigError(f"{what} no es JSON en UTF-8.") from None
    if not isinstance(document, dict):
        raise ConfigError(f"{what} no es un objeto JSON.")
    return document


def _directory(value: Any, key: str) -> Path:
    if not isinstance(value, str) or not value.startswith("/") or "\x00" in value:
        raise ConfigError(f"{key} es una ruta absoluta.")
    path = Path(value)
    if ".." in path.parts:
        raise ConfigError(f"{key} no lleva '..'.")
    return path


def load_config(path: Path) -> EngineConfig:
    """La configuración de `path`, con sus claves y ninguna más."""
    document = _json_object(_read(path, CONFIG_MAX_BYTES, "La configuración"), "La configuración")
    keys = set(document)
    if keys != CONFIG_KEYS:
        unknown = sorted(keys - CONFIG_KEYS)
        missing = sorted(CONFIG_KEYS - keys)
        # Los nombres de las claves no son secretos; sus valores pueden serlo.
        raise ConfigError(
            "La configuración tiene solo sus claves"
            + (f"; sobran: {', '.join(unknown)}" if unknown else "")
            + (f"; faltan: {', '.join(missing)}" if missing else "")
            + "."
        )
    try:
        check_origin(document["api_origin"])
    except ValueError:
        raise ConfigError("api_origin es https://<host>[:<puerto>].") from None
    try:
        endpoint = storage.check_endpoint(document["r2_endpoint"])
    except ValueError:
        raise ConfigError("r2_endpoint es https://<host>.") from None
    processes = document["processes"]
    if (
        not isinstance(processes, int)
        or isinstance(processes, bool)
        or not 1 <= processes <= MAX_PROCESSES
    ):
        raise ConfigError(f"processes es un entero de 1 a {MAX_PROCESSES}.")
    account = document["account_id"]
    if not isinstance(account, str) or _ACCOUNT.match(account) is None:
        raise ConfigError("account_id es el UUID v7 de la cuenta de la credencial del motor.")
    return EngineConfig(
        account_id=account,
        api_origin=document["api_origin"],
        r2_endpoint=endpoint,
        cache_dir=_directory(document["cache_dir"], "cache_dir"),
        state_dir=_directory(document["state_dir"], "state_dir"),
        work_dir=_directory(document["work_dir"], "work_dir"),
        processes=processes,
        jobs_dir=_directory(document["jobs_dir"], "jobs_dir"),
        versions_dir=_directory(document["versions_dir"], "versions_dir"),
    )


def _r2_key(data: bytes, name: str) -> R2Key:
    document = _json_object(data, name)
    if set(document) != {"access_key_id", "secret_access_key"}:
        raise ConfigError(f"{name} tiene access_key_id y secret_access_key, sin más.")
    key_id, secret = document["access_key_id"], document["secret_access_key"]
    if (
        not isinstance(key_id, str)
        or not isinstance(secret, str)
        or _R2_VALUE.match(key_id) is None
        or _R2_VALUE.match(secret) is None
    ):
        raise ConfigError(f"{name} no es un token de R2.")
    return R2Key(key_id, secret)


def _check_credential_names(directory: Path, expected: frozenset[str]) -> None:
    """Que la carpeta de las credenciales tiene `expected` y ningún otro archivo."""
    try:
        names = {entry.name for entry in directory.iterdir()}
    except OSError:
        raise ConfigError("No se puede leer la carpeta de las credenciales.") from None
    if names != expected:
        unknown = sorted(names - expected)
        missing = sorted(expected - names)
        raise ConfigError(
            "La carpeta de las credenciales tiene solo "
            + ", ".join(sorted(expected))
            + (f"; sobran: {', '.join(unknown)}" if unknown else "")
            + (f"; faltan: {', '.join(missing)}" if missing else "")
            + "."
        )


def load_diagnostic_keys(directory: Path) -> tuple[R2Key, R2Key]:
    """Los tokens `motor-lectura` y `motor-investigacion`, las credenciales de
    `buoh-motor-diagnostico` (PR 5d2 de ADR-0023 §14), y ninguna más: sin la credencial del motor,
    el diagnóstico no puede llamar a la API."""
    _check_credential_names(directory, frozenset({CAPTURE_CREDENTIAL, RESEARCH_CREDENTIAL}))
    capture = _r2_key(
        _read(directory / CAPTURE_CREDENTIAL, CREDENTIAL_MAX_BYTES, CAPTURE_CREDENTIAL),
        CAPTURE_CREDENTIAL,
    )
    research = _r2_key(
        _read(directory / RESEARCH_CREDENTIAL, CREDENTIAL_MAX_BYTES, RESEARCH_CREDENTIAL),
        RESEARCH_CREDENTIAL,
    )
    if capture.access_key_id == research.access_key_id:
        raise ConfigError("Cada bucket tiene su propio token de R2.")
    return capture, research


def load_note_key(directory: Path) -> R2Key:
    """Solo el token `motor-investigacion`, de la carpeta de las tres credenciales del motor: el
    proceso de la nota de cada minuto (`buoh_research.note`) no lee las otras dos."""
    _check_credential_names(directory, CREDENTIAL_FILES)
    return _r2_key(
        _read(directory / RESEARCH_CREDENTIAL, CREDENTIAL_MAX_BYTES, RESEARCH_CREDENTIAL),
        RESEARCH_CREDENTIAL,
    )


def load_credentials(directory: Path) -> EngineCredentials:
    """Las tres credenciales de `directory`, la carpeta de `LoadCredentialEncrypted`. Otro archivo
    en ella es un error, así que el motor no admite ninguna otra credencial."""
    _check_credential_names(directory, CREDENTIAL_FILES)
    raw = _read(directory / API_CREDENTIAL, CREDENTIAL_MAX_BYTES, API_CREDENTIAL)
    try:
        token = raw.decode("ascii").removesuffix("\n")
    except UnicodeDecodeError:
        raise ConfigError(f"{API_CREDENTIAL} no es la credencial del motor.") from None
    try:
        # Comprueba su forma, sin guardarlo.
        ApiClient(_NoTransport(), token)
    except ValueError:
        raise ConfigError(f"{API_CREDENTIAL} no es la credencial del motor.") from None
    capture = _r2_key(
        _read(directory / CAPTURE_CREDENTIAL, CREDENTIAL_MAX_BYTES, CAPTURE_CREDENTIAL),
        CAPTURE_CREDENTIAL,
    )
    research = _r2_key(
        _read(directory / RESEARCH_CREDENTIAL, CREDENTIAL_MAX_BYTES, RESEARCH_CREDENTIAL),
        RESEARCH_CREDENTIAL,
    )
    if capture.access_key_id == research.access_key_id:
        raise ConfigError("Cada bucket tiene su propio token de R2.")
    return EngineCredentials(token, capture, research)


class _NoTransport:
    def request(self, *_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("Solo comprueba la credencial.")


def engine_clients(
    config: EngineConfig,
    credentials: EngineCredentials,
    *,
    s3_client: Callable[[str, str, str], Any] = storage.s3_client,
    transport: Callable[[str], Transport] = UrllibTransport,
) -> EngineClients:
    """Los tres clientes, cada uno con su credencial: la API con la del motor, `buoh-captura` con
    `motor-lectura` y `buoh-investigacion` con `motor-investigacion`."""
    capture = storage.CaptureReader(
        s3_client(
            config.r2_endpoint,
            credentials.capture.access_key_id,
            credentials.capture.secret_access_key,
        ),
        CAPTURE_BUCKET,
    )
    research = storage.ResearchBucket(
        s3_client(
            config.r2_endpoint,
            credentials.research.access_key_id,
            credentials.research.secret_access_key,
        ),
        RESEARCH_BUCKET,
    )
    return EngineClients(
        api=ApiClient(transport(config.api_origin), credentials.api_token),
        capture=capture,
        research=research,
    )
