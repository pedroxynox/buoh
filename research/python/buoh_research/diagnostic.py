"""El diagnóstico del VPS (`ResearchEngineDiagnostic`; ADR-0023 §8; PR 5d2 de su §14).

`buoh-motor-diagnostico` corre `python -m buoh_research.diagnostic --config <archivo>` desde la
versión actual del actualizador cuando lo arranca el propietario, a petición del agente. Deja en
`estado/` de `buoh-investigacion`, con su SHA-256 por nombre (ADR-0023 §7), un informe con campos de
una lista cerrada: la versión del motor; las versiones instaladas, la actual y las en uso; el estado
de cada unidad del motor (`UNITS`), con su `result` de systemd y, de un servicio, sus reinicios, su
última salida y su memoria; el disco de la carpeta del motor; la memoria del VPS; la última
comprobación del actualizador; y las dos sondas de ADR-0023 §13 que se hacen desde el VPS:

- con `motor-lectura`, borrar en `buoh-captura` una clave que no existe tiene que dar 403
  (`denied`): con un token que escribe, daría 204 (`accepted`), y tampoco borraría nada;
- con `motor-investigacion`, escribir con `If-None-Match: *` sobre un objeto de `permanente/` tiene
  que dar el 409 de su regla de bloqueo (`locked`): sin la regla, R2 da 412 (`not_locked`), y en los
  dos casos el objeto no cambia. Sin ningún objeto en `permanente/`, `no_object`.

Nunca lleva una variable del entorno, una línea de comandos, una credencial, una dirección ni un
mensaje. De systemd toma solo propiedades de una lista (`systemctl show --property=…`), y un valor
que no está en la lista de su contrato va como `other`. Lo que escribe el actualizador, con otro
usuario, lo toma solo si cumple sus reglas, como el estado (`buoh_research.status`).

Usa solo los tokens `motor-lectura`, para su sonda, y `motor-investigacion`, para la suya y el
informe: su unidad no tiene la credencial del motor, así que no llama a la API
(`config.load_diagnostic_keys`). Termina con 0 si dejó el informe, y con 1 si no, sin el mensaje de
su error: solo su clase y su código, o el texto fijo de un `DiagnosticError`.
"""

import argparse
import hashlib
import itertools
import os
import re
import subprocess
import sys
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final, Protocol

import botocore.exceptions

from buoh_research import grammar as gr
from buoh_research import storage
from buoh_research.config import (
    CAPTURE_BUCKET,
    RESEARCH_BUCKET,
    ConfigError,
    EngineConfig,
    R2Key,
    load_config,
    load_diagnostic_keys,
)
from buoh_research.contracts import canonical_json, load_validator
from buoh_research.retry import error_code
from buoh_research.service import SystemClock, utc_text
from buoh_research.start import IN_USE_FILE
from buoh_research.status import PREFIX, SystemProbe, update_errors
from buoh_research.updater import in_use_versions, installed_versions, last_update
from buoh_research.view import instant_ms

#: Las unidades del motor, en el orden de `RESEARCH_VPS_UNITS` de `packages/contracts`.
UNITS: Final = (
    "buoh-backtest.path",
    "buoh-backtest.service",
    "buoh-motor-actualizar.service",
    "buoh-motor-actualizar.timer",
    "buoh-motor-probar.service",
    "buoh-motor.service",
)
LOAD_STATES: Final = frozenset({"bad-setting", "error", "loaded", "masked", "not-found"})
ACTIVE_STATES: Final = frozenset(
    {
        "activating",
        "active",
        "deactivating",
        "failed",
        "inactive",
        "maintenance",
        "refreshing",
        "reloading",
    }
)
RESULTS: Final = frozenset(
    {
        "core-dump",
        "exec-condition",
        "exit-code",
        "oom-kill",
        "protocol",
        "resources",
        "signal",
        "start-limit-hit",
        "success",
        "timeout",
        "trigger-limit-hit",
        "unit-start-limit-hit",
        "watchdog",
    }
)
OTHER: Final = "other"
#: Las propiedades que lee de cada unidad, y ninguna más.
PROPERTIES: Final = (
    "Id",
    "LoadState",
    "ActiveState",
    "Result",
    "StateChangeTimestamp",
    "NRestarts",
    "ExecMainStatus",
    "MemoryCurrent",
)
SYSTEMCTL: Final = "/usr/bin/systemctl"
MAX_VERSIONS: Final = 16
DOCUMENT_MAX_BYTES: Final = 1024 * 1024
_SYSTEMCTL_TIMEOUT_S: Final = 30.0
_SYSTEMCTL_MAX_BYTES: Final = 64 * 1024
#: Un instante de `--timestamp=unix`: `@` y los segundos.
_UNIX_SECONDS: Final = re.compile(r"@([0-9]{1,12})\Z", re.ASCII)
_DIGITS: Final = re.compile(r"[0-9]{1,20}\Z", re.ASCII)
#: `MemoryCurrent` sin medida: `[not set]`, o el máximo de 64 bits en un systemd anterior.
_UNSET_MEMORY: Final = 2**63
#: Lo que dan las sondas, las listas de su contrato.
CAPTURE_DELETE_RESULTS: Final = frozenset({"accepted", "denied", "failed"})
PERMANENT_REWRITE_RESULTS: Final = frozenset(
    {"accepted", "failed", "locked", "no_object", "not_locked"}
)
#: La clave que la sonda de `motor-lectura` intenta borrar: no existe en `buoh-captura`.
PROBE_MISSING_KEY: Final = "diagnostico/no-existe"
PERMANENT_PREFIX: Final = "permanente/"


class DiagnosticError(Exception):
    """systemd no dio lo que el diagnóstico necesita. El mensaje no lleva lo que respondió."""


class Systemctl(Protocol):
    def __call__(self, arguments: Sequence[str]) -> str:
        """La salida de `systemctl` con `arguments`."""
        ...


def run_systemctl(arguments: Sequence[str]) -> str:
    """`systemctl` con un entorno limpio y un plazo, sin pasarle nada del entorno del servicio."""
    try:
        completed = subprocess.run(
            [SYSTEMCTL, *arguments],
            capture_output=True,
            check=True,
            env={"LANG": "C.UTF-8", "PATH": "/usr/bin:/bin", "SYSTEMD_PAGER": ""},
            timeout=_SYSTEMCTL_TIMEOUT_S,
        )
    except OSError, subprocess.SubprocessError:
        raise DiagnosticError("systemctl no respondió.") from None
    if len(completed.stdout) > _SYSTEMCTL_MAX_BYTES:
        raise DiagnosticError("La salida de systemctl pasa de su tope.")
    try:
        return completed.stdout.decode("utf-8")
    except UnicodeDecodeError:
        raise DiagnosticError("La salida de systemctl no es UTF-8.") from None


def _blocks(output: str) -> dict[str, dict[str, str]]:
    """Las propiedades de cada unidad de `systemctl show`, por su `Id`: un bloque por unidad,
    separados por una línea vacía."""
    units: dict[str, dict[str, str]] = {}
    for block in output.split("\n\n"):
        properties: dict[str, str] = {}
        for line in block.splitlines():
            if line == "":
                continue
            name, separator, value = line.partition("=")
            if separator == "" or name not in PROPERTIES or name in properties:
                raise DiagnosticError("systemctl dio una propiedad que no pidió.")
            properties[name] = value
        if not properties:
            continue
        unit = properties.get("Id")
        if unit is None or unit in units:
            raise DiagnosticError("systemctl dio una unidad sin Id, o dos veces.")
        units[unit] = properties
    return units


def _listed(value: str | None, allowed: frozenset[str]) -> str:
    return value if value is not None and value in allowed else OTHER


def _since(value: str | None, now_ms: int) -> int | None:
    """El último cambio de estado, sin pasar de `now_ms`; `None` si no hay."""
    match = None if value is None else _UNIX_SECONDS.match(value)
    if match is None:
        return None
    return min(int(match.group(1)) * 1000, now_ms)


def _count(value: str | None, maximum: int) -> int:
    if value is None or _DIGITS.match(value) is None or int(value) > maximum:
        raise DiagnosticError("systemctl no dio un número de un servicio.")
    return int(value)


def _memory(value: str | None) -> int | None:
    if value is None or _DIGITS.match(value) is None or int(value) >= _UNSET_MEMORY:
        return None
    return int(value)


def units(output: str, now_ms: int) -> list[dict[str, Any]]:
    """Las unidades de `UNITS` como las lleva el diagnóstico, de la salida de `systemctl show`."""
    blocks = _blocks(output)
    if set(blocks) != set(UNITS):
        raise DiagnosticError("systemctl no dio las unidades del motor.")
    result: list[dict[str, Any]] = []
    for name in UNITS:
        properties = blocks[name]
        service = name.endswith(".service")
        since = _since(properties.get("StateChangeTimestamp"), now_ms)
        result.append(
            {
                "active_state": _listed(properties.get("ActiveState"), ACTIVE_STATES),
                "exit_status": _count(properties.get("ExecMainStatus"), 255) if service else None,
                "load_state": _listed(properties.get("LoadState"), LOAD_STATES),
                "memory_bytes": _memory(properties.get("MemoryCurrent")) if service else None,
                "restarts": _count(properties.get("NRestarts"), 2**53 - 1) if service else None,
                "result": _listed(properties.get("Result"), RESULTS),
                "since_utc": None if since is None else utc_text(since),
                "unit": name,
            }
        )
    return result


def _meminfo(proc: Path) -> tuple[int, int]:
    """La memoria disponible y la total del VPS, de `/proc/meminfo`; 0 y 0 si no se puede leer."""
    values: dict[str, int] = {}
    try:
        for line in (proc / "meminfo").read_text(encoding="ascii").splitlines():
            parts = line.split()
            if len(parts) == 3 and parts[2] == "kB" and parts[1].isdigit():
                values[parts[0]] = int(parts[1]) * 1024
    except OSError, UnicodeDecodeError:
        return 0, 0
    total = values.get("MemTotal:", 0)
    return min(values.get("MemAvailable:", 0), total), total


def _update(versions_dir: Path, now_ms: int) -> dict[str, Any] | None:
    """La última comprobación del actualizador, si cumple sus reglas y no es posterior a
    `now_ms`, como en el estado."""
    update = last_update(versions_dir)
    if update is None:
        return None
    try:
        if instant_ms(update["checked_at_utc"]) > now_ms or update_errors(update):
            return None
    except KeyError, TypeError, ValueError:
        return None
    return update


def _error_status(error: botocore.exceptions.ClientError) -> tuple[int | None, str | None]:
    status = error.response.get("ResponseMetadata", {}).get("HTTPStatusCode")
    code = error.response.get("Error", {}).get("Code")
    return (
        status if isinstance(status, int) else None,
        code if isinstance(code, str) else None,
    )


def probe_capture_delete(client: Any) -> str:
    """Borrar con `motor-lectura` una clave que no existe en `buoh-captura`: `denied` con el 403
    de un token de solo lectura (ADR-0023 §13)."""
    try:
        client.delete_object(Bucket=CAPTURE_BUCKET, Key=PROBE_MISSING_KEY)
    except botocore.exceptions.ClientError as error:
        return "denied" if _error_status(error)[0] == 403 else "failed"
    except botocore.exceptions.BotoCoreError, OSError:
        return "failed"
    return "accepted"


def probe_permanent_rewrite(client: Any) -> str:
    """Escribir con `motor-investigacion`, con `If-None-Match: *`, sobre el primer objeto de
    `permanente/`: `locked` con el 409 de su regla de bloqueo (ADR-0023 §13). Nunca lo cambia: con
    la regla, R2 la comprueba antes que la condición, y sin ella, la condición da 412."""
    try:
        page = client.list_objects_v2(Bucket=RESEARCH_BUCKET, Prefix=PERMANENT_PREFIX, MaxKeys=1)
    except botocore.exceptions.ClientError, botocore.exceptions.BotoCoreError, OSError:
        return "failed"
    contents = page.get("Contents") if isinstance(page, dict) else None
    if not contents:
        return "no_object"
    key = contents[0].get("Key") if isinstance(contents[0], dict) else None
    if not isinstance(key, str) or not key.startswith(PERMANENT_PREFIX):
        return "failed"
    try:
        client.put_object(
            Bucket=RESEARCH_BUCKET, Key=key, Body=b"", ContentLength=0, IfNoneMatch="*"
        )
    except botocore.exceptions.ClientError as error:
        status, code = _error_status(error)
        if status == 409 and code == "ObjectLockedByBucketPolicy":
            return "locked"
        return "not_locked" if status == 412 else "failed"
    except botocore.exceptions.BotoCoreError, OSError:
        return "failed"
    return "accepted"


@dataclass(frozen=True, slots=True)
class DiagnosticClients:
    """Los clientes de S3 del diagnóstico, cada uno con su token: `capture` con `motor-lectura`,
    solo para su sonda, y `research` con `motor-investigacion`, para la suya y el informe."""

    capture: Any
    research: Any


def document(
    config: EngineConfig,
    now_ms: int,
    *,
    clients: DiagnosticClients,
    systemctl: Systemctl = run_systemctl,
    proc: Path = Path("/proc"),
) -> dict[str, Any]:
    """El diagnóstico de `now_ms`, con sus sondas."""
    versions = installed_versions(config.versions_dir)
    current, installed = (None, ()) if versions is None else versions
    in_use = in_use_versions(config.state_dir / IN_USE_FILE) or frozenset()
    output = systemctl(
        ["show", "--timestamp=unix", "--property=" + ",".join(PROPERTIES), "--", *UNITS]
    )
    used, total = SystemProbe(config.state_dir).disk()
    available, memory = _meminfo(proc)
    return {
        "disk": {"total_bytes": total, "used_bytes": min(used, total)},
        "engine_version": gr.ENGINE_VERSION,
        "last_update": _update(config.versions_dir, now_ms),
        "memory": {"available_bytes": available, "total_bytes": memory},
        "probes": {
            "capture_delete": probe_capture_delete(clients.capture),
            "permanent_rewrite": probe_permanent_rewrite(clients.research),
        },
        "schema_version": "1.0.0",
        "units": units(output, now_ms),
        "versions": {
            "current": current,
            # La actual es la última de las instaladas, así que se queda.
            "in_use": sorted(in_use)[:MAX_VERSIONS],
            "installed": list(installed[-MAX_VERSIONS:]),
        },
        "written_at_utc": utc_text(now_ms),
    }


def diagnostic_rule_errors(diagnostic: Mapping[str, Any]) -> list[str]:
    """Las reglas entre campos de `researchEngineDiagnosticSchema`, sobre un diagnóstico que ya
    cumple su JSON Schema: las rutas de lo que no cumple."""
    errors: list[str] = []
    versions = diagnostic["versions"]
    current, installed, in_use = versions["current"], versions["installed"], versions["in_use"]
    if (current is None) != (not installed) or (current is not None and installed[-1] != current):
        errors.append("versions.current")
    if len(set(installed)) != len(installed):
        errors.append("versions.installed")
    if any(earlier >= later for earlier, later in itertools.pairwise(in_use)):
        errors.append("versions.in_use")
    written = instant_ms(diagnostic["written_at_utc"])
    for index, unit in enumerate(diagnostic["units"]):
        if index >= len(UNITS) or unit["unit"] != UNITS[index]:
            errors.append(f"units.{index}.unit")
        service = unit["unit"].endswith(".service")
        for field in ("restarts", "exit_status", "memory_bytes"):
            if not service and unit[field] is not None:
                errors.append(f"units.{index}.{field}")
        if service and (unit["restarts"] is None or unit["exit_status"] is None):
            errors.append(f"units.{index}")
        if unit["since_utc"] is not None and instant_ms(unit["since_utc"]) > written:
            errors.append(f"units.{index}.since_utc")
    if diagnostic["disk"]["used_bytes"] > diagnostic["disk"]["total_bytes"]:
        errors.append("disk")
    if diagnostic["memory"]["available_bytes"] > diagnostic["memory"]["total_bytes"]:
        errors.append("memory")
    update = diagnostic["last_update"]
    if update is not None:
        errors.extend(update_errors(update))
        if instant_ms(update["checked_at_utc"]) > written:
            errors.append("last_update")
    return errors


def encode(diagnostic: Mapping[str, Any]) -> bytes:
    """El JCS del diagnóstico, si cumple su contrato; si no, `ValueError`."""
    errors = load_validator("research-engine-diagnostic").errors(diagnostic)
    rules = [] if errors else diagnostic_rule_errors(diagnostic)
    data = canonical_json(diagnostic)
    if errors or rules or len(data) > DOCUMENT_MAX_BYTES:
        raise ValueError("El diagnóstico no es un ResearchEngineDiagnostic.")
    return data


def diagnostic_clients(
    config: EngineConfig,
    capture: R2Key,
    research: R2Key,
    *,
    s3_client: Callable[[str, str, str], Any] = storage.s3_client,
) -> DiagnosticClients:
    """Un cliente de S3 por token, con el endpoint de la configuración: cada token, solo a su
    cliente."""
    return DiagnosticClients(
        capture=s3_client(config.r2_endpoint, capture.access_key_id, capture.secret_access_key),
        research=s3_client(config.r2_endpoint, research.access_key_id, research.secret_access_key),
    )


def write(research_client: Any, data: bytes) -> str:
    """Deja el diagnóstico en `estado/` de `buoh-investigacion`, con su SHA-256 por nombre, y da su
    clave."""
    key = PREFIX + hashlib.sha256(data).hexdigest()
    storage.ResearchBucket(research_client, RESEARCH_BUCKET).put_if_absent(key, data)
    return key


def _failure(error: BaseException) -> str:
    code = error_code(error)
    return type(error).__name__ + ("" if code is None else f" ({code})")


def main(
    argv: Sequence[str] | None = None,
    *,
    environ: Mapping[str, str] = os.environ,
    clock: Callable[[], int] | None = None,
    systemctl: Systemctl = run_systemctl,
    proc: Path = Path("/proc"),
    make_clients: Callable[[EngineConfig, R2Key, R2Key], DiagnosticClients] = diagnostic_clients,
) -> int:
    parser = argparse.ArgumentParser(prog="python -m buoh_research.diagnostic")
    parser.add_argument("--config", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        config = load_config(args.config)
        directory = environ.get("CREDENTIALS_DIRECTORY")
        if not directory or not directory.startswith("/"):
            raise ConfigError("Las credenciales llegan en CREDENTIALS_DIRECTORY, de systemd.")
        clients = make_clients(config, *load_diagnostic_keys(Path(directory)))
        now_ms = SystemClock().now_ms() if clock is None else clock()
        data = encode(document(config, now_ms, clients=clients, systemctl=systemctl, proc=proc))
        written = write(clients.research, data)
    except (ConfigError, DiagnosticError) as error:
        # Sus mensajes son textos fijos, sin valores de la configuración, de las credenciales ni
        # de lo que respondió systemd.
        print(f"buoh-motor-diagnostico: {error}", file=sys.stderr)
        return 1
    except Exception as error:
        print(f"buoh-motor-diagnostico: {_failure(error)}", file=sys.stderr)
        return 1
    print(f"buoh-motor-diagnostico: {written}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
