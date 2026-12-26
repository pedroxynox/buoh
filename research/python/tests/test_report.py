"""El informe semanal 1.1.0 (PR 4d3b de ADR-0023 §14 y precisión del PR del informe semanal;
ADR-0023 §10; ADR-0025 §4): las búsquedas de su semana, con su repetición, los últimos 20
controles de la versión y desde cuándo está detenida, lo que no encontró, lo que propone y lo que
encontró en los mercados que no se capturan en vivo, y las reglas entre campos de
`researchWeeklyReportSchema`, que el motor cumple al escribirlo."""

import copy
import dataclasses
import json
from typing import Any, Final

import pytest

from buoh_research import journal as jn
from buoh_research import report as rp
from buoh_research.contracts import load_validator
from buoh_research.service import utc_text
from buoh_research.view import instant_ms
from tests.vectors import REPO_ROOT

DAY: Final = rp.DAY_MS
# El lunes 2026-11-30 a las 00:00 UTC.
MONDAY: Final = instant_ms("2026-11-30T00:00:00.000Z")


def _entry(number: int, **changes: Any) -> jn.SearchEntry:
    entry = jn.SearchEntry(
        search_id=f"sha256:{number:064x}",
        engine_version="1.0.0",
        symbol="R_100",
        data="ticks",
        started_ms=MONDAY + DAY,
        last_ms=MONDAY + 2 * DAY,
        status="completed",
        finished_ms=MONDAY + 2 * DAY,
        summary_sha256=f"{number:064x}",
        candidates_evaluated=100 * number,
        finalists=3,
        controls=(("shuffled", "not_computed"),),
    )
    return dataclasses.replace(entry, **changes)


def _journal(*entries: jn.SearchEntry) -> jn.Journal:
    """El registro con sus búsquedas y, como las va guardando el ciclo al terminar cada una, el
    historial de sus controles."""
    journal = jn.Journal(MONDAY, MONDAY)
    for entry in entries:
        journal.searches[entry.search_id] = entry
    for entry in sorted(entries, key=lambda item: (item.finished_ms or 0, item.search_id)):
        journal.record_controls(entry, MONDAY)
    return journal


def _valid(report: dict[str, Any]) -> None:
    assert load_validator("research-weekly-report").errors(report) == []
    assert rp.report_rule_errors(report) == []


def test_la_semana_empieza_el_lunes_a_las_00_utc() -> None:
    assert rp.week_start(instant_ms("2026-12-02T15:30:00.000Z")) == MONDAY
    assert rp.week_start(MONDAY) == MONDAY
    assert rp.week_start(MONDAY - 1) == MONDAY - 7 * DAY
    assert rp.week_start(MONDAY + 7 * DAY - 1) == MONDAY
    with pytest.raises(ValueError, match="lunes"):
        rp.weekly_report(_journal(), MONDAY + DAY, engine_version="1.0.0")


def test_cuenta_las_busquedas_que_corrieron_en_su_semana() -> None:
    running = _entry(2, status="running", finished_ms=None, summary_sha256=None, finalists=0)
    gold = _entry(
        3,
        symbol="frxXAUUSD",
        status="interrupted",
        controls=(("shuffled", "approved"), ("r_100", "not_approved")),
    )
    # La terminó el domingo anterior: no es de esta semana.
    before = _entry(4, started_ms=MONDAY - 3 * DAY, finished_ms=MONDAY - 1, last_ms=MONDAY - 1)
    # Empezó el lunes siguiente.
    after = _entry(5, started_ms=MONDAY + 7 * DAY, finished_ms=MONDAY + 8 * DAY)
    elsewhere = _entry(6, status="elsewhere", summary_sha256=None)
    # Empezó la semana anterior y terminó en esta, con una versión anterior.
    spanning = _entry(7, started_ms=MONDAY - 2 * DAY, engine_version="0.9.0")
    journal = _journal(_entry(1), running, gold, before, after, elsewhere, spanning)
    report = rp.weekly_report(journal, MONDAY, engine_version="1.0.0")
    _valid(report)
    assert report["week"] == {"from_utc": utc_text(MONDAY), "to_utc": utc_text(MONDAY + 7 * DAY)}
    assert [item["search_id"] for item in report["searches"]] == [
        f"sha256:{number:064x}" for number in (1, 2, 3, 7)
    ]
    assert report["searches"][1] == {
        "candidates_evaluated": 200,
        "controls": [{"result": "not_computed", "role": "shuffled"}],
        "data": "ticks",
        "engine_version": "1.0.0",
        "finalists": 0,
        "market_filters": None,
        "search_id": running.search_id,
        "status": "running",
        "summary_sha256": None,
        "symbol": "R_100",
    }
    assert report["searches"][2]["controls"] == [
        {"result": "approved", "role": "shuffled"},
        {"result": "not_approved", "role": "r_100"},
    ]
    assert report["candidates_evaluated"] == 100 + 200 + 300 + 700
    assert report["engine_versions"] == ["0.9.0", "1.0.0"]
    # Los dos controles calculados de la versión: uno aprobado.
    assert report["controls"] == {
        "approved": 1,
        "considered": 2,
        "engine_version": "1.0.0",
        "failing": False,
        "stopped_since_utc": None,
    }
    assert report["not_found"] == []


def test_los_ultimos_20_controles_fallan_con_4_aprobados() -> None:
    entries = [
        _entry(
            number,
            finished_ms=MONDAY - 30 * DAY + number * DAY,
            started_ms=MONDAY - 31 * DAY + number * DAY,
            last_ms=MONDAY - 30 * DAY + number * DAY,
            controls=(("shuffled", "approved" if number <= 4 else "not_approved"),),
        )
        for number in range(1, 26)
    ]
    report = rp.weekly_report(_journal(*entries), MONDAY, engine_version="1.0.0")
    _valid(report)
    # Los 20 últimos son del 6 al 25: ninguno aprobado.
    assert report["controls"]["considered"] == 20
    assert report["controls"]["approved"] == 0
    entries[-1] = dataclasses.replace(
        entries[-1], controls=(("shuffled", "approved"),), engine_version="1.0.0"
    )
    for index in (20, 21, 22):
        entries[index] = dataclasses.replace(entries[index], controls=(("shuffled", "approved"),))
    report = rp.weekly_report(_journal(*entries), MONDAY, engine_version="1.0.0")
    _valid(report)
    assert report["controls"] == {
        "approved": 4,
        "considered": 20,
        "engine_version": "1.0.0",
        "failing": True,
        "stopped_since_utc": utc_text(MONDAY),
    }
    # Los de otra versión no cuentan.
    report = rp.weekly_report(_journal(*entries), MONDAY, engine_version="1.1.0")
    assert report["controls"]["considered"] == 0
    assert report["controls"]["stopped_since_utc"] is None


def test_una_version_detenida_lo_sigue_diciendo_con_sus_aprobados_fuera_de_los_20() -> None:
    journal = _journal(_entry(1, controls=(("shuffled", "not_approved"),)))
    journal.failing_controls["1.0.0"] = MONDAY - 40 * DAY
    report = rp.weekly_report(journal, MONDAY, engine_version="1.0.0")
    _valid(report)
    assert report["controls"]["failing"] is False
    assert report["controls"]["stopped_since_utc"] == utc_text(MONDAY - 40 * DAY)


def test_lo_que_no_encontro_son_los_mercados_sin_finalistas() -> None:
    journal = _journal(
        _entry(1, finalists=0),
        _entry(
            2,
            symbol="frxXAUUSD",
            finalists=0,
            controls=(("shuffled", "not_computed"), ("r_100", "not_computed")),
        ),
        _entry(3, symbol="frxXAUUSD", finalists=2, data="deriv_candles"),
        _entry(
            4,
            symbol="cryBTCUSD",
            data="deriv_candles",
            status="running",
            finished_ms=None,
            summary_sha256=None,
            finalists=0,
        ),
    )
    report = rp.weekly_report(journal, MONDAY, engine_version="1.0.0")
    _valid(report)
    assert report["not_found"] == [
        {"data": "ticks", "symbol": "R_100"},
        {"data": "ticks", "symbol": "frxXAUUSD"},
    ]
    assert report["proposals"] == report["not_live_findings"] == []


def test_las_versiones_con_una_diferencia_de_paridad_son_las_sabidas_antes_de_su_fin() -> None:
    journal = _journal(_entry(1), _entry(2))
    # La de hace 200 días ya no tiene búsquedas en el registro, y sus congelaciones siguen
    # detenidas; la que se supo después de la semana no va en su informe.
    journal.parity_mismatches = {
        "0.9.0": MONDAY - 200 * DAY,
        "1.0.0": MONDAY + 2 * DAY,
        "1.2.0": MONDAY + 7 * DAY,
    }
    report = rp.weekly_report(journal, MONDAY, engine_version="1.1.0")
    _valid(report)
    assert report["parity_mismatches"] == [
        {"engine_version": "0.9.0", "found_at_utc": utc_text(MONDAY - 200 * DAY)},
        {"engine_version": "1.0.0", "found_at_utc": utc_text(MONDAY + 2 * DAY)},
    ]
    assert report["engine_versions"] == ["0.9.0", "1.0.0", "1.1.0"]
    assert [item["search_id"] for item in report["searches"]] == [
        _entry(1).search_id,
        _entry(2).search_id,
    ]
    next_week = rp.weekly_report(journal, MONDAY + 7 * DAY, engine_version="1.2.0")
    _valid(next_week)
    assert [item["engine_version"] for item in next_week["parity_mismatches"]] == [
        "0.9.0",
        "1.0.0",
        "1.2.0",
    ]
    plain = rp.weekly_report(_journal(_entry(1)), MONDAY, engine_version="1.0.0")
    assert plain["parity_mismatches"] == []


def test_con_mas_de_15_versiones_con_diferencias_van_las_ultimas_que_se_supieron() -> None:
    journal = _journal(_entry(1))
    journal.parity_mismatches = {f"2.0.{number}": MONDAY - number * DAY for number in range(20)}
    report = rp.weekly_report(journal, MONDAY, engine_version="1.0.0")
    _valid(report)
    assert [item["engine_version"] for item in report["parity_mismatches"]] == sorted(
        f"2.0.{number}" for number in range(15)
    )
    assert len(report["engine_versions"]) == rp.MAX_VERSIONS
    assert "1.0.0" in report["engine_versions"]


def _version(number: int) -> str:
    return f"sha256:{number:064x}"


ALL_PASS: Final = (3, (3, 3, 3, 3, 3))


def test_propone_sus_congelaciones_de_la_semana_y_encuentra_en_los_demas_mercados() -> None:
    # Resumida el domingo anterior; sus filtros, el sábado, y sus congelaciones, una ese día y otra
    # el lunes de la semana del informe: la búsqueda corre en las dos semanas.
    live = _entry(
        1,
        started_ms=MONDAY - 3 * DAY,
        finished_ms=MONDAY - DAY,
        last_ms=MONDAY - DAY,
        filtered_ms=MONDAY - 2 * DAY,
        market_filters=ALL_PASS,
        proposals=(
            jn.Proposal(4, _version(14), False, MONDAY - 2 * DAY),
            jn.Proposal(2, _version(12), False, MONDAY),
        ),
    )
    candles = _entry(
        2,
        symbol="frxXAUUSD",
        data="deriv_candles",
        filtered_ms=MONDAY + 2 * DAY,
        market_filters=(3, (3, 2, 3, 2, 3)),
        findings=((5, _version(25)), (1, _version(21))),
    )
    # Filtrada después de la semana: sin filtros ni hallazgos en su informe.
    later = _entry(
        3,
        symbol="frxEURUSD",
        data="deriv_candles",
        filtered_ms=MONDAY + 7 * DAY,
        market_filters=ALL_PASS,
        findings=((1, _version(31)),),
    )
    report = rp.weekly_report(_journal(live, candles, later), MONDAY, engine_version="1.0.0")
    _valid(report)
    assert [item["search_id"] for item in report["searches"]] == [
        live.search_id,
        candles.search_id,
        later.search_id,
    ]
    assert report["searches"][0]["market_filters"] == {
        "filters": [
            {"filter": name, "passed": 3}
            for name in ("costs_and_latency", "deflated_sharpe", "min_sample", "neighbors")
        ]
        + [{"filter": "subwindows", "passed": 3}],
        "measured": 3,
    }
    assert report["searches"][2]["market_filters"] is None
    assert report["proposals"] == [
        {
            "candidate_number": 2,
            "demonstration": False,
            "frozen_at_utc": utc_text(MONDAY),
            "search_id": live.search_id,
            "strategy_version_id": _version(12),
        }
    ]
    assert report["not_live_findings"] == [
        {
            "candidate_number": 1,
            "search_id": candles.search_id,
            "strategy_version_id": _version(21),
        },
        {
            "candidate_number": 5,
            "search_id": candles.search_id,
            "strategy_version_id": _version(25),
        },
    ]
    before = rp.weekly_report(
        _journal(live, candles, later), MONDAY - 7 * DAY, engine_version="1.0.0"
    )
    _valid(before)
    assert [item["candidate_number"] for item in before["proposals"]] == [4]
    assert before["searches"][0]["market_filters"] == report["searches"][0]["market_filters"]
    assert before["not_live_findings"] == []


def test_lleva_como_mucho_100_hallazgos() -> None:
    many = _entry(
        1,
        symbol="frxXAUUSD",
        data="deriv_candles",
        finalists=120,
        filtered_ms=MONDAY + DAY,
        market_filters=(120, (120,) * 5),
        findings=tuple((number, _version(number)) for number in range(120)),
    )
    report = rp.weekly_report(_journal(many), MONDAY, engine_version="1.0.0")
    _valid(report)
    assert [item["candidate_number"] for item in report["not_live_findings"]] == list(range(100))


def _report() -> dict[str, Any]:
    live = _entry(
        1,
        filtered_ms=MONDAY + 2 * DAY,
        market_filters=ALL_PASS,
        proposals=(jn.Proposal(1, _version(11), False, MONDAY + 3 * DAY),),
    )
    gold = _entry(
        2, symbol="frxXAUUSD", controls=(("shuffled", "approved"), ("r_100", "not_approved"))
    )
    candles = _entry(
        3,
        symbol="frxXAUUSD",
        data="deriv_candles",
        filtered_ms=MONDAY + 2 * DAY,
        market_filters=(3, (3, 1, 3, 3, 3)),
        findings=((2, _version(32)),),
    )
    report = rp.weekly_report(_journal(live, gold, candles), MONDAY, engine_version="1.0.0")
    report["patterns"] = [
        {
            "bucket": None,
            "other_symbol": "frxXAUUSD",
            "pattern": "cross_market",
            "sample": 10,
            "symbol": "R_100",
            "value": "0.500000",
            "window": {"from_utc": utc_text(MONDAY), "to_utc": utc_text(MONDAY + DAY)},
        }
    ]
    _valid(report)
    return report


def _set(path: str, value: Any) -> Any:
    def change(report: dict[str, Any]) -> None:
        *parents, last = path.split("/")
        target: Any = report
        for part in parents:
            target = target[int(part)] if isinstance(target, list) else target[part]
        target[int(last) if isinstance(target, list) else last] = value

    return change


def _proposal(**changes: Any) -> Any:
    def change(report: dict[str, Any]) -> None:
        report["proposals"].append({**report["proposals"][0], **changes})

    return change


@pytest.mark.parametrize(
    ("change", "error"),
    [
        (_set("week/from_utc", utc_text(MONDAY + DAY)), "week"),
        (_set("engine_versions", ["1.0.0", "0.9.0"]), "engine_versions"),
        (_set("searches/0/engine_version", "2.0.0"), "engine_versions"),
        (_set("searches/0/summary_sha256", None), "searches/0/summary_sha256"),
        (
            _set("searches/1/controls", [{"result": "approved", "role": "shuffled"}]),
            "searches/1/controls",
        ),
        (_set("searches/0/market_filters/measured", 4), "searches/0/market_filters"),
        (_set("searches/0/market_filters/filters/0/passed", 4), "searches/0/market_filters"),
        (
            _set("searches/0/market_filters/filters/0/filter", "subwindows"),
            "searches/0/market_filters",
        ),
        (_set("candidates_evaluated", 1), "candidates_evaluated"),
        (_set("controls/failing", True), "controls"),
        (
            _set(
                "controls",
                {
                    "approved": 4,
                    "considered": 4,
                    "engine_version": "1.0.0",
                    "failing": True,
                    "stopped_since_utc": None,
                },
            ),
            "controls/stopped_since_utc",
        ),
        (
            _set(
                "parity_mismatches",
                [
                    {"engine_version": "1.0.0", "found_at_utc": utc_text(MONDAY)},
                    {"engine_version": "1.0.0", "found_at_utc": utc_text(MONDAY)},
                ],
            ),
            "parity_mismatches",
        ),
        (_set("inconsistent_searches", [_entry(1).search_id]), "proposals/0"),
        (
            _set(
                "parity_mismatches",
                [{"engine_version": "1.0.0", "found_at_utc": utc_text(MONDAY + 3 * DAY)}],
            ),
            "proposals/0",
        ),
        (_set("controls/stopped_since_utc", utc_text(MONDAY + DAY)), "proposals/0"),
        (_set("controls/stopped_since_utc", utc_text(MONDAY + 3 * DAY)), "proposals/0"),
        (
            _set("proposals/0/frozen_at_utc", utc_text(MONDAY + 7 * DAY)),
            "proposals/0/frozen_at_utc",
        ),
        (_set("patterns/0/other_symbol", None), "patterns/0/other_symbol"),
        (_set("patterns/0/window/to_utc", utc_text(MONDAY)), "patterns/0/window"),
        (_set("searches/0/market_filters", None), "proposals/0"),
        (_set("searches/2/market_filters", None), "not_live_findings/0"),
        (_proposal(candidate_number=2, demonstration=True), "proposals/1"),
        (
            _set(
                "not_live_findings",
                [
                    {
                        "candidate_number": number,
                        "search_id": _entry(3).search_id,
                        "strategy_version_id": _version(30 + number),
                    }
                    for number in (2, 3)
                ],
            ),
            "searches/2/market_filters",
        ),
        (_set("not_found", [{"data": "ticks", "symbol": "R_100"}] * 2), "not_found"),
    ],
)
def test_las_reglas_entre_campos_del_informe(change: Any, error: str) -> None:
    report = copy.deepcopy(_report())
    change(report)
    assert error in rp.report_rule_errors(report)


def test_el_motor_solo_comprueba_los_informes_que_escribe() -> None:
    with pytest.raises(ValueError, match="que escribe"):
        rp.report_rule_errors({**_report(), "schema_version": "1.0.0"})


def test_el_informe_1_1_0_del_ejemplo_de_los_contratos_cumple_las_mismas_reglas() -> None:
    """El ejemplo de `packages/contracts`, que valida `researchWeeklyReportSchema`, también cumple
    las reglas que comprueba el motor, y lo que rompe una, en las dos."""
    fixtures = REPO_ROOT / "packages/contracts/test/fixtures/research-contracts.json"
    report = json.loads(fixtures.read_text("utf-8"))["report_1_1"]
    _valid(report)
    late = copy.deepcopy(report)
    late["proposals"][0]["frozen_at_utc"] = "2026-11-30T00:00:00.000Z"
    assert rp.report_rule_errors(late) == ["proposals/0/frozen_at_utc"]
