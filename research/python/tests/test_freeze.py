"""La familia, los controles y la congelación del lado del motor (ADR-0025 §3 a §5; PR 6b de su
§15): la espera a la familia, la familia de un control antes del resumen, qué congela una búsqueda
y la de demostración, y lo que hace con los rechazos de la API."""

import copy
import dataclasses
import json
from typing import Any, Final

import pytest

from buoh_research import evidence as ef
from buoh_research import freeze as fz
from buoh_research import replay as rp
from buoh_research import search as se
from buoh_research import statistics as st
from buoh_research.api_client import ApiRejectedError, ApiUnavailableError
from buoh_research.contracts import load_validator, strategy_version_id
from buoh_research.retry import Retrying
from tests import test_replay as tr
from tests.vectors import read_json

FREEZES: Final = read_json("evaluation-freeze/v1", "freeze.json")
DEFINITION: Final[dict[str, Any]] = FREEZES["definitions"]["multup-r100-ticks"]
SEARCH_ID: Final = DEFINITION["origin"]["search_id"]
SPEC: Final = {
    **tr._search_spec(),
    "market": {"data": "ticks", "symbol": "R_100"},
    "versions": {"engine": "1.0.0"},
}
SUMMARY: Final[dict[str, Any]] = {
    "pbo": "0.312500",
    "series": [
        {"control": None, "role": "market"},
        {"control": "not_approved", "role": "shuffled"},
    ],
}
OPEN: Final = fz.Gate(considered=20, approved=3, mismatch=False)


def test_la_huella_de_las_reglas_es_la_de_la_api() -> None:
    case = FREEZES["cases"][0]["freeze"]
    assert case["definition"] == "multup-r100-ticks"
    assert fz.rules_id(DEFINITION) == case["rules_id"]
    assert strategy_version_id(DEFINITION) == case["strategy_version_id"]


@pytest.mark.parametrize(
    ("market", "expected"),
    [
        ({"data": "ticks", "symbol": "R_100"}, True),
        ({"data": "ticks", "symbol": "frxXAUUSD"}, True),
        ({"data": "deriv_candles", "symbol": "frxXAUUSD"}, False),
        ({"data": "ticks", "symbol": "frxEURUSD"}, False),
    ],
)
def test_solo_congela_sobre_ticks_en_vivo(market: dict[str, str], expected: bool) -> None:
    assert fz.filters_apply({"market": market}) is expected


# -- La familia


def _family(pending: bool = False, blocked: bool = False) -> dict[str, Any]:
    return {
        "blocked": blocked,
        "data": "ticks",
        "pending": pending,
        "schema_version": "1.0.0",
        "search_id": SEARCH_ID,
        "series": [
            {
                "role": "market",
                "searches": [
                    {
                        "search_id": SEARCH_ID,
                        "state": "consistent",
                        "statistics": None,
                        "validation_finalists": 50,
                    }
                ],
                "symbol": "R_100",
                "train": {"n": 0, "statistics": st.EMPTY_STATISTICS.document()},
                "validation": {"n": 50, "statistics": st.statistics_of([1, 2, 3]).document()},
            },
            {
                "role": "shuffled",
                "searches": [
                    {
                        "search_id": "sha256:" + "0" * 64,
                        "state": "consistent",
                        "statistics": None,
                        "validation_finalists": 40,
                    },
                    {
                        "search_id": SEARCH_ID,
                        "state": "running",
                        "statistics": None,
                        "validation_finalists": 50,
                    },
                ],
                "symbol": "R_100",
                "train": {"n": 0, "statistics": st.EMPTY_STATISTICS.document()},
                "validation": {"n": 90, "statistics": st.statistics_of([10, 20]).document()},
            },
        ],
    }


class Clock:
    def __init__(self) -> None:
        self.now = 0

    def now_ms(self) -> int:
        return self.now


class Api:
    def __init__(self) -> None:
        self.families: list[Any] = []
        self.frozen: list[dict[str, Any]] = []
        self.failures: list[Exception] = []

    def family(self, search_id: str) -> dict[str, Any]:
        assert search_id == SEARCH_ID
        found = self.families.pop(0)
        if isinstance(found, Exception):
            raise found
        return found  # type: ignore[no-any-return]

    def freeze(self, body: Any) -> tuple[dict[str, Any], bool]:
        assert load_validator("research-candidate-freeze").errors(body) == []
        if self.failures:
            raise self.failures.pop(0)
        self.frozen.append(dict(body))
        return {"candidate_number": body["candidate_number"]}, True


def _retrying(clock: Clock, codes: list[str]) -> Retrying:
    def sleep(seconds: float) -> None:
        clock.now += int(seconds * 1000)

    return Retrying(sleep=sleep, on_error=codes.append)


def test_espera_a_la_familia_mientras_esta_pendiente() -> None:
    api, clock, codes = Api(), Clock(), list[str]()
    api.families = [_family(pending=True), ApiUnavailableError("network"), _family()]
    found = fz.wait_family(api, SEARCH_ID, clock=clock, retrying=_retrying(clock, codes))
    assert found == _family()
    # 5 minutos por la pendiente y 30 s por el fallo pasajero.
    assert clock.now == fz.FAMILY_POLL_MS + 30_000
    assert codes == ["api_unavailable"]


def test_sin_familia_en_su_plazo_o_con_la_ruta_rechazada() -> None:
    api, clock, codes = Api(), Clock(), list[str]()
    api.families = [_family(pending=True)] * 4
    found = fz.wait_family(
        api, SEARCH_ID, clock=clock, retrying=_retrying(clock, codes), wait_ms=3 * fz.FAMILY_POLL_MS
    )
    assert found is None
    assert clock.now == 3 * fz.FAMILY_POLL_MS
    api.families = [ApiRejectedError(404, "not_found")]
    assert fz.wait_family(api, SEARCH_ID, clock=clock, retrying=_retrying(clock, codes)) is None
    assert fz.FAMILY_WAIT_MS == 26 * 3_600_000


def _result(measured: list[int]) -> se.SearchResult:
    rows = tuple(
        se.CandidateRow(index, "random", (0,), None, None, se.Measurement(value, 30, 0, 15, None))
        for index, value in enumerate(measured)
    )
    market = se.SeriesResult("market", "R_100", (), ())
    shuffled = se.SeriesResult("shuffled", "R_100", rows, tuple(range(len(measured))))
    return se.SearchResult(SEARCH_ID, (market, shuffled), (), None)


def test_la_familia_de_un_control_cuenta_lo_medido_por_la_busqueda_en_curso() -> None:
    """La barajada de la API: otra búsqueda con 40 registradas y los estadísticos de 2, y esta, en
    curso, con 50 registradas, que midió 60: `N_val` es 40 + 60, y sus estadísticos se suman."""
    found = fz.control_families(_family(), SPEC, _result([5, -7] * 30))
    assert found == {
        "shuffled": ef.Family(
            100,
            st.Statistics(62, 10 + 20 + (5 - 7) * 30, 100 + 400 + (25 + 49) * 30),
        )
    }
    # Midió menos de lo registrado: cuenta lo registrado.
    assert fz.control_families(_family(), SPEC, _result([5, -7]))["shuffled"].n == 90
    # Sin finalistas medidas en el control, no hay familia que calcular.
    assert fz.control_families(_family(), SPEC, _result([])) == {}


def test_la_familia_del_mercado_para_el_encargo() -> None:
    assert fz.market_family(_family()) == ef.Family(50, st.statistics_of([1, 2, 3]))
    assert fz.market_family(_family(blocked=True)) is None
    assert fz.market_family(_family(pending=True)) is None


# -- Qué congela


def _plan(count: int = 3) -> tuple[rp.ReplayPlan, tuple[rp.Backtest, ...]]:
    definitions = []
    for number in range(count):
        definition = copy.deepcopy(DEFINITION)
        definition["origin"]["candidate_number"] = number
        definition["strategy_id"] = f"busqueda-1f1f-c{number}"
        definitions.append(definition)
    plan = rp.ReplayPlan(
        SEARCH_ID,
        tuple(
            rp.FinalistPlan(number, strategy_version_id(item), item, "a" * 64, "b" * 64)
            for number, item in enumerate(definitions)
        ),
        family_state="ready",
        family=tr.FAMILY,
    )
    backtests = rp.finalist_backtests(SPEC, tr._registration(), plan)
    for item in backtests:
        plan.done[item.backtest_id] = "match" if item.variant is None else "not_compared"
    return plan, backtests


def _filters(
    plan: rp.ReplayPlan,
    backtests: tuple[rp.Backtest, ...],
    number: int,
    *,
    failed: list[str],
    sharpe: str | None = "0.300000",
    neighbors: tuple[int | None, ...] = (100, 50, -10),
) -> None:
    validation = next(
        item
        for item in backtests
        if item.candidate_number == number and item.window == "validation" and item.variant is None
    )
    plan.filters[validation.backtest_id] = {
        "backtest_id": validation.backtest_id,
        "daily_sharpe": None if sharpe is None else {"days": 30, "sharpe": sharpe},
        "failed": failed,
        "neighbors": [
            {
                "strategy_version_id": "sha256:" + f"{number}{index}" * 32,
                "validation_net_result_cents": cents,
            }
            for index, cents in enumerate(neighbors)
        ],
    }


def test_congela_las_que_pasan_todos_los_filtros_con_sus_repeticiones() -> None:
    plan, backtests = _plan()
    _filters(plan, backtests, 0, failed=["neighbors"])
    _filters(plan, backtests, 1, failed=[])
    _filters(plan, backtests, 2, failed=[])
    bodies = fz.freeze_bodies(SPEC, SUMMARY, plan, backtests, OPEN)
    assert [body["candidate_number"] for body in bodies] == [1, 2]
    body = bodies[0]
    finalist = plan.finalists[1]
    own = {
        (item.variant or item.window): item.backtest_id
        for item in backtests
        if item.candidate_number == 1
    }
    assert body["backtests"] == {
        "train": own["train"],
        "validation": own["validation"],
        "cost_scale_1.5": own["cost_scale_1.5"],
        "cost_scale_2": own["cost_scale_2"],
        "latency_0": own["latency_0"],
        "latency_2000": own["latency_2000"],
    }
    assert body["definition"] == finalist.definition
    assert body["strategy_version_id"] == finalist.strategy_version_id
    assert body["rules_id"] == fz.rules_id(finalist.definition)
    assert body["controls"] == [{"result": "not_approved", "role": "shuffled"}]
    assert body["pbo"] == "0.312500"
    assert body["recent_controls"] == {"approved": 3, "considered": 20}
    assert body["mechanism"] == "not_identified"
    assert body["demonstration"] is False
    assert [item["validation_net_result_cents"] for item in body["neighbors"]] == [100, 50, -10]


def test_con_la_latencia_de_la_busqueda_la_variante_es_la_validacion() -> None:
    spec = {
        **SPEC,
        **tr._search_spec(latency=2000),
        "market": SPEC["market"],
        "versions": SPEC["versions"],
    }
    plan, _backtests = _plan(1)
    backtests = rp.finalist_backtests(spec, tr._registration(), plan)
    for item in backtests:
        plan.done[item.backtest_id] = "match" if item.variant is None else "not_compared"
    _filters(plan, backtests, 0, failed=[])
    [body] = fz.freeze_bodies(spec, SUMMARY, plan, backtests, OPEN)
    assert body["backtests"]["latency_2000"] == body["backtests"]["validation"]


def test_si_no_pasa_ninguna_congela_la_de_mayor_sharpe_como_de_demostracion() -> None:
    plan, backtests = _plan()
    _filters(plan, backtests, 0, failed=["deflated_sharpe"], sharpe="0.100000")
    _filters(plan, backtests, 1, failed=["neighbors"], sharpe="0.400000", neighbors=())
    _filters(plan, backtests, 2, failed=["min_sample"], sharpe="0.400000")
    [body] = fz.freeze_bodies(SPEC, SUMMARY, plan, backtests, OPEN)
    # Empatan la 1 y la 2: la de menor número; sin vecinas también se congela.
    assert body["candidate_number"] == 1
    assert body["demonstration"] is True
    assert body["neighbors"] == []
    # Sin Sharpe definido en ninguna, no hay de demostración.
    for number in range(3):
        _filters(plan, backtests, number, failed=["deflated_sharpe"], sharpe=None)
    assert fz.freeze_bodies(SPEC, SUMMARY, plan, backtests, OPEN) == []


def test_no_congela_una_finalista_sin_sus_repeticiones_o_con_una_vecina_sin_resultado() -> None:
    plan, backtests = _plan()
    _filters(plan, backtests, 0, failed=[], neighbors=(100, None, 100))
    _filters(plan, backtests, 1, failed=[])
    _filters(plan, backtests, 2, failed=[])
    plan.done[next(item.backtest_id for item in backtests if item.candidate_number == 1)] = (
        "mismatch"
    )
    variant = next(
        item for item in backtests if item.candidate_number == 2 and item.variant == "cost_scale_2"
    )
    del plan.done[variant.backtest_id]
    assert fz.freeze_bodies(SPEC, SUMMARY, plan, backtests, OPEN) == []
    # Una variante que no se repitió tampoco vale.
    plan.done[variant.backtest_id] = "not_replayed"
    assert fz.freeze_bodies(SPEC, SUMMARY, plan, backtests, OPEN) == []
    plan.filters.clear()
    assert fz.freeze_bodies(SPEC, SUMMARY, plan, backtests, OPEN) == []


@pytest.mark.parametrize(
    ("change", "gate"),
    [
        ({"market": {"data": "deriv_candles", "symbol": "frxXAUUSD"}}, OPEN),
        ({}, fz.Gate(20, 4, False)),
        ({}, fz.Gate(5, 4, False)),
        ({}, fz.Gate(20, 0, True)),
        ({}, fz.Gate(20, 0, False, failing=True)),
        ({"pbo": "0.500001"}, OPEN),
        ({"control": "not_computed"}, OPEN),
        ({"state": "off"}, OPEN),
    ],
    ids=[
        "velas",
        "4-de-20",
        "4-de-5",
        "paridad",
        "fallaron-antes",
        "pbo",
        "control-sin-calcular",
        "sin-familia",
    ],
)
def test_lo_que_impide_congelar_nada(change: dict[str, Any], gate: fz.Gate) -> None:
    plan, backtests = _plan()
    for number in range(3):
        _filters(plan, backtests, number, failed=[])
    spec = {**SPEC, **({"market": change["market"]} if "market" in change else {})}
    summary = copy.deepcopy(SUMMARY)
    if "pbo" in change:
        summary["pbo"] = change["pbo"]
    if "control" in change:
        summary["series"][1]["control"] = change["control"]
    if "state" in change:
        plan.family_state = change["state"]
    assert fz.freeze_bodies(spec, summary, plan, backtests, gate) == []
    # Con la PBO en 0,5 justa, o sin calcular, sí.
    plan.family_state = "ready"
    for pbo in ("0.500000", None):
        assert len(fz.freeze_bodies(SPEC, {**SUMMARY, "pbo": pbo}, plan, backtests, OPEN)) == 3


def test_pide_cada_congelacion_y_sigue_con_un_rechazo_o_con_el_tope_de_la_semana() -> None:
    plan, backtests = _plan()
    for number in range(3):
        _filters(plan, backtests, number, failed=[])
    api, clock, codes = Api(), Clock(), list[str]()
    api.failures = [
        ApiRejectedError(422, "freeze_rejected", reason="already_frozen"),
        ApiRejectedError(429, "limit_reached", retry_after_seconds=3600),
    ]
    evaluation = fz.Evaluation(
        api=api,
        retrying=_retrying(clock, codes),
        clock=clock,
        recent_controls=lambda version, extra=(): (20, 3) if version == "1.0.0" else (0, 0),
        mismatch=lambda _version: False,
    )
    announced: list[int] = []
    registered = evaluation.freeze(
        SPEC, SUMMARY, plan, backtests, lambda body: announced.append(body["candidate_number"])
    )
    assert [item["candidate_number"] for item in registered] == [2]
    # Solo la registrada, en cuanto la API la registra.
    assert announced == [2]
    assert [body["candidate_number"] for body in api.frozen] == [2]
    # El rechazo, contado por `retry`, y el tope, sin esperar a la semana siguiente.
    assert codes == ["api_rejected", "api_rejected"]
    assert clock.now == 0
    assert json.loads(json.dumps(api.frozen[0]))["recent_controls"] == {
        "approved": 3,
        "considered": 20,
    }


def test_sin_de_demostracion_si_alguna_paso_aunque_no_se_pueda_citar() -> None:
    """ADR-0025 §4: la de demostración solo si no pasa ninguna. La 0 pasa, pero una de sus vecinas
    no tiene resultado; la 1 no pasa: no se congela nada."""
    plan, backtests = _plan(2)
    _filters(plan, backtests, 0, failed=[], neighbors=(100, None, 100))
    _filters(plan, backtests, 1, failed=["deflated_sharpe"], sharpe="0.900000")
    assert fz.freeze_bodies(SPEC, SUMMARY, plan, backtests, OPEN) == []
    # Igual si la que pasa tiene una repetición fallida.
    _filters(plan, backtests, 0, failed=[])
    variant = next(
        item for item in backtests if item.candidate_number == 0 and item.variant == "latency_0"
    )
    plan.unusable.add(variant.backtest_id)
    assert fz.freeze_bodies(SPEC, SUMMARY, plan, backtests, OPEN) == []


def test_una_repeticion_fallida_o_que_la_api_no_registro_no_se_cita() -> None:
    plan, backtests = _plan(2)
    _filters(plan, backtests, 0, failed=["min_sample"], sharpe="0.500000")
    _filters(plan, backtests, 1, failed=["min_sample"], sharpe="0.400000")
    variant = next(
        item for item in backtests if item.candidate_number == 0 and item.variant == "cost_scale_2"
    )
    plan.unusable.add(variant.backtest_id)
    # La de mayor Sharpe no se puede citar: la de demostración es la otra.
    [body] = fz.freeze_bodies(SPEC, SUMMARY, plan, backtests, OPEN)
    assert (body["candidate_number"], body["demonstration"]) == (1, True)


def test_el_paso_de_la_version_mira_tambien_los_controles_que_fallaron() -> None:
    calls: list[tuple[str, tuple[str, ...]]] = []

    def recent(version: str, extra: Any = ()) -> tuple[int, int]:
        calls.append((version, tuple(extra)))
        return 20, 1

    evaluation = fz.Evaluation(
        api=Api(),
        retrying=_retrying(Clock(), []),
        clock=Clock(),
        recent_controls=recent,
        mismatch=lambda _version: False,
        failing=lambda version: version == "1.0.0",
    )
    assert evaluation.gate("1.0.0", ["approved"]) == fz.Gate(20, 1, False, failing=True)
    assert evaluation.gate("1.0.0").closed
    assert not evaluation.gate("1.1.0").closed
    assert calls == [("1.0.0", ("approved",)), ("1.0.0", ()), ("1.1.0", ())]


def test_sin_de_demostracion_si_alguna_finalista_quedo_sin_filtros() -> None:
    """Una finalista sin filtros que pasó la muestra en su validación repetida, porque falló el
    encargo de sus variantes, puede haber pasado: sin saberlo, no hay de demostración."""
    plan, backtests = _plan(2)
    _filters(plan, backtests, 0, failed=["min_sample"], sharpe="0.500000")
    validation = next(
        item.backtest_id
        for item in backtests
        if item.candidate_number == 1 and item.window == "validation" and item.variant is None
    )
    plan.filters[validation] = None
    plan.samples[validation] = rp.Sample(30, 1)
    plan.finalists = (
        plan.finalists[0],
        dataclasses.replace(plan.finalists[1], measured=rp.Measured(30, 30, 1)),
    )
    assert fz.freeze_bodies(SPEC, SUMMARY, plan, backtests, OPEN) == []


@pytest.mark.parametrize(
    ("sample", "measured", "frozen"),
    [
        (rp.Sample(12, 300), rp.Measured(30, 12, 1), True),
        (rp.Sample(30, -1), rp.Measured(30, 30, 1), True),
        (None, rp.Measured(30, 30, 1), True),
        ("no-repetida", rp.Measured(30, 12, 1), True),
        ("no-repetida", rp.Measured(30, 30, 0), True),
        ("no-repetida", None, True),
        ("no-repetida", rp.Measured(30, 30, 1), False),
    ],
    ids=[
        "sin-30-operaciones",
        "neto-negativo",
        "validacion-fallida",
        "sin-repetir-y-sin-muestra",
        "sin-repetir-y-sin-sharpe",
        "sin-repetir-y-sin-medicion",
        "sin-repetir-y-con-muestra",
    ],
)
def test_sin_la_muestra_minima_se_sabe_que_no_pasa_y_hay_de_demostracion(
    sample: rp.Sample | str | None, measured: rp.Measured | None, frozen: bool
) -> None:
    """Precisión del PR de la repetición en ADR-0023 §14: una finalista que no pasa la muestra
    mínima con un resultado neto positivo en su validación repetida no repite sus variantes ni
    tiene filtros, y se sabe que no pasa. Una cuya validación no se repitió, porque su encargo
    falló, se sabe que no pasa si no la pasa en lo que midió la búsqueda."""
    plan, backtests = _plan(2)
    _filters(plan, backtests, 0, failed=["neighbors"], sharpe="0.400000", neighbors=())
    validation = next(
        item.backtest_id
        for item in backtests
        if item.candidate_number == 1 and item.window == "validation" and item.variant is None
    )
    if sample != "no-repetida":
        assert not isinstance(sample, str)
        plan.samples[validation] = sample
    plan.finalists = (
        plan.finalists[0],
        dataclasses.replace(plan.finalists[1], measured=measured),
    )
    bodies = fz.freeze_bodies(SPEC, SUMMARY, plan, backtests, OPEN)
    if frozen:
        [body] = bodies
        assert (body["candidate_number"], body["demonstration"], body["neighbors"]) == (0, True, [])
    else:
        assert bodies == []


def test_puede_congelar_si_nada_lo_impide_salvo_los_filtros() -> None:
    plan, _backtests = _plan()
    assert fz.can_freeze(SPEC, SUMMARY, plan, OPEN)
    assert not fz.can_freeze(CANDLES, SUMMARY, plan, OPEN)
    assert not fz.can_freeze(SPEC, {**SUMMARY, "pbo": "0.500001"}, plan, OPEN)
    assert not fz.can_freeze(SPEC, SUMMARY, plan, fz.Gate(20, 0, True))
    plan.family_state, plan.family = "off", None
    assert not fz.can_freeze(SPEC, SUMMARY, plan, OPEN)


CANDLES: Final = {**SPEC, "market": {"data": "deriv_candles", "symbol": "frxXAUUSD"}}


def test_los_filtros_del_mercado_cuentan_las_finalistas_que_los_tienen() -> None:
    """Para el informe semanal (precisión del PR del informe semanal en ADR-0023 §14): cuántas
    finalistas tienen sus filtros y cuántas pasan cada uno, en el orden de `RESEARCH_FILTERS`."""
    plan, backtests = _plan()
    _filters(plan, backtests, 0, failed=["deflated_sharpe", "neighbors"])
    _filters(plan, backtests, 1, failed=[])
    validation = next(
        item.backtest_id
        for item in backtests
        if item.candidate_number == 2 and item.window == "validation" and item.variant is None
    )
    plan.filters[validation] = None
    assert fz.market_filters(plan, backtests) == (2, (2, 1, 2, 1, 2))
    plan.family_state = "off"
    assert fz.market_filters(plan, backtests) is None


def test_en_un_mercado_que_no_se_congela_las_que_pasan_son_hallazgos() -> None:
    plan, backtests = _plan()
    _filters(plan, backtests, 0, failed=["neighbors"])
    _filters(plan, backtests, 1, failed=[])
    _filters(plan, backtests, 2, failed=[], neighbors=(100, None, 100))
    finalist = plan.finalists[1]
    assert fz.findings(CANDLES, SUMMARY, plan, backtests, OPEN) == [
        (1, finalist.strategy_version_id)
    ]
    assert fz.freeze_bodies(CANDLES, SUMMARY, plan, backtests, OPEN) == []
    # En un mercado que se congela, son propuestas, no hallazgos.
    assert fz.findings(SPEC, SUMMARY, plan, backtests, OPEN) == []
    # Lo que impide congelar impide también encontrar.
    for gate in (fz.Gate(20, 4, False), fz.Gate(20, 0, True), fz.Gate(20, 0, False, True)):
        assert fz.findings(CANDLES, SUMMARY, plan, backtests, gate) == []
    assert fz.findings(CANDLES, {**SUMMARY, "pbo": "0.500001"}, plan, backtests, OPEN) == []
    # Sin ninguna que pase, no hay de demostración entre los hallazgos.
    for number in range(3):
        _filters(plan, backtests, number, failed=["min_sample"], sharpe="0.500000")
    assert fz.findings(CANDLES, SUMMARY, plan, backtests, OPEN) == []
