"""El informe semanal (`ResearchWeeklyReport` 1.1.0; ADR-0023 §10; PR 4d3b de su §14, y precisión
del PR del informe semanal).

Cada lunes a las 00:00 UTC, el motor escribe en `permanente/informes/` de `buoh-investigacion` el
informe de la semana que termina, con su SHA-256 por nombre (ADR-0023 §7; PR 6a de su §14). Lo arma
de su registro (`buoh_research.journal`), como está al escribirlo, que suele ser en el primer lote
después de la hora:

- las búsquedas que corrieron en la semana: las que empezaron antes de su fin y terminaron, o
  siguen, después de su principio, contando su repetición: lo último que supo de ella, sus filtros
  o una congelación. Una terminada lleva el SHA-256 de su resumen, sus candidatas evaluadas, sus
  finalistas y el resultado de sus controles, como su resumen, y los filtros de su serie del
  mercado si el motor los supo antes del fin de la semana (`market_filters`); una en curso, las
  evaluadas hasta entonces, sin resumen, finalistas ni filtros, y sus controles como `not_computed`;
- los últimos 20 controles calculados de la versión del motor, de todas sus búsquedas del registro
  (ADR-0025 §4; `Journal.recent`), de su historial, que no vence con sus búsquedas: `not_computed`
  no cuenta, y los calcula el motor desde el PR 6b de ADR-0025. Con ellos, desde cuándo esa
  versión no congela nada por sus controles, aunque los aprobados ya hayan salido de los 20
  (`stopped_since_utc`);
- los patrones del último estudio de cada mercado en la semana;
- `not_found`: los mercados con alguna búsqueda terminada en la semana y ninguna búsqueda de la
  semana con finalistas;
- las versiones del motor con una diferencia de paridad (ADR-0024 §9; PR 5d de su §12), con la hora
  en que se supo: las que el registro sabe, desde antes del fin de la semana, con alguna repetición
  de una finalista en `apps/backtest` que no dio las decisiones de Python. Sus congelaciones quedan
  detenidas desde entonces, y la marca no vence con sus búsquedas;
- las propuestas: las congelaciones que registró la API en la semana, por la hora del motor en que
  lo supo, y si son de demostración (`buoh_research.freeze`);
- los hallazgos de los mercados que no se capturan en vivo: las finalistas de las búsquedas cuyos
  filtros supo el motor en la semana que habría congelado si fueran sobre ticks de R_100 o del oro.

Las búsquedas inconsistentes llegan con el PR 4 de ADR-0025: van vacías. Un resultado negativo se
muestra entero.

Un motor que estuvo parado escribe al volver los informes de las semanas que faltan, con lo que
sabe entonces. El primer informe es el de la semana en que arrancó el motor por primera vez.
"""

import itertools
from collections.abc import Mapping, Sequence
from typing import Any, Final

from buoh_research.journal import Journal, SearchEntry
from buoh_research.service import utc_text
from buoh_research.view import instant_ms

SCHEMA_VERSION: Final = "1.1.0"
DAY_MS: Final = 86_400_000
WEEK_MS: Final = 7 * DAY_MS
FAILING_CONTROLS: Final = 4
MAX_SEARCHES: Final = 500
MAX_PATTERNS: Final = 2000
MAX_VERSIONS: Final = 16
MAX_CANDIDATES: Final = 100
_LIVE: Final = frozenset({"R_100", "frxXAUUSD"})
_FILTERS: Final = ("costs_and_latency", "deflated_sharpe", "min_sample", "neighbors", "subwindows")


def week_start(ms: int) -> int:
    """El lunes a las 00:00 UTC de la semana de `ms`."""
    days = ms // DAY_MS
    # El 1970-01-01 fue jueves: con el lunes en 0, el día 0 es el 3.
    return (days - (days + 3) % 7) * DAY_MS


def _active(entry: SearchEntry, from_ms: int, to_ms: int) -> bool:
    if entry.status == "elsewhere" or entry.started_ms >= to_ms:
        return False
    return entry.end_ms >= from_ms


def _market_filters(entry: SearchEntry, to_ms: int) -> dict[str, Any] | None:
    if entry.market_filters is None or entry.filtered_ms is None or entry.filtered_ms >= to_ms:
        return None
    measured, passed = entry.market_filters
    return {
        "filters": [
            {"filter": name, "passed": count} for name, count in zip(_FILTERS, passed, strict=True)
        ],
        "measured": measured,
    }


def _search_document(entry: SearchEntry, to_ms: int) -> dict[str, Any]:
    running = entry.status == "running"
    return {
        "candidates_evaluated": entry.candidates_evaluated,
        "controls": [
            {"result": "not_computed" if running else result, "role": role}
            for role, result in entry.controls
        ],
        "data": entry.data,
        "engine_version": entry.engine_version,
        "finalists": 0 if running else entry.finalists,
        "market_filters": None if running else _market_filters(entry, to_ms),
        "search_id": entry.search_id,
        "status": entry.status,
        "summary_sha256": None if running else entry.summary_sha256,
        "symbol": entry.symbol,
    }


def _controls(journal: Journal, engine_version: str) -> dict[str, Any]:
    considered, approved = journal.recent(engine_version)
    stopped = journal.failing_controls.get(engine_version)
    return {
        "approved": approved,
        "considered": considered,
        "engine_version": engine_version,
        "failing": approved >= FAILING_CONTROLS,
        "stopped_since_utc": None if stopped is None else utc_text(stopped),
    }


def _key(item: Mapping[str, Any]) -> str:
    return f"{item['search_id']}:{item['candidate_number']:016d}"


def _candidates(
    entries: Sequence[SearchEntry], from_ms: int, to_ms: int
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Las propuestas y los hallazgos de la semana, de sus búsquedas, por búsqueda y número."""
    proposals = [
        {
            "candidate_number": item.candidate_number,
            "demonstration": item.demonstration,
            "frozen_at_utc": utc_text(item.frozen_ms),
            "search_id": entry.search_id,
            "strategy_version_id": item.strategy_version_id,
        }
        for entry in entries
        for item in entry.proposals
        if from_ms <= item.frozen_ms < to_ms
    ]
    findings = [
        {"candidate_number": number, "search_id": entry.search_id, "strategy_version_id": version}
        for entry in entries
        if entry.filtered_ms is not None and from_ms <= entry.filtered_ms < to_ms
        for number, version in entry.findings
    ]
    return (
        sorted(proposals, key=_key)[:MAX_CANDIDATES],
        sorted(findings, key=_key)[:MAX_CANDIDATES],
    )


def weekly_report(journal: Journal, from_ms: int, *, engine_version: str) -> dict[str, Any]:
    """El `ResearchWeeklyReport` de la semana que empieza en `from_ms`, un lunes a las 00:00 UTC."""
    if week_start(from_ms) != from_ms:
        raise ValueError("La semana empieza un lunes a las 00:00 UTC.")
    to_ms = from_ms + WEEK_MS
    entries = sorted(
        (entry for entry in journal.searches.values() if _active(entry, from_ms, to_ms)),
        key=lambda entry: (-entry.end_ms, entry.search_id),
    )[:MAX_SEARCHES]
    entries.sort(key=lambda entry: entry.search_id)
    searches = [_search_document(entry, to_ms) for entry in entries]
    # Las que se supieron antes del fin de la semana; si son muchas, las últimas que se supieron:
    # el informe nombra como mucho `MAX_VERSIONS`.
    mismatch = [
        (version, found)
        for version, found in sorted(
            (
                (version, found)
                for version, found in journal.parity_mismatches.items()
                if found < to_ms
            ),
            key=lambda pair: (-pair[1], pair[0]),
        )
    ][: MAX_VERSIONS - 1]
    pinned = {engine_version, *(version for version, _found in mismatch)}
    versions = sorted(pinned | {entry.engine_version for entry in entries})
    if len(versions) > MAX_VERSIONS:
        others = sorted(set(versions) - pinned, reverse=True)
        keep = pinned | set(others[: MAX_VERSIONS - len(pinned)])
        searches = [item for item in searches if item["engine_version"] in keep]
        entries = [entry for entry in entries if entry.engine_version in keep]
        versions = sorted(keep)
    proposals, findings = _candidates(entries, from_ms, to_ms)
    patterns = [
        pattern.document()
        for _key, study in sorted(journal.studies.items())
        if study.week_ms == from_ms
        for pattern in study.patterns
    ][:MAX_PATTERNS]
    markets: dict[tuple[str, str], list[Mapping[str, Any]]] = {}
    for item in searches:
        markets.setdefault((item["symbol"], item["data"]), []).append(item)
    not_found = [
        {"data": data, "symbol": symbol}
        for (symbol, data), items in sorted(
            markets.items(), key=lambda pair: f"{pair[0][0]}:{pair[0][1]}"
        )
        if any(item["status"] != "running" for item in items)
        and all(item["finalists"] == 0 for item in items)
    ]
    return {
        "candidates_evaluated": sum(item["candidates_evaluated"] for item in searches),
        "controls": _controls(journal, engine_version),
        "engine_versions": versions,
        "inconsistent_searches": [],
        "not_found": not_found,
        "not_live_findings": findings,
        "parity_mismatches": [
            {"engine_version": version, "found_at_utc": utc_text(found)}
            for version, found in sorted(mismatch)
        ],
        "patterns": patterns,
        "proposals": proposals,
        "schema_version": SCHEMA_VERSION,
        "searches": searches,
        "week": {"from_utc": utc_text(from_ms), "to_utc": utc_text(to_ms)},
    }


def _sorted_unique(values: Sequence[str]) -> bool:
    return all(earlier < later for earlier, later in itertools.pairwise(values))


def _market_filters_errors(searches: Sequence[Mapping[str, Any]]) -> list[str]:
    errors: list[str] = []
    for index, item in enumerate(searches):
        filters = item["market_filters"]
        if filters is None:
            continue
        if (
            item["status"] == "running"
            or [entry["filter"] for entry in filters["filters"]] != list(_FILTERS)
            or filters["measured"] > item["finalists"]
            or any(entry["passed"] > filters["measured"] for entry in filters["filters"])
        ):
            errors.append(f"searches/{index}/market_filters")
    return errors


def _proposal_errors(report: Mapping[str, Any]) -> list[str]:
    """No se propone nada de una búsqueda inconsistente, ni de una versión desde su diferencia de
    paridad o desde que la detuvieron sus controles, y cada propuesta se congeló en la semana."""
    errors: list[str] = []
    version_of = {item["search_id"]: item["engine_version"] for item in report["searches"]}
    found = {item["engine_version"]: item["found_at_utc"] for item in report["parity_mismatches"]}
    controls = report["controls"]
    stopped = controls["stopped_since_utc"]
    week = report["week"]
    for index, item in enumerate(report["proposals"]):
        version = version_of.get(item["search_id"])
        mismatch = None if version is None else found.get(version)
        frozen = item["frozen_at_utc"]
        if (
            item["search_id"] in report["inconsistent_searches"]
            or (mismatch is not None and mismatch <= frozen)
            or (stopped is not None and version == controls["engine_version"] and stopped <= frozen)
        ):
            errors.append(f"proposals/{index}")
        if frozen < week["from_utc"] or frozen >= week["to_utc"]:
            errors.append(f"proposals/{index}/frozen_at_utc")
    return errors


def _candidate_errors(report: Mapping[str, Any]) -> list[str]:
    """`checkReportCandidates`: cada propuesta y cada hallazgo es de una búsqueda con sus filtros
    del mercado; una de demostración es la única propuesta de su búsqueda; y las demás no son más
    que las que pasan el filtro más estricto."""
    errors: list[str] = []
    filters_of = {item["search_id"]: item["market_filters"] for item in report["searches"]}
    passing: dict[str, int] = {}
    demonstrations = {item["search_id"] for item in report["proposals"] if item["demonstration"]}
    for name in ("proposals", "not_live_findings"):
        for index, item in enumerate(report[name]):
            if filters_of.get(item["search_id"]) is None:
                errors.append(f"{name}/{index}")
            if not item.get("demonstration", False):
                passing[item["search_id"]] = passing.get(item["search_id"], 0) + 1
    proposals = report["proposals"]
    for index, item in enumerate(proposals):
        if (
            item["search_id"] in demonstrations
            and sum(1 for other in proposals if other["search_id"] == item["search_id"]) > 1
        ):
            errors.append(f"proposals/{index}")
    for index, item in enumerate(report["searches"]):
        filters = item["market_filters"]
        if filters is not None and passing.get(item["search_id"], 0) > min(
            entry["passed"] for entry in filters["filters"]
        ):
            errors.append(f"searches/{index}/market_filters")
    return errors


def report_rule_errors(report: Mapping[str, Any]) -> list[str]:
    """Las reglas entre campos de `researchWeeklyReportSchema` en un informe 1.1.0, que es el que
    escribe el motor, sobre un informe que ya cumple su JSON Schema: las rutas de lo que no cumple,
    en el orden en que las comprueba `packages/contracts/src/research.ts`."""
    if report["schema_version"] != SCHEMA_VERSION:
        raise ValueError("El motor solo comprueba los informes que escribe, los 1.1.0.")
    errors: list[str] = []
    from_ms = instant_ms(report["week"]["from_utc"])
    if week_start(from_ms) != from_ms or instant_ms(report["week"]["to_utc"]) - from_ms != WEEK_MS:
        errors.append("week")
    versions = report["engine_versions"]
    if not _sorted_unique(versions):
        errors.append("engine_versions")
    searches = report["searches"]
    if not _sorted_unique([item["search_id"] for item in searches]):
        errors.append("searches")
    mismatch_versions = [item["engine_version"] for item in report["parity_mismatches"]]
    named = [
        *(item["engine_version"] for item in searches),
        *mismatch_versions,
        report["controls"]["engine_version"],
    ]
    if any(version not in versions for version in named):
        errors.append("engine_versions")
    for index, item in enumerate(searches):
        if (item["status"] == "running") != (item["summary_sha256"] is None):
            errors.append(f"searches/{index}/summary_sha256")
        expected = (
            ["shuffled", "r_100"]
            if item["data"] == "ticks" and item["symbol"] == "frxXAUUSD"
            else ["shuffled"]
        )
        if [control["role"] for control in item["controls"]] != expected:
            errors.append(f"searches/{index}/controls")
    errors.extend(_market_filters_errors(searches))
    if sum(item["candidates_evaluated"] for item in searches) != report["candidates_evaluated"]:
        errors.append("candidates_evaluated")
    controls = report["controls"]
    if controls["approved"] > controls["considered"] or controls["failing"] != (
        controls["approved"] >= FAILING_CONTROLS
    ):
        errors.append("controls")
    if controls["failing"] and controls["stopped_since_utc"] is None:
        errors.append("controls/stopped_since_utc")
    if not _sorted_unique(mismatch_versions):
        errors.append("parity_mismatches")
    errors.extend(_proposal_errors(report))
    if not _sorted_unique(report["inconsistent_searches"]):
        errors.append("inconsistent_searches")
    for index, item in enumerate(report["patterns"]):
        if (item["pattern"] == "cross_market") != (item["other_symbol"] is not None):
            errors.append(f"patterns/{index}/other_symbol")
        if item["window"]["from_utc"] >= item["window"]["to_utc"]:
            errors.append(f"patterns/{index}/window")
    live = {
        item["search_id"]: item["data"] == "ticks" and item["symbol"] in _LIVE for item in searches
    }
    for name, expected_live in (("proposals", True), ("not_live_findings", False)):
        keys = [_key(item) for item in report[name]]
        if not _sorted_unique(keys):
            errors.append(name)
        for index, item in enumerate(report[name]):
            if live.get(item["search_id"]) != expected_live:
                errors.append(f"{name}/{index}")
    errors.extend(_candidate_errors(report))
    if not _sorted_unique([f"{item['symbol']}:{item['data']}" for item in report["not_found"]]):
        errors.append("not_found")
    return errors
