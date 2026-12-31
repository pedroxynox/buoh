"""La repetición de las finalistas, del lado del motor (PR 5d de ADR-0024 §12; ADR-0024 §6, §9 y
§10): los `BacktestSpec` de cada finalista y de sus variantes, los encargos de como mucho 50, la
paridad, la subida a `permanente/` y el registro, los fallos de systemd con el resultado que escribe
el motor, y lo que deja `buoh-backtest` tratado como dato no confiable. Aquí `buoh-backtest` es
falso: corre cada encargo al dormir el motor y deja un `BacktestResult` por backtest, con el de los
contratos como plantilla."""

import copy
import dataclasses
import gzip
import hashlib
import json
from collections.abc import Callable
from pathlib import Path
from typing import Any, Final

import pytest

from buoh_research import decisions as dec
from buoh_research import evidence as ef
from buoh_research import replay as rp
from buoh_research import view_jobs as vj
from buoh_research.api_client import ApiRejectedError, ApiUnavailableError
from buoh_research.contracts import canonical_json, load_validator, strategy_version_id
from buoh_research.retry import Retrying
from buoh_research.service import utc_text
from buoh_research.view import instant_ms
from tests.vectors import REPO_ROOT

FIXTURES: Final = REPO_ROOT / "packages" / "contracts" / "test" / "fixtures"
with (FIXTURES / "backtest-contracts.json").open("rb") as _file:
    _BACKTEST: Final[dict[str, Any]] = json.load(_file)
TEMPLATE: Final[dict[str, Any]] = _BACKTEST["result"]
with (REPO_ROOT / "test-vectors" / "strategy-definition" / "v1" / "valid.json").open("rb") as _f:
    _VALID: Final[dict[str, Any]] = json.load(_f)[0]["definition"]
VERSION: Final = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678"
SEARCH_ID: Final = "sha256:" + "9" * 64
ENVIRONMENT: Final = {
    "cpu_model": "AMD EPYC Processor",
    "node_version": "v24.22.0",
    "packages": [{"name": "@buoh/backtest", "version": "0.0.0"}],
    "runner": "vps",
}
#: El hash lógico de las decisiones de la plantilla, el que da Python cuando coinciden.
TEMPLATE_SHA: Final = dec.result_decisions_logical_sha256(TEMPLATE)
#: Una familia de la serie del mercado, como la da la API.
FAMILY: Final = {
    "n": 120,
    "statistics": {"count": 100, "sum_micros": "5000000", "sum_squares_micros": "900000000000"},
}


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _definitions() -> list[dict[str, Any]]:
    """Definiciones distintas, de la de los vectores con otro número de candidata."""
    definitions = []
    for number in range(12):
        definition = copy.deepcopy(_VALID)
        definition["origin"]["candidate_number"] = number
        definitions.append(definition)
    return definitions


DEFINITIONS: Final = _definitions()


def _search_spec(latency: int = 1000, symbol: str = "R_100") -> dict[str, Any]:
    sequences = ["R_100", "lotes_cotizaciones", "lotes_horarios"]
    roles = [("market", symbol), ("shuffled", symbol)]
    if symbol == "frxXAUUSD":
        sequences = ["frxXAUUSD", "lotes_cotizaciones", "lotes_horarios"]
        roles.append(("r_100", "R_100"))
    return {
        "execution": {"latency_ms": latency, "cost_scale": "1"},
        "period": {"from_utc": "2026-11-01T00:00:00.000Z", "to_utc": "2026-11-30T00:00:00.000Z"},
        "windows": {
            "train": {"from_utc": "2026-11-02T00:00:00.000Z", "to_utc": "2026-11-20T00:00:00.000Z"},
            "validation": {
                "from_utc": "2026-11-20T00:00:00.000Z",
                "to_utc": "2026-11-30T00:00:00.000Z",
            },
        },
        "series": [
            {
                "role": role,
                "symbol": name,
                "sequences": sorted(
                    ["R_100", "lotes_cotizaciones", "lotes_horarios"]
                    if role == "r_100"
                    else sequences
                ),
            }
            for role, name in roles
        ],
    }


def _manifest(sequence: str, log: int, segment: int) -> dict[str, Any]:
    name = f"{sequence}-{log}-{segment}"
    return {
        "dataset_id": "sha256:" + _sha(name.encode()),
        "sequence": sequence,
        "log_number": log,
        "first_segment": segment,
        "last_segment": segment,
        "manifest_key": f"datasets/manifests/{_sha(name.encode())}.json",
        "manifest_document_sha256": _sha(b"doc-" + name.encode()),
        "manifest_object_bytes_sha256": _sha(b"doc-" + name.encode()),
    }


def _registration(symbol: str = "R_100") -> dict[str, Any]:
    datasets = [
        _manifest("R_100", 1, 0),
        _manifest("R_100", 1, 1),
        _manifest("lotes_cotizaciones", 1, 0),
        _manifest("lotes_horarios", 1, 0),
    ]
    if symbol == "frxXAUUSD":
        datasets.insert(0, _manifest("frxXAUUSD", 1, 0))
    series: dict[str, list[str]] = {}
    for item in datasets:
        series.setdefault(item["sequence"], []).append(item["dataset_id"])
    return {
        "search_id": SEARCH_ID,
        "datasets": datasets,
        "dataset_set": {
            "series": [
                {"sequence": name, "dataset_ids": ids} for name, ids in sorted(series.items())
            ]
        },
    }


#: Lo que midió la búsqueda de cada finalista en validación: pasa la muestra mínima.
MEASURED: Final = rp.Measured(market_days=30, trade_count=30, metric_micros=300_000)


def _plan(*hashes: tuple[str | None, str | None]) -> rp.ReplayPlan:
    return rp.ReplayPlan(
        SEARCH_ID,
        tuple(
            rp.FinalistPlan(
                index,
                strategy_version_id(DEFINITIONS[index]),
                DEFINITIONS[index],
                train,
                valid,
                measured=MEASURED,
            )
            for index, (train, valid) in enumerate(hashes)
        ),
    )


def _base_then_variants(backtests: tuple[rp.Backtest, ...]) -> list[str]:
    """Las identidades en el orden de los dos pasos: la base de cada finalista y después sus
    variantes, cada paso en el orden de las finalistas."""
    return [item.backtest_id for item in backtests if item.variant is None] + [
        item.backtest_id for item in backtests if item.variant is not None
    ]


class Clock:
    def __init__(self) -> None:
        self.now = 1_796_000_000_000

    def now_ms(self) -> int:
        return self.now


class FakeBacktest:
    """`buoh-backtest`, que corre los encargos de `encargos/` cuando el motor duerme."""

    def __init__(self, folder: Path, clock: Clock) -> None:
        self.folder, self.clock = folder, clock
        self.jobs: list[dict[str, Any]] = []
        # El código con el que falla cada encargo, en orden, antes de correr ninguno.
        self.failures: list[str] = []
        self.enabled = True
        # Lo que cambia en el resultado de un backtest, por su estrategia.
        self.results: dict[str, Callable[[dict[str, Any]], None]] = {}
        # Las partes que no deja, por su clase.
        self.skip_parts: set[str] = set()
        # El resultado neto en validación de cada estrategia en los filtros, por su versión (100
        # si no está), y lo que cambia en los filtros de cada finalista, por su validación.
        self.nets: dict[str, int | None] = {}
        self.filter_edits: dict[str, Callable[[dict[str, Any]], None]] = {}
        # Las operaciones y el resultado neto de cada `BacktestResult`, por su estrategia, o los de
        # `sample`: con ellos, la validación de una finalista pasa la muestra mínima.
        self.sample: tuple[int, int] = (30, 450)
        self.samples: dict[str, tuple[int, int]] = {}
        for name in (vj.JOBS, vj.RUNNING, vj.RESULTS):
            (folder / name).mkdir(parents=True, exist_ok=True)

    def sleep(self, seconds: float) -> None:
        self.clock.now += int(seconds * 1000)
        if not self.enabled:
            return
        for path in sorted((self.folder / vj.JOBS).iterdir()):
            running = self.folder / vj.RUNNING / path.name
            path.replace(running)
            data = running.read_bytes()
            assert _sha(data) == path.name.removesuffix(".json")
            assert canonical_json(json.loads(data)) == data
            job = json.loads(data)
            self.jobs.append(job)
            result = self._job(job, path.name.removesuffix(".json"))
            (self.folder / vj.RESULTS / path.name).write_bytes(canonical_json(result))
            running.unlink()

    def _write(self, name: str, data: bytes) -> None:
        (self.folder / vj.RESULTS / name).write_bytes(data)

    def _filters(self, job: dict[str, Any], out: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Los filtros de cada finalista, con el resultado neto de `nets` y lo demás fijo."""
        family = job["filters"]["family"]
        backtests = job["backtests"]

        def version(index: int) -> str:
            return str(backtests[index]["spec"]["strategy_version_id"])

        def net(index: int) -> int | None:
            return self.nets.get(version(index), 100)

        entries = []
        for candidate in job["filters"]["candidates"]:
            spec = backtests[candidate["validation"]]["spec"]
            start = instant_ms(spec["window_from_utc"])
            end = instant_ms(spec["window_to_utc"])
            third = (end - start) // (3 * 86_400_000) * 86_400_000
            entry: dict[str, Any] = {
                "backtest_id": out[candidate["validation"]]["backtest_id"],
                "daily_sharpe": {
                    "days": 30,
                    "kurtosis": "3.000000",
                    "sharpe": "0.300000",
                    "skewness": "0.000000",
                },
                "deflated_sharpe": {
                    "expected_max": "0.000000" if family["n"] == 1 else "0.100000",
                    "n": family["n"],
                    "value": "0.990000",
                    "variance": None if family["n"] == 1 else "0.010000",
                },
                "neighbors": [
                    {
                        "strategy_version_id": version(index),
                        "validation_net_result_cents": net(index),
                    }
                    for index in candidate["neighbors"]
                ],
                "sample": {"schedule_days": 30, "trades": 30},
                "subwindows": [
                    {"from_utc": utc_text(a), "net_result_cents": 10, "to_utc": utc_text(b)}
                    for a, b in (
                        (start, start + third),
                        (start + third, start + 2 * third),
                        (start + 2 * third, end),
                    )
                ],
                "variants": {
                    "cost_scale_1.5": net(candidate["cost_scale_1.5"]),
                    "latency_2000": net(candidate["latency_2000"]),
                },
            }
            entry["failed"] = ef.failed_of(entry)
            edit = self.filter_edits.get(entry["backtest_id"])
            if edit is not None:
                edit(entry)
            entries.append(entry)
        return entries

    def _job(self, job: dict[str, Any], sha256: str) -> dict[str, Any]:
        base: dict[str, Any] = {"schema_version": job["schema_version"], "job_sha256": sha256}
        if job["schema_version"] == "1.1.0":
            base["filters"] = None
        if self.failures:
            code = self.failures.pop(0)
            return {**base, "status": "failed", "error_code": code, "backtests": []}
        assert load_validator("research-backtest-job").errors(job) == []
        series: list[dict[str, Any]] = []
        for item in job["datasets"]:
            if not series or series[-1]["sequence"] != item["sequence"]:
                series.append({"sequence": item["sequence"], "dataset_ids": []})
            series[-1]["dataset_ids"].append(item["dataset_id"])
        out = []
        for item in job["backtests"]:
            assert strategy_version_id(item["definition"]) == item["spec"]["strategy_version_id"]
            spec = {**item["spec"], "series": series}
            backtest_id = "sha256:" + _sha(canonical_json(spec))
            result = copy.deepcopy(TEMPLATE)
            result["backtest_id"] = backtest_id
            trades, net = self.samples.get(item["spec"]["strategy_version_id"], self.sample)
            result["metrics"].update(trade_count=trades, net_result_cents=net)
            edit = self.results.get(item["spec"]["strategy_version_id"])
            if edit is not None:
                edit(result)
            for part in result["parts"]:
                data = gzip.compress(f"{backtest_id}-{part['part_class']}".encode(), mtime=0)
                part.update(object_sha256=_sha(data), object_bytes=len(data))
                if part["part_class"] not in self.skip_parts:
                    self._write(f"{part['object_sha256']}.ndjson.gz", data)
            raw = canonical_json(result)
            self._write(f"{_sha(raw)}.resultado.json", raw)
            out.append(
                {"backtest_id": backtest_id, "result_sha256": _sha(raw), "result_bytes": len(raw)}
            )
        if job["schema_version"] == "1.1.0" and job["filters"] is not None:
            base["filters"] = self._filters(job, out)
        return {**base, "status": "completed", "error_code": None, "backtests": out}


class Bucket:
    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}

    def put_if_absent(self, key: str, data: bytes) -> bool:
        if key in self.objects:
            assert self.objects[key] == data
            return False
        self.objects[key] = data
        return True


class Api:
    """La ruta de los backtests: registra cada uno una vez, como la API."""

    def __init__(self) -> None:
        self.registered: dict[str, dict[str, Any]] = {}
        self.calls: list[dict[str, Any]] = []
        self.failures: list[Exception] = []

    def register_backtest(self, body: Any) -> tuple[dict[str, Any], bool]:
        self.calls.append(dict(body))
        if self.failures:
            raise self.failures.pop(0)
        assert load_validator("research-backtest").errors(body) == []
        existing = self.registered.get(body["backtest_id"])
        if existing is not None and existing != body:
            raise ApiRejectedError(422, "backtest_rejected", reason="already_registered")
        self.registered[body["backtest_id"]] = dict(body)
        return dict(body), existing is None


class Harness:
    def __init__(self, root: Path) -> None:
        self.folder = root / "encargos"
        self.clock = Clock()
        self.backtest = FakeBacktest(self.folder, self.clock)
        self.bucket = Bucket()
        self.api = Api()
        self.codes: list[str] = []
        self.sleeps: list[float] = []
        self.prepared: list[list[str]] = []
        self.saved: list[bytes] = []

    def replayer(self) -> rp.Replayer:
        def sleep(seconds: float) -> None:
            self.sleeps.append(seconds)
            self.backtest.sleep(seconds)

        return rp.Replayer(
            folder=self.folder,
            version=VERSION,
            clock=self.clock,
            sleep=sleep,
            api=self.api,
            bucket=self.bucket,
            retrying=Retrying(sleep=self.sleeps.append, on_error=self.codes.append),
            environment=ENVIRONMENT,
            prepare=lambda refs: self.prepared.append([ref.dataset_id for ref in refs]),
        )

    def replay(
        self, plan: rp.ReplayPlan, spec: dict[str, Any] | None = None, symbol: str = "R_100"
    ) -> rp.ReplayPlan:
        return self.replayer().replay(
            spec or _search_spec(symbol=symbol),
            _registration(symbol),
            plan,
            lambda done: self.saved.append(done.document()),
        )

    def files(self) -> list[str]:
        return sorted(
            str(path.relative_to(self.folder)) for path in self.folder.rglob("*") if path.is_file()
        )


@pytest.fixture
def harness(tmp_path: Path) -> Harness:
    return Harness(tmp_path)


# -- Los BacktestSpec


def test_cada_finalista_tiene_su_entrenamiento_su_validacion_y_cuatro_variantes() -> None:
    spec, registration = _search_spec(), _registration()
    backtests = rp.finalist_backtests(spec, registration, _plan(("a" * 64, "b" * 64)))
    validator = load_validator("backtest-spec")
    assert [(item.window, item.variant) for item in backtests] == [
        ("train", None),
        ("validation", None),
        ("validation", "cost_scale_1.5"),
        ("validation", "cost_scale_2"),
        ("validation", "latency_0"),
        ("validation", "latency_2000"),
    ]
    assert [
        (item.spec["execution"]["latency_ms"], item.spec["execution"]["cost_scale"])
        for item in backtests
    ] == [(1000, "1"), (1000, "1"), (1000, "1.5"), (1000, "2"), (0, "1"), (2000, "1")]
    assert [item.python_sha256 for item in backtests] == ["a" * 64, "b" * 64, *[None] * 4]
    for item in backtests:
        assert validator.errors(item.spec) == []
        assert item.backtest_id == "sha256:" + _sha(canonical_json(item.spec))
        assert item.spec["indicators_from_utc"] == spec["period"]["from_utc"]
        window = spec["windows"][item.window]
        assert (item.spec["window_from_utc"], item.spec["window_to_utc"]) == (
            window["from_utc"],
            window["to_utc"],
        )
        assert item.spec["strategy_version_id"] == strategy_version_id(item.definition)
        assert item.spec["series"] == registration["dataset_set"]["series"]
    assert len({item.backtest_id for item in backtests}) == 6


@pytest.mark.parametrize("latency", [0, 2000])
def test_con_una_latencia_de_0_o_2000_esa_variante_es_la_validacion(latency: int) -> None:
    backtests = rp.finalist_backtests(
        _search_spec(latency), _registration(), _plan(("a" * 64, "b" * 64))
    )
    other = 2000 if latency == 0 else 0
    assert [(item.window, item.variant) for item in backtests] == [
        ("train", None),
        ("validation", None),
        ("validation", "cost_scale_1.5"),
        ("validation", "cost_scale_2"),
        ("validation", f"latency_{other}"),
    ]
    assert backtests[1].spec["execution"] == {"cost_scale": "1", "latency_ms": latency}


def test_la_serie_del_oro_no_lleva_r_100() -> None:
    registration = _registration("frxXAUUSD")
    (backtest, *_rest) = rp.finalist_backtests(
        _search_spec(symbol="frxXAUUSD"), registration, _plan((None, None))
    )
    assert [item["sequence"] for item in backtest.spec["series"]] == [
        "frxXAUUSD",
        "lotes_cotizaciones",
        "lotes_horarios",
    ]
    datasets = rp.job_datasets(_search_spec(symbol="frxXAUUSD"), registration)
    assert {ref.sequence for ref in datasets} == {
        "frxXAUUSD",
        "lotes_cotizaciones",
        "lotes_horarios",
    }


def test_el_plan_se_guarda_y_se_lee_igual() -> None:
    plan = _plan(("a" * 64, None), (None, "b" * 64))
    plan.done["sha256:" + "1" * 64] = "match"
    document = json.loads(plan.document())
    again = rp.ReplayPlan.of(document)
    assert again == plan
    assert again.document() == plan.document()
    # Con las vecinas, la familia y los filtros (PR 6b de ADR-0025 §15).
    filtered = _plan(("a" * 64, "b" * 64))
    filtered.finalists = (
        dataclasses.replace(filtered.finalists[0], neighbors=(DEFINITIONS[5], DEFINITIONS[6])),
    )
    filtered.family_state = "ready"
    filtered.family = FAMILY
    filtered.filters = {"sha256:" + "2" * 64: {"failed": []}, "sha256:" + "3" * 64: None}
    filtered.unusable = {"sha256:" + "4" * 64}
    # Con la muestra de cada validación repetida y las finalistas solas (PR de la repetición).
    filtered.samples = {"sha256:" + "5" * 64: rp.Sample(30, -7), "sha256:" + "6" * 64: None}
    filtered.alone = {"base": {0}, "variants": set()}
    assert rp.ReplayPlan.of(json.loads(filtered.document())) == filtered
    unmeasured = _plan(("a" * 64, "b" * 64))
    unmeasured.finalists = (dataclasses.replace(unmeasured.finalists[0], measured=None),)
    assert rp.ReplayPlan.of(json.loads(unmeasured.document())) == unmeasured
    first = document["finalists"][0]
    for broken in (
        {**document, "format_version": 2},
        {key: value for key, value in document.items() if key != "samples"},
        {**document, "samples": {"1": None}},
        {**document, "samples": {"sha256:" + "5" * 64: {"trade_count": -1, "net_result_cents": 0}}},
        {**document, "samples": {"sha256:" + "5" * 64: {"trade_count": 3}}},
        {**document, "alone": {"base": [7], "variants": []}},
        {**document, "alone": {"base": []}},
        {**document, "finalists": [{**first, "measured": {"market_days": 1}}]},
        {
            **document,
            "finalists": [
                {**first, "measured": {"market_days": -1, "metric_micros": 0, "trade_count": 0}}
            ],
        },
        {**document, "finalists": [{k: v for k, v in first.items() if k != "measured"}]},
        {**document, "format_version": 1},
        {**document, "family_state": "ready"},
        {**document, "family": FAMILY},
        {**document, "filters": {"1": None}},
        {**document, "unusable": ["1"]},
        {
            **document,
            "finalists": [{**document["finalists"][0], "neighbors": [{"strategy_id": "x"}]}],
        },
        {**document, "done": {"sha256:" + "1" * 64: "maybe"}},
        {
            **document,
            "finalists": [
                {**document["finalists"][0], "strategy_version_id": "sha256:" + "0" * 64}
            ],
        },
        {key: value for key, value in document.items() if key != "done"},
    ):
        with pytest.raises(ValueError):
            rp.ReplayPlan.of(broken)


def test_el_entorno_de_un_resultado_del_motor_es_el_de_apps_backtest(tmp_path: Path) -> None:
    cpu = tmp_path / "cpuinfo"
    cpu.write_text("processor\t: 0\nmodel name\t: AMD EPYC\u00ae Processor\n", encoding="utf-8")
    environment = rp.backtest_environment(cpu_info=cpu)
    assert environment["runner"] == "vps"
    assert environment["cpu_model"] == "AMD EPYC? Processor"
    root = json.loads((REPO_ROOT / "package.json").read_text(encoding="utf-8"))
    assert environment["node_version"] == "v" + root["devEngines"]["runtime"]["version"]
    assert [item["name"] for item in environment["packages"]] == [
        "@buoh/backtest",
        "@buoh/contracts",
        "@buoh/domain",
        "@buoh/strategy-sdk",
    ]
    assert rp.backtest_environment(cpu_info=tmp_path / "no")["cpu_model"] == "unknown"


# -- La repetición


def _uploaded(harness: Harness, backtest: rp.Backtest, result_sha256: str) -> dict[str, Any]:
    """El `BacktestSpec`, el resultado y sus partes en `permanente/`, como los lee la API."""
    objects = harness.bucket.objects
    spec = objects["permanente/" + backtest.backtest_id.removeprefix("sha256:")]
    assert spec == canonical_json(backtest.spec)
    raw = objects["permanente/" + result_sha256]
    assert _sha(raw) == result_sha256
    result: dict[str, Any] = json.loads(raw)
    for part in result["parts"]:
        data = objects["permanente/" + part["object_sha256"]]
        assert (len(data), _sha(data)) == (part["object_bytes"], part["object_sha256"])
    return result


def test_repite_sube_y_registra_cada_backtest_con_su_paridad(harness: Harness) -> None:
    differs = "c" * 64
    plan = _plan((TEMPLATE_SHA, TEMPLATE_SHA), (TEMPLATE_SHA, differs), (None, TEMPLATE_SHA))
    done = harness.replay(plan)
    backtests = rp.finalist_backtests(_search_spec(), _registration(), plan)
    # Primero la base, el entrenamiento y la validación, y después las variantes de las que pasan
    # la muestra, aquí todas: un encargo de cada paso, sin filtros.
    assert [len(job["backtests"]) for job in harness.backtest.jobs] == [6, 12]
    assert {job["schema_version"] for job in harness.backtest.jobs} == {"1.0.0"}
    assert harness.prepared == [[item["dataset_id"] for item in _registration()["datasets"]]]
    calls = harness.api.calls
    assert [call["backtest_id"] for call in calls] == _base_then_variants(backtests)
    assert [call["parity"] for call in calls] == [
        *["match", "match"],
        *["match", "mismatch"],
        # Python pasó de sus límites y apps/backtest no: no dan lo mismo.
        *["mismatch", "match"],
        *["not_compared"] * 12,
    ]
    by_id = {item.backtest_id: item for item in backtests}
    backtests = tuple(by_id[call["backtest_id"]] for call in calls)
    for call, backtest in zip(calls, backtests, strict=True):
        assert call["search_id"] == SEARCH_ID
        result = _uploaded(harness, backtest, call["result_sha256"])
        assert result["backtest_id"] == backtest.backtest_id
    assert done.mismatch
    assert done.done == {call["backtest_id"]: call["parity"] for call in calls}
    assert rp.ReplayPlan.of(json.loads(harness.saved[-1])) == done
    # El motor borra el encargo y sus resultados locales.
    assert harness.files() == []


def test_cada_diferencia_se_avisa_antes_de_registrarla(harness: Harness) -> None:
    seen: list[int] = []
    replayer = harness.replayer()
    replayer.on_mismatch = lambda: seen.append(len(harness.api.calls))
    replayer.replay(
        _search_spec(),
        _registration(),
        _plan((TEMPLATE_SHA, "c" * 64), ("d" * 64, TEMPLATE_SHA)),
        lambda _done: None,
    )
    # La validación de la primera y el entrenamiento de la segunda, antes de su registro.
    assert seen == [1, 2]


@pytest.mark.parametrize("enabled", [True, False], ids=["completed", "timeout"])
def test_la_definicion_de_cada_finalista_se_guarda_antes_de_registrar_sus_repeticiones(
    harness: Harness, enabled: bool
) -> None:
    """ADR-0027 §6, «Las 5 finalistas», y §8: en JCS, en `permanente/estrategias/`, con el SHA-256
    de su contenido por nombre, que es el de su `strategy_version_id`, y una sola vez."""
    harness.backtest.enabled = enabled
    plan = _plan((TEMPLATE_SHA, TEMPLATE_SHA), (TEMPLATE_SHA, "c" * 64), (None, TEMPLATE_SHA))
    by_version = {finalist.strategy_version_id: finalist.definition for finalist in plan.finalists}
    puts: list[str] = []
    put = harness.bucket.put_if_absent

    def counting(key: str, data: bytes) -> bool:
        puts.append(key)
        return put(key, data)

    def register(body: Any) -> tuple[dict[str, Any], bool]:
        spec = json.loads(harness.bucket.objects["permanente/" + body["backtest_id"][7:]])
        version = spec["strategy_version_id"]
        data = harness.bucket.objects["permanente/estrategias/" + version.removeprefix("sha256:")]
        assert data == canonical_json(by_version[version])
        assert "sha256:" + _sha(data) == version
        return Api.register_backtest(harness.api, body)

    harness.bucket.put_if_absent = counting  # type: ignore[method-assign]
    harness.api.register_backtest = register  # type: ignore[method-assign]
    harness.replay(plan)
    # Sin resultado, la base de cada una falla sola, tras el encargo de las tres: sin su muestra,
    # no hay variantes.
    assert len(harness.api.registered) == (18 if enabled else 6)
    strategies = [key for key in puts if key.startswith("permanente/estrategias/")]
    assert strategies == [
        "permanente/estrategias/" + finalist.strategy_version_id.removeprefix("sha256:")
        for finalist in plan.finalists
    ]


def test_un_resultado_fallido_de_apps_backtest_va_sin_comparar(harness: Harness) -> None:
    def failed(result: dict[str, Any]) -> None:
        result.update(_BACKTEST["failed"], backtest_id=result["backtest_id"])
        result["error_code"] = "result_too_large"

    harness.backtest.results[strategy_version_id(DEFINITIONS[0])] = failed
    done = harness.replay(_plan((TEMPLATE_SHA, None)))
    # Con su validación fallida no pasa la muestra: solo su base.
    assert [call["parity"] for call in harness.api.calls] == ["not_compared"] * 2
    assert list(done.samples.values()) == [None]
    assert not done.mismatch


def test_cada_encargo_lleva_como_mucho_tres_finalistas(harness: Harness) -> None:
    plan = _plan(*[(TEMPLATE_SHA, TEMPLATE_SHA)] * 7)
    harness.replay(plan)
    assert [len(job["backtests"]) for job in harness.backtest.jobs] == [6, 6, 2, 12, 12, 4]
    assert len(harness.api.registered) == 42
    assert len(harness.saved) == 6
    assert harness.prepared == [[item["dataset_id"] for item in _registration()["datasets"]]]


def test_lo_ya_hecho_no_se_repite(harness: Harness) -> None:
    plan = _plan(*[(TEMPLATE_SHA, TEMPLATE_SHA)] * 4)
    backtests = rp.finalist_backtests(_search_spec(), _registration(), plan)
    for item in backtests[:16]:
        plan.done[item.backtest_id] = "not_compared"
        if item.window == "validation" and item.variant is None:
            plan.samples[item.backtest_id] = rp.Sample(30, 1)
    harness.replay(plan)
    # La base de la cuarta, y después sus variantes y las dos que le faltan a la tercera.
    assert [len(job["backtests"]) for job in harness.backtest.jobs] == [2, 6]
    harness.backtest.jobs.clear()
    harness.prepared.clear()
    harness.replay(plan)
    assert harness.backtest.jobs == [] and harness.prepared == []


def test_un_resultado_que_quedo_de_un_motor_cortado_se_usa(harness: Harness) -> None:
    plan = _plan((TEMPLATE_SHA, TEMPLATE_SHA))
    calls = 0

    def crash(body: Any) -> tuple[dict[str, Any], bool]:
        nonlocal calls
        calls += 1
        if calls in {2, 5}:
            raise KeyboardInterrupt
        return harness.api.__class__.register_backtest(harness.api, body)

    harness.api.register_backtest = crash  # type: ignore[method-assign]
    with pytest.raises(KeyboardInterrupt):
        harness.replay(plan)
    assert len(harness.api.registered) == 1
    # Los archivos del encargo siguen: al volver, el motor usa el resultado sin otro encargo.
    with pytest.raises(KeyboardInterrupt):
        harness.replay(_plan((TEMPLATE_SHA, TEMPLATE_SHA)))
    assert len(harness.backtest.jobs) == 2
    assert len(harness.api.registered) == 2
    # Y lo mismo en el encargo de las variantes, con el plan guardado tras la base.
    harness.api.register_backtest = harness.api.__class__.register_backtest.__get__(harness.api)  # type: ignore[method-assign]
    harness.replay(rp.ReplayPlan.of(json.loads(harness.saved[-1])))
    assert len(harness.backtest.jobs) == 2
    assert len(harness.api.registered) == 6
    assert harness.files() == []


def test_un_encargo_interrumpido_se_repite_una_vez(harness: Harness) -> None:
    harness.backtest.failures = ["interrupted"]
    harness.replay(_plan((TEMPLATE_SHA, TEMPLATE_SHA)))
    # La base, dos veces, y las variantes.
    first, second, _variants = harness.backtest.jobs
    assert first == second
    assert [call["parity"] for call in harness.api.calls][:2] == ["match", "match"]
    assert len(harness.api.registered) == 6


@pytest.mark.parametrize(
    ("failures", "code"),
    [
        (["interrupted", "interrupted"], "interrupted"),
        (["out_of_memory"], "out_of_memory"),
        (["timeout"], "timeout"),
    ],
)
def test_un_fallo_de_systemd_deja_un_resultado_fallido_del_motor(
    harness: Harness, failures: list[str], code: str
) -> None:
    harness.backtest.failures = list(failures)
    plan = _plan((TEMPLATE_SHA, TEMPLATE_SHA))
    done = harness.replay(plan)
    # La base, fallida: sin su muestra, no hay variantes.
    backtests = rp.finalist_backtests(_search_spec(), _registration(), plan)[:2]
    assert [call["parity"] for call in harness.api.calls] == ["not_compared"] * 2
    for call, backtest in zip(harness.api.calls, backtests, strict=True):
        result = _uploaded(harness, backtest, call["result_sha256"])
        assert result == {
            "assumptions": None,
            "backtest_id": backtest.backtest_id,
            "environment": ENVIRONMENT,
            "error_code": code,
            "metrics": None,
            "parts": [],
            "schema_version": "1.0.0",
            "status": "failed",
        }
        assert load_validator("backtest-result").errors(result) == []
    assert not done.mismatch
    # Sin la muestra de su validación: el fallo es de la unidad, y no se sabe si pasa.
    assert done.samples == {}
    assert rp.sample_state(done, done.finalists[0], backtests[1].backtest_id) == "unknown"
    assert harness.files() == []


def test_sin_resultado_en_su_plazo_el_motor_da_timeout(harness: Harness) -> None:
    harness.backtest.enabled = False
    harness.replay(_plan((TEMPLATE_SHA, TEMPLATE_SHA)))
    assert harness.clock.now - 1_796_000_000_000 >= vj.JOB_DEADLINE_MS
    assert {call["parity"] for call in harness.api.calls} == {"not_compared"}
    results = [
        json.loads(harness.bucket.objects["permanente/" + call["result_sha256"]])
        for call in harness.api.calls
    ]
    assert {item["error_code"] for item in results} == {"timeout"}
    assert harness.files() == []


@pytest.mark.parametrize("code", ["job_invalid", "internal", "version_unsupported"])
def test_un_error_del_motor_no_deja_resultados(harness: Harness, code: str) -> None:
    harness.backtest.failures = [code]
    done = harness.replay(_plan((TEMPLATE_SHA, TEMPLATE_SHA)))
    assert harness.api.calls == []
    assert set(done.done.values()) == {"not_replayed"}
    assert harness.codes == ["internal"]
    assert not any(key.startswith("permanente/") for key in harness.bucket.objects)
    assert harness.files() == []


def test_una_parte_que_falta_deja_sin_repeticion_lo_que_queda(harness: Harness) -> None:
    harness.backtest.skip_parts = {"positions"}
    done = harness.replay(_plan((TEMPLATE_SHA, TEMPLATE_SHA)))
    assert harness.api.calls == []
    assert set(done.done.values()) == {"not_replayed"}
    assert harness.codes == ["internal"]
    assert harness.files() == []


@pytest.mark.parametrize(
    "edit",
    [
        lambda result: result.update(backtest_id="sha256:" + "0" * 64),
        lambda result: result["environment"].update(runner="api"),
        lambda result: result.update(status="failed"),
        lambda result: result.update(metrics="ninguna"),
    ],
)
def test_un_resultado_que_no_cumple_su_contrato_no_se_registra(
    harness: Harness, edit: Callable[[dict[str, Any]], None]
) -> None:
    harness.backtest.results[strategy_version_id(DEFINITIONS[0])] = edit
    done = harness.replay(_plan((TEMPLATE_SHA, TEMPLATE_SHA)))
    assert harness.api.calls == []
    assert set(done.done.values()) == {"not_replayed"}


def test_un_resultado_del_encargo_de_otros_backtests_no_se_usa(harness: Harness) -> None:
    original = harness.backtest._job

    def reordered(job: dict[str, Any], sha256: str) -> dict[str, Any]:
        result = original(job, sha256)
        result["backtests"].reverse()
        return result

    harness.backtest._job = reordered  # type: ignore[method-assign]
    done = harness.replay(_plan((TEMPLATE_SHA, TEMPLATE_SHA)))
    assert harness.api.calls == []
    assert set(done.done.values()) == {"not_replayed"}


def test_un_rechazo_422_sigue_con_el_siguiente_y_otro_fallo_sale(harness: Harness) -> None:
    harness.api.failures = [ApiRejectedError(422, "backtest_rejected", reason="already_registered")]
    done = harness.replay(_plan((TEMPLATE_SHA, TEMPLATE_SHA)))
    assert len(harness.api.calls) == 6 and len(harness.api.registered) == 5
    assert len(done.done) == 6
    assert harness.codes == ["api_rejected"]

    other = Harness(harness.folder.parent / "otro")
    other.api.failures = [ApiRejectedError(404, "not_found")]
    with pytest.raises(ApiRejectedError):
        other.replay(_plan((TEMPLATE_SHA, TEMPLATE_SHA)))


def test_un_fallo_pasajero_de_la_api_se_espera(harness: Harness) -> None:
    harness.api.failures = [ApiUnavailableError("network")]
    harness.replay(_plan((TEMPLATE_SHA, TEMPLATE_SHA)))
    assert len(harness.api.registered) == 6
    assert harness.codes == ["api_unavailable"]


# -- Con los filtros (PR 6b de ADR-0025 §15)


def _filtered(count: int, neighbors: int) -> rp.ReplayPlan:
    """Un plan de `count` finalistas, cada una con `neighbors` vecinas, con la familia."""
    plan = _plan(*[(TEMPLATE_SHA, TEMPLATE_SHA)] * count)
    others = [copy.deepcopy(_VALID) for _ in range(count * neighbors)]
    for index, definition in enumerate(others):
        definition["origin"]["candidate_number"] = 1000 + index
    plan.finalists = tuple(
        dataclasses.replace(
            finalist, neighbors=tuple(others[index * neighbors : (index + 1) * neighbors])
        )
        for index, finalist in enumerate(plan.finalists)
    )
    plan.family_state, plan.family = "ready", FAMILY
    return plan


def _with_base(
    plan: rp.ReplayPlan, backtests: tuple[rp.Backtest, ...], sample: rp.Sample | None
) -> None:
    """La base de cada finalista, ya repetida en `match`, con la muestra de su validación."""
    for item in backtests:
        if item.variant is None:
            plan.done[item.backtest_id] = "match"
            if item.window == "validation":
                plan.samples[item.backtest_id] = sample


def test_cada_finalista_va_entera_con_sus_vecinas_en_su_encargo() -> None:
    plan = _filtered(3, 24)
    backtests = rp.finalist_backtests(_search_spec(), _registration(), plan)
    # Primero, la base: el entrenamiento y la validación de cada una, sin filtros.
    [base] = rp.plan_jobs(plan, backtests)
    assert (base.phase, base.numbers, base.filters) == ("base", (0, 1, 2), None)
    assert [(item.window, item.variant) for item in base.backtests] == [
        ("train", None),
        ("validation", None),
    ] * 3
    _with_base(plan, backtests, rp.Sample(30, 1))
    jobs = rp.plan_jobs(plan, backtests)
    # La validación, sus 4 variantes y 24 vecinas: 29, así que no caben dos en un encargo de 50.
    assert [len(job.backtests) for job in jobs] == [29, 29, 29]
    job = jobs[0]
    chunk, filters, validations = job.backtests, job.filters, job.validations
    assert job.phase == "variants" and job.numbers == (0,)
    assert filters is not None
    assert filters["family"] == FAMILY
    [candidate] = filters["candidates"]
    assert chunk[candidate["validation"]].window == "validation"
    assert chunk[candidate["validation"]].variant is None
    assert chunk[candidate["cost_scale_1.5"]].variant == "cost_scale_1.5"
    assert chunk[candidate["latency_2000"]].variant == "latency_2000"
    assert [chunk[index].neighbor for index in candidate["neighbors"]] == [True] * 24
    assert [chunk[index].definition for index in candidate["neighbors"]] == list(
        plan.finalists[0].neighbors
    )
    # Cada vecina es la validación con otra estrategia.
    for index in candidate["neighbors"]:
        spec = dict(chunk[index].spec)
        assert spec.pop("strategy_version_id") == strategy_version_id(chunk[index].definition)
        assert {**spec, "strategy_version_id": plan.finalists[0].strategy_version_id} == (
            chunk[candidate["validation"]].spec
        )
    assert validations == (chunk[candidate["validation"]].backtest_id,)
    # Con 10 vecinas caben tres finalistas por encargo, como mucho.
    small = _filtered(4, 10)
    found = rp.finalist_backtests(_search_spec(), _registration(), small)
    _with_base(small, found, rp.Sample(30, 1))
    assert [len(job.backtests) for job in rp.plan_jobs(small, found)] == [45, 15]


def test_con_una_busqueda_de_2000_ms_su_variante_de_latencia_es_la_validacion() -> None:
    plan = _filtered(1, 2)
    spec = _search_spec(latency=2000)
    backtests = rp.finalist_backtests(spec, _registration(), plan)
    _with_base(plan, backtests, rp.Sample(30, 1))
    [job] = rp.plan_jobs(plan, backtests)
    assert job.filters is not None
    [candidate] = job.filters["candidates"]
    assert candidate["latency_2000"] == candidate["validation"]
    assert len(job.backtests) == 4 + 2


def test_repite_con_los_filtros_sin_subir_ni_registrar_las_vecinas(harness: Harness) -> None:
    plan = _filtered(2, 3)
    harness.backtest.nets[strategy_version_id(plan.finalists[1].neighbors[0])] = -5
    done = harness.replay(plan)
    jobs = harness.backtest.jobs
    # La base, sin filtros, y las variantes con las vecinas, con ellos.
    assert [job["schema_version"] for job in jobs] == ["1.0.0", "1.1.0"]
    for job in jobs:
        assert load_validator("research-backtest-job").errors(job) == []
    backtests = rp.finalist_backtests(_search_spec(), _registration(), plan)
    # Solo los de las finalistas, no los de sus vecinas, y la validación una sola vez.
    assert [call["backtest_id"] for call in harness.api.calls] == _base_then_variants(backtests)
    neighbors = {
        strategy_version_id(item) for finalist in plan.finalists for item in finalist.neighbors
    }
    assert not any(
        key.removeprefix("permanente/estrategias/")
        in {v.removeprefix("sha256:") for v in neighbors}
        for key in harness.bucket.objects
    )
    validations = [
        item.backtest_id
        for item in backtests
        if item.window == "validation" and item.variant is None
    ]
    assert list(done.filters) == validations
    first, second = (done.filters[item] for item in validations)
    assert first is not None and second is not None
    assert first["failed"] == [] and second["failed"] == []
    assert [item["validation_net_result_cents"] for item in second["neighbors"]] == [-5, 100, 100]
    assert rp.ReplayPlan.of(json.loads(harness.saved[-1])) == done
    # Hecho todo, no se repite.
    harness.backtest.jobs.clear()
    harness.replay(done)
    assert harness.backtest.jobs == []


def test_unos_filtros_que_no_salen_de_sus_cifras_no_se_usan(harness: Harness) -> None:
    plan = _filtered(2, 1)
    backtests = rp.finalist_backtests(_search_spec(), _registration(), plan)
    validations = [
        item.backtest_id
        for item in backtests
        if item.window == "validation" and item.variant is None
    ]

    def lies(entry: dict[str, Any]) -> None:
        entry["failed"] = []
        entry["sample"] = {"schedule_days": 3, "trades": 3}

    harness.backtest.filter_edits[validations[0]] = lies
    done = harness.replay(plan)
    assert done.filters[validations[0]] is None
    assert done.filters[validations[1]] is not None
    assert "internal" in harness.codes


def test_un_fallo_de_systemd_deja_las_finalistas_fallidas_y_sin_filtros(harness: Harness) -> None:
    plan = _filtered(1, 2)
    backtests = rp.finalist_backtests(_search_spec(), _registration(), plan)
    _with_base(plan, backtests, rp.Sample(30, 1))
    harness.backtest.failures = ["out_of_memory"]
    done = harness.replay(plan)
    # Sola en su encargo, no se repite: sus variantes, fallidas, y sin filtros.
    assert [call["parity"] for call in harness.api.calls] == ["not_compared"] * 4
    assert list(done.filters.values()) == [None]
    harness.backtest.jobs.clear()
    harness.replay(done)
    assert harness.backtest.jobs == []


def test_sin_la_familia_no_hay_filtros() -> None:
    plan = _filtered(1, 1)
    plan.family = None
    backtests = rp.finalist_backtests(_search_spec(), _registration(), plan)
    _with_base(plan, backtests, rp.Sample(30, 1))
    with pytest.raises(ValueError, match="familia"):
        rp.plan_jobs(plan, backtests)


def test_lo_fallido_y_lo_que_la_api_no_registra_no_se_puede_citar(harness: Harness) -> None:
    def failed(result: dict[str, Any]) -> None:
        result.update(_BACKTEST["failed"], backtest_id=result["backtest_id"])
        result["error_code"] = "result_too_large"

    plan = _plan((TEMPLATE_SHA, TEMPLATE_SHA), (TEMPLATE_SHA, TEMPLATE_SHA))
    harness.backtest.results[strategy_version_id(DEFINITIONS[0])] = failed
    backtests = rp.finalist_backtests(_search_spec(), _registration(), plan)
    rejected = backtests[7].backtest_id
    register = harness.api.register_backtest

    def rejecting(body: Any) -> tuple[dict[str, Any], bool]:
        if body["backtest_id"] == rejected:
            raise ApiRejectedError(422, "backtest_rejected", reason="result_mismatch")
        return register(body)

    harness.api.register_backtest = rejecting  # type: ignore[method-assign]
    done = harness.replay(plan)
    # La primera falla en su base, y sin su muestra no repite variantes; la segunda, con su
    # validación rechazada por la API, sí, porque pasa la muestra.
    assert done.unusable == {item.backtest_id for item in backtests[:2]} | {rejected}
    assert set(done.done) == {item.backtest_id for item in backtests[:2] + backtests[6:]}


# -- La muestra, la de demostración y los encargos que fallan (PR de la repetición)


def _validation_id(backtests: tuple[rp.Backtest, ...], number: int) -> str:
    return next(
        item.backtest_id
        for item in backtests
        if item.candidate_number == number and item.window == "validation" and item.variant is None
    )


@pytest.mark.parametrize(
    ("sample", "days", "state"),
    [
        (rp.Sample(30, 1), 30, "passes"),
        (rp.Sample(29, 1), 30, "fails"),
        (rp.Sample(30, 0), 30, "fails"),
        (rp.Sample(30, -1), 30, "fails"),
        (rp.Sample(30, 1), 29, "fails"),
        (None, 30, "fails"),
    ],
    ids=["pasa", "29-operaciones", "neto-0", "neto-negativo", "29-dias", "fallida"],
)
def test_la_muestra_minima_de_cada_validacion_repetida(
    sample: rp.Sample | None, days: int, state: str
) -> None:
    """ADR-0025 §4: al menos 30 días UTC con horario y 30 operaciones en validación, con un
    resultado neto positivo; los días, de la medición de la búsqueda."""
    plan = _plan((TEMPLATE_SHA, TEMPLATE_SHA))
    plan.finalists = (
        dataclasses.replace(plan.finalists[0], measured=rp.Measured(days, 30, 300_000)),
    )
    backtests = rp.finalist_backtests(_search_spec(), _registration(), plan)
    validation = _validation_id(backtests, 0)
    assert rp.sample_state(plan, plan.finalists[0], validation) == "unknown"
    plan.samples[validation] = sample
    assert rp.sample_state(plan, plan.finalists[0], validation) == state
    # Sin la medición de la búsqueda no hay días: no pasa.
    plan.finalists = (dataclasses.replace(plan.finalists[0], measured=None),)
    assert rp.sample_state(plan, plan.finalists[0], validation) in {"fails"}


def test_solo_repiten_sus_variantes_y_sus_vecinas_las_que_pasan_la_muestra(
    harness: Harness,
) -> None:
    plan = _filtered(3, 2)
    versions = [item.strategy_version_id for item in plan.finalists]
    harness.backtest.samples[versions[0]] = (29, 500)
    harness.backtest.samples[versions[2]] = (40, -3)
    done = harness.replay(plan)
    backtests = rp.finalist_backtests(_search_spec(), _registration(), plan)
    # La base de las tres; las variantes y las vecinas, solo de la segunda.
    assert [len(job["backtests"]) for job in harness.backtest.jobs] == [6, 5 + 2]
    assert [call["backtest_id"] for call in harness.api.calls] == [
        *(item.backtest_id for item in backtests if item.variant is None),
        *(item.backtest_id for item in backtests if item.candidate_number == 1 and item.variant),
    ]
    assert done.samples == {
        _validation_id(backtests, 0): rp.Sample(29, 500),
        _validation_id(backtests, 1): rp.Sample(30, 450),
        _validation_id(backtests, 2): rp.Sample(40, -3),
    }
    assert list(done.filters) == [_validation_id(backtests, 1)]
    # Sin la familia, las variantes de las que pasan, sin vecinas ni filtros.
    other = Harness(harness.folder.parent / "sin-familia")
    plain = _plan(*[(TEMPLATE_SHA, TEMPLATE_SHA)] * 2)
    other.backtest.samples[plain.finalists[0].strategy_version_id] = (2, 450)
    done = other.replay(plain)
    assert [len(job["backtests"]) for job in other.backtest.jobs] == [4, 4]
    assert {job["schema_version"] for job in other.backtest.jobs} == {"1.0.0"}
    assert done.filters == {}


def _demonstration(count: int, metrics: list[int]) -> rp.ReplayPlan:
    """Un plan con los filtros cuyas finalistas no pasan la muestra en la búsqueda, cada una con su
    Sharpe diario en validación."""
    plan = _filtered(count, 2)
    plan.finalists = tuple(
        dataclasses.replace(finalist, measured=rp.Measured(30, 9, metric))
        for finalist, metric in zip(plan.finalists, metrics, strict=True)
    )
    return plan


def test_la_de_demostracion_repite_sus_variantes_sin_sus_vecinas(harness: Harness) -> None:
    """Si la búsqueda puede congelar y no pasa ninguna, la de mayor Sharpe diario en validación
    repite sus cuatro variantes, que cita la congelación, sin sus vecinas (precisión del PR de la
    repetición en ADR-0023 §14)."""
    plan = _demonstration(3, [100_000, 341_043, 341_043])
    harness.backtest.sample = (9, 120)
    done = harness.replayer().replay(
        _search_spec(),
        _registration(),
        plan,
        lambda saved: harness.saved.append(saved.document()),
        demonstration=True,
    )
    backtests = rp.finalist_backtests(_search_spec(), _registration(), plan)
    # Empatan la 1 y la 2: la de menor número, con su validación y sus variantes.
    [base, demonstration] = harness.backtest.jobs
    assert len(base["backtests"]) == 6
    assert len(demonstration["backtests"]) == 5
    assert demonstration["filters"]["candidates"][0]["neighbors"] == []
    assert rp.demonstration_pick(done, backtests) == 1
    entry = done.filters[_validation_id(backtests, 1)]
    assert entry is not None and entry["neighbors"] == []
    assert list(done.filters) == [_validation_id(backtests, 1)]
    # Sin `demonstration`, no.
    other = Harness(harness.folder.parent / "sin-demostracion")
    other.backtest.sample = (9, 120)
    other.replay(_demonstration(3, [100_000, 341_043, 341_043]))
    assert [len(job["backtests"]) for job in other.backtest.jobs] == [6]


def test_la_de_demostracion_sale_de_las_tres_de_mayor_sharpe_que_se_pueden_citar() -> None:
    """Las que pueden ser la de demostración son las 3 de mayor Sharpe diario en validación con
    alguna operación, de lo que midió la búsqueda; la elegida, la primera con su base registrada
    en `match`, salvo si ya repitió sus variantes y no se puede citar."""
    plan = _demonstration(5, [500_000, 300_000, 200_000, 100_000, 400_000])
    backtests = rp.finalist_backtests(_search_spec(), _registration(), plan)
    _with_base(plan, backtests, rp.Sample(9, 120))
    assert rp.demonstration_candidates(plan) == (0, 4, 1)
    assert rp.demonstration_pick(plan, backtests) == 0
    # Sin operaciones en validación, no.
    plan.finalists = (
        *plan.finalists[:4],
        dataclasses.replace(plan.finalists[4], measured=rp.Measured(30, 0, 400_000)),
    )
    assert rp.demonstration_candidates(plan) == (0, 1, 2)
    # Con una diferencia de paridad en cualquiera, la versión no congela: ninguna.
    plan.done[_validation_id(backtests, 3)] = "mismatch"
    assert rp.demonstration_pick(plan, backtests) is None
    plan.done[_validation_id(backtests, 3)] = "match"
    # Con su validación sin repetir, o con su entrenamiento sin registrar, no.
    plan.done[_validation_id(backtests, 0)] = "not_replayed"
    assert rp.demonstration_pick(plan, backtests) == 1
    train = next(
        item for item in backtests if item.candidate_number == 1 and item.window == "train"
    )
    plan.unusable.add(train.backtest_id)
    assert rp.demonstration_pick(plan, backtests) == 2
    # Ya con sus variantes, se queda si se puede citar; si no, no hay otra: la 3 no es de las tres.
    validation = _validation_id(backtests, 2)
    for item in backtests:
        if item.candidate_number == 2 and item.variant is not None:
            plan.done[item.backtest_id] = "not_compared"
    entry = {"backtest_id": validation, "failed": ["min_sample"], "neighbors": []}
    plan.filters[validation] = entry
    assert rp.demonstration_pick(plan, backtests) == 2
    plan.filters[validation] = None
    assert rp.demonstration_pick(plan, backtests) is None
    # Una sin su validación repetida que pasa la muestra en la búsqueda pudo haber pasado: no hay
    # de demostración; si no la pasa, sí.
    plan.filters[validation] = entry
    del plan.samples[_validation_id(backtests, 3)]
    plan.finalists = (
        *plan.finalists[:3],
        dataclasses.replace(plan.finalists[3], measured=MEASURED),
        plan.finalists[4],
    )
    assert rp.demonstration_pick(plan, backtests) is None
    plan.finalists = (
        *plan.finalists[:3],
        dataclasses.replace(plan.finalists[3], measured=rp.Measured(30, 30, 0)),
        plan.finalists[4],
    )
    assert rp.demonstration_pick(plan, backtests) == 2
    # Ya no puede haber de demostración si una pasó la muestra y se quedó sin filtros, o si una
    # pasa todos sus filtros.
    other = _validation_id(backtests, 3)
    plan.samples[other] = rp.Sample(30, 1)
    assert rp.demonstration_pick(plan, backtests) == 2
    plan.filters[other] = None
    assert rp.demonstration_pick(plan, backtests) is None
    plan.filters[other] = {**entry, "backtest_id": other, "failed": []}
    assert rp.demonstration_pick(plan, backtests) is None
    plan.filters[other] = {**entry, "backtest_id": other, "failed": ["neighbors"]}
    assert rp.demonstration_pick(plan, backtests) == 2


def test_un_encargo_compartido_que_falla_repite_solas_las_que_valen_la_pena(
    harness: Harness,
) -> None:
    """Una finalista que rompe su encargo no deja sin repetición a las demás: en la base, se
    repiten solas las que pasan la muestra en la búsqueda, una vez."""
    plan = _plan(*[(TEMPLATE_SHA, TEMPLATE_SHA)] * 3)
    plan.finalists = (
        plan.finalists[0],
        dataclasses.replace(plan.finalists[1], measured=rp.Measured(30, 12, 300_000)),
        plan.finalists[2],
    )
    harness.backtest.failures = ["internal", "internal"]
    done = harness.replay(plan)
    jobs = harness.backtest.jobs
    # La base de las tres falla; la 0 sola falla otra vez, y la 2 sola pasa; la 1, que no pasa
    # la muestra en la búsqueda, se queda sin repetición.
    assert [len(job["backtests"]) for job in jobs] == [6, 2, 2, 4]
    assert done.alone == {"base": {0, 2}, "variants": set()}
    backtests = rp.finalist_backtests(_search_spec(), _registration(), plan)
    states = {
        number: {
            done.done.get(item.backtest_id) for item in backtests if item.candidate_number == number
        }
        for number in range(3)
    }
    assert states[0] == {"not_replayed", None}
    assert states[1] == {"not_replayed", None}
    assert states[2] == {"match", "not_compared"}
    assert harness.codes == ["internal", "internal"]
    # En las variantes, todas, también las que no pasan la muestra en lo que midió la búsqueda; con
    # un fallo de systemd, igual.
    other = Harness(harness.folder.parent / "variantes")
    plan = _plan(*[(TEMPLATE_SHA, TEMPLATE_SHA)] * 2)
    plan.finalists = tuple(
        dataclasses.replace(item, measured=rp.Measured(30, 12, 1)) for item in plan.finalists
    )
    backtests = rp.finalist_backtests(_search_spec(), _registration(), plan)
    _with_base(plan, backtests, rp.Sample(30, 1))
    other.backtest.failures = ["timeout"]
    done = other.replay(plan)
    assert [len(job["backtests"]) for job in other.backtest.jobs] == [8, 4, 4]
    assert done.alone == {"base": set(), "variants": {0, 1}}
    assert len(other.api.registered) == 8
    assert {call["parity"] for call in other.api.calls} == {"not_compared"}
    # Con `version_unsupported`, ninguna: sola tampoco tendría la versión.
    third = Harness(harness.folder.parent / "version")
    third.backtest.failures = ["version_unsupported"]
    done = third.replay(_plan(*[(TEMPLATE_SHA, TEMPLATE_SHA)] * 2))
    assert [len(job["backtests"]) for job in third.backtest.jobs] == [4]
    assert done.alone == {"base": set(), "variants": set()}


def test_con_la_de_demostracion_la_base_que_falla_repite_solas_las_que_pueden_serlo(
    harness: Harness,
) -> None:
    """Si la búsqueda puede congelar, una base compartida que falla vuelve también con cada una de
    las que pueden ser la de demostración sola, aunque no pase la muestra en la búsqueda: la de
    mayor Sharpe no queda a merced de otra finalista de su encargo."""
    harness.backtest.sample = (9, 120)
    harness.backtest.failures = ["internal", "internal"]
    done = harness.replayer().replay(
        _search_spec(),
        _registration(),
        _demonstration(4, [200_000, 500_000, 400_000, 300_000]),
        lambda _saved: None,
        demonstration=True,
    )
    backtests = rp.finalist_backtests(_search_spec(), _registration(), done)
    # Falla la base de la 0, la 1 y la 2. Vuelven solas la 1 y la 2, que pueden ser la de
    # demostración, y la 0, que no, se queda sin repetición. La 1 sola falla otra vez: la de
    # demostración es la 2, con sus variantes.
    assert [len(job["backtests"]) for job in harness.backtest.jobs] == [6, 2, 2, 2, 5]
    assert done.alone == {"base": {1, 2}, "variants": set()}
    assert rp.demonstration_pick(done, backtests) == 2
    # Sin `demonstration`, ninguna vuelve sola: la base de las tres se queda sin repetición.
    other = Harness(harness.folder.parent / "sin-demostracion")
    other.backtest.sample = (9, 120)
    other.backtest.failures = ["internal"]
    done = other.replay(_demonstration(4, [200_000, 500_000, 400_000, 300_000]))
    assert [len(job["backtests"]) for job in other.backtest.jobs] == [6, 2]
    assert done.alone == {"base": set(), "variants": set()}
    # Tras una diferencia de paridad, que deja la versión sin congelar, tampoco.
    plan = _demonstration(4, [200_000, 500_000, 400_000, 300_000])
    backtests = rp.finalist_backtests(_search_spec(), _registration(), plan)
    plan.done[backtests[0].backtest_id] = "mismatch"
    [job, _rest] = rp.plan_jobs(plan, backtests, demonstration=True)
    third = Harness(harness.folder.parent / "paridad")
    assert third.replayer()._retry(plan, job, "internal", demonstration=True) == set()
    assert plan.alone == {"base": set(), "variants": set()}
    # Y, hecha la base, ninguna repite sus variantes para ser la de demostración.
    _with_base(plan, backtests, rp.Sample(9, 120))
    assert len(rp.plan_jobs(plan, backtests, demonstration=True)) == 1
    plan.done[backtests[0].backtest_id] = "mismatch"
    assert rp.plan_jobs(plan, backtests, demonstration=True) == []
