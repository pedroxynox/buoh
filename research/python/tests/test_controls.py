"""Los filtros de los controles negativos y su resultado en el resumen (ADR-0025 §4, «Controles
negativos»; PR 6b de su §15). Cada medición de `control_filters` se compara con el evaluador de
referencia sobre la serie barajada, recorrida aparte, con su ejecución: la de la búsqueda, la de
`cost_scale` 1,5 y la de 2000 ms; y las vecinas, con las de `buoh_research.neighbors`."""

import itertools
from pathlib import Path
from typing import Any, Final

import pytest

from buoh_research import evaluator as ev
from buoh_research import evidence as ef
from buoh_research import grammar as gr
from buoh_research import host as hs
from buoh_research import neighbors as nb
from buoh_research import search as se
from buoh_research import statistics as st
from buoh_research.view import instant_ms
from scripts import datos_sinteticos as ds

RESPONSIBLE: Final = "01934f3a-7b2c-7d4e-8f60-0a1b2c3d4e5f"
ENVIRONMENT: Final = {
    "cpu_model": "sintetica",
    "engine_version": gr.ENGINE_VERSION,
    "packages": [{"name": "numba", "version": "0.68.1"}, {"name": "optuna", "version": "5.1.0"}],
    "python_version": "3.14.10",
}
FAMILY: Final = ef.Family(60, st.statistics_of([120_000, -40_000, 310_000, 15_000]))


@pytest.fixture(scope="module")
def patterned() -> se.SeriesData:
    # Con esta semilla, las finalistas de la barajada operan en validación.
    return ds.series("R_100", 8, seed=3, pattern=True)


@pytest.fixture(scope="module")
def spec() -> dict[str, Any]:
    return ds.spec(days=8, train_days=5)


@pytest.fixture(scope="module")
def result(spec: dict[str, Any], patterned: se.SeriesData) -> se.SearchResult:
    return se.run_search(spec, {"market": patterned}, responsible=RESPONSIBLE)


@pytest.fixture(scope="module")
def controls(
    spec: dict[str, Any], patterned: se.SeriesData, result: se.SearchResult
) -> tuple[se.ControlFilters, ...]:
    return se.control_filters(
        spec, {"market": patterned}, result, {"shuffled": FAMILY}, responsible=RESPONSIBLE
    )


def _settlements(
    spec: dict[str, Any],
    items: tuple[hs.HostItem, ...],
    definition: dict[str, Any],
    execution: ev.EvaluatorExecution,
) -> tuple[list[tuple[int, int]], frozenset[int]]:
    """Las liquidadas y los días con horario de la validación, con el evaluador de referencia."""
    window = spec["windows"]["validation"]
    from_ms, to_ms = instant_ms(window["from_utc"]), instant_ms(window["to_utc"])
    source = se.ItemsSource(items)
    config = hs.HostConfig(
        indicators_from_ms=instant_ms(spec["period"]["from_utc"]),
        window_from_ms=from_ms,
        window_to_ms=to_ms,
        history_profile=None,
    )
    prelude = hs.prepare_host(definition, source.records())
    events = list(
        hs.host_events(
            definition,
            config,
            prelude,
            itertools.takewhile(lambda item: item.instant_ms <= to_ms, items),
            to_ms,
        )
    )
    settled = [
        (decision.instant_ms, decision.result_cents or 0)
        for step in ev.evaluate(definition, execution, events)
        for decision in step.decisions
        if decision.decision == "liquidar"
    ]
    return settled, st.schedule_days(events, from_ms, to_ms)


def test_cada_medicion_es_la_del_evaluador_de_referencia_sobre_la_serie_barajada(
    spec: dict[str, Any],
    patterned: se.SeriesData,
    result: se.SearchResult,
    controls: tuple[se.ControlFilters, ...],
) -> None:
    assert [item.role for item in controls] == ["shuffled"]
    shuffled = result.series[1]
    assert len(controls[0].candidates) == len(shuffled.finalists) > 0
    assert isinstance(patterned.items, tuple)
    items = se.shuffled_items(
        patterned.items, "R_100", se._generator(int(spec["seed"]), se._STREAM_SHUFFLE)
    )
    grammar = gr.Grammar(spec)
    role = grammar.role(
        "shuffled", "R_100", patterned.quality_profile_id, patterned.quality_profile_sha256
    )
    window = spec["windows"]["validation"]
    from_ms, to_ms = instant_ms(window["from_utc"]), instant_ms(window["to_utc"])
    latency = spec["execution"]["latency_ms"]
    # Las dos primeras finalistas, para que la prueba no tarde.
    for number, filters in list(zip(shuffled.finalists, controls[0].candidates, strict=True))[:2]:
        choices = gr.from_genome(shuffled.rows[number].genome)
        definition = grammar.definition(
            choices,
            role,
            search_id=result.search_id,
            candidate_number=number,
            responsible=RESPONSIBLE,
        )
        settled, days = _settlements(spec, items, definition, ev.EvaluatorExecution(latency, "1"))
        assert filters.validation == ef.daily_results(settled, days, from_ms, to_ms)
        # La medición de la búsqueda en validación es la misma.
        validation = shuffled.rows[number].validation
        assert validation is not None
        assert validation.trade_count == len(settled) > 0
        costs, _days = _settlements(spec, items, definition, ev.EvaluatorExecution(latency, "1.5"))
        double, _days = _settlements(spec, items, definition, ev.EvaluatorExecution(latency, "2"))
        # Los costos cambian el resultado: la variante es la de 1,5.
        assert sum(c for _i, c in costs) != sum(c for _i, c in double)
        slow, _days = _settlements(spec, items, definition, ev.EvaluatorExecution(2000, "1"))
        assert filters.variants == (sum(c for _i, c in costs), sum(c for _i, c in slow))
        neighbors = nb.neighbor_definitions(
            grammar,
            choices,
            role,
            search_id=result.search_id,
            candidate_number=number,
            responsible=RESPONSIBLE,
        )
        nets = []
        for neighbor in neighbors:
            found, _days = _settlements(spec, items, neighbor, ev.EvaluatorExecution(latency, "1"))
            nets.append(sum(c for _i, c in found))
        assert filters.neighbors == tuple(nets)
        assert filters == ef.candidate_filters(filters.validation, FAMILY, filters.variants, nets)


def test_sale_igual_con_varios_procesos_y_con_la_carpeta_de_trabajo(
    spec: dict[str, Any],
    patterned: se.SeriesData,
    result: se.SearchResult,
    controls: tuple[se.ControlFilters, ...],
    tmp_path: Path,
) -> None:
    again = se.control_filters(
        spec,
        {"market": patterned},
        result,
        {"shuffled": FAMILY},
        responsible=RESPONSIBLE,
        processes=2,
        work_dir=tmp_path / "trabajo",
    )
    assert again == controls
    assert list((tmp_path / "trabajo").iterdir()) == []


def test_una_busqueda_de_2000_ms_usa_la_validacion_como_su_variante(
    spec: dict[str, Any], patterned: se.SeriesData
) -> None:
    slow = {**spec, "execution": {**spec["execution"], "latency_ms": 2000}}
    found = se.run_search(slow, {"market": patterned}, responsible=RESPONSIBLE)
    controls = se.control_filters(
        slow, {"market": patterned}, found, {"shuffled": FAMILY}, responsible=RESPONSIBLE
    )
    for filters in controls[0].candidates:
        assert filters.validation is not None
        assert filters.variants[1] == sum(filters.validation.daily_cents)


def test_el_resumen_lleva_el_resultado_y_los_recuentos_de_cada_control(
    result: se.SearchResult, controls: tuple[se.ControlFilters, ...]
) -> None:
    lists = [se.candidate_list(result.search_id, series) for series in result.series]
    summary = se.summary_document(
        result,
        lists,
        location="temporal",
        started_at_utc="2026-01-10T00:00:00.000Z",
        finished_at_utc="2026-01-10T01:00:00.000Z",
        environment=ENVIRONMENT,
        controls=controls,
    )
    market, shuffled = summary["series"]
    assert market["control"] is None and market["filters"] == []
    candidates = controls[0].candidates
    assert shuffled["filters"] == [
        {"filter": name, "passed": sum(1 for item in candidates if name not in item.failed)}
        for name in ef.FILTERS
    ]
    assert shuffled["control"] == ("approved" if controls[0].approved else "not_approved")
    # Sin calcular, como antes del PR 6b.
    plain = se.summary_document(
        result,
        lists,
        location="temporal",
        started_at_utc="2026-01-10T00:00:00.000Z",
        finished_at_utc="2026-01-10T01:00:00.000Z",
        environment=ENVIRONMENT,
    )
    assert plain["series"][1]["control"] == "not_computed"
    assert plain["series"][1]["filters"] == []
    with pytest.raises(ValueError, match="sus finalistas"):
        se.summary_document(
            result,
            lists,
            location="temporal",
            started_at_utc="2026-01-10T00:00:00.000Z",
            finished_at_utc="2026-01-10T01:00:00.000Z",
            environment=ENVIRONMENT,
            controls=(se.ControlFilters("shuffled", candidates[:1]),),
        )


def test_un_control_aprueba_si_una_finalista_pasa_todos_los_filtros() -> None:
    def filters(failed: tuple[str, ...]) -> ef.CandidateFilters:
        return ef.CandidateFilters(None, None, ef.Deflated(1, None, 0.0, None), (1, 1), (), failed)

    passing = se.ControlFilters("shuffled", (filters(("neighbors",)), filters(())))
    assert passing.approved
    assert passing.counts() == [
        {"filter": "costs_and_latency", "passed": 2},
        {"filter": "deflated_sharpe", "passed": 2},
        {"filter": "min_sample", "passed": 2},
        {"filter": "neighbors", "passed": 1},
        {"filter": "subwindows", "passed": 2},
    ]
    assert not se.ControlFilters("shuffled", (filters(("min_sample",)),)).approved
    assert not se.ControlFilters("shuffled", ()).approved


def test_solo_los_controles_de_la_busqueda(
    spec: dict[str, Any], patterned: se.SeriesData, result: se.SearchResult
) -> None:
    with pytest.raises(ValueError, match="controles"):
        se.control_filters(
            spec, {"market": patterned}, result, {"market": FAMILY}, responsible=RESPONSIBLE
        )
    with pytest.raises(ValueError, match="controles"):
        se.control_filters(
            spec, {"market": patterned}, result, {"r_100": FAMILY}, responsible=RESPONSIBLE
        )


def test_las_tres_pasadas_son_la_de_la_busqueda_la_de_costos_y_la_de_2000_ms(
    spec: dict[str, Any],
    patterned: se.SeriesData,
    result: se.SearchResult,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """En estos datos la latencia no cambia el resultado, así que se mira con qué ejecución corre
    cada pasada: las finalistas con sus vecinas, y las finalistas solas en las dos variantes."""
    seen: list[tuple[int, str, int]] = []
    original = se._settled_pass

    def spy(*args: Any) -> Any:
        execution, planned = args[3], args[4]
        seen.append((execution.latency_ms, execution.cost_scale, len(planned)))
        return original(*args)

    monkeypatch.setattr(se, "_settled_pass", spy)
    se.control_filters(
        spec, {"market": patterned}, result, {"shuffled": FAMILY}, responsible=RESPONSIBLE
    )
    finalists = len(result.series[1].finalists)
    assert [(latency, scale) for latency, scale, _count in seen] == [
        (1000, "1"),
        (1000, "1.5"),
        (2000, "1"),
    ]
    assert seen[1][2] == seen[2][2] == finalists < seen[0][2]
