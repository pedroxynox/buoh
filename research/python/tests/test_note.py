"""La nota de cada minuto (PR 1b de ADR-0027 §9; ADR-0027 §2 y §3): las reglas entre campos de
`researchEngineNoteSchema`, con el ejemplo compartido de `packages/contracts`; el aviso del proceso
principal; y el proceso que escribe las notas, con el reloj, el disco, la memoria y R2 falsos."""

import copy
import hashlib
import json
import subprocess
import sys
from pathlib import Path
from typing import Any, Final

import pytest

from buoh_research import config as cf
from buoh_research import note as nt
from buoh_research.contracts import load_validator
from buoh_research.storage import StorageUnavailableError

REPO_ROOT: Final = Path(__file__).resolve().parents[3]
FIXTURE: Final = json.loads(
    (REPO_ROOT / "packages/contracts/test/fixtures/research-contracts.json").read_text("utf-8")
)["note"]
VALIDATOR: Final = load_validator("research-engine-note")
HOUR: Final = nt.HOUR_MS
MINUTE: Final = nt.MINUTE_MS
# El martes 2026-12-15 a las 10:00 UTC.
NOW: Final = 1_797_328_800_000
SEARCH: Final = "sha256:" + "a" * 64


def _note(**changes: Any) -> dict[str, Any]:
    note: dict[str, Any] = copy.deepcopy(FIXTURE)
    note.update(changes)
    return note


def _errors(note: dict[str, Any]) -> list[str]:
    assert VALIDATOR.errors(note) == []
    return nt.note_rule_errors(note)


# -- Las reglas entre campos


def test_el_ejemplo_compartido_cumple_el_contrato_y_sus_reglas() -> None:
    assert _errors(_note()) == []


def test_los_errores_son_los_de_la_ultima_hora() -> None:
    def at(text: str) -> dict[str, Any]:
        return _note(errors=[{"code": "internal", "count": 1, "last_at_utc": text}])

    assert _errors(at("2026-11-24T11:00:00.001Z")) == []
    assert _errors(at("2026-11-24T11:00:00.000Z")) == ["errors"]
    assert _errors(at("2026-11-24T12:00:00.001Z")) == ["errors"]


def test_el_siguiente_aviso_llega_despues_del_ultimo_en_48_horas_como_mucho() -> None:
    def main(last: str, next_by: str) -> dict[str, Any]:
        return _note(main={"last_at_utc": last, "next_by_utc": next_by})

    assert _errors(main("2026-11-24T11:59:30.000Z", "2026-11-26T11:59:30.000Z")) == []
    assert _errors(main("2026-11-24T11:59:30.000Z", "2026-11-26T11:59:30.001Z")) == [
        "main.next_by_utc"
    ]
    assert _errors(main("2026-11-24T11:59:30.000Z", "2026-11-24T11:59:30.000Z")) == [
        "main.next_by_utc"
    ]
    assert "main.last_at_utc" in _errors(
        main("2026-11-24T12:00:00.001Z", "2026-11-24T12:05:00.000Z")
    )


def test_las_fases_van_en_el_orden_del_motor_cada_una_de_su_serie() -> None:
    def phases(*items: tuple[str, str | None, str]) -> dict[str, Any]:
        note = _note()
        note["search"]["phases"] = [
            {"phase": phase, "role": role, "started_at_utc": at} for phase, role, at in items
        ]
        return note

    start = "2026-11-23T01:00:00.000Z"
    assert _errors(phases(("registration", None, start), ("random", "shuffled", start))) == []
    # Una fase repetida, una serie que no es de la búsqueda y una fase de la búsqueda con serie.
    assert _errors(phases(("data", None, start), ("data", None, start))) == ["search.phases.1"]
    assert _errors(
        phases(
            ("random", "r_100", start),
        )
    ) == ["search.phases.0"]
    assert _errors(
        phases(
            ("summary", "market", start),
        )
    ) == ["search.phases.0"]
    # El resumen después de la validación del control.
    assert (
        _errors(
            phases(
                ("validation", "shuffled", start),
                ("summary", None, start),
                ("replay", None, start),
            )
        )
        == []
    )
    # Solo el registro puede ser anterior a la búsqueda, y ninguna fase a la anterior.
    earlier = "2026-11-23T00:59:59.999Z"
    assert _errors(phases(("registration", None, earlier), ("data", None, start))) == []
    assert _errors(
        phases(
            ("data", None, earlier),
        )
    ) == ["search.phases.0.started_at_utc"]
    assert _errors(
        phases(
            ("data", None, "2026-11-23T02:00:00.000Z"), ("study", None, "2026-11-23T01:30:00.000Z")
        )
    ) == ["search.phases.1.started_at_utc"]
    assert _errors(
        phases(
            ("data", None, "2026-11-24T12:00:00.001Z"),
        )
    ) == ["search.phases.0.started_at_utc"]


def test_las_series_van_como_en_una_especificacion() -> None:
    note = _note()
    note["search"]["series"].reverse()
    assert _errors(note) == ["search.series"]


def test_la_agenda_tiene_una_entrada_que_corre_y_otra_siguiente_como_mucho() -> None:
    note = _note()
    note["agenda"][1].update(state="next", reason=None)
    assert _errors(note) == []
    note["agenda"][2].update(state="next", search_id=None)
    assert _errors(note) == ["agenda"]
    # La que corre es la búsqueda en curso; solo la que espera lleva motivo; la hecha, su búsqueda.
    note = _note()
    note["agenda"][0]["search_id"] = "sha256:" + "c" * 64
    note["agenda"][1]["reason"] = None
    note["agenda"][2]["search_id"] = None
    assert sorted(_errors(note)) == ["agenda.0.search_id", "agenda.1.reason", "agenda.2.search_id"]
    note = _note(search=None)
    assert _errors(note) == ["agenda.0.search_id"]


def test_las_muestras_son_de_las_ultimas_48_horas_una_por_hora() -> None:
    def hourly(*hours: str, used: int = 1) -> dict[str, Any]:
        return _note(
            hourly=[
                {"anon_bytes": 1, "at_utc": at, "candidates": 1, "disk_used_bytes": used}
                for at in hours
            ]
        )

    assert _errors(hourly("2026-11-22T12:00:00.001Z", "2026-11-22T13:00:00.001Z")) == []
    assert _errors(hourly("2026-11-22T12:00:00.000Z")) == ["hourly"]
    assert _errors(hourly("2026-11-24T10:00:00.000Z", "2026-11-24T10:59:59.999Z")) == ["hourly"]
    assert _errors(hourly("2026-11-24T12:00:00.001Z")) == ["hourly"]
    assert _errors(hourly("2026-11-24T10:00:00.000Z", used=75_000_000_001)) == ["hourly"]


def test_los_motivos_de_la_agenda_son_los_del_contrato() -> None:
    reasons = nt.agenda_reasons()
    assert {"queued", "not_enough_data", "datasets_not_covered", "storage_rejected"} <= reasons
    assert "search_rejected" not in reasons


def test_el_proceso_de_las_notas_no_importa_el_motor() -> None:
    found = subprocess.run(
        [
            sys.executable,
            "-c",
            "import sys, buoh_research.note; "
            "engine = {'numba', 'numpy', 'optuna', 'buoh_research.search'}; "
            "print(sorted(set(sys.modules) & engine))",
        ],
        capture_output=True,
        check=True,
        text=True,
        cwd=Path(__file__).resolve().parents[1],
    )
    assert found.stdout.strip() == "[]"


# -- El aviso


class Clock:
    def __init__(self, now: int) -> None:
        self.now = now

    def now_ms(self) -> int:
        return self.now


def _aviso(directory: Path) -> dict[str, Any]:
    document = nt.read_document(directory / nt.AVISO_FILE)
    assert document is not None
    return document


def test_el_aviso_se_escribe_cada_30_segundos_o_para_anunciar_un_plazo_mas_largo(
    tmp_path: Path,
) -> None:
    clock = Clock(NOW)
    beacon = nt.Beacon(tmp_path, clock.now_ms)
    beacon.beat()
    assert _aviso(tmp_path) == {"last_ms": NOW, "next_by_ms": NOW + 5 * MINUTE}
    clock.now += 29_999
    beacon.beat()
    assert _aviso(tmp_path)["last_ms"] == NOW
    # Un plazo más largo se anuncia enseguida.
    beacon.beat(nt.LONG_MS)
    assert _aviso(tmp_path) == {"last_ms": NOW + 29_999, "next_by_ms": NOW + 29_999 + HOUR}
    clock.now += 30_000
    beacon.beat()
    assert _aviso(tmp_path) == {"last_ms": NOW + 59_999, "next_by_ms": NOW + 59_999 + 5 * MINUTE}
    # Como mucho, el tope de una búsqueda.
    beacon.beat(100 * HOUR)
    assert _aviso(tmp_path)["next_by_ms"] == NOW + 59_999 + 48 * HOUR


def test_un_proceso_vuelve_a_avisar_si_otro_cambio_el_aviso(tmp_path: Path) -> None:
    # Entre dos lotes, el ciclo anuncia 5 minutos; el proceso de la búsqueda que mide la primera
    # candidata del lote siguiente vuelve a anunciar 1 hora enseguida, y otro, no.
    clock = Clock(NOW)
    measuring, other = nt.Beacon(tmp_path, clock.now_ms), nt.Beacon(tmp_path, clock.now_ms)
    cycle = nt.Beacon(tmp_path, clock.now_ms)
    measuring.beat(nt.LONG_MS)
    clock.now += 31_000
    cycle.beat()
    assert _aviso(tmp_path) == {"last_ms": NOW + 31_000, "next_by_ms": NOW + 31_000 + 5 * MINUTE}
    clock.now += 1000
    measuring.beat(nt.LONG_MS)
    assert _aviso(tmp_path) == {"last_ms": NOW + 32_000, "next_by_ms": NOW + 32_000 + HOUR}
    clock.now += 1000
    other.beat(nt.LONG_MS)
    assert _aviso(tmp_path)["last_ms"] == NOW + 32_000
    # Un plazo más corto no tapa uno reciente más largo.
    cycle.beat()
    assert _aviso(tmp_path)["next_by_ms"] == NOW + 32_000 + HOUR
    # Uno 30 s más largo, que el margen admite, tampoco se escribe; uno 31 s más largo, sí.
    other.beat(nt.LONG_MS + 30_000 - 1000)
    assert _aviso(tmp_path)["last_ms"] == NOW + 32_000
    other.beat(nt.LONG_MS + 30_000)
    assert _aviso(tmp_path) == {"last_ms": NOW + 33_000, "next_by_ms": NOW + 63_000 + HOUR}
    # Con el reloj atrás, el aviso se vuelve a escribir con la hora de ahora.
    clock.now -= 1000
    cycle.beat()
    assert _aviso(tmp_path) == {"last_ms": NOW + 32_000, "next_by_ms": NOW + 32_000 + 5 * MINUTE}


def test_un_aviso_que_no_se_puede_escribir_no_corta_nada(tmp_path: Path) -> None:
    (tmp_path / "archivo").write_text("x", "ascii")
    nt.Beacon(tmp_path / "archivo", Clock(NOW).now_ms).beat()


# -- El proceso que escribe las notas


class Bucket:
    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.failures = 0

    def put_if_absent(self, key: str, data: bytes) -> bool:
        if self.failures:
            self.failures -= 1
            raise StorageUnavailableError("PutObject")
        if key in self.objects:
            return False
        self.objects[key] = data
        return True

    def notes(self) -> list[dict[str, Any]]:
        found = []
        for key, data in self.objects.items():
            assert key == (
                nt.NOTE_PREFIX
                + json.loads(data)["written_at_utc"][:13]
                + "/"
                + hashlib.sha256(data).hexdigest()
            )
            found.append(json.loads(data))
        return sorted(found, key=lambda note: note["written_at_utc"])


class Probe:
    def __init__(self) -> None:
        self.oom_kills = 0
        self.used = 1000

    def disk(self) -> tuple[int, int]:
        return self.used, 5000

    def memory(self) -> tuple[int, int, int]:
        return 300, 6 * 1024**3, self.oom_kills


def _parte(measured: int = 0, **changes: Any) -> dict[str, Any]:
    parte: dict[str, Any] = {
        "agenda": [{"name": "primera", "reason": "queued", "search_id": None, "state": "waiting"}],
        "engine_version": "1.0.0",
        "errors": {},
        "excluded_datasets": [],
        "last_checkpoint_utc": None,
        "last_update": None,
        "latest_ms": NOW - MINUTE,
        "measured": measured,
        "search": None,
    }
    parte.update(changes)
    return parte


class Writer:
    def __init__(self, directory: Path) -> None:
        self.directory = directory
        self.clock = Clock(NOW)
        self.bucket = Bucket()
        self.probe = Probe()
        self.writer = self.restart()

    def restart(self) -> nt.NoteWriter:
        self.writer = nt.NoteWriter(self.directory, self.bucket, self.probe, self.clock.now_ms)
        return self.writer

    def tell(self, parte: dict[str, Any], *, last: int | None = None, within: int = 0) -> None:
        last = self.clock.now if last is None else last
        nt.write_atomic(self.directory / nt.PARTE_FILE, json.dumps(parte).encode())
        nt.write_atomic(
            self.directory / nt.AVISO_FILE,
            json.dumps({"last_ms": last, "next_by_ms": last + (within or 5 * MINUTE)}).encode(),
        )

    def step(self, minutes: int = 1) -> dict[str, Any]:
        self.clock.now += minutes * MINUTE
        before = len(self.bucket.objects)
        assert self.writer.step()
        assert len(self.bucket.objects) == before + 1
        note = self.bucket.notes()[-1]
        assert VALIDATOR.errors(note) == []
        assert nt.note_rule_errors(note) == []
        return note


def test_sin_parte_ni_aviso_no_escribe(tmp_path: Path) -> None:
    writer = Writer(tmp_path)
    assert not writer.writer.step()
    nt.write_atomic(tmp_path / nt.PARTE_FILE, json.dumps(_parte()).encode())
    assert not writer.writer.step()
    assert writer.bucket.objects == {}


def test_escribe_la_nota_con_el_parte_el_aviso_el_disco_y_la_memoria(tmp_path: Path) -> None:
    writer = Writer(tmp_path)
    search = {
        "phases": [{"phase": "registration", "role": None, "started_at_utc": nt.utc_text(NOW)}],
        "search_id": SEARCH,
        "series": [
            {"budget": 214_000, "candidates_evaluated": 0, "role": role}
            for role in ("market", "shuffled")
        ],
        "started_at_utc": nt.utc_text(NOW),
    }
    agenda = [{"name": "primera", "reason": None, "search_id": SEARCH, "state": "running"}]
    writer.tell(_parte(search=search, agenda=agenda, latest_ms=NOW), within=nt.LONG_MS)
    note = writer.step()
    assert note["written_at_utc"] == nt.utc_text(NOW + MINUTE)
    assert note["main"] == {
        "last_at_utc": nt.utc_text(NOW),
        "next_by_utc": nt.utc_text(NOW + HOUR),
    }
    assert note["search"] == search
    assert note["agenda"] == agenda
    assert note["disk"] == {"total_bytes": 5000, "used_bytes": 1000}
    assert note["memory"] == {"anon_bytes": 300, "max_bytes": 6 * 1024**3}
    assert note["hourly"] == [
        {
            "anon_bytes": 300,
            "at_utc": nt.utc_text(NOW + MINUTE),
            "candidates": 0,
            "disk_used_bytes": 1000,
        }
    ]
    # Un minuto después, con el aviso de entonces: otra nota, en la carpeta de su hora.
    note = writer.step()
    assert note["main"]["last_at_utc"] == nt.utc_text(NOW)
    assert len(writer.bucket.objects) == 2


def test_la_hora_de_la_nota_no_es_anterior_a_lo_que_cuenta(tmp_path: Path) -> None:
    writer = Writer(tmp_path)
    ahead = NOW + 10 * MINUTE
    writer.tell(_parte(latest_ms=ahead), last=ahead)
    assert writer.step()["written_at_utc"] == nt.utc_text(ahead)


def test_las_candidatas_de_la_ultima_hora_y_una_muestra_cada_hora(tmp_path: Path) -> None:
    writer = Writer(tmp_path)
    writer.tell(_parte(measured=100))
    first = writer.step()
    assert first["candidates_per_hour"] == 0
    for minute in range(1, 60):
        writer.tell(_parte(measured=100 + 10 * minute))
        note = writer.step()
    # A los 59 minutos, desde que arrancó: una sola muestra.
    assert note["candidates_per_hour"] == 590
    assert len(note["hourly"]) == 1
    writer.tell(_parte(measured=700))
    note = writer.step()
    # Una hora justa después de la primera nota: lo contado desde ella, y una muestra nueva.
    assert note["candidates_per_hour"] == 600
    assert [item["candidates"] for item in note["hourly"]] == [0, 600]
    writer.tell(_parte(measured=710))
    assert writer.step()["candidates_per_hour"] == 600
    # Si la cuenta baja, como tras un reinicio del ciclo, vuelve a contar desde ahí.
    writer.tell(_parte(measured=5))
    assert writer.step()["candidates_per_hour"] == 0


def _search(*phases: tuple[str, str | None, int]) -> dict[str, Any]:
    """Una búsqueda del parte que empezó a la hora de su primera fase, con estas fases."""
    return {
        "phases": [
            {"phase": phase, "role": role, "started_at_utc": nt.utc_text(at)}
            for phase, role, at in phases
        ],
        "search_id": SEARCH,
        "series": [
            {"budget": 60_000, "candidates_evaluated": 0, "role": "market"},
            {"budget": 60_000, "candidates_evaluated": 0, "role": "shuffled"},
        ],
        "started_at_utc": nt.utc_text(phases[0][2]),
    }


def test_entre_dos_lotes_el_ritmo_medio_no_baja_a_0(tmp_path: Path) -> None:
    """ADR-0027 §4, precisión del PR que avisa antes de una entrada que no cabe: con lotes de más
    de una hora, la última hora puede no contar ninguno, y el ritmo es el medio de las 3 últimas
    horas, desde que empezó la primera serie."""
    writer = Writer(tmp_path)
    search = _search(("data", None, NOW), ("random", "market", NOW))
    measured = 0
    for minute in range(1, 261):
        # Un lote de 4096 cada 100 minutos.
        if minute % 100 == 0:
            measured += 4096
        writer.tell(_parte(measured=measured, search=search))
        note = writer.step()
        if minute == 99:
            # Antes del primer lote: nada contado todavía.
            assert note["candidates_per_hour"] == 0
        if minute == 100:
            # Desde la primera nota, la del minuto 1: 4096 en 99 minutos, por hora.
            assert note["candidates_per_hour"] == 4096 * 60 // 99
        if minute == 170:
            # Sin lote en la última hora: 4096 en 169 minutos.
            assert note["candidates_per_hour"] == 4096 * 60 // 169
    # A los 260 minutos: dos lotes en las 3 últimas horas, desde la nota del minuto 80, y ninguno
    # en la última hora, desde la del minuto 200, que ya contaba el segundo.
    assert note["candidates_per_hour"] == 8192 * 60 // 180
    assert [item["candidates"] for item in note["hourly"]] == [0, 0, 4096, 0, 4096]


def test_el_ritmo_medio_no_cuenta_lo_de_antes_de_la_primera_serie(tmp_path: Path) -> None:
    """Ni la búsqueda anterior ni la lectura de los datos bajan el ritmo de la búsqueda en curso:
    cuenta desde la última nota a la hora en que empezó su primera serie, o antes. Las muestras de
    cada hora siguen con las de la hora anterior, también las de antes de la serie."""
    writer = Writer(tmp_path)
    for minute in range(1, 76):
        # La búsqueda anterior: 20 candidatas por minuto, sin búsqueda en el parte.
        writer.tell(_parte(measured=20 * minute))
        note = writer.step()
    # Sin búsqueda, el ritmo medio es el de la última hora, desde la nota del minuto 15.
    assert note["candidates_per_hour"] == 1500 - 300
    start = NOW + 76 * MINUTE
    series_at = NOW + 90 * MINUTE
    for minute in range(76, 131):
        phases: list[tuple[str, str | None, int]] = [("data", None, start)]
        if minute >= 90:
            phases.append(("random", "market", series_at))
        measured = 1500 + (4096 if minute >= 100 else 0)
        writer.tell(_parte(measured=measured, search=_search(*phases)))
        note = writer.step()
        if minute == 89:
            # Sin serie empezada, el de la última hora, desde la nota del minuto 29.
            assert note["candidates_per_hour"] == 1500 - 580
    # A los 130 minutos: 4096 desde la nota del minuto 90, con 40 minutos contados, como una hora.
    assert note["candidates_per_hour"] == 4096
    # Las muestras de los minutos 1, 61 y 121, cada una con lo de la hora anterior.
    assert [item["candidates"] for item in note["hourly"]] == [0, 1220 - 20, 5596 - 1220]
    # Pasado el tope de 3 horas, solo cuentan las 3 últimas.
    for _minute in range(131, 371):
        writer.tell(_parte(measured=5596 + 9000, search=_search(*phases)))
        note = writer.step()
    assert note["candidates_per_hour"] == 0
    writer.tell(_parte(measured=5596 + 9000 + 360, search=_search(*phases)))
    assert writer.step()["candidates_per_hour"] == 360 * 60 // 180


def test_las_muestras_sobreviven_a_un_reinicio_y_duran_48_horas(tmp_path: Path) -> None:
    writer = Writer(tmp_path)
    writer.tell(_parte())
    writer.step()
    for _hour in range(3):
        writer.probe.used += 1
        writer.tell(_parte())
        writer.step(60)
    writer.restart()
    writer.tell(_parte())
    note = writer.step()
    assert [item["disk_used_bytes"] for item in note["hourly"]] == [1000, 1001, 1002, 1003]
    # 48 horas después de la primera, ya no está.
    writer.restart()
    writer.clock.now = NOW + MINUTE + 48 * HOUR - MINUTE
    writer.tell(_parte())
    note = writer.step()
    assert [item["disk_used_bytes"] for item in note["hourly"]] == [1001, 1002, 1003, 1003]
    # Unas muestras que no valen se dejan.
    (tmp_path / nt.SAMPLES_FILE).write_text('{"hourly": [{"at_utc": 1}]}', "utf-8")
    writer.restart()
    writer.tell(_parte())
    assert len(writer.step()["hourly"]) == 1


def test_los_errores_de_la_ultima_hora_del_ciclo_y_de_las_notas(tmp_path: Path) -> None:
    writer = Writer(tmp_path)
    errors = {"api_unavailable": [NOW - HOUR + MINUTE, NOW - 30 * MINUTE], "internal": [NOW - HOUR]}
    writer.tell(_parte(errors=errors))
    writer.bucket.failures = 1
    assert not writer.writer.step()
    writer.probe.oom_kills = 0
    note = writer.step(0)
    # A las NOW: el de hace una hora justa ya no cuenta; el fallo de R2 de la nota anterior, sí.
    assert note["errors"] == [
        {"code": "api_unavailable", "count": 2, "last_at_utc": nt.utc_text(NOW - 30 * MINUTE)},
        {"code": "storage_unavailable", "count": 1, "last_at_utc": nt.utc_text(NOW)},
    ]
    writer.probe.oom_kills = 2
    note = writer.step()
    assert {"code": "out_of_memory", "count": 2, "last_at_utc": nt.utc_text(NOW + MINUTE)} in (
        note["errors"]
    )
    # Una hora después, ninguno.
    assert writer.step(61)["errors"] == []


def test_un_parte_que_no_vale_cuenta_como_internal_y_no_escribe(tmp_path: Path) -> None:
    writer = Writer(tmp_path)
    writer.tell(_parte(measured=-1))
    assert not writer.writer.step()
    agenda = [{"name": "primera", "reason": None, "search_id": SEARCH, "state": "running"}]
    writer.tell(_parte(agenda=agenda))
    assert not writer.writer.step()
    assert writer.bucket.objects == {}
    writer.tell(_parte())
    assert writer.step()["errors"] == [
        {"code": "internal", "count": 2, "last_at_utc": nt.utc_text(NOW)}
    ]


def test_escribe_una_nota_al_empezar_cada_minuto_mientras_viva_su_padre(tmp_path: Path) -> None:
    writer = Writer(tmp_path)
    writer.tell(_parte())
    clock = writer.clock
    clock.now = NOW + 20_000
    sleeps: list[float] = []

    def sleep(seconds: float) -> None:
        sleeps.append(seconds)
        clock.now += int(seconds * 1000)

    alive = iter([True, True, True, False])
    nt.run_writer(writer.writer, clock=clock.now_ms, sleep=sleep, alive=lambda: next(alive))
    assert sleeps == [40.0, 60.0, 60.0]
    assert len(writer.bucket.objects) == 3


@pytest.mark.parametrize("variable", [None, "relativa"])
def test_sin_las_credenciales_de_systemd_no_arranca(
    tmp_path: Path,
    variable: str | None,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    if variable is None:
        monkeypatch.delenv("CREDENTIALS_DIRECTORY", raising=False)
    else:
        monkeypatch.setenv("CREDENTIALS_DIRECTORY", variable)
    monkeypatch.setattr(cf, "load_config", lambda _path: object())
    assert nt.main(["--config", str(tmp_path / "motor.json")]) == 1
    assert "CREDENTIALS_DIRECTORY" in capsys.readouterr().err


def test_la_confirmacion_va_despues_del_resumen_y_de_la_repeticion() -> None:
    """`confirmation` es la última fase de la nota (ADR-0033 §8; PR 4b de su §9), como en
    `RESEARCH_PHASES` de `packages/contracts`, y cada fase va una vez."""
    roles = ["market", "shuffled"]
    found = [nt.phase_rank(phase, None, roles) for phase in ("summary", "replay", "confirmation")]
    ranks = [rank for rank in found if rank is not None]
    assert len(ranks) == 3
    assert ranks == sorted(ranks)
    assert nt.phase_rank("confirmation", "market", roles) is None


def test_las_fases_son_las_del_json_schema_de_la_nota() -> None:
    schema = json.loads(
        (
            REPO_ROOT / "packages/contracts/generated/json-schema/research-engine-note.schema.json"
        ).read_text()
    )
    search = schema["$defs"]["ResearchEngineNote"]["properties"]["search"]["anyOf"][0]
    enum = search["properties"]["phases"]["items"]["properties"]["phase"]["enum"]
    assert tuple(enum) == nt.PHASES
