"""El diagnóstico del VPS (PR 5d2 de ADR-0023 §14; ADR-0023 §8 y §13): lo que lleva, que de
systemd solo toma valores de su lista, sus dos sondas, que solo usa los tokens `motor-lectura` y
`motor-investigacion` y que nunca escribe un mensaje, una credencial ni una dirección."""

import errno
import hashlib
import json
import subprocess
from collections.abc import Sequence
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Final

import botocore.exceptions
import pytest

from buoh_research import diagnostic as dg
from buoh_research import grammar as gr
from buoh_research import start
from buoh_research.config import (
    CAPTURE_CREDENTIAL,
    RESEARCH_CREDENTIAL,
    ConfigError,
    EngineConfig,
    R2Key,
    load_diagnostic_keys,
)
from buoh_research.contracts import SCHEMA_DIRECTORY, canonical_json, load_validator
from buoh_research.service import utc_text
from buoh_research.updater import in_use_document

NOW: Final = 1_796_000_000_000
A: Final = "a" * 40
B: Final = "b" * 40
SECRET: Final = "S" * 40
KEY_ID: Final = "K" * 32
CAPTURE_SECRET: Final = "C" * 40
CAPTURE_KEY_ID: Final = "L" * 32
PERMANENT: Final = "permanente/" + "a" * 64
ENDPOINT: Final = "https://cuenta.r2.cloudflarestorage.com"


def _block(unit: str, **changes: str) -> str:
    properties = {
        "Id": unit,
        "LoadState": "loaded",
        "ActiveState": "active",
        "Result": "success",
        "StateChangeTimestamp": f"@{(NOW - 3_600_000) // 1000}",
    }
    if unit.endswith(".service"):
        properties |= {"NRestarts": "2", "ExecMainStatus": "0", "MemoryCurrent": "1048576"}
    properties |= changes
    return "".join(f"{name}={value}\n" for name, value in properties.items())


def _output(**units: dict[str, str]) -> str:
    return "\n".join(_block(unit, **units.get(unit, {})) for unit in dg.UNITS)


class Systemctl:
    def __init__(self, output: str) -> None:
        self.output = output
        self.calls: list[list[str]] = []

    def __call__(self, arguments: Sequence[str]) -> str:
        self.calls.append(list(arguments))
        return self.output


def _client_error(status: int, code: str) -> botocore.exceptions.ClientError:
    return botocore.exceptions.ClientError(
        {"Error": {"Code": code, "Message": "x"}, "ResponseMetadata": {"HTTPStatusCode": status}},
        "Operation",
    )


class FakeS3:
    """Un cliente de S3 falso: por defecto, R2 con `motor-lectura` de solo lectura y la regla de
    bloqueo de `permanente/`."""

    def __init__(
        self,
        *,
        delete: Exception | None = None,
        listing: Any = None,
        permanent: Exception | None = None,
        state: Exception | None = None,
    ) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.delete = delete
        self.listing = {"Contents": [{"Key": PERMANENT}]} if listing is None else listing
        self.permanent = permanent
        self.state = state
        self.objects: dict[str, bytes] = {}
        self.meta = SimpleNamespace(events=SimpleNamespace(register=lambda *_a, **_k: None))

    def delete_object(self, **kwargs: Any) -> dict[str, Any]:
        self.calls.append(("delete", kwargs))
        if self.delete is not None:
            raise self.delete
        return {}

    def list_objects_v2(self, **kwargs: Any) -> Any:
        self.calls.append(("list", kwargs))
        if isinstance(self.listing, Exception):
            raise self.listing
        return self.listing

    def put_object(self, **kwargs: Any) -> dict[str, Any]:
        self.calls.append(("put", kwargs))
        failure = self.permanent if kwargs["Key"].startswith("permanente/") else self.state
        if failure is not None:
            raise failure
        self.objects[kwargs["Key"]] = kwargs["Body"]
        return {}


def _clients(**research: Any) -> dg.DiagnosticClients:
    return dg.DiagnosticClients(
        capture=FakeS3(delete=_client_error(403, "AccessDenied")),
        research=FakeS3(permanent=_client_error(409, "ObjectLockedByBucketPolicy"), **research),
    )


def _config(tmp_path: Path) -> EngineConfig:
    for name in ("cache", "estado", "trabajo", "encargos", "actualizador"):
        (tmp_path / name).mkdir(exist_ok=True)
    return EngineConfig(
        account_id="0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
        api_origin="https://buoh-api.onrender.com",
        r2_endpoint=ENDPOINT,
        cache_dir=tmp_path / "cache",
        state_dir=tmp_path / "estado",
        work_dir=tmp_path / "trabajo",
        processes=4,
        jobs_dir=tmp_path / "encargos",
        versions_dir=tmp_path / "actualizador",
    )


def _versions(config: EngineConfig, update: dict[str, Any] | None = None) -> None:
    (config.versions_dir / "instaladas.json").write_bytes(
        canonical_json(
            {
                "current": B,
                "format": "buoh-research-versions",
                "format_version": 1,
                "installed": [A, B],
            }
        )
    )
    (config.state_dir / start.IN_USE_FILE).write_bytes(in_use_document([B, A]))
    if update is not None:
        (config.versions_dir / "ultima-actualizacion.json").write_bytes(canonical_json(update))


def _proc(tmp_path: Path) -> Path:
    proc = tmp_path / "proc"
    proc.mkdir(exist_ok=True)
    (proc / "meminfo").write_text(
        "MemTotal:        8000000 kB\nMemFree:  100 kB\nMemAvailable:    3000000 kB\n",
        encoding="ascii",
    )
    return proc


UPDATE: Final = {
    "checked_at_utc": utc_text(NOW - 60_000),
    "code": "tests_failed",
    "commit": None,
    "result": "failed",
}


def _document(tmp_path: Path, output: str | None = None, **kwargs: Any) -> dict[str, Any]:
    config = _config(tmp_path)
    _versions(config, kwargs.pop("update", UPDATE))
    return dg.document(
        config,
        NOW,
        clients=kwargs.pop("clients", None) or _clients(),
        systemctl=Systemctl(output or _output()),
        proc=_proc(tmp_path),
        **kwargs,
    )


def test_las_listas_son_las_del_contrato() -> None:
    schema = json.loads(
        (SCHEMA_DIRECTORY / "research-engine-diagnostic.schema.json").read_text("utf-8")
    )
    root = schema["$defs"]["ResearchEngineDiagnostic"]
    unit = root["properties"]["units"]["items"]["properties"]
    assert tuple(unit["unit"]["enum"]) == dg.UNITS
    assert set(unit["load_state"]["enum"]) == dg.LOAD_STATES | {dg.OTHER}
    assert set(unit["active_state"]["enum"]) == dg.ACTIVE_STATES | {dg.OTHER}
    assert set(unit["result"]["enum"]) == dg.RESULTS | {dg.OTHER}
    probes = root["properties"]["probes"]["properties"]
    assert set(probes["capture_delete"]["enum"]) == dg.CAPTURE_DELETE_RESULTS
    assert set(probes["permanent_rewrite"]["enum"]) == dg.PERMANENT_REWRITE_RESULTS


def test_el_diagnostico_lleva_las_versiones_las_unidades_el_disco_la_memoria_y_la_actualizacion(
    tmp_path: Path,
) -> None:
    systemctl = Systemctl(_output(**{"buoh-motor-probar.service": {"Result": "exit-code"}}))
    config = _config(tmp_path)
    _versions(config, UPDATE)
    document = dg.document(
        config, NOW, clients=_clients(), systemctl=systemctl, proc=_proc(tmp_path)
    )
    data = dg.encode(document)
    assert load_validator("research-engine-diagnostic").errors(json.loads(data)) == []
    # Solo pide las propiedades de su lista, de las unidades del motor.
    assert systemctl.calls == [
        [
            "show",
            "--timestamp=unix",
            "--property=" + ",".join(dg.PROPERTIES),
            "--",
            *dg.UNITS,
        ]
    ]
    assert document["versions"] == {"current": B, "in_use": [A, B], "installed": [A, B]}
    assert document["memory"] == {"available_bytes": 3_072_000_000, "total_bytes": 8_192_000_000}
    assert document["last_update"] == UPDATE
    assert document["engine_version"] == gr.ENGINE_VERSION == "1.1.0"
    assert document["written_at_utc"] == utc_text(NOW)
    assert 0 < document["disk"]["used_bytes"] <= document["disk"]["total_bytes"]
    path, service = document["units"][0], document["units"][5]
    assert path == {
        "active_state": "active",
        "exit_status": None,
        "load_state": "loaded",
        "memory_bytes": None,
        "restarts": None,
        "result": "success",
        "since_utc": utc_text(NOW - 3_600_000),
        "unit": "buoh-backtest.path",
    }
    assert service["unit"] == "buoh-motor.service"
    assert (service["restarts"], service["exit_status"], service["memory_bytes"]) == (2, 0, 1048576)
    assert document["units"][4]["result"] == "exit-code"
    assert document["probes"] == {"capture_delete": "denied", "permanent_rewrite": "locked"}


def test_de_systemd_solo_toma_los_valores_de_su_lista(tmp_path: Path) -> None:
    document = _document(
        tmp_path,
        _output(
            **{
                "buoh-motor.service": {
                    "ActiveState": "running Main PID 123",
                    "Result": "Main process exited, code=killed",
                    "LoadState": "stub",
                    "MemoryCurrent": "[not set]",
                    "StateChangeTimestamp": "",
                },
                "buoh-backtest.service": {
                    "MemoryCurrent": str(2**64 - 1),
                    # Un reloj adelantado no pasa de la hora del diagnóstico.
                    "StateChangeTimestamp": f"@{NOW // 1000 + 600}",
                },
                "buoh-backtest.path": {"StateChangeTimestamp": "Fri 2026-12-04 12:00:00 UTC"},
            }
        ),
    )
    motor = document["units"][5]
    assert (motor["active_state"], motor["result"], motor["load_state"]) == ("other",) * 3
    assert motor["memory_bytes"] is None
    assert motor["since_utc"] is None
    backtest = document["units"][1]
    assert backtest["memory_bytes"] is None
    assert backtest["since_utc"] == utc_text(NOW)
    assert document["units"][0]["since_utc"] is None
    dg.encode(document)


@pytest.mark.parametrize(
    "output",
    [
        # Falta una unidad, sobra otra, una va dos veces, una propiedad que no pidió o sin `=`.
        "\n".join(_block(unit) for unit in dg.UNITS[:-1]),
        _output() + "\n" + _block("ssh.service"),
        _output() + "\n" + _block("buoh-motor.service"),
        _output(**{"buoh-motor.service": {"Environment": "TOKEN=x"}}),
        _output() + "MainPID\n",
        # Un servicio sin sus números, o con una salida que no es de 0 a 255.
        _output(**{"buoh-motor.service": {"NRestarts": ""}}),
        _output(**{"buoh-motor.service": {"ExecMainStatus": "256"}}),
        _output(**{"buoh-motor.service": {"ExecMainStatus": "-1"}}),
    ],
)
def test_una_salida_de_systemd_que_no_entiende_no_da_diagnostico(
    tmp_path: Path, output: str
) -> None:
    with pytest.raises(dg.DiagnosticError):
        _document(tmp_path, output)


def test_sin_versiones_ni_actualizacion(tmp_path: Path) -> None:
    config = _config(tmp_path)
    document = dg.document(
        config, NOW, clients=_clients(), systemctl=Systemctl(_output()), proc=tmp_path / "no"
    )
    assert document["versions"] == {"current": None, "in_use": [], "installed": []}
    assert document["last_update"] is None
    assert document["memory"] == {"available_bytes": 0, "total_bytes": 0}
    dg.encode(document)


@pytest.mark.parametrize(
    "update",
    [
        # Posterior a la hora del diagnóstico, o que no cumple sus reglas.
        {**UPDATE, "checked_at_utc": utc_text(NOW + 1)},
        {**UPDATE, "code": "not_merged_by_owner"},
        {**UPDATE, "result": "installed"},
    ],
)
def test_la_actualizacion_solo_si_cumple_sus_reglas(tmp_path: Path, update: dict[str, Any]) -> None:
    assert _document(tmp_path, update=update)["last_update"] is None


def test_las_reglas_entre_campos(tmp_path: Path) -> None:
    document = _document(tmp_path)
    assert dg.diagnostic_rule_errors(document) == []

    def broken(path: str, edit: Any) -> None:
        value = json.loads(json.dumps(document))
        edit(value)
        assert load_validator("research-engine-diagnostic").errors(value) == []
        assert dg.diagnostic_rule_errors(value) == [path]
        with pytest.raises(ValueError, match="ResearchEngineDiagnostic"):
            dg.encode(value)

    broken("versions.current", lambda value: value["versions"].update(current=A))
    broken("versions.current", lambda value: value["versions"].update(current=None))
    broken("versions.installed", lambda value: value["versions"].update(installed=[B, A, B]))
    broken("versions.in_use", lambda value: value["versions"].update(in_use=[B, A]))
    broken("units.3.unit", lambda value: value["units"][3].update(unit="buoh-backtest.path"))
    broken("units.0.restarts", lambda value: value["units"][0].update(restarts=0))
    broken("units.3.memory_bytes", lambda value: value["units"][3].update(memory_bytes=1))
    broken("units.5", lambda value: value["units"][5].update(exit_status=None))
    broken(
        "units.2.since_utc",
        lambda value: value["units"][2].update(since_utc=utc_text(NOW + 1)),
    )
    broken("disk", lambda value: value["disk"].update(used_bytes=value["disk"]["total_bytes"] + 1))
    broken(
        "memory",
        lambda value: value["memory"].update(available_bytes=value["memory"]["total_bytes"] + 1),
    )
    broken(
        "last_update",
        lambda value: value["last_update"].update(checked_at_utc=utc_text(NOW + 1)),
    )
    broken("last_update.code", lambda value: value["last_update"].update(code="checks_not_passed"))


def _credentials(tmp_path: Path, *extra: str, same: bool = False) -> Path:
    directory = tmp_path / "credenciales"
    directory.mkdir()
    (directory / RESEARCH_CREDENTIAL).write_text(
        json.dumps({"access_key_id": KEY_ID, "secret_access_key": SECRET}), encoding="ascii"
    )
    (directory / CAPTURE_CREDENTIAL).write_text(
        json.dumps(
            {
                "access_key_id": KEY_ID if same else CAPTURE_KEY_ID,
                "secret_access_key": CAPTURE_SECRET,
            }
        ),
        encoding="ascii",
    )
    for name in extra:
        (directory / name).write_text("x", encoding="ascii")
    return directory


def _config_file(tmp_path: Path, config: EngineConfig) -> Path:
    path = tmp_path / "motor.json"
    path.write_text(
        json.dumps(
            {
                "account_id": config.account_id,
                "api_origin": config.api_origin,
                "cache_dir": str(config.cache_dir),
                "jobs_dir": str(config.jobs_dir),
                "processes": config.processes,
                "r2_endpoint": config.r2_endpoint,
                "state_dir": str(config.state_dir),
                "versions_dir": str(config.versions_dir),
                "work_dir": str(config.work_dir),
            }
        ),
        encoding="utf-8",
    )
    return path


def _main(tmp_path: Path, directory: Path, clients: dg.DiagnosticClients, keys: list[R2Key]) -> int:
    config = _config(tmp_path)
    _versions(config, UPDATE)

    def make_clients(_config: EngineConfig, capture: R2Key, research: R2Key) -> Any:
        keys.extend([capture, research])
        return clients

    return dg.main(
        ["--config", str(_config_file(tmp_path, config))],
        environ={"CREDENTIALS_DIRECTORY": str(directory)},
        clock=lambda: NOW,
        systemctl=Systemctl(_output()),
        proc=_proc(tmp_path),
        make_clients=make_clients,
    )


def test_la_orden_deja_el_diagnostico_en_estado_con_los_dos_tokens_de_r2(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    clients = _clients()
    keys: list[R2Key] = []
    code = _main(tmp_path, _credentials(tmp_path), clients, keys)
    assert code == 0
    [(key, data)] = clients.research.objects.items()
    assert key == "estado/" + hashlib.sha256(data).hexdigest()
    assert load_validator("research-engine-diagnostic").errors(json.loads(data)) == []
    # Cada token, a su cliente, y el informe solo con `motor-investigacion`, sin reescribir nada.
    assert keys == [R2Key(CAPTURE_KEY_ID, CAPTURE_SECRET), R2Key(KEY_ID, SECRET)]
    [put] = [call for call in clients.research.calls if call[1].get("Key") == key]
    assert put[1]["Bucket"] == "buoh-investigacion"
    assert put[1]["IfNoneMatch"] == "*"
    assert [name for name, _ in clients.capture.calls] == ["delete"]
    captured = capsys.readouterr()
    assert captured.out == f"buoh-motor-diagnostico: {key}\n"
    for text in (captured.out, captured.err, data.decode("utf-8")):
        for value in (SECRET, KEY_ID, CAPTURE_SECRET, CAPTURE_KEY_ID, "cuenta.r2"):
            assert value not in text


@pytest.mark.parametrize("extra", ["api-motor", "otra"])
def test_no_admite_otra_credencial(
    tmp_path: Path, extra: str, capsys: pytest.CaptureFixture[str]
) -> None:
    clients = _clients()
    code = _main(tmp_path, _credentials(tmp_path, extra), clients, [])
    assert code == 1
    assert clients.research.calls == []
    assert f"sobran: {extra}" in capsys.readouterr().err


def test_cada_bucket_con_su_token(tmp_path: Path) -> None:
    with pytest.raises(ConfigError, match="su propio token"):
        load_diagnostic_keys(_credentials(tmp_path, same=True))
    with pytest.raises(ConfigError):
        load_diagnostic_keys(Path("/no/existe"))


def test_un_fallo_de_r2_sale_con_1_y_solo_su_codigo(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # Como un token con un filtro de direcciones que no es la del VPS (ADR-0023 §7).
    clients = _clients(state=_client_error(403, "AccessDenied"))
    code = _main(tmp_path, _credentials(tmp_path), clients, [])
    assert code == 1
    captured = capsys.readouterr()
    assert captured.err == "buoh-motor-diagnostico: StorageRejectedError (storage_rejected)\n"
    assert captured.out == ""


def test_un_oserror_sale_con_1_y_su_errno_sin_su_mensaje(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    config = _config(tmp_path)
    _versions(config, UPDATE)

    def make_clients(*_args: Any) -> Any:
        raise OSError(errno.ENOSPC, "No space left on device", "/srv/cuenta.r2")

    code = dg.main(
        ["--config", str(_config_file(tmp_path, config))],
        environ={"CREDENTIALS_DIRECTORY": str(_credentials(tmp_path))},
        clock=lambda: NOW,
        systemctl=Systemctl(_output()),
        proc=_proc(tmp_path),
        make_clients=make_clients,
    )
    assert code == 1
    captured = capsys.readouterr()
    assert captured.err == f"buoh-motor-diagnostico: OSError (errno {errno.ENOSPC} ENOSPC)\n"
    assert captured.out == ""


def test_un_fallo_de_systemd_da_su_texto_fijo(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    config = _config(tmp_path)
    code = dg.main(
        ["--config", str(_config_file(tmp_path, config))],
        environ={"CREDENTIALS_DIRECTORY": str(_credentials(tmp_path))},
        clock=lambda: NOW,
        systemctl=Systemctl("Id=ssh.service\nMainPID=123\n"),
        proc=_proc(tmp_path),
        make_clients=lambda *_args: _clients(),
    )
    assert code == 1
    assert capsys.readouterr().err == (
        "buoh-motor-diagnostico: systemctl dio una propiedad que no pidió.\n"
    )


def test_cada_token_va_solo_a_su_cliente(tmp_path: Path) -> None:
    made: list[tuple[str, str, str]] = []

    def s3_client(endpoint: str, key_id: str, secret: str) -> Any:
        made.append((endpoint, key_id, secret))
        return (key_id, secret)

    capture, research = load_diagnostic_keys(_credentials(tmp_path))
    clients = dg.diagnostic_clients(_config(tmp_path), capture, research, s3_client=s3_client)
    assert clients.capture == (CAPTURE_KEY_ID, CAPTURE_SECRET)
    assert clients.research == (KEY_ID, SECRET)
    assert made == [(ENDPOINT, CAPTURE_KEY_ID, CAPTURE_SECRET), (ENDPOINT, KEY_ID, SECRET)]


@pytest.mark.parametrize(
    ("delete", "expected"),
    [
        (_client_error(403, "AccessDenied"), "denied"),
        (None, "accepted"),
        (_client_error(401, "Unauthorized"), "failed"),
        (_client_error(500, "InternalError"), "failed"),
        (botocore.exceptions.EndpointConnectionError(endpoint_url="https://x"), "failed"),
    ],
)
def test_la_sonda_de_motor_lectura_borra_una_clave_que_no_existe(
    delete: Exception | None, expected: str
) -> None:
    client = FakeS3(delete=delete)
    assert dg.probe_capture_delete(client) == expected
    assert expected in dg.CAPTURE_DELETE_RESULTS
    assert client.calls == [("delete", {"Bucket": "buoh-captura", "Key": dg.PROBE_MISSING_KEY})]


@pytest.mark.parametrize(
    ("kwargs", "expected"),
    [
        ({"permanent": _client_error(409, "ObjectLockedByBucketPolicy")}, "locked"),
        ({"permanent": _client_error(412, "PreconditionFailed")}, "not_locked"),
        ({"permanent": _client_error(409, "BucketNotEmpty")}, "failed"),
        ({"permanent": _client_error(403, "AccessDenied")}, "failed"),
        ({}, "accepted"),
        ({"listing": {"Contents": []}}, "no_object"),
        ({"listing": {}}, "no_object"),
        ({"listing": {"Contents": [{"Key": "estado/x"}]}}, "failed"),
        ({"listing": _client_error(403, "AccessDenied")}, "failed"),
    ],
)
def test_la_sonda_de_motor_investigacion_no_cambia_nada_de_permanente(
    kwargs: dict[str, Any], expected: str
) -> None:
    client = FakeS3(**kwargs)
    assert dg.probe_permanent_rewrite(client) == expected
    assert expected in dg.PERMANENT_REWRITE_RESULTS
    assert client.calls[0] == (
        "list",
        {"Bucket": "buoh-investigacion", "Prefix": "permanente/", "MaxKeys": 1},
    )
    puts = [call[1] for call in client.calls if call[0] == "put"]
    if expected in {"locked", "not_locked", "accepted"} or "permanent" in kwargs:
        # Siempre condicional y vacía: con la regla, R2 la rechaza antes de mirar la condición.
        assert puts == [
            {
                "Bucket": "buoh-investigacion",
                "Key": PERMANENT,
                "Body": b"",
                "ContentLength": 0,
                "IfNoneMatch": "*",
            }
        ]
    else:
        assert puts == []


def test_systemctl_corre_con_un_entorno_limpio_y_un_plazo(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[dict[str, Any]] = []

    def run(arguments: list[str], **kwargs: Any) -> subprocess.CompletedProcess[bytes]:
        calls.append({"arguments": arguments, **kwargs})
        return subprocess.CompletedProcess(arguments, 0, stdout=b"Id=x\n", stderr=b"")

    monkeypatch.setattr(subprocess, "run", run)
    assert dg.run_systemctl(["show", "--", "x"]) == "Id=x\n"
    # Nada del entorno del servicio, como CREDENTIALS_DIRECTORY, llega a systemctl.
    assert calls == [
        {
            "arguments": [dg.SYSTEMCTL, "show", "--", "x"],
            "capture_output": True,
            "check": True,
            "env": {"LANG": "C.UTF-8", "PATH": "/usr/bin:/bin", "SYSTEMD_PAGER": ""},
            "timeout": 30.0,
        }
    ]

    def failing(arguments: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[bytes]:
        raise subprocess.CalledProcessError(1, arguments, stderr=b"Failed to connect to bus")

    monkeypatch.setattr(subprocess, "run", failing)
    with pytest.raises(dg.DiagnosticError) as raised:
        dg.run_systemctl(["show"])
    assert "bus" not in str(raised.value)

    def large(arguments: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[bytes]:
        return subprocess.CompletedProcess(arguments, 0, stdout=b"x" * (64 * 1024 + 1))

    monkeypatch.setattr(subprocess, "run", large)
    with pytest.raises(dg.DiagnosticError):
        dg.run_systemctl(["show"])
