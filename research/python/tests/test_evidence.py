"""Los filtros de ADR-0025 §4 en Python, para los controles (PR 6b de su §15), con los vectores
compartidos de `test-vectors/evaluation-filters/v1`: los mismos que comprueba
`apps/backtest/test/filtros-vectores.test.ts` con `@buoh/backtest/estadistica` y `run.ts`.

Los `failed` y los resultados diarios del caso de varios días se escribieron a mano desde ADR-0025
§4 y las reglas del multiplicador; las cifras con decimales, con aritmética exacta y
`statistics.NormalDist`, fuera de este paquete y de `apps/backtest`; y la sección `parity`, con
TypeScript, para comprobar que Python da sus mismos bits.
"""

import itertools
import math
from fractions import Fraction
from typing import Any, Final

import pytest

from buoh_research import compiled_loop as loop
from buoh_research import evaluator as ev
from buoh_research import evidence as ef
from buoh_research import host as hs
from buoh_research import statistics as st
from buoh_research.journal import Journal, SearchEntry
from tests.test_host import config_of, execution_of, to_input
from tests.vectors import check_manifest, read_json

DIRECTORY: Final = "evaluation-filters/v1"
VECTORS: Final[dict[str, Any]] = read_json(DIRECTORY, "filters.json")
PURE: Final = [case for case in VECTORS["cases"] if "sources" not in case]
RUNS: Final = [case for case in VECTORS["cases"] if "sources" in case]


def test_el_manifiesto_fija_el_tamano_y_el_sha256_de_cada_archivo() -> None:
    check_manifest(DIRECTORY, ["filters.json"])


def _validation(raw: dict[str, Any] | None) -> ef.DailyResults | None:
    if raw is None:
        return None
    windows = raw["subwindows"]
    return ef.DailyResults(
        tuple(raw["daily_cents"]),
        raw["schedule_days"],
        raw["trades"],
        None
        if windows is None
        else tuple(
            ef.Subwindow(item["from_ms"], item["to_ms"], item["net_result_cents"])
            for item in windows
        ),
    )


def _filters(validation: ef.DailyResults | None, data: dict[str, Any]) -> ef.CandidateFilters:
    variants = data["variants"]
    return ef.candidate_filters(
        validation,
        ef.Family.of(data["family"]),
        (variants["cost_scale_1.5"], variants["latency_2000"]),
        data["neighbors"],
    )


@pytest.mark.parametrize("case", PURE, ids=[case["name"] for case in PURE])
def test_los_filtros_de_una_finalista(case: dict[str, Any]) -> None:
    found = _filters(_validation(case["input"]["validation"]), case["input"])
    assert found.document() == case["expected"]


def _events(case: dict[str, Any]) -> list[ev.EvaluatorEvent]:
    definition = case["definition"]
    inputs = [[to_input(definition, raw) for raw in source] for source in case["sources"]]
    prelude = hs.prepare_host(definition, [record for source in inputs[1:] for record in source])
    to_ms = case["config"]["window_to_ms"]
    items = itertools.takewhile(lambda item: item.instant_ms <= to_ms, hs.merge_host_inputs(inputs))
    return list(hs.host_events(definition, config_of(case), prelude, items, to_ms))


def _reference(case: dict[str, Any], events: list[ev.EvaluatorEvent]) -> list[tuple[int, int]]:
    out = []
    for step in ev.evaluate(case["definition"], execution_of(case), events):
        for decision in step.decisions:
            if decision.decision == "liquidar":
                assert decision.result_cents is not None
                out.append((decision.instant_ms, decision.result_cents))
    return out


def _compiled(case: dict[str, Any], events: list[ev.EvaluatorEvent]) -> list[tuple[int, int]]:
    definition = case["definition"]
    series = loop.compile_series(definition, execution_of(case), events)
    assert series is not None
    rows = loop.run_candidate(series, definition, ev._rules(definition, events))
    assert rows is not None
    settled = rows[rows[:, loop.O_KIND] == loop.D_SETTLE]
    return list(
        zip(settled[:, loop.O_INSTANT].tolist(), settled[:, loop.O_RESULT].tolist(), strict=True)
    )


@pytest.mark.parametrize("case", RUNS, ids=[case["name"] for case in RUNS])
def test_varios_dias_con_el_evaluador_y_con_el_bucle_compilado(case: dict[str, Any]) -> None:
    config = case["config"]
    events = _events(case)
    days = st.schedule_days(events, config["window_from_ms"], config["window_to_ms"])
    reference = _reference(case, events)
    assert _compiled(case, events) == reference
    validation = ef.daily_results(reference, days, config["window_from_ms"], config["window_to_ms"])
    assert list(validation.daily_cents) == case["expected"]["daily_cents"]
    # Los días son los de la medición de la búsqueda.
    assert list(validation.daily_cents) == st.daily_cents(reference, days, config["window_to_ms"])
    expected = {key: value for key, value in case["expected"].items() if key != "daily_cents"}
    assert _filters(validation, case["input"]).document() == expected


@pytest.mark.parametrize("case", VECTORS["controls"], ids=[c["name"] for c in VECTORS["controls"]])
def test_la_regla_de_los_controles(case: dict[str, Any]) -> None:
    entries = [
        SearchEntry(
            search_id=f"sha256:{index:064x}",
            engine_version="1.0.0",
            symbol="R_100",
            data="ticks",
            started_ms=index * 1000,
            last_ms=index * 1000 + 500,
            status="completed",
            finished_ms=index * 1000 + 500,
            controls=tuple(
                (("shuffled", "r_100")[position], result) for position, result in enumerate(item)
            ),
        )
        for index, item in enumerate(case["searches"])
    ]
    # Otras versiones y una en curso no cuentan.
    entries.append(
        SearchEntry(
            "sha256:" + "f" * 64,
            "0.9.0",
            "R_100",
            "ticks",
            0,
            1,
            "completed",
            1,
            None,
            controls=(("shuffled", "approved"),),
        )
    )
    entries.append(
        SearchEntry(
            "sha256:" + "e" * 64,
            "1.0.0",
            "R_100",
            "ticks",
            0,
            1,
            "running",
            controls=(("shuffled", "approved"),),
        )
    )
    journal = Journal(0, 0)
    for entry in entries:
        journal.searches[entry.search_id] = entry
        journal.record_controls(entry, 0)
    considered, approved = journal.recent("1.0.0")
    expected = case["expected"]
    assert (considered, approved) == (expected["considered"], expected["approved"])
    assert (approved >= 4) == expected["failing"]


PARITY: Final = VECTORS["parity"]


@pytest.mark.parametrize(
    ("name", "function"),
    [
        ("exp", ef.exp),
        ("log", ef.log),
        ("normal_cdf", ef.normal_cdf),
        ("normal_quantile", ef.normal_quantile),
    ],
)
def test_las_funciones_elementales_dan_los_bits_de_typescript(name: str, function: Any) -> None:
    for x, expected in PARITY[name]:
        assert function(float(x)) == float(expected), (name, x)


def test_el_sharpe_y_el_deflactado_dan_los_bits_de_typescript() -> None:
    for item in PARITY["sharpe"]:
        moments = ef.daily_moments(item["cents"])
        expected = item["moments"]
        if expected is None:
            assert moments is None
        else:
            assert moments == ef.Moments(
                expected["days"], expected["sharpe"], expected["skewness"], expected["kurtosis"]
            )
        benchmark = ef.expected_max_sharpe(item["trials"], item["variance"])
        assert benchmark == item["benchmark"]
        value = None if moments is None else ef.probabilistic_sharpe(moments, benchmark)
        assert value == item["deflated"]


def test_los_casos_especiales_de_las_funciones() -> None:
    assert ef.exp(710.0) == math.inf
    assert ef.exp(-746.0) == 0.0
    assert ef.exp(0.0) == 1.0
    assert math.isnan(ef.exp(math.nan))
    assert ef.log(0.0) == -math.inf
    assert math.isnan(ef.log(-1.0))
    assert ef.log(math.inf) == math.inf
    assert ef.log(1.0) == 0.0
    assert ef.normal_cdf(-38.0) == 0.0
    assert ef.normal_cdf(9.0) == 1.0
    assert ef.normal_cdf(0.0) == 0.5
    assert ef.normal_quantile(0.0) == -math.inf
    assert ef.normal_quantile(1.0) == math.inf
    assert ef.normal_quantile(0.5) == 0.0
    with pytest.raises(ValueError, match="probabilidad"):
        ef.normal_quantile(1.5)
    with pytest.raises(ValueError, match="intentos"):
        ef.expected_max_sharpe(0, 0.1)
    with pytest.raises(ValueError, match="varianza"):
        ef.expected_max_sharpe(2, math.nan)


def test_v_val_es_el_binario64_mas_cercano() -> None:
    # (3·Σx² − (Σx)²) / (3·2·10¹²) con 1, 2 y 4 millonésimas: 14 / (6·10¹²).
    statistics = st.statistics_of([1, 2, 4])
    assert ef.family_variance(statistics) == float(Fraction(14, 6 * 10**12))
    assert ef.family_variance(st.statistics_of([5])) is None
    assert ef.family_variance(st.statistics_of([5, 5])) == 0.0
    with pytest.raises(ValueError, match="mediciones"):
        ef.family_variance(st.Statistics(2, 10, 1))


def test_los_tramos_y_la_liquidada_al_cerrar() -> None:
    day = ef.DAY_MS
    assert ef.subwindow_bounds(0, 2 * day) is None
    assert ef.subwindow_bounds(0, 10 * day) == (
        (0, 3 * day),
        (3 * day, 6 * day),
        (6 * day, 10 * day),
    )
    # Una liquidada al cerrar cuenta el último día y el último tramo; un día sin horario con una
    # liquidada cuenta también, y uno fuera de la ventana no.
    found = ef.daily_results(
        [(day + 5, 10), (4 * day, -3), (10 * day, 7)], [0, 1, 2, 9, 11], 0, 10 * day
    )
    assert found.daily_cents == (0, 10, 0, -3, 7)
    assert found.schedule_days == 4
    assert found.trades == 3
    assert found.subwindows == (
        ef.Subwindow(0, 3 * day, 10),
        ef.Subwindow(3 * day, 6 * day, -3),
        ef.Subwindow(6 * day, 10 * day, 7),
    )
    with pytest.raises(ValueError, match="termina"):
        ef.daily_results([], [], 5, 5)


def test_failed_of_recalcula_los_filtros_de_un_documento() -> None:
    for case in PURE:
        document = {
            **case["expected"],
            "variants": case["input"]["variants"],
            "neighbors": [
                {"strategy_version_id": "x", "validation_net_result_cents": cents}
                for cents in case["input"]["neighbors"]
            ],
        }
        assert ef.failed_of(document) == case["expected"]["failed"], case["name"]


def test_n_de_la_familia_es_un_entero_positivo() -> None:
    with pytest.raises(ValueError, match="N_val"):
        ef.candidate_filters(None, ef.Family(0, st.EMPTY_STATISTICS), (1, 1), [1])
