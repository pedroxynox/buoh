"""El ciclo del motor (PR 4d3b de ADR-0023 §14; ADR-0023 §1, §4, §8 y §10): la agenda recorrida en
vueltas, sin volver a correr una búsqueda ya resumida, tampoco en un VPS reconstruido; una búsqueda
con un dataset fuera de su conjunto, que no corre; un registro rechazado, que pasa a la entrada
siguiente; el estado de cada hora y el informe de cada lunes. La API, `buoh-captura` y
`buoh-investigacion` son falsos y en memoria, y el reloj es el de cada prueba."""

import copy
import dataclasses
import hashlib
import json
from collections.abc import Callable
from pathlib import Path
from typing import Any, Final

import pytest

from buoh_research import candle_measurement as cm
from buoh_research import cycle as cy
from buoh_research import freeze as fz
from buoh_research import grammar as gr
from buoh_research import journal as jn
from buoh_research import note as nt
from buoh_research import report as rp
from buoh_research import search as se
from buoh_research import service as sv
from buoh_research import status as stt
from buoh_research.agenda import AGENDA_PATH, Agenda, load_agenda, parse_agenda
from buoh_research.api_client import ApiRejectedError
from buoh_research.contracts import canonical_json, load_validator
from buoh_research.datasets import DatasetExclusion, DatasetRef, ObjectCache, VerifiedDataset
from buoh_research.series import SeriesError, SeriesExclusionError
from buoh_research.storage import (
    ListedObject,
    ObjectReadError,
    StorageRejectedError,
    StorageUnavailableError,
)
from buoh_research.view import instant_ms
from scripts import datos_sinteticos as ds
from tests import test_replay as tr

RESPONSIBLE: Final = "01934f3a-7b2c-7d4e-8f60-0a1b2c3d4e5f"
ENVIRONMENT: Final = {
    "cpu_model": "sintetica",
    "engine_version": gr.ENGINE_VERSION,
    "packages": [{"name": "numba", "version": "0.68.1"}],
    "python_version": "3.14.10",
}
DAY: Final = ds.DAY
HOUR: Final = ds.HOUR
# El martes 2026-01-13 a las 06:00 UTC: los datos llegan hasta las 05:00.
NOW: Final = ds.START + 8 * DAY + 6 * HOUR
DATASET: Final = {
    "dataset_id": "sha256:" + "a" * 64,
    "sequence": "R_100",
    "log_number": 1,
    "first_segment": 0,
    "last_segment": 3,
    "manifest_key": "datasets/sha256/" + "b" * 64,
    "manifest_document_sha256": "b" * 64,
    "manifest_object_bytes_sha256": "b" * 64,
}


def _coverage(to_ms: int = ds.START + 8 * DAY + 5 * HOUR) -> dict[str, Any]:
    # La versión 2 de los datos: los registros enteros, publicados después del período.
    records: list[dict[str, Any]] = [
        {
            "data": "records",
            "intervals": [
                {
                    "dataset_count": 2,
                    "first_log": 1,
                    "from_utc": None,
                    "last_log": 1,
                    "to_utc": None,
                }
            ],
            "last_in_interval": True,
            "last_published_at_utc": ds.iso(ds.START + 1000 * DAY),
            "sequence": name,
        }
        for name in ("lotes_cotizaciones", "lotes_horarios")
    ]
    ticks = {
        "data": "ticks",
        "intervals": [
            {
                "dataset_count": 3,
                "first_log": 1,
                "from_utc": ds.iso(ds.START),
                "last_log": 3,
                "to_utc": ds.iso(to_ms),
            }
        ],
        "last_in_interval": True,
        "last_published_at_utc": ds.iso(to_ms),
        "sequence": "R_100",
    }
    return {"sequences": [ticks, *records]}


def _entry(name: str, *, seed_random: int = 40) -> dict[str, Any]:
    spec = ds.spec(days=8, train_days=5, random=seed_random, generations=2)
    return {
        "days": {"train": 4, "validation": 3, "warmup": 1},
        "grammar": spec["grammar"],
        "latency_ms": 1000,
        "market": spec["market"],
        "methods": spec["methods"],
        "name": name,
        "series": spec["series"],
    }


def _agenda(*names: str) -> Agenda:
    return parse_agenda(
        {
            "entries": [_entry(name, seed_random=40 + index) for index, name in enumerate(names)],
            "format": "buoh-research-agenda",
            "format_version": 1,
        }
    )


class Clock:
    """Un reloj que avanza `step_ms` en cada lectura y lo que duerme el ciclo."""

    def __init__(self, now: int, step_ms: int = 60_000) -> None:
        self.now = now
        self.step_ms = step_ms
        self.sleeps: list[float] = []

    def now_ms(self) -> int:
        value = self.now
        self.now += self.step_ms
        return value

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.now += round(seconds * 1000)


class Bucket:
    """`buoh-investigacion` en memoria, con la hora de escritura de cada objeto."""

    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.modified: dict[str, int] = {}
        # Los listados que fallan antes de responder, y con qué.
        self.list_failures = 0
        self.list_error: Exception = StorageUnavailableError("ListObjectsV2")

    def put_if_absent(self, key: str, data: bytes) -> bool:
        if key in self.objects:
            return False
        self.objects[key] = data
        self.modified[key] = len(self.modified)
        return True

    def copy_if_absent(self, source_key: str, key: str) -> bool:
        return self.put_if_absent(key, self.objects[source_key])

    def get(self, key: str, max_bytes: int) -> bytes:
        if key not in self.objects:
            raise ObjectReadError("not_found")
        if len(self.objects[key]) > max_bytes:
            raise ObjectReadError("too_large")
        return self.objects[key]

    def list_prefix(self, prefix: str, *, delimiter: bool = False) -> tuple[ListedObject, ...]:
        if self.list_failures:
            self.list_failures -= 1
            raise self.list_error
        return tuple(
            ListedObject(key, len(data), self.modified[key])
            for key, data in sorted(self.objects.items())
            if key.startswith(prefix) and not (delimiter and "/" in key[len(prefix) :])
        )

    def documents(self, prefix: str, schema: str) -> list[dict[str, Any]]:
        """Los documentos de `prefix` que cumplen `schema`, en el orden en que se escribieron."""
        validator = load_validator(schema)
        found = []
        for key in sorted(self.objects, key=lambda item: self.modified[item]):
            if not key.startswith(prefix):
                continue
            try:
                document = json.loads(self.objects[key])
            except ValueError:
                continue
            if isinstance(document, dict) and validator.is_valid(document):
                assert hashlib.sha256(self.objects[key]).hexdigest() == key.removeprefix(prefix)
                found.append(document)
        return found


class Api:
    """La API del motor: los períodos de los datasets, el registro y el resumen."""

    def __init__(self, coverage: dict[str, Any]) -> None:
        self.coverage = coverage
        self.registered: list[str] = []
        self.specs: dict[str, Any] = {}
        self.searched: list[str] = []
        self.summaries: dict[str, dict[str, Any]] = {}
        # Las entradas cuyo registro rechaza, por su presupuesto al azar.
        self.rejected_budgets: set[int] = set()
        self.backtests: list[dict[str, Any]] = []

    def datasets(self) -> dict[str, Any]:
        return self.coverage

    def register_search(self, spec: Any) -> tuple[dict[str, Any], bool]:
        if spec["methods"]["random"]["candidates"] in self.rejected_budgets:
            raise ApiRejectedError(422, "search_rejected", reason="datasets_not_covered")
        search_id = "sha256:" + hashlib.sha256(canonical_json(spec)).hexdigest()
        self.registered.append(search_id)
        self.specs[search_id] = copy.deepcopy(spec)
        new = search_id not in self.registered[:-1]
        dataset_set = {"series": [{"sequence": "R_100", "dataset_ids": [DATASET["dataset_id"]]}]}
        return {"dataset_set": dataset_set, "datasets": [DATASET], "search_id": search_id}, new

    def search(self, search_id: str) -> dict[str, Any]:
        self.searched.append(search_id)
        if search_id not in self.specs:
            raise ApiRejectedError(404, "not_found")
        return {"datasets": [DATASET], "search_id": search_id, "spec": self.specs[search_id]}

    def register_summary(self, search_id: str, summary: Any) -> tuple[dict[str, Any], bool]:
        existing = self.summaries.get(search_id)
        if existing is not None and existing != summary:
            raise ApiRejectedError(422, "summary_rejected", reason="already_summarized")
        self.summaries[search_id] = dict(summary)
        summary_id = "sha256:" + hashlib.sha256(canonical_json(summary)).hexdigest()
        return {"search_id": search_id, "summary_id": summary_id}, existing is None

    def register_backtest(self, body: Any) -> tuple[dict[str, Any], bool]:
        new = body not in self.backtests
        if new:
            self.backtests.append(dict(body))
        return dict(body), new

    def dataset_selection(self, query: Any) -> dict[str, Any]:
        raise ApiRejectedError(422, "search_rejected", reason="datasets_not_covered")

    def search_summary(self, search_id: str) -> dict[str, Any]:
        if search_id not in self.summaries:
            raise ApiRejectedError(404, "not_found")
        return self.summaries[search_id]

    def register_confirmation(self, spec: Any) -> tuple[dict[str, Any], bool]:
        # Las búsquedas de estas pruebas son de R_100 en ticks: no se confirman.
        raise AssertionError("Una búsqueda en ticks no se confirma.")

    def register_confirmation_summary(
        self, confirmation_id: str, summary: Any
    ) -> tuple[dict[str, Any], bool]:
        raise AssertionError("Una búsqueda en ticks no se confirma.")


class Probe:
    def __init__(self) -> None:
        self.oom_kills = 0

    def disk(self) -> tuple[int, int]:
        return 1000, 5000

    def memory(self) -> tuple[int, int, int]:
        return 300, 6 * 1024**3, self.oom_kills


@pytest.fixture(scope="module")
def market() -> se.SeriesData:
    return ds.series("R_100", 8, seed=1, pattern=True)


class Harness:
    def __init__(self, tmp_path: Path, market: se.SeriesData) -> None:
        self.tmp_path = tmp_path
        self.bucket = Bucket()
        self.api = Api(_coverage())
        self.clock = Clock(NOW)
        self.probe = Probe()
        self.market = market
        self.loads = 0
        # Lo que da `view_loader` en lugar de las series, como un encargo que falló.
        self.load_failure: Exception | None = None
        self.fetch: Callable[[tuple[DatasetRef, ...]], Any] = _verified
        # Lo que hace `view_loader` mientras lee los datos, como escribir una nota.
        self.during_load: Callable[[], None] | None = None

    def engine(
        self,
        agenda: Agenda,
        state: str = "estado",
        *,
        commit: str | None = None,
        current_version: Callable[[], str | None] | None = None,
        jobs_dir: Path | None = None,
        sleep: Callable[[float], None] | None = None,
        notes: bool = False,
    ) -> cy.Engine:
        def view_loader(
            spec: Any,
            registration: Any,
            verified: tuple[VerifiedDataset, ...],
            on_wait: Callable[[], None],
        ) -> dict[str, se.SeriesData]:
            assert [item.ref.dataset_id for item in verified] == [DATASET["dataset_id"]]
            assert registration["search_id"] == "sha256:" + (
                hashlib.sha256(canonical_json(spec)).hexdigest()
            )
            self.loads += 1
            if self.during_load is not None:
                self.during_load()
            if self.load_failure is not None:
                on_wait()
                raise self.load_failure
            return {"market": self.market}

        return cy.Engine(
            agenda,
            cy.CycleContext(
                api=self.api,
                capture=self.bucket,
                objects=ObjectCache(self.tmp_path / "cache"),
                bucket=self.bucket,
                clock=self.clock,
                sleep=sleep or self.clock.sleep,
                state_dir=self.tmp_path / state,
                probe=self.probe,
                environment=ENVIRONMENT,
                responsible=RESPONSIBLE,
                view_loader=view_loader,
                commit=commit,
                current_version=current_version,
                jobs_dir=jobs_dir,
                notes_dir=self.tmp_path / state / nt.NOTES_DIR if notes else None,
            ),
        )

    def writer(self, state: str = "estado") -> nt.NoteWriter:
        """El proceso de las notas, en este proceso, con el mismo reloj, disco y memoria."""
        return nt.NoteWriter(
            self.tmp_path / state / nt.NOTES_DIR, self.bucket, self.probe, self.clock.now_ms
        )

    def notes(self) -> list[dict[str, Any]]:
        found = [
            json.loads(data)
            for key, data in self.bucket.objects.items()
            if key.startswith(nt.NOTE_PREFIX)
        ]
        return sorted(found, key=lambda note: note["written_at_utc"])

    def statuses(self) -> list[dict[str, Any]]:
        return self.bucket.documents("estado/estados/", "research-engine-status")


def _verified(refs: tuple[DatasetRef, ...]) -> Any:
    return tuple(VerifiedDataset(ref, ()) for ref in refs), ()


def _excluded(refs: tuple[DatasetRef, ...]) -> Any:
    return (), tuple(DatasetExclusion(ref.dataset_id, "object_hash_mismatch") for ref in refs)


@pytest.fixture
def harness(tmp_path: Path, market: se.SeriesData, monkeypatch: pytest.MonkeyPatch) -> Harness:
    created = Harness(tmp_path, market)

    def fetch(_source: Any, _cache: Any, refs: Any) -> Any:
        return created.fetch(tuple(refs))

    monkeypatch.setattr(cy, "fetch_datasets", fetch)
    return created


def _later(engine: cy.Engine, clock: Clock) -> None:
    """Dos horas después: el estado vuelve a tocar."""
    clock.now += 2 * HOUR
    engine.tick(clock.now_ms())


def _check_status(status: dict[str, Any]) -> None:
    assert stt.status_rule_errors(status) == []


def test_una_vuelta_corre_cada_entrada_y_la_vuelta_siguiente_no_repite_lo_resumido(
    harness: Harness,
) -> None:
    # Diez minutos por lectura del reloj: la búsqueda dura varias horas y escribe su estado.
    harness.clock.step_ms = 10 * 60_000
    engine = harness.engine(_agenda("primera"))
    engine.run(rounds=2)
    # Una búsqueda: la segunda vuelta compone la misma especificación y ve que ya está resumida.
    assert len(harness.api.registered) == 1
    search_id = harness.api.registered[0]
    summary = harness.api.summaries[search_id]
    entry = engine.journal.searches[search_id]
    assert entry.status == "completed"
    assert entry.summary_sha256 == hashlib.sha256(canonical_json(summary)).hexdigest()
    assert entry.candidates_evaluated == sum(
        sum(item["evaluated"].values()) for item in summary["series"]
    )
    assert entry.finalists == len(summary["finalists"]) > 0
    assert entry.controls == (("shuffled", "not_computed"),)
    assert summary["started_at_utc"] >= ds.iso(NOW)
    # Los estados: uno al empezar, sin búsqueda, y después cada hora, con la búsqueda en curso.
    statuses = harness.statuses()
    assert statuses
    assert statuses[0]["search"] is None
    for status in statuses:
        _check_status(status)
        assert status["disk"] == {"total_bytes": 5000, "used_bytes": 1000}
        assert status["excluded_datasets"] == []
    running = [status["search"] for status in statuses if status["search"] is not None]
    assert running
    assert {item["search_id"] for item in running} == {search_id}
    assert {item["stage"] for item in running} <= {
        "study",
        "random",
        "evolutionary",
        "optuna",
        "validation",
        "summary",
    }
    assert any(status["candidates_per_hour"] > 0 for status in statuses)
    # Los patrones del estudio quedan en el registro, de su semana.
    (study,) = engine.journal.studies.values()
    assert study.symbol == "R_100"
    assert study.week_ms == rp.week_start(NOW)
    assert {pattern.pattern for pattern in study.patterns} >= {"autocorrelation", "hour_of_day"}


def test_un_vps_reconstruido_toma_el_registro_de_estado_y_no_repite_lo_resumido(
    harness: Harness,
) -> None:
    harness.engine(_agenda("primera")).run(rounds=1)
    assert len(harness.api.registered) == 1
    rebuilt = harness.engine(_agenda("primera"), state="otro-estado")
    assert rebuilt.journal.done(harness.api.registered[0])
    rebuilt.run(rounds=1)
    assert len(harness.api.registered) == 1


def test_una_busqueda_con_un_dataset_fuera_de_su_conjunto_no_corre_y_vuelve_en_la_vuelta_siguiente(
    harness: Harness,
) -> None:
    harness.fetch = _excluded
    engine = harness.engine(_agenda("primera"))
    engine.run(rounds=1)
    # Registrada, pero sin datos ni resumen, y fuera del registro del ciclo.
    assert len(harness.api.registered) == 1
    assert harness.api.summaries == {}
    assert harness.loads == 0
    assert engine.journal.searches == {}
    _later(engine, harness.clock)
    last = harness.statuses()[-1]
    _check_status(last)
    assert last["excluded_datasets"] == [
        {"code": "object_hash_mismatch", "dataset_id": DATASET["dataset_id"]}
    ]
    assert [item["code"] for item in last["errors"]] == ["dataset_excluded"]
    # Con los mismos datos, la vuelta siguiente vuelve a comprobarlos y, ya bien, la corre.
    harness.fetch = _verified
    engine.run(rounds=1)
    assert harness.api.registered == [harness.api.registered[0]] * 2
    assert len(harness.api.summaries) == 1
    _later(engine, harness.clock)
    assert harness.statuses()[-1]["excluded_datasets"] == []


def test_un_dataset_de_los_lotes_que_no_se_lee_queda_fuera_como_uno_que_no_pasa_su_hash(
    harness: Harness,
) -> None:
    harness.load_failure = SeriesExclusionError(
        (DatasetExclusion(str(DATASET["dataset_id"]), "record_invalid"),)
    )
    engine = harness.engine(_agenda("primera"))
    engine.run(rounds=1)
    assert len(harness.api.registered) == 1
    assert harness.api.summaries == {}
    assert engine.journal.searches == {}
    _later(engine, harness.clock)
    last = harness.statuses()[-1]
    _check_status(last)
    assert last["excluded_datasets"] == [
        {"code": "record_invalid", "dataset_id": DATASET["dataset_id"]}
    ]
    assert [item["code"] for item in last["errors"]] == ["dataset_excluded"]
    harness.load_failure = None
    engine.run(rounds=1)
    assert len(harness.api.summaries) == 1
    _later(engine, harness.clock)
    assert harness.statuses()[-1]["excluded_datasets"] == []


@pytest.mark.parametrize(
    ("code", "counted"),
    [
        ("out_of_memory", "out_of_memory"),
        ("timeout", "internal"),
        ("series_not_contiguous", "internal"),
    ],
)
def test_una_serie_que_no_se_arma_no_corre_y_el_ciclo_sigue(
    harness: Harness, code: str, counted: str
) -> None:
    harness.load_failure = SeriesError(code)
    agenda = _agenda("primera", "segunda")
    engine = harness.engine(agenda)
    engine.run(rounds=1)
    # Ninguna corre, el ciclo no sale y las dos vuelven en la vuelta siguiente.
    assert len(harness.api.registered) == 2
    assert harness.loads == 2
    assert harness.api.summaries == {}
    assert engine.journal.searches == {}
    _later(engine, harness.clock)
    last = harness.statuses()[-1]
    _check_status(last)
    assert last["excluded_datasets"] == []
    assert last["errors"] == [
        {"code": counted, "count": 2, "last_at_utc": last["errors"][0]["last_at_utc"]}
    ]
    harness.load_failure = None
    engine.run(rounds=1)
    assert len(harness.api.summaries) == 2


def test_un_registro_rechazado_pasa_a_la_entrada_siguiente_y_cuenta_su_codigo(
    harness: Harness,
) -> None:
    agenda = _agenda("rechazada", "segunda")
    harness.api.rejected_budgets = {40}
    engine = harness.engine(agenda)
    engine.run(rounds=1)
    assert len(harness.api.summaries) == 1
    (summary,) = harness.api.summaries.values()
    assert engine.journal.done(summary["search_id"])
    _later(engine, harness.clock)
    codes = {item["code"] for status in harness.statuses() for item in status["errors"]}
    assert "api_rejected" in codes


def test_cada_lunes_escribe_el_informe_de_la_semana_que_termina(harness: Harness) -> None:
    engine = harness.engine(_agenda("primera"))
    engine.run(rounds=1)
    (search_id,) = harness.api.summaries
    summary = harness.api.summaries[search_id]
    monday = rp.week_start(NOW) + rp.WEEK_MS
    engine.tick(monday - 1)
    assert harness.bucket.documents("permanente/informes/", "research-weekly-report") == []
    # Dos semanas después: los informes de las dos, el segundo sin búsquedas.
    engine.tick(monday + rp.WEEK_MS + 5)
    first, second = harness.bucket.documents("permanente/informes/", "research-weekly-report")
    for report in (first, second):
        assert rp.report_rule_errors(report) == []
    assert first["week"] == {"from_utc": ds.iso(monday - rp.WEEK_MS), "to_utc": ds.iso(monday)}
    (item,) = first["searches"]
    assert item == {
        "candidates_evaluated": engine.journal.searches[search_id].candidates_evaluated,
        "controls": [{"result": "not_computed", "role": "shuffled"}],
        "data": "ticks",
        "engine_version": gr.ENGINE_VERSION,
        "finalists": len(summary["finalists"]),
        "market_filters": None,
        "search_id": search_id,
        "status": "completed",
        "summary_sha256": hashlib.sha256(canonical_json(summary)).hexdigest(),
        "symbol": "R_100",
    }
    assert first["candidates_evaluated"] == item["candidates_evaluated"]
    assert first["controls"] == {
        "approved": 0,
        "considered": 0,
        "engine_version": gr.ENGINE_VERSION,
        "failing": False,
        "stopped_since_utc": None,
    }
    assert first["patterns"]
    assert {pattern["symbol"] for pattern in first["patterns"]} == {"R_100"}
    assert first["proposals"] == first["not_live_findings"] == first["not_found"] == []
    assert second["searches"] == second["patterns"] == []
    assert engine.journal.reported_until_ms == monday + rp.WEEK_MS
    # No los vuelve a escribir.
    engine.tick(monday + rp.WEEK_MS + 10)
    assert len(harness.bucket.documents("permanente/informes/", "research-weekly-report")) == 2


def test_un_fallo_del_motor_deja_el_estado_escrito_y_sale(harness: Harness) -> None:
    engine = harness.engine(_agenda("primera"))

    def broken(*_args: Any) -> Any:
        raise RuntimeError("fallo del motor")

    engine = cy.Engine(engine.agenda, dataclasses.replace(engine.context, view_loader=broken))
    with pytest.raises(RuntimeError):
        engine.run()
    last = harness.statuses()[-1]
    _check_status(last)
    assert [item["code"] for item in last["errors"]] == ["internal"]


def test_sin_datos_suficientes_espera_una_hora_y_escribe_el_estado_cada_hora(
    harness: Harness,
) -> None:
    harness.api.coverage = _coverage(ds.START + 3 * DAY)
    engine = harness.engine(_agenda("primera"))
    engine.run(rounds=2)
    assert harness.api.registered == []
    assert sum(harness.clock.sleeps) == cy.POLL_MS / 1000
    statuses = harness.statuses()
    assert len(statuses) >= 2
    times = [instant_ms(status["written_at_utc"]) for status in statuses]
    assert times[-1] - times[0] >= HOUR


def test_un_proceso_muerto_por_memoria_cuenta_como_out_of_memory(harness: Harness) -> None:
    engine = harness.engine(_agenda("primera"))
    engine.tick(NOW)
    harness.probe.oom_kills = 2
    engine.tick(NOW + 2 * HOUR)
    last = harness.statuses()[-1]
    assert last["errors"] == [
        {"code": "out_of_memory", "count": 2, "last_at_utc": last["written_at_utc"]}
    ]


def test_un_informe_que_no_cumple_su_contrato_no_se_escribe(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = harness.engine(_agenda("primera"))
    original = rp.weekly_report

    def broken(*args: Any, **kwargs: Any) -> dict[str, Any]:
        report = original(*args, **kwargs)
        report["candidates_evaluated"] += 1
        return report

    monkeypatch.setattr(cy, "weekly_report", broken)
    week = engine.journal.reported_until_ms
    harness.clock.now = week + rp.WEEK_MS + HOUR
    engine.tick(harness.clock.now_ms())
    assert harness.bucket.documents("permanente/informes/", "research-weekly-report") == []
    assert engine.journal.reported_until_ms == week
    assert [item["code"] for item in harness.statuses()[-1]["errors"]] == ["internal"]


class CrashError(Exception):
    """El proceso se corta: el ciclo no lo atrapa."""


def _crash(engine: cy.Engine, at_batch: int) -> None:
    """Corta el proceso en el lote `at_batch`."""
    batches = [0]
    original = engine.batch

    def batch(now_ms: int, progress: Any, checkpoint_ms: Any) -> None:
        original(now_ms, progress, checkpoint_ms)
        batches[0] += 1
        if batches[0] == at_batch:
            raise CrashError

    engine.batch = batch  # type: ignore[method-assign]


@pytest.mark.parametrize("stopped_days", [1, 9], ids=["un-dia", "nueve-dias"])
def test_un_reinicio_con_datos_de_otro_dia_sigue_la_busqueda_cortada(
    harness: Harness, stopped_days: int
) -> None:
    harness.clock.step_ms = 10 * 60_000
    engine = harness.engine(_agenda("primera"))
    _crash(engine, 12)
    with pytest.raises(CrashError):
        engine.run(rounds=1)
    (first,) = harness.api.registered
    assert engine.journal.searches[first].status == "running"
    # Vuelve días después, con más datos: su entrada da otra especificación. Con 9 días parado, la
    # búsqueda pasó su tope y se resume con su punto de control del disco.
    harness.api.coverage = _coverage(ds.START + (8 + stopped_days) * DAY + 5 * HOUR)
    harness.clock.now += stopped_days * DAY
    restarted = harness.engine(_agenda("primera"))
    restarted.run(rounds=1)
    # Primero sigue la cortada, desde su punto de control, y después corre la nueva.
    assert harness.api.registered[:2] == [first, first]
    assert len(set(harness.api.registered)) == 2
    assert set(harness.api.summaries) == set(harness.api.registered)
    expected = "completed" if stopped_days == 1 else "interrupted"
    assert harness.api.summaries[first]["outcome"] == expected
    assert all(entry.done for entry in restarted.journal.searches.values())


def test_un_corte_antes_de_leer_los_datos_tambien_se_sigue(harness: Harness) -> None:
    engine = harness.engine(_agenda("primera"))

    def broken(*_args: Any) -> Any:
        raise CrashError

    engine = cy.Engine(engine.agenda, dataclasses.replace(engine.context, view_loader=broken))
    with pytest.raises(CrashError):
        engine.run(rounds=1)
    (first,) = harness.api.registered
    harness.api.coverage = _coverage(ds.START + 9 * DAY + 5 * HOUR)
    harness.clock.now += DAY
    harness.engine(_agenda("primera")).run(rounds=1)
    assert first in harness.api.summaries


def test_una_busqueda_cortada_con_un_dataset_fuera_se_intenta_una_vez_por_vuelta(
    harness: Harness,
) -> None:
    engine = harness.engine(_agenda("primera"))
    _crash(engine, 3)
    with pytest.raises(CrashError):
        engine.run(rounds=1)
    (first,) = harness.api.registered
    # Con los mismos datos y un dataset que ahora falla: la sigue una vez, no la vuelve a correr
    # desde la agenda en la misma vuelta, y queda en curso.
    harness.fetch = _excluded
    restarted = harness.engine(_agenda("primera"))
    restarted.run(rounds=1)
    assert harness.api.registered == [first, first]
    assert restarted.journal.searches[first].status == "running"
    # Una de otra versión del motor no se sigue: la cambia el actualizador, entre búsquedas.
    restarted.journal.update(first, engine_version="0.9.0")
    harness.api.searched.clear()
    restarted.run(rounds=1)
    assert harness.api.searched == []


def test_una_busqueda_en_curso_que_no_avanza_en_8_dias_sale_del_registro(
    harness: Harness,
) -> None:
    harness.fetch = _excluded
    engine = harness.engine(_agenda("primera"))
    search_id = "sha256:" + "7" * 64
    engine.journal.searches[search_id] = engine_entry = jn.SearchEntry(
        search_id, "1.0.0", "R_100", "ticks", NOW - DAY, NOW - DAY, "running"
    )
    # La API no la tiene: el ciclo no la puede seguir, y queda en el registro.
    engine.run(rounds=1)
    assert engine.journal.searches[search_id] == engine_entry
    engine.journal.prune(NOW + 7 * DAY)
    assert search_id in engine.journal.searches
    engine.journal.prune(NOW + 7 * DAY + 1)
    assert search_id not in engine.journal.searches


def _journals(bucket: Bucket) -> int:
    return sum(b'"format":"buoh-research-journal"' in data for data in bucket.objects.values())


def test_si_r2_falla_al_buscar_el_registro_lo_vuelve_a_intentar(harness: Harness) -> None:
    harness.engine(_agenda("primera")).run(rounds=1)
    harness.bucket.list_failures = 1
    journals = _journals(harness.bucket)
    rebuilt = harness.engine(_agenda("primera"), state="otro-estado")
    assert harness.clock.sleeps == [30.0]
    assert rebuilt.journal.done(harness.api.registered[0])
    # Mientras esperaba, escribió su estado, pero no un registro vacío.
    assert _journals(harness.bucket) == journals
    assert [item["code"] for item in harness.statuses()[-1]["errors"]] == ["storage_unavailable"]


def test_un_4xx_de_r2_al_buscar_el_registro_deja_el_estado_y_sale(harness: Harness) -> None:
    harness.bucket.list_failures = 1
    harness.bucket.list_error = StorageRejectedError("ListObjectsV2")
    with pytest.raises(StorageRejectedError):
        harness.engine(_agenda("primera"))
    (status,) = harness.statuses()
    assert [item["code"] for item in status["errors"]] == ["storage_rejected"]
    assert _journals(harness.bucket) == 0


C1: Final = "1" * 40
C2: Final = "2" * 40


def test_cada_busqueda_guarda_su_commit_y_solo_la_sigue_su_version(harness: Harness) -> None:
    # PR 5c de ADR-0023 §14: cada búsqueda corre entera con una sola versión (ADR-0023 §9).
    engine = harness.engine(_agenda("primera"), commit=C1)
    _crash(engine, 3)
    with pytest.raises(CrashError):
        engine.run(rounds=1)
    (first,) = harness.api.registered
    assert engine.journal.searches[first].engine_commit == C1
    # Otra versión con la misma versión del motor y los mismos datos compone la misma búsqueda: ni
    # la sigue ni la vuelve a correr desde la agenda.
    other = harness.engine(_agenda("primera"), commit=C2)
    other.run(rounds=1)
    assert harness.api.searched == []
    assert harness.api.registered == [first]
    assert other.journal.searches[first].status == "running"
    # La suya la sigue y la termina, con su commit.
    again = harness.engine(_agenda("primera"), commit=C1)
    again.run(rounds=1)
    assert first in harness.api.summaries
    assert again.journal.searches[first].engine_commit == C1


def test_con_otra_version_lista_sale_entre_busquedas(harness: Harness) -> None:
    engine = harness.engine(_agenda("primera"), commit=C1)
    _crash(engine, 3)
    with pytest.raises(CrashError):
        engine.run(rounds=1)
    (first,) = harness.api.registered
    # Con una versión nueva lista, primero termina la búsqueda en curso de la suya, y sale antes de
    # empezar otra, con el estado escrito.
    harness.api.coverage = _coverage(ds.START + 9 * DAY + 5 * HOUR)
    harness.clock.now += DAY
    restarted = harness.engine(_agenda("primera"), commit=C1, current_version=lambda: C2)
    assert restarted.version_changed() is False
    statuses = len(harness.statuses())
    restarted.run()
    assert harness.api.registered == [first, first]
    assert first in harness.api.summaries
    assert restarted.version_changed() is True
    assert len(harness.statuses()) > statuses
    # Con su versión como la más nueva, o sin versión instalada, no sale.
    assert not harness.engine(
        _agenda("primera"), commit=C1, current_version=lambda: C1
    ).version_changed()
    assert not harness.engine(_agenda("primera"), current_version=lambda: C2).version_changed()


def test_mientras_espera_datos_mira_cada_15_minutos_si_hay_otra_version(
    harness: Harness,
) -> None:
    harness.api.coverage = _coverage(ds.START + 3 * DAY)
    versions = iter([C1] * 3)
    engine = harness.engine(
        _agenda("primera"), commit=C1, current_version=lambda: next(versions, C2)
    )
    engine.run()
    assert harness.api.registered == []
    assert harness.clock.sleeps
    assert all(seconds <= cy.VERSION_SLICE_MS / 1000 for seconds in harness.clock.sleeps)
    assert sum(harness.clock.sleeps) < cy.POLL_MS / 1000


def test_con_otra_version_lista_no_empieza_busquedas_y_sale_al_tope_de_la_suya(
    harness: Harness,
) -> None:
    engine = harness.engine(_agenda("primera"), commit=C1)
    _crash(engine, 3)
    with pytest.raises(CrashError):
        engine.run(rounds=1)
    (first,) = harness.api.registered
    started = engine.journal.searches[first].started_ms
    # La búsqueda en curso no se puede seguir: su serie no se arma. Con C2 lista, C1 no empieza
    # otra con datos nuevos, y espera.
    harness.load_failure = SeriesError("internal")
    harness.api.coverage = _coverage(ds.START + 9 * DAY + 5 * HOUR)
    harness.clock.now += DAY
    stuck = harness.engine(_agenda("primera"), commit=C1, current_version=lambda: C2)
    stuck.run(rounds=2)
    assert set(harness.api.registered) == {first}
    assert stuck.journal.searches[first].status == "running"
    assert not stuck.version_changed()
    # Pasado su tope de 48 horas, ya no la retiene.
    harness.clock.now = started + se.MAX_SEARCH_MS + 1
    assert stuck.version_changed()
    stuck.run()
    assert set(harness.api.registered) == {first}


def test_los_filtros_y_las_congelaciones_van_al_informe_de_su_semana(harness: Harness) -> None:
    """Precisión del PR del informe semanal en ADR-0023 §14: el ciclo guarda los filtros y cada
    congelación con su hora, y cada lunes el informe 1.1.0 cuenta cada congelación en su semana;
    la búsqueda, resumida la semana anterior, sale en las dos con sus filtros."""
    engine = harness.engine(_agenda("primera"))
    engine.run(rounds=1)
    (search_id,) = harness.api.summaries
    finalists = engine.journal.searches[search_id].finalists
    assert finalists > 0
    monday = rp.week_start(NOW) + rp.WEEK_MS
    harness.clock.now = monday - 10 * 60_000
    engine.evaluated(search_id, (finalists, (finalists,) * 5), [])
    engine.frozen(
        search_id,
        {
            "candidate_number": 0,
            "demonstration": False,
            "strategy_version_id": "sha256:" + "8" * 64,
        },
    )
    harness.clock.now = monday + 60_000
    engine.frozen(
        search_id,
        {
            "candidate_number": 1,
            "demonstration": False,
            "strategy_version_id": "sha256:" + "9" * 64,
        },
    )
    engine.tick(monday + rp.WEEK_MS + 5)
    first, second = harness.bucket.documents("permanente/informes/", "research-weekly-report")
    for report in (first, second):
        assert load_validator("research-weekly-report").errors(report) == []
        assert rp.report_rule_errors(report) == []
        (item,) = report["searches"]
        assert item["search_id"] == search_id
        assert item["market_filters"]["measured"] == finalists
    assert [item["candidate_number"] for item in first["proposals"]] == [0]
    assert [item["candidate_number"] for item in second["proposals"]] == [1]
    assert second["proposals"][0]["frozen_at_utc"] == ds.iso(monday + 60_000)


def test_con_su_version_y_su_carpeta_de_encargos_repite_las_finalistas(harness: Harness) -> None:
    """El ciclo arma la repetición (PR 5d de ADR-0024 §12): comprueba otra vez los datasets antes
    del encargo, registra cada backtest y guarda en el registro si alguno no dio las decisiones de
    Python."""
    commit = "c" * 40
    backtest = tr.FakeBacktest(harness.tmp_path / "encargos", tr.Clock())
    fetched: list[int] = []

    def fetch(refs: tuple[DatasetRef, ...]) -> Any:
        fetched.append(len(refs))
        return _verified(refs)

    harness.fetch = fetch

    def sleep(seconds: float) -> None:
        harness.clock.sleep(seconds)
        backtest.sleep(seconds)

    engine = harness.engine(_agenda("a"), commit=commit, jobs_dir=backtest.folder, sleep=sleep)
    assert engine.run_round()
    (entry,) = engine.journal.searches.values()
    assert entry.status == "completed" and entry.finalists > 0
    # Ninguna pasa la muestra mínima con los días de validación de la prueba: solo su base.
    assert len(harness.api.backtests) == 2 * entry.finalists
    assert {body["search_id"] for body in harness.api.backtests} == {entry.search_id}
    assert set(engine.journal.parity_mismatches) == {gr.ENGINE_VERSION}
    assert fetched == [1, 1]
    assert all(job["version"] == commit for job in backtest.jobs)
    report = rp.weekly_report(engine.journal, rp.week_start(NOW), engine_version=gr.ENGINE_VERSION)
    assert [item["engine_version"] for item in report["parity_mismatches"]] == [gr.ENGINE_VERSION]


def test_con_su_resumen_registrado_una_busqueda_que_no_se_puede_repetir_se_da_por_hecha(
    harness: Harness,
) -> None:
    """Un dataset que queda fuera al repetir, después del resumen, no deja la búsqueda en curso:
    se da por hecha, con su resumen, y sus finalistas quedan sin repetición."""
    backtest = tr.FakeBacktest(harness.tmp_path / "encargos", tr.Clock())
    fetches: list[int] = []

    def fetch(refs: tuple[DatasetRef, ...]) -> Any:
        fetches.append(1)
        return _excluded(refs) if len(fetches) == 2 else _verified(refs)

    harness.fetch = fetch

    def sleep(seconds: float) -> None:
        harness.clock.sleep(seconds)
        backtest.sleep(seconds)

    engine = harness.engine(_agenda("a"), commit="c" * 40, jobs_dir=backtest.folder, sleep=sleep)
    assert engine.run_round()
    (entry,) = engine.journal.searches.values()
    assert entry.status == "completed" and entry.finalists > 0
    assert entry.summary_sha256 is not None
    assert len(harness.api.summaries) == 1 and harness.api.backtests == []
    assert backtest.jobs == [] and engine.journal.parity_mismatches == {}
    assert not (harness.tmp_path / "estado" / "puntos-de-control").exists() or not any(
        (harness.tmp_path / "estado" / "puntos-de-control").iterdir()
    )
    _later(engine, harness.clock)
    (status,) = harness.statuses()[-1:]
    assert any(item["code"] == "dataset_excluded" for item in status["errors"])


def test_una_diferencia_de_paridad_se_guarda_al_saberse(harness: Harness) -> None:
    """La versión queda con sus congelaciones detenidas aunque el registro de esa repetición, o la
    repetición entera, no termine."""
    backtest = tr.FakeBacktest(harness.tmp_path / "encargos", tr.Clock())
    calls: list[int] = []
    original = harness.api.register_backtest

    def register(body: Any) -> tuple[dict[str, Any], bool]:
        calls.append(1)
        if len(calls) == 1:
            raise ApiRejectedError(403, "forbidden")
        return original(body)

    harness.api.register_backtest = register  # type: ignore[method-assign]

    def sleep(seconds: float) -> None:
        harness.clock.sleep(seconds)
        backtest.sleep(seconds)

    engine = harness.engine(_agenda("a"), commit="c" * 40, jobs_dir=backtest.folder, sleep=sleep)
    assert not engine.run_round()
    assert harness.api.backtests == []
    assert set(engine.journal.parity_mismatches) == {gr.ENGINE_VERSION}
    saved = jn.parse_journal((harness.tmp_path / "estado" / "registro.json").read_bytes())
    assert set(saved.parity_mismatches) == {gr.ENGINE_VERSION}


def test_el_informe_escrito_mientras_repite_cuenta_la_busqueda_terminada_con_su_resumen(
    harness: Harness,
) -> None:
    """Con el resumen registrado, la búsqueda queda terminada en el registro antes de repetir: el
    informe de la semana que termina mientras espera un encargo la lleva con su resumen y sus
    finalistas, y un corte durante la repetición la sigue en la vuelta siguiente."""
    # La búsqueda termina el domingo, y `buoh-backtest` no deja nada hasta el lunes a la 01:00.
    monday = rp.week_start(NOW) + rp.WEEK_MS
    harness.clock.now = monday - HOUR
    backtest = tr.FakeBacktest(harness.tmp_path / "encargos", tr.Clock())
    backtest.enabled = False
    seen: list[jn.SearchEntry] = []

    def sleep(seconds: float) -> None:
        harness.clock.sleep(seconds)
        seen.extend(engine.journal.searches.values())
        backtest.enabled = harness.clock.now >= monday + HOUR
        backtest.sleep(seconds)

    engine = harness.engine(_agenda("a"), commit="c" * 40, jobs_dir=backtest.folder, sleep=sleep)
    assert engine.run_round()
    assert seen and all(item.replaying and item.status == "completed" for item in seen)
    # Mientras espera su encargo, la repetición avanza: no se abandona a los 8 días.
    assert seen[-1].last_ms > seen[0].last_ms
    (entry,) = engine.journal.searches.values()
    assert entry.finished_ms is not None and entry.finished_ms < monday
    assert not entry.replaying and entry.finalists > 0
    # Ninguna pasa la muestra mínima con los días de validación de la prueba: solo su base.
    assert len(harness.api.backtests) == 2 * entry.finalists
    (report,) = harness.bucket.documents("permanente/informes/", "research-weekly-report")
    assert report["week"]["from_utc"] == ds.iso(monday - rp.WEEK_MS)
    (search,) = report["searches"]
    assert search["status"] == "completed" and search["finalists"] == entry.finalists
    assert search["summary_sha256"] == entry.summary_sha256


def test_una_repeticion_cortada_se_sigue_y_la_que_no_avanza_en_8_dias_se_abandona(
    harness: Harness,
) -> None:
    """Un corte durante la repetición deja la búsqueda terminada y marcada: la vuelta siguiente
    sigue su repetición desde su resumen guardado. Si no avanza en 8 días, deja de seguirla, y la
    búsqueda sigue en el registro con su resumen."""
    backtest = tr.FakeBacktest(harness.tmp_path / "encargos", tr.Clock())
    original = harness.api.register_backtest
    rejected = [True]

    def register(body: Any) -> tuple[dict[str, Any], bool]:
        if rejected[0]:
            raise ApiRejectedError(403, "forbidden")
        return original(body)

    harness.api.register_backtest = register  # type: ignore[method-assign]

    def sleep(seconds: float) -> None:
        harness.clock.sleep(seconds)
        backtest.sleep(seconds)

    engine = harness.engine(_agenda("a"), commit="c" * 40, jobs_dir=backtest.folder, sleep=sleep)
    assert not engine.run_round()
    (entry,) = engine.journal.searches.values()
    assert entry.replaying and entry.status == "completed" and entry.summary_sha256 is not None
    saved = jn.parse_journal((harness.tmp_path / "estado" / "registro.json").read_bytes())
    assert saved.searches[entry.search_id] == entry
    # Lo que supo de su repetición antes del corte, como sus filtros y una congelación, va al
    # registro con su hora, y se conserva al seguirla y al terminarla (precisión del PR del
    # informe semanal en ADR-0023 §14).
    engine.evaluated(entry.search_id, (entry.finalists, (1, 1, 1, 1, 1)), [])
    version = "sha256:" + "8" * 64
    engine.frozen(
        entry.search_id,
        {"candidate_number": 0, "demonstration": False, "strategy_version_id": version},
    )
    evaluated = engine.journal.searches[entry.search_id]
    assert evaluated.filtered_ms is not None
    (proposal,) = evaluated.proposals
    assert proposal == jn.Proposal(0, version, False, proposal.frozen_ms)
    assert proposal.frozen_ms >= evaluated.filtered_ms
    saved = jn.parse_journal((harness.tmp_path / "estado" / "registro.json").read_bytes())
    assert saved.searches[entry.search_id] == evaluated
    # La vuelta siguiente la sigue, sin volver a buscar, y termina la repetición.
    loads = harness.loads
    rejected[0] = False
    assert engine.run_round()
    assert harness.loads == loads
    (done,) = engine.journal.searches.values()
    assert not done.replaying and done.summary_sha256 == entry.summary_sha256
    assert len(harness.api.backtests) == 2 * done.finalists
    assert done.evaluation() == evaluated.evaluation()

    # Otra que sigue rechazada: a los 8 días sin avanzar, sigue en el registro sin repetir.
    stuck = jn.Journal(rp.week_start(NOW), rp.week_start(NOW))
    stuck.searches[entry.search_id] = entry
    stuck.prune(entry.last_ms + jn.ABANDON_MS)
    assert stuck.searches[entry.search_id].replaying
    stuck.prune(entry.last_ms + jn.ABANDON_MS + 1)
    assert stuck.searches[entry.search_id] == dataclasses.replace(entry, replaying=False)


# -- La nota de cada minuto (PR 1b de ADR-0027 §9)


def _take(writer: nt.NoteWriter, notes: list[dict[str, Any]], bucket: Bucket) -> None:
    """Escribe una nota, que cumple su contrato y sus reglas, y la guarda en `notes`."""
    before = set(bucket.objects)
    assert writer.step()
    (key,) = set(bucket.objects) - before
    note = json.loads(bucket.objects[key])
    assert load_validator("research-engine-note").errors(note) == []
    assert nt.note_rule_errors(note) == []
    notes.append(note)


def _current(note: dict[str, Any]) -> tuple[str, str | None]:
    phase = note["search"]["phases"][-1]
    return phase["phase"], phase["role"]


def test_la_nota_sale_mientras_lee_los_datos_y_en_medio_de_un_lote(harness: Harness) -> None:
    engine = harness.engine(_agenda("primera"), notes=True)
    writer = harness.writer()
    notes: list[dict[str, Any]] = []
    harness.during_load = lambda: _take(writer, notes, harness.bucket)
    # Antes de medir cada candidata, la búsqueda avisa, y la nota de ese minuto lo dice.
    (pulse,) = se._PULSE

    def measured() -> None:
        pulse()
        _take(writer, notes, harness.bucket)

    se.set_pulse(measured)
    summarizing = engine.summarizing

    def summary() -> None:
        summarizing()
        _take(writer, notes, harness.bucket)

    engine.summarizing = summary  # type: ignore[method-assign]
    try:
        engine.run(rounds=1)
    finally:
        se.set_pulse(None)
    assert _current(notes[0]) == ("data", None)
    during = [_current(note) for note in notes[1:-1]]
    stages = ["random", "evolutionary", "optuna", "validation"]
    assert {phase for phase, _role in during} <= {"study", *stages}
    assert ("random", "market") in during
    assert ("validation", "shuffled") in during
    for note in notes[1:-1]:
        # Un tramo que no avisa cada minuto anuncia una hora.
        main = note["main"]
        assert instant_ms(main["next_by_utc"]) - instant_ms(main["last_at_utc"]) == nt.LONG_MS
    final = notes[-1]["search"]
    assert [(item["phase"], item["role"]) for item in final["phases"]] == [
        ("registration", None),
        ("data", None),
        ("study", None),
        *((stage, role) for role in ("market", "shuffled") for stage in stages),
        ("summary", None),
    ]
    assert final["started_at_utc"] <= final["phases"][1]["started_at_utc"]
    budget = 40 + 2 * 10 + 2 * 6
    assert [(item["role"], item["budget"]) for item in final["series"]] == [
        ("market", budget),
        ("shuffled", budget),
    ]
    assert all(0 < item["candidates_evaluated"] <= budget for item in final["series"])
    assert notes[-1]["agenda"] == [
        {"name": "primera", "reason": None, "search_id": final["search_id"], "state": "running"}
    ]
    # Terminada, la entrada está hecha y no hay búsqueda.
    _take(writer, notes, harness.bucket)
    assert notes[-1]["search"] is None
    assert notes[-1]["agenda"] == [
        {"name": "primera", "reason": None, "search_id": final["search_id"], "state": "done"}
    ]


def test_la_agenda_de_la_nota_dice_que_corre_que_sigue_y_por_que_espera_cada_entrada(
    harness: Harness,
) -> None:
    # La primera entrada la rechaza la API porque sus datos no están cubiertos.
    harness.api.rejected_budgets = {40}
    engine = harness.engine(_agenda("primera", "segunda", "tercera"), notes=True)
    writer = harness.writer()
    notes: list[dict[str, Any]] = []
    _take(writer, notes, harness.bucket)
    assert [(item["state"], item["reason"]) for item in notes[0]["agenda"]] == [
        ("next", None),
        ("waiting", "queued"),
        ("waiting", "queued"),
    ]
    harness.during_load = lambda: _take(writer, notes, harness.bucket)
    engine.run(rounds=1)
    _take(writer, notes, harness.bucket)
    second, third = notes[1]["agenda"], notes[2]["agenda"]
    assert [(item["state"], item["reason"]) for item in second] == [
        ("waiting", "datasets_not_covered"),
        ("running", None),
        ("next", None),
    ]
    assert all(item["search_id"] is not None for item in second)
    assert second[1]["search_id"] == notes[1]["search"]["search_id"]
    assert [(item["state"], item["reason"]) for item in third] == [
        ("waiting", "datasets_not_covered"),
        ("done", None),
        ("running", None),
    ]
    assert [(item["state"], item["reason"]) for item in notes[-1]["agenda"]] == [
        ("waiting", "datasets_not_covered"),
        ("done", None),
        ("done", None),
    ]
    # Sin datos que la cubran, una entrada espera datos, sin búsqueda.
    harness.api.coverage = _coverage(ds.START + 3 * DAY)
    engine.run(rounds=1)
    _take(writer, notes, harness.bucket)
    assert {(item["state"], item["reason"], item["search_id"]) for item in notes[-1]["agenda"]} == {
        ("waiting", "not_enough_data", None)
    }


def test_las_notas_no_entran_en_la_busqueda_del_registro(harness: Harness) -> None:
    harness.engine(_agenda("primera")).run(rounds=1)
    search_id = harness.api.registered[0]
    # Más notas, posteriores al registro, que los objetos que mira la búsqueda.
    for index in range(jn.SEARCH_MAX_OBJECTS + 1):
        harness.bucket.put_if_absent(f"{nt.NOTE_PREFIX}2026-01-13T06/{index:064x}", b"{}")
    rebuilt = harness.engine(_agenda("primera"), state="otro-estado")
    assert rebuilt.journal.done(search_id)


def test_el_presupuesto_de_cada_serie_es_el_de_su_especificacion() -> None:
    # ADR-0027 §4: el de las del oro en ticks son 40 000 por serie desde el PR de la búsqueda y la
    # agenda (ADR-0023 §14, precisión de ese PR): 28 000 al azar, 16 · 500 y 20 · 200.
    (entry,) = (
        item
        for item in load_agenda(AGENDA_PATH).entries
        if item.name == "oro-ticks-multiplicadores-hasta-2026-12-28"
    )
    spec = {
        "methods": entry.document["methods"],
        "series": [{"role": "market"}, {"role": "shuffled"}, {"role": "r_100"}],
    }
    assert cy.series_budgets(spec) == [("market", 40_000), ("shuffled", 40_000), ("r_100", 40_000)]
    methods = copy.deepcopy(entry.document["methods"])
    methods["optuna"]["structures"] = 0
    assert cy.series_budgets({"methods": methods, "series": [{"role": "market"}]}) == [
        ("market", 36_000)
    ]


@pytest.mark.parametrize("crash_in", ["load", "batch"])
def test_tras_morir_de_golpe_la_nota_sigue_valiendo_con_la_busqueda_y_su_entrada(
    harness: Harness, crash_in: str
) -> None:
    # Como un proceso que el kernel mata: el parte queda como estaba, sin el del final.
    harness.clock.step_ms = 10 * 60_000
    engine = harness.engine(_agenda("primera", "segunda"), notes=True)
    parte = harness.tmp_path / "estado" / nt.NOTES_DIR / nt.PARTE_FILE
    saved: list[bytes] = []

    def crash() -> None:
        saved.append(parte.read_bytes())
        raise CrashError

    if crash_in == "load":
        # Antes del primer punto de control: la búsqueda vuelve a empezar, con otra hora.
        harness.during_load = crash
    else:
        original = engine.batch

        def batch(now_ms: int, progress: Any, checkpoint_ms: Any) -> None:
            original(now_ms, progress, checkpoint_ms)
            if len(harness.api.registered) == 1 and progress.evaluated_by_role().get("shuffled"):
                crash()

        engine.batch = batch  # type: ignore[method-assign]
    with pytest.raises(CrashError):
        engine.run(rounds=1)
    before = json.loads(saved[-1])
    parte.write_bytes(saved[-1])
    harness.clock.now += HOUR
    restarted = harness.engine(_agenda("primera", "segunda"), notes=True)
    writer = harness.writer()
    notes: list[dict[str, Any]] = []
    harness.during_load = lambda: _take(writer, notes, harness.bucket)
    # Y una nota después de seguirla, antes de que la vuelta calcule cada entrada.
    datasets = harness.api.datasets

    def coverage() -> dict[str, Any]:
        if len(notes) == 1:
            _take(writer, notes, harness.bucket)
        return datasets()

    harness.api.datasets = coverage  # type: ignore[method-assign]
    restarted.run(rounds=1)
    note = notes[0]
    first = harness.api.registered[0]
    assert note["search"]["search_id"] == first
    # La segunda, con la búsqueda que componía en la vuelta anterior.
    assert [(item["name"], item["state"]) for item in note["agenda"]] == [
        ("primera", "running"),
        ("segunda", "next"),
    ]
    assert note["agenda"][0]["search_id"] == first
    assert [(item["state"], item["search_id"]) for item in notes[1]["agenda"]] == [
        ("done", first),
        ("next", note["agenda"][1]["search_id"]),
    ]
    phases = [(item["phase"], item["role"]) for item in note["search"]["phases"]]
    if crash_in == "load":
        assert phases == [("registration", None), ("data", None)]
        assert note["search"]["started_at_utc"] > before["search"]["started_at_utc"]
    else:
        # Sigue con su hora de inicio y sus fases, con sus horas.
        assert note["search"]["started_at_utc"] == before["search"]["started_at_utc"]
        assert note["search"]["phases"] == before["search"]["phases"]
        assert phases[-1] == ("random", "shuffled")


def test_con_las_rutas_de_la_evaluacion_los_filtros_ven_el_registro(harness: Harness) -> None:
    """Los últimos controles de la versión y sus diferencias de paridad salen del registro del
    motor (ADR-0025 §4; ADR-0024 §9; PR 6b de ADR-0025 §15)."""
    assert harness.engine(_agenda("primera"))._evaluation() is None
    wired = cy.Engine(
        _agenda("primera"),
        dataclasses.replace(harness.engine(_agenda("primera")).context, evaluation=object()),  # type: ignore[arg-type]
    )
    evaluation = wired._evaluation()
    assert evaluation is not None
    for index, result in enumerate(["approved", "not_approved", "approved", "not_computed"]):
        wired.journal.searches[f"sha256:{index:064x}"] = entry = jn.SearchEntry(
            search_id=f"sha256:{index:064x}",
            engine_version="1.0.0",
            symbol="R_100",
            data="ticks",
            started_ms=index,
            last_ms=index + 1,
            status="completed",
            finished_ms=index + 1,
            controls=(("shuffled", result),),  # type: ignore[arg-type]
        )
        wired.journal.record_controls(entry, index)
    assert evaluation.gate("1.0.0") == fz.Gate(considered=3, approved=2, mismatch=False)
    assert evaluation.gate("1.0.0", ["approved"]) == fz.Gate(4, 3, mismatch=False)
    wired.journal.parity_mismatches["1.0.0"] = 1
    assert evaluation.gate("1.0.0").mismatch
    wired.journal.failing_controls["0.9.0"] = 1
    assert evaluation.gate("0.9.0") == fz.Gate(0, 0, False, failing=True)


def test_al_registrar_los_controles_de_una_busqueda_la_version_queda_marcada_si_fallan(
    harness: Harness,
) -> None:
    """Con 3 aprobados en el registro, el control aprobado de la búsqueda que empieza a repetir
    sus finalistas hace fallar los controles: la versión queda marcada (ADR-0025 §4)."""
    engine = harness.engine(_agenda("primera"))
    for index in range(3):
        engine.journal.searches[f"sha256:{index:064x}"] = entry = jn.SearchEntry(
            f"sha256:{index:064x}",
            "1.0.0",
            "R_100",
            "ticks",
            index,
            index + 1,
            "completed",
            index + 1,
            controls=(("shuffled", "approved"),),
        )
        engine.journal.record_controls(entry, index)
    search_id = "sha256:" + "a" * 64
    spec = {"market": {"data": "ticks", "symbol": "R_100"}, "versions": {"engine": "1.0.0"}}
    engine._spec, engine._search_id = spec, search_id
    summary = {
        "finalists": [],
        "finished_at_utc": "2026-12-20T10:00:00.000Z",
        "outcome": "completed",
        "series": [
            {
                "control": None,
                "evaluated": {"evolutionary": 0, "optuna": 0, "random": 1},
                "role": "market",
            },
            {
                "control": "approved",
                "evaluated": {"evolutionary": 0, "optuna": 0, "random": 1},
                "role": "shuffled",
            },
        ],
        "started_at_utc": "2026-12-20T09:00:00.000Z",
    }
    assert engine.journal.failing_controls == {}
    engine.replaying(sv.SearchOutcome(summary, {"search_id": search_id}))
    assert list(engine.journal.failing_controls) == ["1.0.0"]


# ---------------------------------------------------------------------------------------------
# La medición de las velas (ADR-0033 §7; PR 1b de su §9)


def _candle_search(**changes: Any) -> jn.SearchEntry:
    values: dict[str, Any] = {
        "search_id": "sha256:" + "c" * 64,
        "engine_version": "1.1.0",
        "symbol": "frxXAUUSD",
        "data": "deriv_candles",
        "started_ms": NOW - 3 * DAY,
        "last_ms": NOW - 2 * DAY,
        "status": "completed",
        "finished_ms": NOW - 2 * DAY,
        "summary_sha256": "a" * 64,
        "finalists": 50,
    }
    values.update(changes)
    return jn.SearchEntry(**values)


class Measured:
    """`run_measurement` sin medir: guarda con qué búsquedas la llamó el ciclo, o falla."""

    def __init__(self, failure: Exception | None = None) -> None:
        self.calls: list[list[str]] = []
        self.failure = failure

    def __call__(self, entries: Any, context: cm.MeasurementContext) -> Any:
        self.calls.append([entry.search_id for entry in entries])
        assert context.api is not None and context.view_loader is not None
        context.pulse()
        if self.failure is not None:
            raise self.failure
        data = b"{}"
        key = cm.MEASUREMENTS + hashlib.sha256(data).hexdigest()
        context.bucket.put_if_absent(key, data)
        return {}, key


def _codes(harness: Harness, engine: cy.Engine) -> list[str]:
    engine._status(harness.clock.now_ms())
    return [item["code"] for item in harness.statuses()[-1]["errors"]]


def test_entre_busquedas_mide_una_vez_en_cuanto_hay_una_busqueda_del_oro_en_velas(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    measured = Measured()
    monkeypatch.setattr(cm, "run_measurement", measured)
    engine = harness.engine(_agenda("primera"))
    # Sin búsquedas del oro en velas de la 1.1.0 con su resumen, no mide, y puede medir después.
    engine.journal.searches["sha256:" + "d" * 64] = _candle_search(
        search_id="sha256:" + "d" * 64, data="ticks"
    )
    engine.journal.searches["sha256:" + "e" * 64] = _candle_search(
        search_id="sha256:" + "e" * 64, replaying=True
    )
    assert not engine.measure()
    assert measured.calls == []
    engine.journal.searches["sha256:" + "c" * 64] = _candle_search()
    assert engine.measure()
    assert measured.calls == [["sha256:" + "c" * 64]]
    # Una vez: ni este proceso ni otro la repiten con la medición escrita.
    assert not engine.measure()
    assert not harness.engine(_agenda("primera")).measure()
    assert measured.calls == [["sha256:" + "c" * 64]]


def test_la_vuelta_mide_despues_de_seguir_las_busquedas_en_curso(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    measured = Measured()
    monkeypatch.setattr(cm, "run_measurement", measured)
    engine = harness.engine(_agenda("primera"))
    engine.journal.searches["sha256:" + "c" * 64] = _candle_search()
    engine.run(rounds=1)
    assert measured.calls == [["sha256:" + "c" * 64]]
    # La búsqueda de la agenda corrió después de medir.
    assert len(harness.api.registered) == 1


@pytest.mark.parametrize(
    ("failure", "code"),
    [
        (cm.MeasurementError("dataset_excluded"), "dataset_excluded"),
        (SeriesError("out_of_memory"), "out_of_memory"),
        (StorageRejectedError("PutObject"), "storage_rejected"),
        (RuntimeError("fallo de la medición"), "internal"),
    ],
)
def test_una_medicion_que_falla_cuenta_su_codigo_no_detiene_el_ciclo_y_no_se_repite(
    harness: Harness, monkeypatch: pytest.MonkeyPatch, failure: Exception, code: str
) -> None:
    measured = Measured(failure)
    monkeypatch.setattr(cm, "run_measurement", measured)
    engine = harness.engine(_agenda("primera"))
    engine.journal.searches["sha256:" + "c" * 64] = _candle_search()
    assert not engine.measure()
    assert not engine.measure()
    assert len(measured.calls) == 1
    assert code in _codes(harness, engine)
    # El ciclo sigue: la vuelta corre la búsqueda de la agenda.
    engine.run(rounds=1)
    assert len(harness.api.registered) == 1


def test_sin_definiciones_de_finalistas_no_es_un_fallo_y_vuelve_a_intentarla(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Una búsqueda cuya repetición no subió ninguna definición no deja con qué medir: el ciclo no
    cuenta un fallo y la vuelve a intentar entre las búsquedas siguientes (ADR-0023 §14, precisión
    del PR de las cotizaciones con ceros finales)."""
    measured = Measured(cm.MeasurementNotReadyError())
    monkeypatch.setattr(cm, "run_measurement", measured)
    engine = harness.engine(_agenda("primera"))
    engine.journal.searches["sha256:" + "c" * 64] = _candle_search()
    assert not engine.measure()
    assert not engine.measure()
    assert len(measured.calls) == 2
    assert _codes(harness, engine) == []
    measured.failure = None
    assert engine.measure()
    assert len(measured.calls) == 3


def test_con_otra_version_lista_no_mide_y_la_medicion_queda_para_la_nueva(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    measured = Measured()
    monkeypatch.setattr(cm, "run_measurement", measured)
    newer: list[str | None] = ["b" * 40]
    engine = harness.engine(_agenda("primera"), commit="a" * 40, current_version=lambda: newer[0])
    engine.journal.searches["sha256:" + "c" * 64] = _candle_search()
    assert not engine.measure()
    assert measured.calls == []
    newer[0] = "a" * 40
    assert engine.measure()
    assert measured.calls == [["sha256:" + "c" * 64]]


def test_si_otra_version_queda_lista_mientras_mide_la_medicion_para_y_queda_para_la_nueva(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    """ADR-0023 §9: la medición no retiene la versión. La medición avisa de que sigue, también
    desde las entradas en entrenamiento (`search.set_pulse`), y con otra versión lista para sin
    contar un fallo; la nueva la vuelve a empezar."""
    newer: list[str | None] = ["a" * 40]
    pulses: list[int] = []

    def measuring(_entries: Any, context: cm.MeasurementContext) -> Any:
        context.pulse()
        se._pulse()
        pulses.append(1)
        newer[0] = "b" * 40
        for _ in range(3):
            context.pulse()
            se._pulse()
        pulses.append(2)
        raise AssertionError("La medición siguió con otra versión lista.")

    monkeypatch.setattr(cm, "run_measurement", measuring)
    engine = harness.engine(_agenda("primera"), commit="a" * 40, current_version=lambda: newer[0])
    engine.journal.searches["sha256:" + "c" * 64] = _candle_search()
    assert not engine.measure()
    assert pulses == [1]
    assert _codes(harness, engine) == []
    # Fuera de la medición, la búsqueda ya no avisa con la medición.
    se._pulse()
    # La versión nueva, con el mismo registro, la vuelve a empezar.
    measured = Measured()
    monkeypatch.setattr(cm, "run_measurement", measured)
    fresh = harness.engine(_agenda("primera"), commit="b" * 40, current_version=lambda: newer[0])
    fresh.journal.searches["sha256:" + "c" * 64] = _candle_search()
    assert fresh.measure()
    assert measured.calls == [["sha256:" + "c" * 64]]
