"""El informe semanal (`ResearchWeeklyReport`; ADR-0023 §10; PR 4d3b de su §14).

Cada lunes a las 00:00 UTC, el motor escribe en `permanente/informes/` de `buoh-investigacion` el
informe de la semana que termina, con su SHA-256 por nombre (ADR-0023 §7; PR 6a de su §14). Lo arma
de su registro (`buoh_research.journal`), como está al escribirlo, que suele ser en el primer lote
después de la hora:

- las búsquedas que corrieron en la semana: las que empezaron antes de su fin y terminaron, o
  siguen, después de su principio. Una terminada lleva el SHA-256 de su resumen, sus candidatas
  evaluadas, sus finalistas y el resultado de sus controles, como su resumen; una en curso, las
  evaluadas hasta entonces, sin resumen ni finalistas, y sus controles como `not_computed`;
- los últimos 20 controles calculados de la versión del motor, de todas sus búsquedas del registro
  (ADR-0025 §4): `not_computed` no cuenta, y hasta el PR 6 de ADR-0025 ninguno está calculado;
- los patrones del último estudio de cada mercado en la semana;
- `not_found`: los mercados con alguna búsqueda terminada en la semana y ninguna búsqueda de la
  semana con finalistas;
- las versiones del motor con una diferencia de paridad (ADR-0024 §9; PR 5d de su §12): las que
  el registro sabe, desde antes del fin de la semana, con alguna repetición de una finalista en
  `apps/backtest` que no dio las decisiones de Python. Sus congelaciones quedan detenidas, y la
  marca no vence con sus búsquedas.

Las propuestas y los hallazgos de los mercados que no se capturan en vivo necesitan los filtros de
ADR-0025 §4, que llegan con su PR 6: hasta entonces van vacíos, porque ninguna finalista se puede
congelar. Las búsquedas inconsistentes llegan con el PR 4 de ADR-0025: también van vacías. Un
resultado negativo se muestra entero.

Un motor que estuvo parado escribe al volver los informes de las semanas que faltan, también vacíos.
El primer informe es el de la semana en que arrancó el motor por primera vez.
"""

import itertools
from collections.abc import Mapping, Sequence
from typing import Any, Final

from buoh_research.journal import Journal, SearchEntry
from buoh_research.service import utc_text
from buoh_research.view import instant_ms

DAY_MS: Final = 86_400_000
WEEK_MS: Final = 7 * DAY_MS
LAST_CONTROLS: Final = 20
FAILING_CONTROLS: Final = 4
MAX_SEARCHES: Final = 500
MAX_PATTERNS: Final = 2000
MAX_VERSIONS: Final = 16
_LIVE: Final = frozenset({"R_100", "frxXAUUSD"})


def week_start(ms: int) -> int:
    """El lunes a las 00:00 UTC de la semana de `ms`."""
    days = ms // DAY_MS
    # El 1970-01-01 fue jueves: con el lunes en 0, el día 0 es el 3.
    return (days - (days + 3) % 7) * DAY_MS


def _active(entry: SearchEntry, from_ms: int, to_ms: int) -> bool:
    if entry.status == "elsewhere" or entry.started_ms >= to_ms:
        return False
    end = entry.last_ms if entry.finished_ms is None else entry.finished_ms
    return end >= from_ms


def _search_document(entry: SearchEntry) -> dict[str, Any]:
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
        "search_id": entry.search_id,
        "status": entry.status,
        "summary_sha256": None if running else entry.summary_sha256,
        "symbol": entry.symbol,
    }


def _controls(journal: Journal, engine_version: str) -> dict[str, Any]:
    finished = sorted(
        (
            entry
            for entry in journal.searches.values()
            if entry.engine_version == engine_version
            and entry.status in {"completed", "interrupted"}
            and entry.finished_ms is not None
        ),
        key=lambda entry: (entry.finished_ms or 0, entry.search_id),
    )
    results = [
        result for entry in finished for _role, result in entry.controls if result != "not_computed"
    ][-LAST_CONTROLS:]
    approved = results.count("approved")
    return {
        "approved": approved,
        "considered": len(results),
        "engine_version": engine_version,
        "failing": approved >= FAILING_CONTROLS,
    }


def weekly_report(journal: Journal, from_ms: int, *, engine_version: str) -> dict[str, Any]:
    """El `ResearchWeeklyReport` de la semana que empieza en `from_ms`, un lunes a las 00:00 UTC."""
    if week_start(from_ms) != from_ms:
        raise ValueError("La semana empieza un lunes a las 00:00 UTC.")
    to_ms = from_ms + WEEK_MS
    entries = sorted(
        (entry for entry in journal.searches.values() if _active(entry, from_ms, to_ms)),
        key=lambda entry: (-(entry.finished_ms or entry.last_ms), entry.search_id),
    )[:MAX_SEARCHES]
    entries.sort(key=lambda entry: entry.search_id)
    searches = [_search_document(entry) for entry in entries]
    # Las que se supieron antes del fin de la semana; si son muchas, las últimas que se supieron:
    # el informe nombra como mucho `MAX_VERSIONS`.
    mismatch = [
        version
        for version, _found in sorted(
            (
                (version, found)
                for version, found in journal.parity_mismatches.items()
                if found < to_ms
            ),
            key=lambda pair: (-pair[1], pair[0]),
        )
    ][: MAX_VERSIONS - 1]
    pinned = {engine_version, *mismatch}
    versions = sorted(pinned | {entry.engine_version for entry in entries})
    if len(versions) > MAX_VERSIONS:
        others = sorted(set(versions) - pinned, reverse=True)
        keep = pinned | set(others[: MAX_VERSIONS - len(pinned)])
        searches = [item for item in searches if item["engine_version"] in keep]
        versions = sorted(keep)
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
        "not_live_findings": [],
        "parity_mismatch_versions": sorted(mismatch),
        "patterns": patterns,
        "proposals": [],
        "schema_version": "1.0.0",
        "searches": searches,
        "week": {"from_utc": utc_text(from_ms), "to_utc": utc_text(to_ms)},
    }


def _sorted_unique(values: Sequence[str]) -> bool:
    return all(earlier < later for earlier, later in itertools.pairwise(values))


def report_rule_errors(report: Mapping[str, Any]) -> list[str]:
    """Las reglas entre campos de `researchWeeklyReportSchema`, sobre un informe que ya cumple su
    JSON Schema: las rutas de lo que no cumple, en el orden en que las comprueba
    `packages/contracts/src/research.ts`."""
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
    named = [
        *(item["engine_version"] for item in searches),
        *report["parity_mismatch_versions"],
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
    if sum(item["candidates_evaluated"] for item in searches) != report["candidates_evaluated"]:
        errors.append("candidates_evaluated")
    controls = report["controls"]
    if controls["approved"] > controls["considered"] or controls["failing"] != (
        controls["approved"] >= FAILING_CONTROLS
    ):
        errors.append("controls")
    if not _sorted_unique(report["parity_mismatch_versions"]):
        errors.append("parity_mismatch_versions")
    version_of = {item["search_id"]: item["engine_version"] for item in searches}
    for index, item in enumerate(report["proposals"]):
        version = version_of.get(item["search_id"])
        if (
            item["search_id"] in report["inconsistent_searches"]
            or (version is not None and version in report["parity_mismatch_versions"])
            or (controls["failing"] and version == controls["engine_version"])
        ):
            errors.append(f"proposals/{index}")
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
        keys = [f"{item['search_id']}:{item['candidate_number']:016d}" for item in report[name]]
        if not _sorted_unique(keys):
            errors.append(name)
        for index, item in enumerate(report[name]):
            if live.get(item["search_id"]) != expected_live:
                errors.append(f"{name}/{index}")
    if not _sorted_unique([f"{item['symbol']}:{item['data']}" for item in report["not_found"]]):
        errors.append("not_found")
    return errors
