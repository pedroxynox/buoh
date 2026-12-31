"""El servicio con una búsqueda de principio a fin (PR 4d3a de ADR-0023 §14; ADR-0023 §1, §6, §7 y
§13): el registro antes de evaluar, los puntos de control, seguir desde uno con la misma lista, byte
a byte, también en un VPS reconstruido, el tope de 48 horas, las partes escritas al completarse y el
resumen con sus horas. La API y `buoh-investigacion` son falsos y en memoria, y el reloj es el de
cada prueba."""

import dataclasses
import gzip
import hashlib
import json
import shutil
from collections.abc import Callable, Iterator, Mapping, Sequence
from pathlib import Path
from typing import Any, Final

import pytest

from buoh_research import checkpoint as ck
from buoh_research import evidence as ef
from buoh_research import freeze as fz
from buoh_research import grammar as gr
from buoh_research import replay as rp
from buoh_research import search as se
from buoh_research import service as sv
from buoh_research.api_client import ApiRejectedError, ApiUnavailableError
from buoh_research.contracts import canonical_json, load_validator
from buoh_research.retry import Retrying
from buoh_research.storage import ListedObject, ObjectReadError
from buoh_research.view import instant_ms
from scripts import datos_sinteticos as ds
from tests import test_replay as tr

RESPONSIBLE: Final = "01934f3a-7b2c-7d4e-8f60-0a1b2c3d4e5f"
ENVIRONMENT: Final = {
    "cpu_model": "sintetica",
    "engine_version": gr.ENGINE_VERSION,
    "packages": [{"name": "numba", "version": "0.68.1"}, {"name": "optuna", "version": "5.1.0"}],
    "python_version": "3.14.10",
}
START_MS: Final = 1_796_000_000_000
MINUTE: Final = 60_000


class CrashError(Exception):
    """El proceso se corta: el servicio no lo atrapa."""


class Clock:
    """Un reloj que avanza `step_ms` en cada lectura y, con `crash_at`, se corta en esa lectura."""

    def __init__(self, start_ms: int, step_ms: int, crash_at: int | None = None) -> None:
        self.now = start_ms
        self.step_ms = step_ms
        self.crash_at = crash_at
        self.calls = 0
        self.seen: list[int] = []

    def now_ms(self) -> int:
        self.calls += 1
        if self.crash_at is not None and self.calls >= self.crash_at:
            raise CrashError
        value = self.now
        self.seen.append(value)
        self.now += self.step_ms
        return value


class Bucket:
    """`buoh-investigacion` en memoria, con la hora de escritura de cada objeto."""

    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.modified: dict[str, int] = {}
        # Las claves en las que el proceso se corta al escribir.
        self.crash_on: set[str] = set()

    def put_if_absent(self, key: str, data: bytes) -> bool:
        if key in self.crash_on:
            self.crash_on.discard(key)
            raise CrashError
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
        return tuple(
            ListedObject(key, len(data), self.modified[key])
            for key, data in sorted(self.objects.items())
            if key.startswith(prefix) and not (delimiter and "/" in key[len(prefix) :])
        )


class Api:
    """La API del motor: registra la búsqueda y su resumen, como sus rutas."""

    def __init__(self) -> None:
        self.searches: list[str] = []
        self.summaries: dict[str, dict[str, Any]] = {}
        self.search_failures: list[Exception] = []
        self.summary_failures: list[Exception] = []

    def register_search(self, spec: Any) -> tuple[dict[str, Any], bool]:
        if self.search_failures:
            raise self.search_failures.pop(0)
        search_id = "sha256:" + hashlib.sha256(canonical_json(spec)).hexdigest()
        self.searches.append(search_id)
        return {"search_id": search_id}, True

    def register_summary(self, search_id: str, summary: Any) -> tuple[dict[str, Any], bool]:
        if self.summary_failures:
            raise self.summary_failures.pop(0)
        existing = self.summaries.get(search_id)
        if existing is not None and existing != summary:
            raise ApiRejectedError(422, "summary_rejected", reason="already_summarized")
        self.summaries[search_id] = dict(summary)
        summary_id = "sha256:" + hashlib.sha256(canonical_json(summary)).hexdigest()
        return {"search_id": search_id, "summary_id": summary_id}, existing is None


@pytest.fixture(scope="module")
def market() -> se.SeriesData:
    return ds.series("R_100", 8, seed=1, pattern=True)


@pytest.fixture(scope="module")
def spec() -> dict[str, Any]:
    return ds.spec(days=8, train_days=5, random=40, generations=3)


@pytest.fixture(scope="module")
def reference(spec: dict[str, Any], market: se.SeriesData) -> se.SearchResult:
    return se.run_search(spec, {"market": market}, responsible=RESPONSIBLE)


@pytest.fixture
def small_chunks(monkeypatch: pytest.MonkeyPatch) -> None:
    # Trozos pequeños, para que una serie tenga varios y el último a medias.
    monkeypatch.setattr(ck, "CHUNK_ROWS", 16)


@pytest.fixture
def measured(monkeypatch: pytest.MonkeyPatch) -> Iterator[list[int]]:
    """Cuántas mediciones hace la búsqueda, sin contar la que compila el bucle."""
    counts = [0]
    original = se._measure

    def counting(task: Any) -> Any:
        counts[0] += 1
        return original(task)

    monkeypatch.setattr(se, "_measure", counting)
    yield counts


class Harness:
    def __init__(self, tmp_path: Path) -> None:
        self.state_dir = tmp_path / "estado"
        self.bucket = Bucket()
        self.api = Api()
        self.sleeps: list[float] = []
        self.codes: list[str] = []

    def context(self, clock: Clock, processes: int = 1) -> sv.ServiceContext:
        retrying = Retrying(sleep=self.sleeps.append, on_error=self.codes.append)
        return sv.ServiceContext(
            api=self.api,
            bucket=self.bucket,
            checkpoints=ck.CheckpointStore(self.state_dir, self.bucket, self.codes.append),
            clock=clock,
            retrying=retrying,
            environment=ENVIRONMENT,
            responsible=RESPONSIBLE,
            processes=processes,
        )

    def run(
        self,
        spec: dict[str, Any],
        market: se.SeriesData,
        clock: Clock,
        *,
        r_100: se.SeriesData | None = None,
        processes: int = 1,
    ) -> sv.SearchOutcome:
        return sv.run_registered_search(
            spec, _loader(market, r_100), self.context(clock, processes)
        )


def _loader(
    market: se.SeriesData, r_100: se.SeriesData | None = None
) -> Callable[[Any], dict[str, se.SeriesData]]:
    def load(registration: Any) -> dict[str, se.SeriesData]:
        assert registration["search_id"].startswith("sha256:")
        return {"market": market} if r_100 is None else {"market": market, "r_100": r_100}

    return load


def _no_loader(_registration: Any) -> dict[str, se.SeriesData]:
    raise AssertionError("No vuelve a buscar.")


def _rows(bucket: Bucket, summary: dict[str, Any], index: int) -> list[dict[str, Any]]:
    """Las filas de la lista de una serie, leídas de `buoh-investigacion` como la API."""
    item = summary["series"][index]
    location = item["list"]["location"]
    data = bucket.objects[f"{location}/{item['list']['manifest_sha256']}"]
    assert hashlib.sha256(data).hexdigest() == item["list"]["manifest_sha256"]
    manifest = json.loads(data)
    assert load_validator("research-candidate-list").is_valid(manifest)
    assert manifest["row_count"] == item["list"]["row_count"]
    rows: list[dict[str, Any]] = []
    for part in manifest["parts"]:
        stored = bucket.objects[f"{location}/{part['object_sha256']}"]
        rows.extend(json.loads(line) for line in gzip.decompress(stored).splitlines())
    return rows


def _batches(spec: dict[str, Any], role: str) -> int:
    """Las veces que la búsqueda avisa en una serie: cada lote de cada etapa, las finalistas y,
    en la del mercado, la PBO."""
    methods = spec["methods"]
    random = -(-methods["random"]["candidates"] // se.RANDOM_BATCH)
    optuna = methods["optuna"]["structures"] * -(
        -methods["optuna"]["trials_per_structure"] // methods["optuna"]["batch_size"]
    )
    total: int = random + methods["evolutionary"]["generations"] + optuna + 1
    return total + (1 if role == "market" else 0)


def _reference_lists(reference: se.SearchResult) -> list[str]:
    return [
        se.candidate_list(reference.search_id, series).manifest_sha256
        for series in reference.series
    ]


def _checkpoint_dir(harness: Harness, spec: dict[str, Any]) -> Path:
    digest = hashlib.sha256(canonical_json(spec)).hexdigest()
    return harness.state_dir / "puntos-de-control" / digest


def test_una_busqueda_completa_deja_sus_listas_y_su_resumen_con_sus_horas(
    tmp_path: Path,
    spec: dict[str, Any],
    market: se.SeriesData,
    reference: se.SearchResult,
    small_chunks: None,
) -> None:
    harness = Harness(tmp_path)
    clock = Clock(START_MS, 20 * MINUTE)
    outcome = harness.run(spec, market, clock)
    summary = dict(outcome.summary)
    # La hora de inicio es la del registro, y la de fin, la del último lote: el servicio mira el
    # reloj al empezar y después de cada lote, y no después.
    assert len(clock.seen) == 1 + _batches(spec, "market") + _batches(spec, "shuffled")
    assert summary["started_at_utc"] == sv.utc_text(clock.seen[0])
    assert summary["finished_at_utc"] == sv.utc_text(clock.seen[-1])
    assert summary["outcome"] == "completed"
    expected = se.summary_document(
        reference,
        [se.candidate_list(reference.search_id, series) for series in reference.series],
        location="temporal",
        started_at_utc=summary["started_at_utc"],
        finished_at_utc=summary["finished_at_utc"],
        environment=ENVIRONMENT,
    )
    assert summary == expected
    assert harness.api.summaries == {reference.search_id: expected}
    assert outcome.registration is not None
    # Las listas están en `temporal/`, donde las busca la API, y son las de la búsqueda sin
    # servicio.
    for index, series in enumerate(reference.series):
        assert [row["genome"] for row in _rows(harness.bucket, summary, index)] == [
            list(row.genome) for row in series.rows
        ]
    # Guardó puntos de control en `estado/`, y al terminar borró los del disco.
    assert any(key.startswith("estado/") for key in harness.bucket.objects)
    assert not _checkpoint_dir(harness, spec).exists()
    assert harness.codes == []


@pytest.mark.usefixtures("small_chunks")
@pytest.mark.parametrize("rebuilt", [False, True], ids=["mismo-vps", "vps-reconstruido"])
def test_sigue_desde_su_punto_de_control_y_la_lista_sale_igual_byte_a_byte(
    *,
    tmp_path: Path,
    spec: dict[str, Any],
    market: se.SeriesData,
    reference: se.SearchResult,
    measured: list[int],
    rebuilt: bool,
) -> None:
    harness = Harness(tmp_path)
    # Corta el proceso a mitad de la serie barajada, después de varios puntos de control.
    with pytest.raises(CrashError):
        harness.run(spec, market, Clock(START_MS, 20 * MINUTE, crash_at=16))
    first = measured[0]
    saved = json.loads((_checkpoint_dir(harness, spec) / "punto.json").read_bytes())
    assert [item["role"] for item in saved["series"]] == ["market", "shuffled"]
    assert saved["series"][0]["list_sha256"] is not None
    assert saved["series"][1]["row_count"] > 0
    assert saved["started_at_utc"] == sv.utc_text(START_MS)
    # La serie del mercado terminó: sus partes ya están en `temporal/`, y su manifiesto todavía no.
    market_list = se.candidate_list(reference.search_id, reference.series[0])
    assert saved["series"][0]["list_sha256"] == market_list.manifest_sha256
    for part in market_list.manifest["parts"]:
        assert f"temporal/{part['object_sha256']}" in harness.bucket.objects
    assert f"temporal/{market_list.manifest_sha256}" not in harness.bucket.objects
    if rebuilt:
        shutil.rmtree(harness.state_dir)
    measured[0] = 0
    clock = Clock(START_MS + 10 * 3_600_000, 20 * MINUTE)
    outcome = harness.run(spec, market, clock)
    summary = dict(outcome.summary)
    assert summary["outcome"] == "completed"
    assert summary["started_at_utc"] == sv.utc_text(START_MS)
    assert summary["finished_at_utc"] == sv.utc_text(clock.seen[-1])
    assert [item["list"]["manifest_sha256"] for item in summary["series"]] == _reference_lists(
        reference
    )
    # Lo que ya había medido no lo mide otra vez: además de la candidata que compila el bucle,
    # solo las filas que el punto de control no tenía y las finalistas de la serie a medias.
    shuffled = reference.series[1]
    pending = shuffled.rows[saved["series"][1]["row_count"] :]
    assert measured[0] == 1 + sum(row.duplicate_of is None for row in pending) + len(
        shuffled.finalists
    )
    assert first > measured[0]
    assert harness.codes == []


@pytest.mark.usefixtures("small_chunks")
def test_lo_que_repite_al_seguir_no_guarda_otro_punto_de_control(
    tmp_path: Path,
    spec: dict[str, Any],
    market: se.SeriesData,
    reference: se.SearchResult,
    measured: list[int],
) -> None:
    harness = Harness(tmp_path)
    with pytest.raises(CrashError):
        harness.run(spec, market, Clock(START_MS, 20 * MINUTE, crash_at=16))
    path = _checkpoint_dir(harness, spec) / "punto.json"
    saved = path.read_bytes()
    stored = dict(harness.bucket.objects)
    # Vuelve más de una hora después del punto de control y se corta otra vez mientras repite lo
    # guardado: lo que repite no guarda otro punto de control, que retrocedería.
    written = instant_ms(json.loads(saved)["written_at_utc"])
    with pytest.raises(CrashError):
        harness.run(spec, market, Clock(written + 2 * 3_600_000, 20 * MINUTE, crash_at=3))
    assert path.read_bytes() == saved
    assert harness.bucket.objects == stored
    measured[0] = 0
    outcome = harness.run(spec, market, Clock(START_MS + 7_200_000, 20 * MINUTE))
    assert [item["list"]["manifest_sha256"] for item in outcome.summary["series"]] == (
        _reference_lists(reference)
    )
    pending = reference.series[1].rows[json.loads(saved)["series"][1]["row_count"] :]
    assert measured[0] == 1 + sum(row.duplicate_of is None for row in pending) + len(
        reference.series[1].finalists
    )


@pytest.mark.usefixtures("small_chunks")
def test_si_el_tope_llega_al_seguir_resume_lo_guardado_a_su_hora(
    tmp_path: Path,
    spec: dict[str, Any],
    market: se.SeriesData,
    reference: se.SearchResult,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    harness = Harness(tmp_path)
    with pytest.raises(CrashError):
        harness.run(spec, market, Clock(START_MS, 20 * MINUTE, crash_at=16))
    saved = json.loads((_checkpoint_dir(harness, spec) / "punto.json").read_bytes())
    batches: list[se.SearchMark] = []
    original = sv._Tracker.on_batch

    def counting(self: Any, progress: se.SearchProgress) -> None:
        batches.append(progress.mark())
        original(self, progress)

    monkeypatch.setattr(sv._Tracker, "on_batch", counting)
    # Vuelve 10 minutos antes del tope, y el tope pasa mientras repite lo guardado: deja de
    # repetirlo en el primer lote.
    clock = Clock(START_MS + se.MAX_SEARCH_MS - 10 * MINUTE, 20 * MINUTE)
    outcome = harness.run(spec, market, clock)
    assert len(clock.seen) == 2
    assert len(batches) == 1
    summary = dict(outcome.summary)
    assert summary["outcome"] == "interrupted"
    assert summary["started_at_utc"] == sv.utc_text(START_MS)
    assert summary["finished_at_utc"] == saved["written_at_utc"]
    assert [item["list"]["row_count"] for item in summary["series"]] == [
        item["row_count"] for item in saved["series"]
    ]
    assert summary["series"][0]["list"]["manifest_sha256"] == _reference_lists(reference)[0]
    assert len(summary["finalists"]) == len(reference.finalists)


def test_si_vuelve_despues_del_tope_con_todas_sus_series_terminadas_la_resume_terminada(
    tmp_path: Path, spec: dict[str, Any], market: se.SeriesData, reference: se.SearchResult
) -> None:
    harness = Harness(tmp_path)
    # Se corta al escribir el primer manifiesto, con todas las series ya medidas.
    harness.bucket.crash_on.add(f"temporal/{_reference_lists(reference)[0]}")
    with pytest.raises(CrashError):
        harness.run(spec, market, Clock(START_MS, 20 * MINUTE))
    saved = json.loads((_checkpoint_dir(harness, spec) / "punto.json").read_bytes())
    clock = Clock(START_MS + se.MAX_SEARCH_MS + 1, MINUTE)
    outcome = sv.run_registered_search(spec, _no_loader, harness.context(clock))
    summary = dict(outcome.summary)
    assert summary["outcome"] == "completed"
    assert summary["finished_at_utc"] == saved["written_at_utc"]
    assert [item["list"]["manifest_sha256"] for item in summary["series"]] == (
        _reference_lists(reference)
    )


def test_una_busqueda_del_oro_con_nsga2_y_cuatro_procesos_sigue_igual(tmp_path: Path) -> None:
    gold = ds.series("frxXAUUSD", 6, seed=4, pattern=True)
    r_100 = ds.series("R_100", 6, seed=5)
    spec = ds.spec(
        days=6,
        train_days=4,
        symbol="frxXAUUSD",
        random=12,
        generations=1,
        population=4,
        structures=1,
        trials=4,
        batch=1,
        sampler="nsga2",
        finalists=2,
    )
    reference = se.run_search(spec, {"market": gold, "r_100": r_100}, responsible=RESPONSIBLE)
    harness = Harness(tmp_path)
    with pytest.raises(CrashError):
        harness.run(spec, gold, Clock(START_MS, 20 * MINUTE, crash_at=13), r_100=r_100, processes=4)
    saved = json.loads((_checkpoint_dir(harness, spec) / "punto.json").read_bytes())
    assert [item["role"] for item in saved["series"]] == ["market", "shuffled"]
    outcome = harness.run(
        spec, gold, Clock(START_MS + 3_600_000, 20 * MINUTE), r_100=r_100, processes=4
    )
    assert [item["role"] for item in outcome.summary["series"]] == ["market", "shuffled", "r_100"]
    assert [item["list"]["manifest_sha256"] for item in outcome.summary["series"]] == (
        _reference_lists(reference)
    )
    assert harness.codes == []


def test_el_tope_de_48_horas_corta_la_busqueda_y_la_resume_interrumpida(
    tmp_path: Path,
    spec: dict[str, Any],
    market: se.SeriesData,
    reference: se.SearchResult,
) -> None:
    harness = Harness(tmp_path)
    clock = Clock(START_MS, 7 * 3_600_000)
    outcome = harness.run(spec, market, clock)
    summary = dict(outcome.summary)
    assert summary["outcome"] == "interrupted"
    started, finished = (instant_ms(summary[key]) for key in ("started_at_utc", "finished_at_utc"))
    assert started == START_MS
    # El fin es el del último lote antes del tope: el que terminó después no entra.
    assert finished == max(value for value in clock.seen if value <= START_MS + se.MAX_SEARCH_MS)
    assert finished - started <= se.MAX_SEARCH_MS
    assert load_validator("research-search-summary").is_valid(summary)
    assert harness.api.summaries[reference.search_id] == summary
    # Lo que entra es un principio de la búsqueda sin cortar, con las mismas mediciones.
    rows = _rows(harness.bucket, summary, 0)
    # Entran los 6 lotes que terminaron antes del tope, a las 42 horas; el que terminó a las 49,
    # no. Las filas de esos 6 son las que da la búsqueda sin servicio al avisar por sexta vez.
    marks: list[se.SearchMark] = []
    se.run_search(
        spec,
        {"market": market},
        responsible=RESPONSIBLE,
        on_batch=lambda progress: marks.append(progress.mark()),
    )
    assert len(rows) == marks[5][0].rows < marks[6][0].rows
    assert rows == [
        dataclasses.replace(row, validation=None).document()
        for row in reference.series[0].rows[: len(rows)]
    ]
    assert summary["series"][1]["list"]["row_count"] == 0
    assert summary["finalists"] == []
    assert summary["pbo"] is None


def test_si_vuelve_despues_del_tope_resume_su_ultimo_punto_de_control(
    tmp_path: Path,
    spec: dict[str, Any],
    market: se.SeriesData,
    reference: se.SearchResult,
    small_chunks: None,
) -> None:
    harness = Harness(tmp_path)
    with pytest.raises(CrashError):
        harness.run(spec, market, Clock(START_MS, 20 * MINUTE, crash_at=16))
    saved = json.loads((_checkpoint_dir(harness, spec) / "punto.json").read_bytes())
    clock = Clock(START_MS + se.MAX_SEARCH_MS + 1, MINUTE)
    outcome = sv.run_registered_search(spec, _no_loader, harness.context(clock))
    summary = dict(outcome.summary)
    assert summary["outcome"] == "interrupted"
    assert summary["started_at_utc"] == sv.utc_text(START_MS)
    assert summary["finished_at_utc"] == saved["written_at_utc"]
    assert summary["series"][0]["list"]["manifest_sha256"] == _reference_lists(reference)[0]
    assert summary["series"][1]["list"]["row_count"] == saved["series"][1]["row_count"]
    assert len(summary["finalists"]) == len(reference.finalists)


def test_si_se_corta_antes_de_registrar_el_resumen_registra_el_mismo(
    tmp_path: Path, spec: dict[str, Any], market: se.SeriesData
) -> None:
    harness = Harness(tmp_path)
    harness.api.summary_failures.append(CrashError())
    with pytest.raises(CrashError):
        harness.run(spec, market, Clock(START_MS, 20 * MINUTE))
    saved = json.loads((_checkpoint_dir(harness, spec) / "resumen.json").read_bytes())
    outcome = sv.run_registered_search(
        spec, _no_loader, harness.context(Clock(START_MS + 3_600_000, MINUTE))
    )
    assert outcome.summary == saved
    assert harness.api.summaries[saved["search_id"]] == saved
    assert not _checkpoint_dir(harness, spec).exists()


def test_sin_respuesta_de_la_api_espera_y_otro_resumen_ya_registrado_la_da_por_hecha(
    tmp_path: Path, spec: dict[str, Any], market: se.SeriesData, reference: se.SearchResult
) -> None:
    harness = Harness(tmp_path)
    harness.api.search_failures.append(ApiUnavailableError("network"))
    harness.api.summary_failures.append(ApiRejectedError(503, "storage_unavailable"))
    harness.api.summaries[reference.search_id] = {"otro": "resumen"}
    outcome = harness.run(spec, market, Clock(START_MS, 20 * MINUTE))
    assert outcome.registration is None
    assert harness.sleeps == [30, 30]
    assert harness.codes == ["api_unavailable", "api_rejected", "api_rejected"]
    assert not _checkpoint_dir(harness, spec).exists()


def test_un_punto_de_control_que_no_es_el_de_la_busqueda_se_descarta_y_mide_otra_vez(
    tmp_path: Path,
    spec: dict[str, Any],
    market: se.SeriesData,
    reference: se.SearchResult,
) -> None:
    harness = Harness(tmp_path)
    with pytest.raises(CrashError):
        harness.run(spec, market, Clock(START_MS, 20 * MINUTE, crash_at=6))
    store = ck.CheckpointStore(harness.state_dir, harness.bucket, harness.codes.append)
    loaded = store.load(reference.search_id)
    assert loaded is not None and loaded.record is not None
    # Otra fila en el mismo lugar: con el formato bien, pero no la que da la búsqueda.
    series = loaded.record.series[0]
    row = series.rows[3]
    changed = se.RecordedSeries(
        series.role,
        (
            *series.rows[:3],
            se.CandidateRow(
                3,
                row.stage,
                (*row.genome[:-1], row.genome[-1] + 1),
                row.duplicate_of,
                row.train,
                None,
            ),
            *series.rows[4:],
        ),
        series.validation,
    )
    store.save(
        loaded.checkpoint,
        lambda _index, start, stop: changed.rows[start:stop],
    )
    outcome = harness.run(spec, market, Clock(START_MS + 3_600_000, 20 * MINUTE))
    assert outcome.summary["outcome"] == "completed"
    assert outcome.summary["started_at_utc"] == sv.utc_text(START_MS)
    assert [item["list"]["manifest_sha256"] for item in outcome.summary["series"]] == (
        _reference_lists(reference)
    )
    assert "checkpoint_failed" in harness.codes


def test_las_horas_van_como_las_escriben_los_contratos() -> None:
    assert sv.utc_text(0) == "1970-01-01T00:00:00.000Z"
    assert sv.utc_text(1_796_173_323_456) == "2026-12-02T01:02:03.456Z"
    assert instant_ms(sv.utc_text(START_MS + 7)) == START_MS + 7
    with pytest.raises(ValueError, match="instante"):
        sv.utc_text(-1)


def test_el_entorno_del_resumen_es_el_del_motor(tmp_path: Path) -> None:
    cpu = tmp_path / "cpuinfo"
    cpu.write_text("processor\t: 0\nmodel name\t: CPU de prueba\n")
    environment = sv.engine_environment(cpu)
    assert environment["cpu_model"] == "CPU de prueba"
    assert [item["name"] for item in environment["packages"]] == sorted(sv.ENVIRONMENT_PACKAGES)
    assert environment["python_version"].startswith("3.14.")
    assert sv.engine_environment(tmp_path / "no-existe")["cpu_model"] == "desconocida"


# -- La repetición de las finalistas (PR 5d de ADR-0024 §12)


class ReplayApi(Api):
    """La API, con los datasets del registro de la búsqueda y la ruta de los backtests. Anota cada
    llamada, en orden."""

    def __init__(self, checkpoint_dir: Callable[[], Path]) -> None:
        super().__init__()
        self.backtests = tr.Api()
        self.events: list[str] = []
        self.checkpoint_dir = checkpoint_dir
        self.backtest_failures: dict[int, Exception] = {}
        self.require_plan = True

    def register_search(self, spec: Any) -> tuple[dict[str, Any], bool]:
        registration, new = super().register_search(spec)
        sequences = {"R_100", "lotes_cotizaciones", "lotes_horarios"}
        datasets = [
            entry for entry in tr._registration()["datasets"] if entry["sequence"] in sequences
        ]
        dataset_set = tr._registration()["dataset_set"]
        return {**registration, "datasets": datasets, "dataset_set": dataset_set}, new

    def register_summary(self, search_id: str, summary: Any) -> tuple[dict[str, Any], bool]:
        # El plan de la repetición ya está guardado: con el resumen registrado, al volver no
        # quedarían ni los datos ni el resultado de la búsqueda.
        if self.require_plan:
            assert (self.checkpoint_dir() / "repeticion.json").is_file()
        self.events.append("summary")
        return super().register_summary(search_id, summary)

    def register_backtest(self, body: Any) -> tuple[dict[str, Any], bool]:
        failure = self.backtest_failures.pop(len(self.backtests.calls), None)
        if failure is not None:
            raise failure
        self.events.append("backtest")
        return self.backtests.register_backtest(body)


class ReplayHarness(Harness):
    def __init__(self, tmp_path: Path, spec: dict[str, Any]) -> None:
        super().__init__(tmp_path)
        self.replay_api = ReplayApi(lambda: _checkpoint_dir(self, spec))
        self.api = self.replay_api
        self.backtest = tr.FakeBacktest(tmp_path / "encargos", tr.Clock())

    def context(self, clock: Clock, processes: int = 1) -> sv.ServiceContext:
        context = super().context(clock, processes)
        replayer = rp.Replayer(
            folder=self.backtest.folder,
            version=tr.VERSION,
            clock=self.backtest.clock,
            sleep=self.backtest.sleep,
            api=self.replay_api,
            bucket=self.bucket,
            retrying=context.retrying,
            environment=tr.ENVIRONMENT,
        )
        return dataclasses.replace(context, replayer=replayer)


def _counting_loader(
    market: se.SeriesData, calls: list[int]
) -> Callable[[Any], dict[str, se.SeriesData]]:
    def load(_registration: Any) -> dict[str, se.SeriesData]:
        calls.append(1)
        return {"market": market}

    return load


def test_repite_las_finalistas_despues_del_resumen_y_borra_sus_puntos_de_control(
    tmp_path: Path, spec: dict[str, Any], market: se.SeriesData, reference: se.SearchResult
) -> None:
    assert reference.finalists
    harness = ReplayHarness(tmp_path, spec)
    outcome = harness.run(spec, market, Clock(START_MS, 20 * MINUTE))
    calls = harness.replay_api.backtests.calls
    assert harness.replay_api.events == ["summary"] + ["backtest"] * len(calls)
    # Con la plantilla de `buoh-backtest` y los días de validación de la búsqueda, ninguna pasa
    # la muestra mínima: solo su base, el entrenamiento y la validación (PR de la repetición).
    assert len(calls) == 2 * len(reference.finalists)
    assert {call["search_id"] for call in calls} == {reference.search_id}
    # La plantilla de `buoh-backtest` no da las decisiones de Python.
    assert {call["parity"] for call in calls[:2]} == {"mismatch"}
    assert not _checkpoint_dir(harness, spec).exists()
    assert list((harness.backtest.folder / "resultados").iterdir()) == []

    # Las identidades son las de las finalistas de su resumen, con las decisiones de Python.
    decisions = se.finalist_decisions(spec, {"market": market}, reference, responsible=RESPONSIBLE)
    plan = rp.replay_plan(spec, {"market": market}, reference, responsible=RESPONSIBLE)
    assert [item.strategy_version_id for item in plan.finalists] == [
        item["strategy_version_id"] for item in outcome.summary["finalists"]
    ]
    assert [(item.train, item.validation) for item in plan.finalists] == [
        (decisions[2 * index].logical_sha256, decisions[2 * index + 1].logical_sha256)
        for index in range(len(plan.finalists))
    ]
    registration, _new = harness.replay_api.register_search(spec)
    expected = rp.finalist_backtests(spec, registration, plan)
    assert [call["backtest_id"] for call in calls] == [
        item.backtest_id for item in expected if item.variant is None
    ]
    assert {job["schema_version"] for job in harness.backtest.jobs} == {"1.0.0"}
    assert [len(job["backtests"]) for job in harness.backtest.jobs] == [
        2 * len(reference.finalists[start : start + rp.FINALISTS_PER_JOB])
        for start in range(0, len(reference.finalists), rp.FINALISTS_PER_JOB)
    ]


def test_si_se_corta_al_repetir_sigue_sin_volver_a_buscar(
    tmp_path: Path, spec: dict[str, Any], market: se.SeriesData, reference: se.SearchResult
) -> None:
    harness = ReplayHarness(tmp_path, spec)
    harness.replay_api.backtest_failures[3] = CrashError()
    with pytest.raises(CrashError):
        harness.run(spec, market, Clock(START_MS, 20 * MINUTE))
    assert (_checkpoint_dir(harness, spec) / "repeticion.json").is_file()
    outcome = sv.run_registered_search(
        spec, _no_loader, harness.context(Clock(START_MS + 3_600_000, MINUTE))
    )
    assert outcome.registration is not None
    assert len(harness.replay_api.backtests.registered) == 2 * len(reference.finalists)
    # El resultado del encargo que quedó se usa: `buoh-backtest` no lo corre otra vez.
    assert len(harness.backtest.jobs) == -(-len(reference.finalists) // rp.FINALISTS_PER_JOB)
    assert not _checkpoint_dir(harness, spec).exists()


def test_sin_el_plan_lo_arma_con_su_punto_de_control_y_sus_datos(
    tmp_path: Path, spec: dict[str, Any], market: se.SeriesData, reference: se.SearchResult
) -> None:
    harness = ReplayHarness(tmp_path, spec)
    harness.replay_api.backtest_failures[0] = CrashError()
    with pytest.raises(CrashError):
        harness.run(spec, market, Clock(START_MS, 20 * MINUTE))
    (_checkpoint_dir(harness, spec) / "repeticion.json").unlink()
    harness.replay_api.require_plan = False
    loads: list[int] = []
    sv.run_registered_search(
        spec, _counting_loader(market, loads), harness.context(Clock(START_MS + 3_600_000, MINUTE))
    )
    assert loads == [1]
    assert len(harness.replay_api.backtests.registered) == 2 * len(reference.finalists)
    assert harness.codes == []


def test_un_plan_guardado_con_otras_finalistas_que_su_resumen_se_rehace(
    tmp_path: Path, spec: dict[str, Any], market: se.SeriesData, reference: se.SearchResult
) -> None:
    """Como el de un resumen que, tras un corte, salió de un punto de control más viejo."""
    assert len(reference.finalists) > 1
    harness = ReplayHarness(tmp_path, spec)
    harness.replay_api.backtest_failures[0] = CrashError()
    with pytest.raises(CrashError):
        harness.run(spec, market, Clock(START_MS, 20 * MINUTE))
    saved = _checkpoint_dir(harness, spec) / "repeticion.json"
    plan = rp.ReplayPlan.of(json.loads(saved.read_bytes()))
    saved.write_bytes(dataclasses.replace(plan, finalists=plan.finalists[1:]).document())
    harness.replay_api.require_plan = False
    loads: list[int] = []
    sv.run_registered_search(
        spec, _counting_loader(market, loads), harness.context(Clock(START_MS + 3_600_000, MINUTE))
    )
    assert loads == [1]
    assert len(harness.replay_api.backtests.registered) == 2 * len(reference.finalists)
    assert harness.codes == []


def test_despues_del_tope_sigue_con_su_plan_o_lo_arma_con_sus_datos_despues_del_resumen(
    tmp_path: Path, spec: dict[str, Any], market: se.SeriesData, reference: se.SearchResult
) -> None:
    for keep_plan in (True, False):
        harness = ReplayHarness(tmp_path / str(keep_plan), spec)
        harness.replay_api.require_plan = False
        # Se corta al escribir el primer manifiesto, con todas las series medidas y el plan
        # guardado.
        harness.bucket.crash_on.add(f"temporal/{_reference_lists(reference)[0]}")
        with pytest.raises(CrashError):
            harness.run(spec, market, Clock(START_MS, 20 * MINUTE))
        plan = _checkpoint_dir(harness, spec) / "repeticion.json"
        assert plan.is_file()
        if not keep_plan:
            plan.unlink()
        loads: list[int] = []
        clock = Clock(START_MS + se.MAX_SEARCH_MS + 1, MINUTE)
        outcome = sv.run_registered_search(
            spec, _counting_loader(market, loads), harness.context(clock)
        )
        assert outcome.summary["outcome"] == "completed"
        assert loads == ([] if keep_plan else [1])
        assert harness.replay_api.events[0] == "summary"
        assert len(harness.replay_api.backtests.registered) == 2 * len(reference.finalists)
        assert not _checkpoint_dir(harness, spec).exists()


def test_otro_resumen_ya_registrado_no_repite_nada(
    tmp_path: Path, spec: dict[str, Any], market: se.SeriesData, reference: se.SearchResult
) -> None:
    harness = ReplayHarness(tmp_path, spec)
    harness.replay_api.summaries[reference.search_id] = {"otro": "resumen"}
    outcome = harness.run(spec, market, Clock(START_MS, 20 * MINUTE))
    assert outcome.registration is None
    assert harness.replay_api.backtests.calls == []
    assert harness.backtest.jobs == []
    assert not _checkpoint_dir(harness, spec).exists()


class Observer:
    """Lo que ve el estado del motor."""

    def __init__(self) -> None:
        self.calls: list[str] = []
        self.phases: list[tuple[str, str]] = []

    def started(self, search_id: str, started_ms: int) -> None:
        self.calls.append(f"started:{started_ms}")

    def phase(self, role: str, stage: str) -> None:
        self.phases.append((role, stage))

    def batch(self, now_ms: int, progress: se.SearchProgress, checkpoint_ms: int | None) -> None:
        if not self.calls or self.calls[-1] != "batch":
            self.calls.append("batch")

    def summarizing(self) -> None:
        self.calls.append("summarizing")

    def replaying(self, outcome: sv.SearchOutcome) -> None:
        assert outcome.registration is not None
        self.calls.append("replaying")

    def evaluated(
        self,
        search_id: str,
        market_filters: tuple[int, tuple[int, ...]],
        findings: Sequence[tuple[int, str]],
    ) -> None:
        self.calls.append("evaluated")

    def frozen(self, search_id: str, body: Mapping[str, Any]) -> None:
        self.calls.append("frozen")


def test_el_estado_sigue_la_busqueda_al_repetir_desde_su_resumen_guardado(
    tmp_path: Path, spec: dict[str, Any], market: se.SeriesData
) -> None:
    harness = ReplayHarness(tmp_path, spec)
    harness.replay_api.backtest_failures[0] = CrashError()
    first = Observer()
    with pytest.raises(CrashError):
        sv.run_registered_search(
            spec,
            _loader(market),
            dataclasses.replace(harness.context(Clock(START_MS, 20 * MINUTE)), observer=first),
        )
    assert first.calls == [f"started:{START_MS}", "batch", "summarizing", "replaying"]
    # Cada etapa y la validación de cada serie, en el orden del motor.
    stages = ["random", "evolutionary", "optuna", "validation"]
    roles = [item["role"] for item in spec["series"]]
    assert first.phases == [(role, stage) for role in roles for stage in stages]
    again = Observer()
    sv.run_registered_search(
        spec,
        _no_loader,
        dataclasses.replace(harness.context(Clock(START_MS + 3_600_000, MINUTE)), observer=again),
    )
    assert again.calls == [f"started:{START_MS}", "summarizing", "replaying"]
    assert again.phases == []


# -- Con la evaluación (PR 6b de ADR-0025 §15)


class EvaluationApi:
    """Las rutas de la familia y de la congelación. La familia de cada serie es solo la búsqueda:
    en curso hasta su resumen, después pendiente una vez y, al final, con los estadísticos de su
    resumen, como los recalcula la API."""

    def __init__(self, spec: dict[str, Any], summaries: dict[str, dict[str, Any]]) -> None:
        self.spec = spec
        self.summaries = summaries
        self.states: list[str] = []
        self.frozen: list[dict[str, Any]] = []
        self.pending = 1

    def family(self, search_id: str) -> dict[str, Any]:
        summary = self.summaries.get(search_id)
        state = "running"
        if summary is not None:
            state = "pending" if self.pending > 0 else "consistent"
            self.pending -= 1
        self.states.append(state)
        series = []
        for index, item in enumerate(self.spec["series"]):
            statistics = None
            if state == "consistent" and summary is not None:
                own = summary["series"][index]["statistics"]
                statistics = {"train": own["train"], "validation": own["validation"]}
            empty = {"count": 0, "sum_micros": "0", "sum_squares_micros": "0"}
            validation = empty if statistics is None else statistics["validation"]
            series.append(
                {
                    "role": item["role"],
                    "symbol": item["symbol"],
                    "searches": [
                        {
                            "search_id": search_id,
                            "state": state,
                            "statistics": statistics,
                            "validation_finalists": item["validation_finalists"],
                        }
                    ],
                    "validation": {
                        "n": max(item["validation_finalists"], validation["count"]),
                        "statistics": validation,
                    },
                    "train": {
                        "n": 0 if statistics is None else statistics["train"]["count"],
                        "statistics": empty if statistics is None else statistics["train"],
                    },
                }
            )
        document = {
            "blocked": False,
            "data": self.spec["market"]["data"],
            "pending": state == "pending",
            "schema_version": "1.0.0",
            "search_id": search_id,
            "series": series,
        }
        assert load_validator("research-family-stats").errors(document) == []
        return document

    def freeze(self, body: Any) -> tuple[dict[str, Any], bool]:
        assert load_validator("research-candidate-freeze").errors(body) == []
        self.frozen.append(dict(body))
        return {"candidate_number": body["candidate_number"]}, True


class Recorder(Observer):
    """Lo que llega al ciclo de la repetición con los filtros, para el informe semanal."""

    def __init__(self) -> None:
        super().__init__()
        self.filters: list[tuple[str, tuple[int, tuple[int, ...]], list[tuple[int, str]]]] = []
        self.frozen_bodies: list[tuple[str, int]] = []

    def evaluated(
        self,
        search_id: str,
        market_filters: tuple[int, tuple[int, ...]],
        findings: Sequence[tuple[int, str]],
    ) -> None:
        self.filters.append((search_id, market_filters, list(findings)))

    def frozen(self, search_id: str, body: Mapping[str, Any]) -> None:
        self.frozen_bodies.append((search_id, body["candidate_number"]))


def _same_decisions(monkeypatch: pytest.MonkeyPatch) -> None:
    """La plantilla de `buoh-backtest` no da las decisiones de Python: aquí coinciden."""
    monkeypatch.setattr(
        rp,
        "parity_of",
        lambda backtest, result: (
            "not_compared"
            if backtest.variant is not None or result["status"] != "completed"
            else "match"
        ),
    )


def _all_pass_the_sample(monkeypatch: pytest.MonkeyPatch) -> None:
    """Los días de validación de la búsqueda de las pruebas no llegan a los 30 de la muestra
    mínima: aquí basta un resultado neto positivo, que da la plantilla de `buoh-backtest`."""
    monkeypatch.setattr(rp, "passes_sample", lambda _days, _trades, positive: positive)


def _evaluation_run(
    tmp_path: Path,
    spec: dict[str, Any],
    market: se.SeriesData,
    monkeypatch: pytest.MonkeyPatch,
    *,
    passes: bool = True,
) -> tuple[sv.SearchOutcome, EvaluationApi, ReplayHarness, Recorder]:
    _same_decisions(monkeypatch)
    if passes:
        _all_pass_the_sample(monkeypatch)
    harness = ReplayHarness(tmp_path, spec)
    api = EvaluationApi(spec, harness.replay_api.summaries)
    context = harness.context(Clock(START_MS, 20 * MINUTE))
    evaluation = fz.Evaluation(
        api=api,
        retrying=context.retrying,
        clock=context.clock,
        recent_controls=lambda version, extra=(): (
            (20, 3) if version == gr.ENGINE_VERSION else (0, 0)
        ),
        mismatch=lambda _version: False,
    )
    recorder = Recorder()
    outcome = sv.run_registered_search(
        spec,
        _loader(market),
        dataclasses.replace(context, evaluation=evaluation, observer=recorder),
    )
    return outcome, api, harness, recorder


def test_la_repeticion_con_los_filtros_avisa_al_ciclo_de_sus_filtros_y_sus_congelaciones(
    tmp_path: Path,
    spec: dict[str, Any],
    market: se.SeriesData,
    reference: se.SearchResult,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Precisión del PR del informe semanal en ADR-0023 §14: los filtros de la serie del mercado
    llegan antes que las congelaciones, y cada congelación, en cuanto la API la registra."""
    _outcome, api, _harness, recorder = _evaluation_run(tmp_path, spec, market, monkeypatch)
    count = len(reference.finalists)
    # `buoh-backtest` falso da todos los filtros pasados.
    assert recorder.filters == [(reference.search_id, (count, (count,) * 5), [])]
    assert recorder.frozen_bodies == [
        (reference.search_id, body["candidate_number"]) for body in api.frozen
    ]
    assert "replaying" in recorder.calls


def test_en_un_mercado_que_no_se_congela_calcula_los_filtros_y_da_sus_hallazgos(
    tmp_path: Path,
    spec: dict[str, Any],
    market: se.SeriesData,
    reference: se.SearchResult,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Con un mercado que no se captura en vivo (aquí, R_100 tratado como uno de ellos), la
    repetición espera a la familia y pide los filtros igual, no congela nada, y las finalistas que
    los pasan son sus hallazgos."""
    monkeypatch.setattr(fz, "filters_apply", lambda _spec: False)
    outcome, api, harness, recorder = _evaluation_run(tmp_path, spec, market, monkeypatch)
    # La base sin los filtros, y las variantes con ellos.
    variants = [job for job in harness.backtest.jobs if job["schema_version"] == "1.1.0"]
    assert {job["schema_version"] for job in harness.backtest.jobs} == {"1.0.0", "1.1.0"}
    assert variants and all(job["filters"] is not None for job in variants)
    assert api.frozen == [] and recorder.frozen_bodies == []
    assert {item["list"]["location"] for item in outcome.summary["series"]} == {"temporal"}
    count = len(reference.finalists)
    freezable = reference.pbo_micros is None or reference.pbo_micros <= 500_000
    assert recorder.filters == [
        (
            reference.search_id,
            (count, (count,) * 5),
            list(reference.finalists) if freezable else [],
        )
    ]


def test_con_la_evaluacion_calcula_los_controles_espera_a_la_familia_y_congela(
    tmp_path: Path,
    spec: dict[str, Any],
    market: se.SeriesData,
    reference: se.SearchResult,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _same_decisions(monkeypatch)
    _all_pass_the_sample(monkeypatch)
    harness = ReplayHarness(tmp_path, spec)
    api = EvaluationApi(spec, harness.replay_api.summaries)
    context = harness.context(Clock(START_MS, 20 * MINUTE))
    evaluation = fz.Evaluation(
        api=api,
        retrying=context.retrying,
        clock=context.clock,
        recent_controls=lambda version, extra=(): (
            (20, 3) if version == gr.ENGINE_VERSION else (0, 0)
        ),
        mismatch=lambda _version: False,
    )
    outcome = sv.run_registered_search(
        spec, _loader(market), dataclasses.replace(context, evaluation=evaluation)
    )
    summary = outcome.summary
    # Antes del resumen, la familia con la búsqueda en curso; después, pendiente una vez.
    assert api.states == ["running", "pending", "consistent"]
    assert fz.FAMILY_POLL_MS / 1000 in harness.sleeps
    market_series, shuffled = summary["series"]
    assert market_series["filters"] == [] and market_series["control"] is None
    assert [item["filter"] for item in shuffled["filters"]] == list(ef.FILTERS)
    assert shuffled["control"] in {"approved", "not_approved"}
    # Los controles, con la familia de la barajada y la búsqueda contada con lo que midió.
    families = {
        "shuffled": ef.Family(
            max(spec["series"][1]["validation_finalists"], len(reference.series[1].finalists)),
            reference.series[1].statistics("validation"),
        )
    }
    controls = se.control_filters(
        spec, {"market": market}, reference, families, responsible=RESPONSIBLE
    )
    assert shuffled["filters"] == controls[0].counts()
    # Cada encargo de las variantes lleva los filtros, con la familia del mercado que dio la API;
    # los de la base, no.
    jobs = [job for job in harness.backtest.jobs if job["schema_version"] == "1.1.0"]
    assert {job["schema_version"] for job in harness.backtest.jobs} == {"1.0.0", "1.1.0"}
    validation = summary["series"][0]["statistics"]["validation"]
    assert jobs[0]["filters"]["family"] == {
        "n": max(spec["series"][0]["validation_finalists"], validation["count"]),
        "statistics": validation,
    }
    # Solo se registran las repeticiones de las finalistas.
    assert len(harness.replay_api.backtests.registered) == 6 * len(reference.finalists)
    freezable = reference.pbo_micros is None or reference.pbo_micros <= 500_000
    assert {item["list"]["location"] for item in summary["series"]} == {
        "permanente" if freezable else "temporal"
    }
    # Las finalistas pasan los filtros de `buoh-backtest` falso: se congelan todas.
    expected = [number for number, _version in reference.finalists] if freezable else []
    assert [body["candidate_number"] for body in api.frozen] == expected
    for body in api.frozen:
        assert body["recent_controls"] == {"approved": 3, "considered": 20}
        assert body["controls"] == [{"result": shuffled["control"], "role": "shuffled"}]
        assert body["pbo"] == summary["pbo"]
        assert body["demonstration"] is False
    assert not _checkpoint_dir(harness, spec).exists()


def test_sin_ninguna_que_pase_la_muestra_congela_la_de_demostracion_con_sus_variantes(
    tmp_path: Path,
    spec: dict[str, Any],
    market: se.SeriesData,
    reference: se.SearchResult,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Precisión del PR de la repetición en ADR-0023 §14: sin ninguna que pase la muestra mínima,
    todas repiten solo su base, y la de mayor Sharpe diario en validación de las que tienen alguna
    operación repite además sus cuatro variantes, sin sus vecinas, y se congela como de
    demostración."""
    outcome, api, harness, _recorder = _evaluation_run(
        tmp_path, spec, market, monkeypatch, passes=False
    )
    # La búsqueda del fixture puede congelar: con una PBO por encima de 0,5, esta prueba no diría
    # nada de la de demostración.
    assert reference.pbo_micros is None or reference.pbo_micros <= 500_000
    measured = {
        number: item
        for number, _v in reference.finalists
        if (item := reference.series[0].rows[number].validation) is not None
    }
    assert len(measured) == len(reference.finalists)
    best = max(
        (number for number, item in measured.items() if item.trade_count > 0),
        key=lambda number: (measured[number].metric_micros, -number),
    )
    variants = [job for job in harness.backtest.jobs if job["schema_version"] == "1.1.0"]
    registered = harness.replay_api.backtests.registered
    [job] = variants
    assert len(job["backtests"]) == 5
    assert job["filters"]["candidates"][0]["neighbors"] == []
    assert len(registered) == 2 * len(reference.finalists) + 4
    [body] = api.frozen
    assert (body["candidate_number"], body["demonstration"], body["neighbors"]) == (best, True, [])
    assert set(body["backtests"]) == {
        "train",
        "validation",
        "cost_scale_1.5",
        "cost_scale_2",
        "latency_0",
        "latency_2000",
    }
    assert outcome.summary["finalists"]


@pytest.mark.parametrize(
    ("change", "expected"),
    [
        ({}, "permanente"),
        ({"blocked": True}, "temporal"),
        ({"mismatch": True}, "temporal"),
        ({"failing": True}, "temporal"),
        ({"approved": 3}, "temporal"),
        ({"approved": 2}, "permanente"),
        ({"pbo": 500_001}, "temporal"),
        ({"pbo": 500_000}, "permanente"),
        ({"controls": 0}, "temporal"),
        ({"evaluation": None}, "temporal"),
    ],
)
def test_las_listas_van_a_permanente_si_la_busqueda_puede_congelar(
    spec: dict[str, Any], reference: se.SearchResult, change: dict[str, Any], expected: str
) -> None:
    """ADR-0023 §6: con lo que se sabe al resumirla. Con 3 aprobados en los últimos 20 y este
    control aprobado, los controles fallan."""
    harness = Harness(Path("/nonexistent"))
    approved = change.get("approved", 0)
    evaluation = fz.Evaluation(
        api=EvaluationApi(spec, {}),
        retrying=Retrying(sleep=lambda _s: None, on_error=lambda _c: None),
        clock=Clock(START_MS, MINUTE),
        recent_controls=lambda _version, extra=(): (20, approved + list(extra).count("approved")),
        mismatch=lambda _version: change.get("mismatch", False),
        failing=lambda _version: change.get("failing", False),
    )
    context = dataclasses.replace(
        harness.context(Clock(START_MS, MINUTE)),
        evaluation=change.get("evaluation", evaluation),
    )
    control = se.ControlFilters(
        "shuffled",
        (ef.CandidateFilters(None, None, ef.Deflated(1, None, 0.0, None), (1, 1), (), ()),),
    )
    result = dataclasses.replace(reference, pbo_micros=change.get("pbo", reference.pbo_micros))
    controls = (control,) * change.get("controls", 1)
    location = sv._location(spec, result, controls, change.get("blocked", False), context)
    assert location == expected
