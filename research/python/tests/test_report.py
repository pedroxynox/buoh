"""El informe semanal (PR 4d3b de ADR-0023 §14; ADR-0023 §10; ADR-0025 §4): las búsquedas de su
semana, los últimos 20 controles de la versión, lo que no encontró, y las reglas entre campos de
`researchWeeklyReportSchema`, que el motor cumple al escribirlo."""

import copy
import dataclasses
from typing import Any, Final

import pytest

from buoh_research import journal as jn
from buoh_research import report as rp
from buoh_research.contracts import load_validator
from buoh_research.service import utc_text
from buoh_research.view import instant_ms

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
    }
    # Los de otra versión no cuentan.
    report = rp.weekly_report(_journal(*entries), MONDAY, engine_version="1.1.0")
    assert report["controls"]["considered"] == 0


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
    assert report["parity_mismatch_versions"] == ["0.9.0", "1.0.0"]
    assert report["engine_versions"] == ["0.9.0", "1.0.0", "1.1.0"]
    assert [item["search_id"] for item in report["searches"]] == [
        _entry(1).search_id,
        _entry(2).search_id,
    ]
    next_week = rp.weekly_report(journal, MONDAY + 7 * DAY, engine_version="1.2.0")
    _valid(next_week)
    assert next_week["parity_mismatch_versions"] == ["0.9.0", "1.0.0", "1.2.0"]
    plain = rp.weekly_report(_journal(_entry(1)), MONDAY, engine_version="1.0.0")
    assert plain["parity_mismatch_versions"] == []


def test_con_mas_de_15_versiones_con_diferencias_van_las_ultimas_que_se_supieron() -> None:
    journal = _journal(_entry(1))
    journal.parity_mismatches = {f"2.0.{number}": MONDAY - number * DAY for number in range(20)}
    report = rp.weekly_report(journal, MONDAY, engine_version="1.0.0")
    _valid(report)
    assert report["parity_mismatch_versions"] == sorted(f"2.0.{number}" for number in range(15))
    assert len(report["engine_versions"]) == rp.MAX_VERSIONS
    assert "1.0.0" in report["engine_versions"]


def _report() -> dict[str, Any]:
    gold = _entry(
        2, symbol="frxXAUUSD", controls=(("shuffled", "approved"), ("r_100", "not_approved"))
    )
    report = rp.weekly_report(_journal(_entry(1), gold), MONDAY, engine_version="1.0.0")
    report["proposals"] = [
        {
            "candidate_number": 1,
            "search_id": _entry(1).search_id,
            "strategy_version_id": "sha256:" + "f" * 64,
        }
    ]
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
        (_set("candidates_evaluated", 1), "candidates_evaluated"),
        (_set("controls/failing", True), "controls"),
        (_set("inconsistent_searches", [_entry(1).search_id]), "proposals/0"),
        (_set("patterns/0/other_symbol", None), "patterns/0/other_symbol"),
        (_set("patterns/0/window/to_utc", utc_text(MONDAY)), "patterns/0/window"),
        (_set("not_live_findings", _report()["proposals"]), "not_live_findings/0"),
        (_set("not_found", [{"data": "ticks", "symbol": "R_100"}] * 2), "not_found"),
    ],
)
def test_las_reglas_entre_campos_del_informe(change: Any, error: str) -> None:
    report = copy.deepcopy(_report())
    change(report)
    assert error in rp.report_rule_errors(report)
