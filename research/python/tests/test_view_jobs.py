"""El encargo de la vista, del lado del motor (precisión del PR 5a de ADR-0023 §14; ADR-0024 §9):
pide lo que falta en la caché, un encargo a la vez, sigue cada log desde su estado guardado, repite
una vez uno interrumpido y trata lo que deja `buoh-backtest` como dato no confiable. Aquí
`buoh-backtest` es falso: corre cada encargo al dormir el motor, con eventos sintéticos de la vista
que cumplen `DataViewEvent`, y un estado que cuenta los eventos del log."""

import copy
import gzip
import hashlib
import json
from collections.abc import Callable
from pathlib import Path
from typing import Any, Final

import pytest

from buoh_research import host as hs
from buoh_research import view_jobs as vj
from buoh_research.cache import DatasetView
from buoh_research.contracts import canonical_json, load_validator
from buoh_research.datasets import DatasetRef, ObjectCache
from tests.vectors import REPO_ROOT

FIXTURES: Final = REPO_ROOT / "packages" / "contracts" / "test" / "fixtures"
with (FIXTURES / "backtest-contracts.json").open("rb") as _file:
    TICK: Final[dict[str, Any]] = json.load(_file)["view"]["tick"]
with (FIXTURES / "research-view-contracts.json").open("rb") as _file:
    CONTRACTS: Final[dict[str, Any]] = json.load(_file)
VERSION: Final = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678"


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def _ref(log: int, first: int, last: int, sequence: str = "R_100") -> DatasetRef:
    name = f"{sequence}-{log}-{first}"
    return DatasetRef(
        dataset_id=f"sha256:{_sha(name)}",
        sequence=sequence,
        log_number=log,
        first_segment=first,
        last_segment=last,
        manifest_key=f"datasets/manifests/{_sha(name)}.json",
        manifest_document_sha256=_sha("doc-" + name),
        manifest_object_bytes_sha256=_sha("doc-" + name),
    )


class Clock:
    def __init__(self) -> None:
        self.now = 1_796_000_000_000

    def now_ms(self) -> int:
        return self.now


def _part(events: list[dict[str, Any]], index: int) -> tuple[bytes, dict[str, Any]]:
    logical = b"".join(canonical_json(event) + b"\n" for event in events)
    data = gzip.compress(logical, mtime=0)
    return data, {
        "part_index": index,
        "row_count": len(events),
        "object_sha256": hashlib.sha256(data).hexdigest(),
        "object_bytes": len(data),
        "logical_sha256": hashlib.sha256(logical).hexdigest(),
        "logical_bytes": len(logical),
    }


def _event(dataset_id: str, number: int) -> dict[str, Any]:
    event = copy.deepcopy(TICK)
    event.update(dataset_id=dataset_id, quote_decimal=f"{1000 + number}.5")
    return event


class FakeBacktest:
    """`buoh-backtest`, que corre los encargos de `encargos/` cuando el motor duerme."""

    def __init__(self, folder: Path, cache: Path, clock: Clock) -> None:
        self.folder, self.cache, self.clock = folder, cache, clock
        self.jobs: list[dict[str, Any]] = []
        self.failures: list[str] = []
        self.enabled = True
        self.edit: Callable[[dict[str, Any]], None] | None = None
        for name in (vj.JOBS, vj.RUNNING, vj.RESULTS):
            (folder / name).mkdir(parents=True, exist_ok=True)

    def sleep(self, seconds: float) -> None:
        self.clock.now += int(seconds * 1000)
        if not self.enabled:
            return
        for path in sorted((self.folder / vj.JOBS).iterdir()):
            running = self.folder / vj.RUNNING / path.name
            path.replace(running)
            job = json.loads(running.read_bytes())
            self.jobs.append(job)
            result = self._result(job, path.name.removesuffix(".json"))
            if self.edit is not None:
                self.edit(result)
            (self.folder / vj.RESULTS / path.name).write_bytes(canonical_json(result))
            running.unlink()

    def _write(self, events: list[dict[str, Any]]) -> list[dict[str, Any]]:
        data, part = _part(events, 0)
        (self.folder / vj.RESULTS / f"{part['object_sha256']}.ndjson.gz").write_bytes(data)
        return [part]

    def _result(self, job: dict[str, Any], sha256: str) -> dict[str, Any]:
        base = {"schema_version": "1.0.0", "job_sha256": sha256}
        if self.failures:
            code = self.failures.pop(0)
            return {
                **base,
                "status": "failed",
                "error_code": code,
                "datasets": [],
                "end_parts": None,
            }
        count = 0
        if job["resume"] is not None:
            path = self.cache / vj.STATES / f"{job['resume']['saved_sha256']}.json"
            count = json.loads(path.read_bytes())["view"]["n"]
        datasets = []
        for dataset in job["datasets"]:
            events = [_event(dataset["dataset_id"], count + offset) for offset in range(2)]
            count += 2
            state = canonical_json({"last_dataset_id": dataset["dataset_id"], "view": {"n": count}})
            state_sha = hashlib.sha256(state).hexdigest()
            (self.folder / vj.RESULTS / f"{state_sha}.estado.json").write_bytes(state)
            datasets.append(
                {
                    "dataset_id": dataset["dataset_id"],
                    "parts": self._write(events),
                    "saved_sha256": state_sha,
                    "saved_bytes": len(state),
                }
            )
        end = None
        if job["next_log_first"] is not None:
            end = self._write([_event("sha256:" + "e" * 64, count)])
        return {
            **base,
            "status": "completed",
            "error_code": None,
            "datasets": datasets,
            "end_parts": end,
        }


class Harness:
    def __init__(self, root: Path) -> None:
        self.folder = root / "encargos-vista"
        self.cache = root / "cache"
        self.clock = Clock()
        self.backtest = FakeBacktest(self.folder, self.cache, self.clock)
        self.waits = 0
        self.objects = ObjectCache(self.cache)

    def jobs(self) -> vj.ViewJobs:
        def counted() -> None:
            self.waits += 1

        return vj.ViewJobs(
            folder=self.folder,
            cache_root=self.cache,
            version=VERSION,
            clock=self.clock,
            sleep=self.backtest.sleep,
            on_wait=counted,
        )

    def publish(self, *refs: DatasetRef) -> None:
        """El manifiesto de cada dataset en la caché de objetos, como lo deja `fetch_datasets`."""
        for ref in refs:
            core = {
                "quality_profile_id": f"perfil-{ref.sequence}",
                "quality_profile_sha256": "ab" * 32,
            }
            self.objects.add(ref.manifest_key, canonical_json({"manifest_core": core}))

    def files(self) -> list[str]:
        return sorted(
            str(path.relative_to(self.folder)) for path in self.folder.rglob("*") if path.is_file()
        )


@pytest.fixture
def harness(tmp_path: Path) -> Harness:
    return Harness(tmp_path)


LOG_1: Final = (_ref(1, 0, 1), _ref(1, 2, 3), _ref(1, 4, 4))
LOG_2: Final = (_ref(2, 0, 2),)


def _events(harness: Harness, views: tuple[DatasetView, ...]) -> list[list[str]]:
    """Los precios de los ticks de cada vista, leídos de la caché."""
    series = harness.jobs().series
    return [
        [item.price for item in series.view_inputs(view) if isinstance(item, hs.ViewTickInput)]
        for view in views
    ]


def test_pide_la_vista_de_cada_log_con_su_final_y_la_guarda(harness: Harness) -> None:
    harness.publish(*LOG_1, *LOG_2)
    views = harness.jobs().views(LOG_1 + LOG_2)
    first, second = harness.backtest.jobs
    # Un encargo por log, con el final del log 1 desde el primer dataset del log 2.
    assert [item["dataset_id"] for item in first["datasets"]] == [ref.dataset_id for ref in LOG_1]
    assert first["resume"] is None and first["version"] == VERSION
    assert first["next_log_first"]["dataset_id"] == LOG_2[0].dataset_id
    assert second["next_log_first"] is None
    for job in (first, second):
        assert load_validator("research-view-job").errors(job) == []
    assert [(view.sequence, view.log_number, len(view.parts)) for view in views] == [
        ("R_100", 1, 1),
        ("R_100", 1, 1),
        ("R_100", 1, 2),
        ("R_100", 2, 1),
    ]
    assert {view.profile.id for view in views} == {"perfil-R_100"}
    assert _events(harness, views) == [
        ["1000.5", "1001.5"],
        ["1002.5", "1003.5"],
        ["1004.5", "1005.5", "1006.5"],
        ["1000.5", "1001.5"],
    ]
    # Lo que deja buoh-backtest se borra al guardarlo; queda el encargo de `preparando/` movido.
    assert harness.files() == []
    assert harness.waits == 2
    # Con la caché, no pide nada más y da lo mismo.
    assert harness.jobs().views(LOG_1 + LOG_2) == views
    assert len(harness.backtest.jobs) == 2


def test_un_log_largo_va_en_varios_encargos_que_siguen_su_estado(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(vj, "MAX_DATASETS", 2)
    log = tuple(_ref(1, index, index) for index in range(5))
    harness.publish(*log)
    views = harness.jobs().views(log)
    jobs = harness.backtest.jobs
    assert [len(job["datasets"]) for job in jobs] == [2, 2, 1]
    assert [job["resume"] and job["resume"]["dataset"]["dataset_id"] for job in jobs] == [
        None,
        log[1].dataset_id,
        log[3].dataset_id,
    ]
    assert [prices[0] for prices in _events(harness, views)] == [
        f"{1000 + 2 * index}.5" for index in range(5)
    ]


def test_un_dataset_nuevo_sigue_desde_el_ultimo_de_la_cache(harness: Harness) -> None:
    harness.publish(*LOG_1, *LOG_2)
    before = harness.jobs().views(LOG_1[:2])
    # El log 1 sigue, y después empieza el log 2.
    after = harness.jobs().views(LOG_1 + LOG_2)
    resumed = harness.backtest.jobs[1]
    assert resumed["resume"]["dataset"]["dataset_id"] == LOG_1[1].dataset_id
    assert [item["dataset_id"] for item in resumed["datasets"]] == [LOG_1[2].dataset_id]
    assert after[:2] == before
    assert _events(harness, after)[2] == ["1004.5", "1005.5", "1006.5"]
    # Sin datasets nuevos en el log 2, solo su final, cuando empieza el log 3.
    harness.backtest.jobs.clear()
    ended = (_ref(3, 0, 0),)
    harness.publish(*ended)
    harness.jobs().views(LOG_1 + LOG_2 + ended)
    (only_end, log_3) = harness.backtest.jobs
    assert only_end["datasets"] == [] and only_end["resume"]["dataset"]["dataset_id"] == (
        LOG_2[0].dataset_id
    )
    assert only_end["next_log_first"]["dataset_id"] == ended[0].dataset_id
    assert log_3["resume"] is None


def test_una_parte_borrada_de_la_cache_se_vuelve_a_pedir_desde_el_dataset_anterior(
    harness: Harness,
) -> None:
    harness.publish(*LOG_1)
    views = harness.jobs().views(LOG_1)
    for part in views[1].parts:
        (harness.cache / "vista-1" / f"{part.object_sha256}.npz").unlink()
    assert harness.jobs().views(LOG_1) == views
    again = harness.backtest.jobs[-1]
    assert again["resume"]["dataset"]["dataset_id"] == LOG_1[0].dataset_id
    assert len(again["datasets"]) == 2


def test_un_encargo_interrumpido_se_repite_una_vez(harness: Harness) -> None:
    harness.publish(*LOG_2)
    harness.backtest.failures = ["interrupted"]
    harness.jobs().views(LOG_2)
    assert len(harness.backtest.jobs) == 2
    harness.backtest.jobs.clear()
    harness.backtest.failures = ["interrupted", "interrupted"]
    with pytest.raises(vj.ViewJobError) as error:
        harness.jobs().views((_ref(5, 0, 0),))
    assert error.value.code == "interrupted"
    assert len(harness.backtest.jobs) == 2


@pytest.mark.parametrize("code", ["out_of_memory", "log_not_derivable", "timeout", "job_invalid"])
def test_un_encargo_fallido_da_su_codigo_sin_repetirse(harness: Harness, code: str) -> None:
    harness.publish(*LOG_2)
    harness.backtest.failures = [code]
    with pytest.raises(vj.ViewJobError) as error:
        harness.jobs().views(LOG_2)
    assert error.value.code == code
    assert len(harness.backtest.jobs) == 1
    assert harness.files() == []


def test_sin_resultado_en_su_plazo_quita_el_encargo_y_da_timeout(harness: Harness) -> None:
    harness.publish(*LOG_2)
    harness.backtest.enabled = False
    start = harness.clock.now
    with pytest.raises(vj.ViewJobError) as error:
        harness.jobs().views(LOG_2)
    assert error.value.code == "timeout"
    assert harness.clock.now - start >= vj.JOB_DEADLINE_MS
    assert harness.files() == []


@pytest.mark.parametrize(
    ("edit", "code"),
    [
        (lambda result: result.update(job_sha256="0" * 64), "internal"),
        (lambda result: result.update(extra=1), "internal"),
        (lambda result: result.update(error_code="internal"), "internal"),
        (lambda result: result["datasets"].reverse(), "internal"),
        (lambda result: result.update(end_parts=[]), "internal"),
        (lambda result: result["datasets"][0]["parts"][0].update(part_index=1), "internal"),
        (
            lambda result: result["datasets"][0]["parts"][0].update(row_count=3),
            "part_integrity_failed",
        ),
        (
            lambda result: result["datasets"][0]["parts"][0].update(object_bytes=7),
            "part_integrity_failed",
        ),
        (
            lambda result: result["datasets"][0].update(saved_sha256="0" * 64),
            "part_integrity_failed",
        ),
        (lambda result: result["datasets"][0].update(saved_bytes=1), "part_integrity_failed"),
    ],
)
def test_un_resultado_que_no_es_el_del_encargo_no_entra_en_la_cache(
    harness: Harness, edit: Callable[[dict[str, Any]], None], code: str
) -> None:
    harness.publish(*LOG_1)
    harness.backtest.edit = edit
    with pytest.raises(vj.ViewJobError) as error:
        harness.jobs().views(LOG_1[:2])
    assert error.value.code == code
    assert (
        not (harness.cache / vj.INDEX).exists() or list((harness.cache / vj.INDEX).iterdir()) == []
    )
    # Sin su resultado, la vuelta siguiente vuelve a dejar el encargo, y ya entra.
    job_sha256 = hashlib.sha256(canonical_json(harness.backtest.jobs[0])).hexdigest()
    assert not (harness.folder / vj.RESULTS / f"{job_sha256}.json").exists()
    harness.backtest.edit = None
    assert len(harness.jobs().views(LOG_1[:2])) == 2
    assert len(harness.backtest.jobs) == 2


def test_un_estado_que_no_es_el_de_su_sha256_no_entra_en_la_cache(harness: Harness) -> None:
    harness.publish(*LOG_2)
    results = harness.folder / vj.RESULTS

    def renamed(result: dict[str, Any]) -> None:
        item = result["datasets"][0]
        other = "f" * 64
        (results / f"{item['saved_sha256']}.estado.json").rename(results / f"{other}.estado.json")
        item["saved_sha256"] = other

    harness.backtest.edit = renamed
    with pytest.raises(vj.ViewJobError) as error:
        harness.jobs().views(LOG_2)
    assert error.value.code == "part_integrity_failed"
    assert not (harness.cache / vj.STATES / f"{'f' * 64}.json").exists()


def test_otra_version_instalada_no_usa_la_vista_de_la_cache(harness: Harness) -> None:
    harness.publish(*LOG_2)
    harness.jobs().views(LOG_2)
    other = vj.ViewJobs(
        folder=harness.folder,
        cache_root=harness.cache,
        version="b" * 40,
        clock=harness.clock,
        sleep=harness.backtest.sleep,
    )
    other.views(LOG_2)
    assert [job["version"] for job in harness.backtest.jobs] == [VERSION, "b" * 40]


def test_con_su_encargo_ya_dejado_no_toca_los_resultados(harness: Harness) -> None:
    """Un motor que se cortó dejó el encargo, y `buoh-backtest` puede estar escribiendo ya sus
    partes: el motor que vuelve no borra nada de `resultados/` y espera el resultado."""
    harness.publish(*LOG_2)
    job = {
        "schema_version": "1.0.0",
        "version": VERSION,
        "resume": None,
        "datasets": [vj._manifest(LOG_2[0])],
        "next_log_first": None,
    }
    data = canonical_json(job)
    (harness.folder / vj.JOBS / f"{hashlib.sha256(data).hexdigest()}.json").write_bytes(data)
    writing = harness.folder / vj.RESULTS / f"{'5' * 64}.ndjson.gz"
    writing.write_bytes(b"x")
    harness.jobs().views(LOG_2)
    assert writing.exists()
    assert len(harness.backtest.jobs) == 1


@pytest.mark.parametrize("change", ["logical_sha256", "row_count", "missing"])
def test_una_parte_que_ya_esta_en_la_cache_se_comprueba_igual(
    harness: Harness, change: str
) -> None:
    """Con la parte ya en la caché, lo que el índice guarda de ella sale de comprobarla, no de lo
    que dice el resultado."""
    harness.publish(*LOG_2)
    harness.jobs().views(LOG_2)
    other = _ref(7, 0, 0)
    harness.publish(other)
    results = harness.folder / vj.RESULTS
    cached = harness.backtest.jobs[0]["datasets"][0]["dataset_id"]

    def same_part(result: dict[str, Any]) -> None:
        # La parte del log 7 dice ser la del log 2, que la caché ya tiene.
        data, part = _part([_event(cached, offset) for offset in range(2)], 0)
        (results / f"{result['datasets'][0]['parts'][0]['object_sha256']}.ndjson.gz").unlink()
        if change == "missing":
            (results / f"{part['object_sha256']}.ndjson.gz").unlink(missing_ok=True)
        else:
            (results / f"{part['object_sha256']}.ndjson.gz").write_bytes(data)
            part[change] = "0" * 64 if change == "logical_sha256" else 3
        result["datasets"][0]["parts"] = [part]

    harness.backtest.edit = same_part
    with pytest.raises(vj.ViewJobError) as error:
        harness.jobs().views((other,))
    assert error.value.code == "part_integrity_failed"


def test_con_su_resultado_ya_escrito_no_borra_nada(harness: Harness) -> None:
    """`buoh-backtest` escribe el resultado antes de vaciar `en-curso/`: si llega entre la primera
    mirada del motor y la limpieza, el motor no lo borra ni vuelve a dejar el encargo."""
    name = f"{'6' * 64}.json"
    result = harness.folder / vj.RESULTS / name
    part = harness.folder / vj.RESULTS / f"{'7' * 64}.ndjson.gz"
    result.write_bytes(b"{}")
    part.write_bytes(b"x")
    vj.leave_job(harness.folder, name, b"{}")
    assert result.exists() and part.exists()
    assert list((harness.folder / vj.JOBS).iterdir()) == []


def test_lo_que_no_es_un_archivo_normal_no_se_lee(harness: Harness) -> None:
    harness.publish(*LOG_2)
    results = harness.folder / vj.RESULTS

    def linked(result: dict[str, Any]) -> None:
        part = results / f"{result['datasets'][0]['parts'][0]['object_sha256']}.ndjson.gz"
        target = harness.folder.parent / "fuera.gz"
        part.rename(target)
        part.symlink_to(target)

    harness.backtest.edit = linked
    with pytest.raises(vj.ViewJobError) as error:
        harness.jobs().views(LOG_2)
    assert error.value.code == "part_integrity_failed"
    # Una carpeta en `encargos/` o en `resultados/` no detiene al motor.
    harness.backtest.edit = None
    (harness.folder / vj.JOBS / "carpeta").mkdir()
    (results / "carpeta").mkdir()
    assert len(harness.jobs().views(LOG_2)) == 1


def test_tras_un_reinicio_usa_el_resultado_que_ya_estaba(harness: Harness) -> None:
    harness.publish(*LOG_2)
    views = harness.jobs().views(LOG_2)
    # Otro motor, con otra caché, se cortó después de dejar el mismo encargo: su resultado ya
    # está en `resultados/`, y lo usa sin dejar otro encargo ni esperar.
    other = Harness(harness.folder.parent / "otro")
    other.publish(*LOG_2)
    data = canonical_json(harness.backtest.jobs[0])
    (other.folder / vj.JOBS / f"{hashlib.sha256(data).hexdigest()}.json").write_bytes(data)
    other.backtest.sleep(0)
    other.backtest.enabled = False
    assert other.jobs().views(LOG_2) == views
    assert other.waits == 0
    assert other.files() == []


def test_deja_un_encargo_a_la_vez_y_limpia_los_restos(harness: Harness) -> None:
    harness.publish(*LOG_2)
    stale_job = harness.folder / vj.JOBS / f"{'1' * 64}.json"
    stale_job.write_bytes(b"{}")
    stale_part = harness.folder / vj.RESULTS / f"{'2' * 64}.ndjson.gz"
    stale_part.write_bytes(b"x")
    harness.jobs().views(LOG_2)
    assert not stale_job.exists() and not stale_part.exists()
    # Con un encargo en curso, no toca los resultados: pueden ser los suyos.
    running = harness.folder / vj.RUNNING / f"{'3' * 64}.json"
    running.write_bytes(b"{}")
    stale_part.write_bytes(b"x")
    harness.publish(_ref(6, 0, 0))
    harness.jobs().views((_ref(6, 0, 0),))
    assert stale_part.exists()


def test_los_ejemplos_del_contrato_valen_en_python() -> None:
    assert load_validator("research-view-job").errors(CONTRACTS["job"]) == []
    for name in ("result", "failed"):
        assert load_validator("research-view-job-result").errors(CONTRACTS[name]) == []
        assert vj.result_rule_errors(CONTRACTS[name]) == []
    assert hashlib.sha256(canonical_json(CONTRACTS["job"])).hexdigest() == CONTRACTS["job_sha256"]
    wrong = copy.deepcopy(CONTRACTS["result"])
    wrong["error_code"] = "internal"
    wrong["end_parts"][0]["part_index"] = 2
    assert vj.result_rule_errors(wrong) == [
        "Solo un encargo fallido lleva su código.",
        "Las partes van en orden, desde 0.",
    ]
    failed = copy.deepcopy(CONTRACTS["failed"])
    failed["end_parts"] = []
    assert vj.result_rule_errors(failed) == ["Un encargo fallido no da partes."]


def test_una_secuencia_a_la_vez(harness: Harness) -> None:
    with pytest.raises(ValueError, match="una secuencia"):
        harness.jobs().views((LOG_2[0], _ref(1, 0, 0, "frxXAUUSD")))
