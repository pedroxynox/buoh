"""El registro del ciclo del motor (ADR-0023 §1, §8 y §10; PR 4d3b de su §14).

El registro guarda lo que el ciclo necesita recordar entre búsquedas: cada búsqueda que corrió, con
su versión y el commit de la versión instalada que la corrió (ADR-0023 §9), su mercado, sus horas,
su resultado, el SHA-256 de su resumen, sus candidatas evaluadas, sus finalistas y sus controles,
y, de su repetición, los filtros de su serie del mercado, sus hallazgos y sus congelaciones, cada
uno con su hora (ADR-0023 §14, precisión del PR del informe semanal); los patrones del último
estudio de cada mercado en cada semana; y hasta qué semana están escritos los informes. Con él, la
agenda no vuelve a correr una búsqueda ya resumida, el informe semanal cuenta las búsquedas de su
semana y los últimos 20 controles de la versión del motor (ADR-0025 §4), y un VPS reconstruido
sigue donde estaba.

Va al disco del VPS, en `<state_dir>/registro.json`, y a `estado/` de `buoh-investigacion`, con su
SHA-256 por nombre (ADR-0023 §7), cada vez que cambia una búsqueda, un estudio o un informe, y al
menos una vez al día, así que la copia más nueva tiene siempre menos de los 7 días de su bloqueo.
El VPS no tiene estado propio (ADR-0023 §8): uno reconstruido toma la copia más nueva de `estado/`.
Lo que se lee se comprueba entero; uno que no pasa no se usa (`checkpoint_failed`).

Guarda las búsquedas de los últimos 90 días, 2000 como mucho, y los estudios de las semanas sin
informe. El ciclo sigue cada búsqueda en curso del registro (`buoh_research.cycle`) antes de
podarlo; una que no consigue seguir en 8 días, como una con un dataset que queda fuera de su
conjunto y sin punto de control, sale del registro: queda registrada en la API, sin resumen. Una
búsqueda resumida que repite sus finalistas ya cuenta como terminada; si su repetición no avanza
en 8 días, deja de seguirla y lo que no se repitió queda sin repetición. Una búsqueda que la API
ya tenía resumida con otro resumen (`already_summarized`) queda como `elsewhere`: no se vuelve a
correr y no va al informe, porque su resumen no es el del motor.

Quien tenga el token `motor-investigacion` puede dejar en `estado/` un registro que dé búsquedas por
hechas o informes por escritos, como puede dejar un punto de control (ADR-0023 §14, precisión del
PR 4d3a): qué hacer tras una sospecha sobre ese token lo decide el runbook del motor (PR 5d).
"""

import hashlib
import json
import os
import re
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Final, Literal, Protocol

from buoh_research.contracts import canonical_json
from buoh_research.service import utc_text
from buoh_research.storage import ListedObject, ObjectReadError, StorageUnavailableError
from buoh_research.study import Pattern, PatternName
from buoh_research.view import instant_ms

type EntryStatus = Literal["running", "completed", "interrupted", "elsewhere"]
type ControlResult = Literal["approved", "not_approved", "not_computed"]

FORMAT: Final = "buoh-research-journal"
#: La 2 suma a cada búsqueda el commit de su versión (PR 5c de ADR-0023 §14); la 3, las versiones
#: del motor con una diferencia de paridad (PR 5d de ADR-0024 §12); y la 4, las versiones con los
#: controles fallando (PR 6b de ADR-0025 §15); y la 5, de cada búsqueda, los filtros de su serie
#: del mercado, sus hallazgos y sus congelaciones (PR del informe semanal). Se leen también la 3,
#: sin esas versiones, y la 4, sin lo de la repetición, para que la versión del motor que llega con
#: la 5 no pierda el registro.
FORMAT_VERSION: Final = 5
_READABLE_VERSIONS: Final = (3, 4, 5)
#: Las que guardan el historial de los controles y las versiones que fallan.
_HISTORY_VERSIONS: Final = (4, 5)
PREFIX: Final = "estado/"
DOCUMENT_MAX_BYTES: Final = 4 * 1024 * 1024
#: Los objetos más nuevos de `estado/` en los que busca el registro un VPS reconstruido.
SEARCH_MAX_OBJECTS: Final = 2000
DAY_MS: Final = 86_400_000
KEEP_MS: Final = 90 * DAY_MS
#: Una búsqueda en curso que no avanza en este tiempo sale del registro: su punto de control en
#: `estado/` ya venció.
ABANDON_MS: Final = 8 * DAY_MS
MAX_SEARCHES: Final = 2000
#: Cada cuánto se copia a `estado/` aunque no cambie, para que su copia no venza.
UPLOAD_INTERVAL_MS: Final = DAY_MS
_FILE: Final = "registro.json"
_STATUSES: Final[tuple[EntryStatus, ...]] = ("running", "completed", "interrupted", "elsewhere")
_RESULTS: Final[tuple[ControlResult, ...]] = ("approved", "not_approved", "not_computed")
#: Los controles, en el orden de sus series.
_CONTROL_ROLES: Final = ("shuffled", "r_100")
#: Los filtros de ADR-0025 §4 que cuenta cada búsqueda (`RESEARCH_FILTERS`).
_FILTER_COUNT: Final = 5
_SEARCH_ID: Final = re.compile(r"sha256:[0-9a-f]{64}\Z", re.ASCII)
_SHA256: Final = re.compile(r"[0-9a-f]{64}\Z", re.ASCII)
_COMMIT: Final = re.compile(r"[0-9a-f]{40}\Z", re.ASCII)
_SEMVER: Final = re.compile(
    r"(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\Z", re.ASCII
)
_SYMBOL: Final = re.compile(r"[A-Za-z0-9_]{1,32}\Z", re.ASCII)
_PATTERNS: Final[tuple[PatternName, ...]] = (
    "autocorrelation",
    "cross_market",
    "day_of_week",
    "hour_of_day",
    "volatility_regime",
)


class JournalError(Exception):
    """Un registro que no es el del motor."""


@dataclass(frozen=True, slots=True)
class Proposal:
    """Una congelación que registró la API, con la hora del motor en que lo supo."""

    candidate_number: int
    strategy_version_id: str
    demonstration: bool
    frozen_ms: int


@dataclass(frozen=True, slots=True)
class SearchEntry:
    """Una búsqueda que corrió el motor."""

    search_id: str
    engine_version: str
    symbol: str
    data: Literal["ticks", "deriv_candles"]
    started_ms: int
    last_ms: int
    status: EntryStatus
    finished_ms: int | None = None
    summary_sha256: str | None = None
    candidates_evaluated: int = 0
    finalists: int = 0
    controls: tuple[tuple[str, ControlResult], ...] = ()
    #: El commit de la versión instalada que la corre, que es el de sus encargos de la vista;
    #: `None` fuera de una versión instalada, como en las pruebas.
    engine_commit: str | None = None
    #: Si, ya resumida por este motor, sigue repitiendo sus finalistas en `apps/backtest` (PR 5d de
    #: ADR-0024 §12): el ciclo la sigue como a una en curso, y el informe la cuenta terminada.
    replaying: bool = False
    #: Cuándo supo el motor los filtros de su serie del mercado, de su repetición, o `None` si no
    #: los calculó: cuántas finalistas los tienen y cuántas pasan cada uno, en el orden de
    #: `RESEARCH_FILTERS`, y sus hallazgos, por su número y su versión.
    filtered_ms: int | None = None
    market_filters: tuple[int, tuple[int, ...]] | None = None
    findings: tuple[tuple[int, str], ...] = ()
    #: Sus congelaciones, en el orden en que las registró la API.
    proposals: tuple[Proposal, ...] = ()

    @property
    def done(self) -> bool:
        return self.status != "running"

    @property
    def end_ms(self) -> int:
        """La última vez que corrió: su fin o su último lote, y lo último que supo de su
        repetición."""
        end = self.last_ms if self.finished_ms is None else self.finished_ms
        return max(end, self.filtered_ms or 0, *(item.frozen_ms for item in self.proposals))

    def evaluation(self) -> dict[str, Any]:
        """Lo de su repetición, para conservarlo al rehacer la entrada."""
        return {
            "filtered_ms": self.filtered_ms,
            "findings": self.findings,
            "market_filters": self.market_filters,
            "proposals": self.proposals,
        }


#: Los últimos controles calculados que cuenta la regla de ADR-0025 §4, y los aprobados con los que
#: fallan.
LAST_CONTROLS: Final = 20
FAILING_CONTROLS: Final = 4


@dataclass(frozen=True, slots=True)
class StudyEntry:
    """Los patrones del último estudio de un mercado en una semana."""

    week_ms: int
    symbol: str
    studied_ms: int
    patterns: tuple[Pattern, ...]


@dataclass(slots=True)
class Journal:
    first_week_ms: int
    # El principio de la primera semana sin informe.
    reported_until_ms: int
    searches: dict[str, SearchEntry] = field(default_factory=dict)
    studies: dict[tuple[int, str], StudyEntry] = field(default_factory=dict)
    #: Las versiones del motor con alguna repetición de una finalista en `apps/backtest` que no dio
    #: las decisiones de Python, con la hora en que se supo la primera: sus congelaciones quedan
    #: detenidas (ADR-0024 §9). No vencen con sus búsquedas.
    parity_mismatches: dict[str, int] = field(default_factory=dict)
    #: Las versiones del motor cuyos controles fallaron alguna vez, con la hora en que se supo: no
    #: congelan nada hasta una versión nueva (ADR-0025 §4; ADR-0023 §6). No vencen con sus
    #: búsquedas, aunque los aprobados salgan después de los últimos 20.
    failing_controls: dict[str, int] = field(default_factory=dict)
    #: Los últimos 20 controles calculados de cada versión del motor, en el orden en que terminaron
    #: sus búsquedas y, dentro de una, en el de sus series: la hora de su fin, la búsqueda, el papel
    #: y el resultado. No vencen con sus búsquedas, que salen del registro a los 90 días.
    control_history: dict[str, list[tuple[int, str, str, str]]] = field(default_factory=dict)

    def recent(self, engine_version: str, extra: Iterable[str] = ()) -> tuple[int, int]:
        """Los últimos 20 controles calculados de la versión del motor, o los que haya, con los de
        `extra` como los últimos, y cuántos aprobaron alguna: con 4 o más, los controles fallan
        (ADR-0025 §4). `not_computed` no cuenta."""
        history = [item[3] for item in self.control_history.get(engine_version, [])]
        results = [item for item in [*history, *extra] if item != "not_computed"]
        results = results[-LAST_CONTROLS:]
        return len(results), results.count("approved")

    def record_controls(self, entry: SearchEntry, now_ms: int) -> None:
        """Guarda los controles calculados de una búsqueda terminada, una vez, y marca su versión
        si sus últimos 20 controles fallan."""
        if entry.status not in {"completed", "interrupted"} or entry.finished_ms is None:
            return
        history = self.control_history.setdefault(entry.engine_version, [])
        if all(item[1] != entry.search_id for item in history):
            history.extend(
                (entry.finished_ms, entry.search_id, role, result)
                for role, result in entry.controls
                if result != "not_computed"
            )
            history.sort(key=_history_order)
            del history[:-LAST_CONTROLS]
        if not history:
            del self.control_history[entry.engine_version]
        _considered, approved = self.recent(entry.engine_version)
        if approved >= FAILING_CONTROLS:
            self.failing_controls.setdefault(entry.engine_version, now_ms)

    def done(self, search_id: str) -> bool:
        entry = self.searches.get(search_id)
        return entry is not None and entry.done

    def prune(self, now_ms: int) -> None:
        for entry in list(self.searches.values()):
            if entry.replaying and entry.last_ms < now_ms - ABANDON_MS:
                # Una repetición que no avanza en 8 días se abandona: la búsqueda sigue con su
                # resumen, y lo que no se repitió queda sin repetición.
                self.searches[entry.search_id] = replace(entry, replaying=False)
        kept = [
            entry
            for entry in self.searches.values()
            if entry.last_ms >= now_ms - (ABANDON_MS if entry.status == "running" else KEEP_MS)
        ]
        kept.sort(key=lambda entry: (-entry.last_ms, entry.search_id))
        self.searches = {entry.search_id: entry for entry in kept[:MAX_SEARCHES]}
        for entry in list(self.searches.values()):
            # Lo de su repetición solo sirve a los informes que faltan: una que ya no corre en
            # ninguno lo deja, para que el registro no crezca con sus hallazgos.
            if (
                not entry.replaying
                and entry.filtered_ms is not None
                and entry.end_ms < self.reported_until_ms
            ):
                self.searches[entry.search_id] = replace(
                    entry, filtered_ms=None, market_filters=None, findings=(), proposals=()
                )
        self.studies = {
            key: study for key, study in self.studies.items() if key[0] >= self.reported_until_ms
        }

    def update(self, search_id: str, **changes: Any) -> None:
        self.searches[search_id] = replace(self.searches[search_id], **changes)

    def record_filters(
        self,
        search_id: str,
        now_ms: int,
        market_filters: tuple[int, tuple[int, ...]],
        findings: Iterable[tuple[int, str]],
    ) -> bool:
        """Guarda los filtros de la serie del mercado de una búsqueda y sus hallazgos, una vez:
        una repetición que sigue tras un corte no los cambia. Dice si los guardó."""
        entry = self.searches.get(search_id)
        if entry is None or entry.filtered_ms is not None:
            return False
        self.update(
            search_id,
            filtered_ms=now_ms,
            market_filters=market_filters,
            findings=tuple(findings),
        )
        return True

    def record_proposal(
        self,
        search_id: str,
        now_ms: int,
        candidate_number: int,
        strategy_version_id: str,
        demonstration: bool,
    ) -> bool:
        """Guarda una congelación de una búsqueda, una vez por candidata: la que la API devuelve
        otra vez tras un corte conserva su hora. Dice si la guardó."""
        entry = self.searches.get(search_id)
        if entry is None or any(
            item.candidate_number == candidate_number for item in entry.proposals
        ):
            return False
        proposal = Proposal(candidate_number, strategy_version_id, demonstration, now_ms)
        self.update(search_id, proposals=(*entry.proposals, proposal))
        return True


def _pattern_document(pattern: Pattern) -> dict[str, Any]:
    return {
        "bucket": pattern.bucket,
        "from_ms": pattern.from_ms,
        "other_symbol": pattern.other_symbol,
        "pattern": pattern.pattern,
        "sample": pattern.sample,
        "symbol": pattern.symbol,
        "to_ms": pattern.to_ms,
        "value_micros": pattern.value_micros,
    }


def _search_document(entry: SearchEntry) -> dict[str, Any]:
    return {
        "candidates_evaluated": entry.candidates_evaluated,
        "controls": [[role, result] for role, result in entry.controls],
        "data": entry.data,
        "engine_commit": entry.engine_commit,
        "engine_version": entry.engine_version,
        "finalists": entry.finalists,
        "finished_ms": entry.finished_ms,
        "last_ms": entry.last_ms,
        "filtered_ms": entry.filtered_ms,
        "findings": [[number, version] for number, version in entry.findings],
        "market_filters": None
        if entry.market_filters is None
        else [entry.market_filters[0], list(entry.market_filters[1])],
        "proposals": [
            [item.candidate_number, item.strategy_version_id, item.demonstration, item.frozen_ms]
            for item in entry.proposals
        ],
        "replaying": entry.replaying,
        "search_id": entry.search_id,
        "started_ms": entry.started_ms,
        "status": entry.status,
        "summary_sha256": entry.summary_sha256,
        "symbol": entry.symbol,
    }


def journal_document(journal: Journal, now_ms: int) -> bytes:
    """El JCS del registro, con su hora."""
    return canonical_json(
        {
            "first_week_ms": journal.first_week_ms,
            "format": FORMAT,
            "control_history": [
                [version, [list(item) for item in items]]
                for version, items in sorted(journal.control_history.items())
            ],
            "failing_controls": [
                [version, found] for version, found in sorted(journal.failing_controls.items())
            ],
            "format_version": FORMAT_VERSION,
            "parity_mismatches": [
                [version, found] for version, found in sorted(journal.parity_mismatches.items())
            ],
            "reported_until_ms": journal.reported_until_ms,
            "searches": [
                _search_document(journal.searches[key]) for key in sorted(journal.searches)
            ],
            "studies": [
                {
                    "patterns": [_pattern_document(item) for item in study.patterns],
                    "studied_ms": study.studied_ms,
                    "symbol": study.symbol,
                    "week_ms": study.week_ms,
                }
                for _key, study in sorted(journal.studies.items())
            ],
            "written_at_utc": utc_text(now_ms),
        }
    )


def _object(value: Any, keys: set[str]) -> Mapping[str, Any]:
    if not isinstance(value, dict) or set(value) != keys:
        raise JournalError("Un objeto del registro no tiene sus claves.")
    return value


def _int(value: Any, low: int = 0, high: int = 2**63 - 1) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or not low <= value <= high:
        raise JournalError("Un entero del registro no es válido.")
    return value


def _text(value: Any, pattern: re.Pattern[str]) -> str:
    if not isinstance(value, str) or pattern.match(value) is None:
        raise JournalError("Un texto del registro no es válido.")
    return value


def _choice[T: str](value: Any, options: tuple[T, ...]) -> T:
    for option in options:
        if value == option:
            return option
    raise JournalError("Un código del registro no es válido.")


_EVALUATION_KEYS: Final = {"filtered_ms", "findings", "market_filters", "proposals"}


def _parse_evaluation(item: Mapping[str, Any]) -> dict[str, Any]:
    """Lo de la repetición de una búsqueda de un registro 5."""
    filtered, market, findings, proposals = (
        item["filtered_ms"],
        item["market_filters"],
        item["findings"],
        item["proposals"],
    )
    if not isinstance(findings, list) or not isinstance(proposals, list):
        raise JournalError("La repetición de una búsqueda del registro no es válida.")
    parsed_market: tuple[int, tuple[int, ...]] | None = None
    if market is not None:
        if (
            not isinstance(market, list)
            or len(market) != 2
            or not isinstance(market[1], list)
            or len(market[1]) != _FILTER_COUNT
        ):
            raise JournalError("Los filtros de una búsqueda del registro no son válidos.")
        measured = _int(market[0], 0, 1000)
        parsed_market = (measured, tuple(_int(passed, 0, measured) for passed in market[1]))
    parsed_findings: list[tuple[int, str]] = []
    for found in findings:
        if not isinstance(found, list) or len(found) != 2:
            raise JournalError("Un hallazgo del registro no es válido.")
        parsed_findings.append((_int(found[0]), _text(found[1], _SEARCH_ID)))
    parsed_proposals: list[Proposal] = []
    for found in proposals:
        if not isinstance(found, list) or len(found) != 4 or not isinstance(found[2], bool):
            raise JournalError("Una congelación del registro no es válida.")
        parsed_proposals.append(
            Proposal(_int(found[0]), _text(found[1], _SEARCH_ID), found[2], _int(found[3]))
        )
    numbers = [number for number, _version in parsed_findings]
    frozen = [item.candidate_number for item in parsed_proposals]
    if (
        (filtered is None) != (parsed_market is None)
        or (filtered is None and (parsed_findings or parsed_proposals))
        or len(set(numbers)) != len(numbers)
        or len(set(frozen)) != len(frozen)
    ):
        raise JournalError("La repetición de una búsqueda del registro no es coherente.")
    return {
        "filtered_ms": None if filtered is None else _int(filtered),
        "findings": tuple(parsed_findings),
        "market_filters": parsed_market,
        "proposals": tuple(parsed_proposals),
    }


def _parse_search(value: Any, version: int = FORMAT_VERSION) -> SearchEntry:
    keys = {
        "candidates_evaluated",
        "controls",
        "data",
        "engine_commit",
        "engine_version",
        "finalists",
        "finished_ms",
        "last_ms",
        "replaying",
        "search_id",
        "started_ms",
        "status",
        "summary_sha256",
        "symbol",
    }
    item = _object(value, keys | _EVALUATION_KEYS if version == FORMAT_VERSION else keys)
    controls = item["controls"]
    replaying = item["replaying"]
    if not isinstance(replaying, bool):
        raise JournalError("La marca de la repetición del registro no es válida.")
    if not isinstance(controls, list) or len(controls) > 2:
        raise JournalError("Los controles del registro no son válidos.")
    parsed_controls: list[tuple[str, ControlResult]] = []
    for control in controls:
        if not isinstance(control, list) or len(control) != 2:
            raise JournalError("Un control del registro no es válido.")
        parsed_controls.append(
            (_choice(control[0], ("shuffled", "r_100")), _choice(control[1], _RESULTS))
        )
    status = _choice(item["status"], _STATUSES)
    finished = item["finished_ms"]
    summary = item["summary_sha256"]
    commit = item["engine_commit"]
    entry = SearchEntry(
        search_id=_text(item["search_id"], _SEARCH_ID),
        engine_version=_text(item["engine_version"], _SEMVER),
        symbol=_text(item["symbol"], _SYMBOL),
        data=_choice(item["data"], ("ticks", "deriv_candles")),
        started_ms=_int(item["started_ms"]),
        last_ms=_int(item["last_ms"]),
        status=status,
        finished_ms=None if finished is None else _int(finished),
        summary_sha256=None if summary is None else _text(summary, _SHA256),
        candidates_evaluated=_int(item["candidates_evaluated"]),
        finalists=_int(item["finalists"], 0, 1000),
        controls=tuple(parsed_controls),
        engine_commit=None if commit is None else _text(commit, _COMMIT),
        replaying=replaying,
        **(_parse_evaluation(item) if version == FORMAT_VERSION else {}),
    )
    if (
        (status == "running") != (entry.finished_ms is None)
        or (status in {"completed", "interrupted"}) != (entry.summary_sha256 is not None)
        or (replaying and entry.summary_sha256 is None)
        or (entry.filtered_ms is not None and entry.summary_sha256 is None)
        or (entry.market_filters is not None and entry.market_filters[0] > entry.finalists)
    ):
        raise JournalError("Una búsqueda del registro no es coherente.")
    return entry


def _parse_pattern(value: Any) -> Pattern:
    item = _object(
        value,
        {
            "bucket",
            "from_ms",
            "other_symbol",
            "pattern",
            "sample",
            "symbol",
            "to_ms",
            "value_micros",
        },
    )
    bucket, other = item["bucket"], item["other_symbol"]
    return Pattern(
        pattern=_choice(item["pattern"], _PATTERNS),
        symbol=_text(item["symbol"], _SYMBOL),
        other_symbol=None if other is None else _text(other, _SYMBOL),
        bucket=None if bucket is None else _int(bucket, 0, 1000),
        from_ms=_int(item["from_ms"]),
        to_ms=_int(item["to_ms"]),
        value_micros=_int(item["value_micros"], -(10**21), 10**21),
        sample=_int(item["sample"]),
    )


def _monday(ms: int) -> bool:
    # El 1970-01-01 fue jueves: con el lunes en 0, el día 0 es el 3.
    return ms % DAY_MS == 0 and (ms // DAY_MS + 3) % 7 == 0


def parse_journal(data: bytes) -> Journal:
    """El registro de su JCS, comprobado entero."""
    try:
        document = json.loads(data)
    except ValueError:
        raise JournalError("El registro no es JSON.") from None
    if canonical_json(document) != data:
        raise JournalError("El registro no está en JCS.")
    keys = {
        "first_week_ms",
        "format",
        "format_version",
        "parity_mismatches",
        "reported_until_ms",
        "searches",
        "studies",
        "written_at_utc",
    }
    version = document.get("format_version") if isinstance(document, dict) else None
    if version in _HISTORY_VERSIONS:
        keys |= {"control_history", "failing_controls"}
    item = _object(document, keys)
    if item["format"] != FORMAT or item["format_version"] not in _READABLE_VERSIONS:
        raise JournalError("El registro no es de este formato.")
    try:
        instant_ms(item["written_at_utc"])
    except TypeError, ValueError:
        raise JournalError("La hora del registro no es válida.") from None
    searches, studies = item["searches"], item["studies"]
    mismatches = item["parity_mismatches"]
    if not all(isinstance(value, list) for value in (searches, studies, mismatches)):
        raise JournalError("El registro no tiene sus listas.")
    journal = Journal(_int(item["first_week_ms"]), _int(item["reported_until_ms"]))
    if (
        not _monday(journal.first_week_ms)
        or not _monday(journal.reported_until_ms)
        or journal.reported_until_ms < journal.first_week_ms
    ):
        raise JournalError("Las semanas del registro empiezan un lunes a las 00:00 UTC.")
    for name, found, what in (
        ("parity_mismatches", journal.parity_mismatches, "las diferencias de paridad"),
        ("failing_controls", journal.failing_controls, "los controles que fallan"),
    ):
        listed = item.get(name, [])
        if not isinstance(listed, list):
            raise JournalError("El registro no tiene sus listas.")
        for value in listed:
            if not isinstance(value, list) or len(value) != 2:
                raise JournalError(f"Una versión de {what} del registro no es válida.")
            engine = _text(value[0], _SEMVER)
            if engine in found:
                raise JournalError(f"Una versión se repite en {what}.")
            found[engine] = _int(value[1])
    for value in searches:
        entry = _parse_search(value, item["format_version"])
        if entry.search_id in journal.searches:
            raise JournalError("Una búsqueda se repite en el registro.")
        journal.searches[entry.search_id] = entry
    if item["format_version"] in _HISTORY_VERSIONS:
        _parse_history(item["control_history"], journal)
    else:
        # Un registro de la versión 3 no tiene el historial: sale de sus búsquedas.
        written = instant_ms(item["written_at_utc"])
        for entry in sorted(
            journal.searches.values(), key=lambda found: (found.finished_ms or 0, found.search_id)
        ):
            journal.record_controls(entry, written)
    for value in studies:
        study = _object(value, {"patterns", "studied_ms", "symbol", "week_ms"})
        patterns = study["patterns"]
        if not isinstance(patterns, list):
            raise JournalError("Los patrones del registro no son válidos.")
        entry_study = StudyEntry(
            week_ms=_int(study["week_ms"]),
            symbol=_text(study["symbol"], _SYMBOL),
            studied_ms=_int(study["studied_ms"]),
            patterns=tuple(_parse_pattern(pattern) for pattern in patterns),
        )
        journal.studies[(entry_study.week_ms, entry_study.symbol)] = entry_study
    return journal


def _history_order(item: tuple[int, str, str, str]) -> tuple[int, str, int]:
    """El orden del historial: por el fin de su búsqueda y, dentro de una búsqueda, en el de sus
    series, que corren una tras otra, la barajada antes que R_100 (ADR-0023 §6)."""
    return item[0], item[1], _CONTROL_ROLES.index(item[2])


def _parse_history(value: Any, journal: Journal) -> None:
    """El historial de los controles de cada versión, en orden y con 20 como mucho."""
    if not isinstance(value, list):
        raise JournalError("El registro no tiene sus listas.")
    for pair in value:
        if not isinstance(pair, list) or len(pair) != 2 or not isinstance(pair[1], list):
            raise JournalError("El historial de los controles del registro no es válido.")
        engine = _text(pair[0], _SEMVER)
        if engine in journal.control_history:
            raise JournalError("Una versión se repite en el historial de los controles.")
        items: list[tuple[int, str, str, str]] = []
        for found in pair[1]:
            if not isinstance(found, list) or len(found) != 4:
                raise JournalError("Un control del historial no es válido.")
            role = _choice(found[2], _CONTROL_ROLES)
            result = _choice(found[3], ("approved", "not_approved"))
            items.append((_int(found[0]), _text(found[1], _SEARCH_ID), role, result))
        if (
            not items
            or len(items) > LAST_CONTROLS
            or len(set(items)) != len(items)
            or items != sorted(items, key=_history_order)
        ):
            raise JournalError("El historial de los controles no va en orden.")
        journal.control_history[engine] = items


class JournalBucket(Protocol):
    def put_if_absent(self, key: str, data: bytes) -> bool: ...

    def get(self, key: str, max_bytes: int) -> bytes: ...

    def list_prefix(self, prefix: str, *, delimiter: bool = False) -> tuple[ListedObject, ...]: ...


class JournalStore:
    """El registro, en el disco del VPS y en `estado/`. Un fallo se cuenta (`checkpoint_failed` y,
    de R2, su código) y no sale de aquí: la copia del disco sigue valiendo, y la siguiente vuelve
    a subir."""

    def __init__(
        self, state_dir: Path, bucket: JournalBucket, on_error: Callable[[str], None]
    ) -> None:
        self._path: Final = state_dir / _FILE
        self._bucket: Final = bucket
        self._on_error: Final = on_error
        self._uploaded_ms: int | None = None
        # Una copia pedida que no llegó a `estado/`: va en el guardado siguiente.
        self._pending = False

    def save(self, journal: Journal, now_ms: int, *, upload: bool) -> None:
        """Lo guarda en el disco y, con `upload` o si la última copia de `estado/` tiene un día, en
        `estado/`."""
        journal.prune(now_ms)
        data = journal_document(journal, now_ms)
        if len(data) > DOCUMENT_MAX_BYTES:
            self._on_error("checkpoint_failed")
            return
        try:
            self._path.parent.mkdir(parents=True, exist_ok=True)
            partial = self._path.with_name(_FILE + ".parcial")
            partial.write_bytes(data)
            os.replace(partial, self._path)
        except OSError:
            self._on_error("checkpoint_failed")
        if (
            upload
            or self._pending
            or self._uploaded_ms is None
            or now_ms - self._uploaded_ms >= UPLOAD_INTERVAL_MS
        ):
            try:
                self._bucket.put_if_absent(PREFIX + hashlib.sha256(data).hexdigest(), data)
            except StorageUnavailableError as error:
                self._on_error(error.code)
                self._on_error("checkpoint_failed")
                self._pending = True
                return
            self._uploaded_ms = now_ms
            self._pending = False

    def load(self, now_ms: int) -> Journal | None:
        """El registro del disco o, si no hay uno que se pueda usar, el más nuevo de `estado/`.
        `None` si no hay ninguno. Un fallo de R2 al buscarlo sale de aquí
        (`StorageUnavailableError`), para que el ciclo lo vuelva a intentar en lugar de empezar
        con un registro vacío."""
        try:
            data: bytes | None = self._path.read_bytes()
        except FileNotFoundError:
            data = None
        except OSError:
            self._on_error("checkpoint_failed")
            data = None
        if data is not None:
            try:
                journal = parse_journal(data)
            except JournalError:
                self._on_error("checkpoint_failed")
            else:
                self._uploaded_ms = None
                return journal
        found = self._find()
        if found is not None:
            # La copia de `estado/` es de su hora: la próxima vez se vuelve a subir.
            self._uploaded_ms = None
        return found

    def _find(self) -> Journal | None:
        try:
            # Solo la raíz de `estado/`: las notas y los estados van en sus carpetas.
            listed = self._bucket.list_prefix(PREFIX, delimiter=True)
        except ObjectReadError:
            self._on_error("checkpoint_failed")
            return None
        candidates = sorted(
            (item for item in listed if 0 < item.size <= DOCUMENT_MAX_BYTES),
            key=lambda item: (-item.modified_ms, item.key),
        )[:SEARCH_MAX_OBJECTS]
        for item in candidates:
            try:
                data = self._bucket.get(item.key, DOCUMENT_MAX_BYTES)
            except ObjectReadError:
                continue
            if hashlib.sha256(data).hexdigest() != item.key.removeprefix(PREFIX):
                continue
            try:
                # Del más nuevo al más viejo: el primero que es un registro es el último.
                return parse_journal(data)
            except JournalError:
                continue
        return None
