"""Las decisiones de un backtest como `BacktestDecision`, con su hash lógico (PR 5c de ADR-0024
§12).

La paridad en datos reales (ADR-0024 §9; ADR-0023 §3): el motor escribe las decisiones de cada
finalista con el contrato `BacktestDecision` y compara su hash lógico con el de `apps/backtest`, en
el entrenamiento y en la validación. Las filas son las de `DecisionRows` de
`apps/backtest/src/run.ts`, byte a byte: una por decisión del evaluador, en su orden, con las
omisiones seguidas de la misma decisión y la misma causa en una sola fila, numeradas desde 0 y en
JCS, una por línea, en partes de 50 000 filas salvo la última, como `PartSequence` de
`apps/backtest/src/result.ts`.

El hash lógico de las decisiones es el SHA-256 del JCS de la lista de sus partes, como las cita el
manifiesto de `BacktestResult`, sin `object_sha256` ni `object_bytes`, que son del gzip
(`decisions_logical_sha256`). De un `BacktestResult` de `apps/backtest` sale con
`result_decisions_logical_sha256`. Python no escribe el gzip: la paridad no depende del compresor.

Python no escribe las posiciones ni las métricas. De las posiciones solo cuenta una por cada
`liquidar`, para el límite de 1 000 000 de filas del resultado, que también las cuenta.
"""

import datetime
import functools
import hashlib
import json
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Final

import numpy as np
from numpy.typing import NDArray

from buoh_research import compiled_loop as loop
from buoh_research import evaluator as ev
from buoh_research.contracts import (
    SCHEMA_DIRECTORY,
    ContractValidator,
    canonical_json,
    load_validator,
)

BACKTEST_SCHEMA_VERSION: Final = "1.0.0"
# Las filas de cada parte (`BACKTEST_PART_ROWS`) y del resultado (`BACKTEST_MAX_ROWS`).
PART_ROWS: Final = 50_000
MAX_ROWS: Final = 1_000_000
# Los límites de una línea, sin su salto, y del NDJSON de una parte (`apps/backtest/src/result.ts`).
PART_MAX_LINE_BYTES: Final = 64 * 1024
PART_MAX_LOGICAL_BYTES: Final = 64 * 1024 * 1024


class ResultTooLargeError(Exception):
    """El resultado pasa de sus límites: en `apps/backtest`, el backtest falla con
    `result_too_large`, y su paridad es `not_compared` (ADR-0024 §9)."""


@dataclass(frozen=True, slots=True)
class DecisionPart:
    """Una parte de las decisiones, sin lo que depende del gzip."""

    part_index: int
    row_count: int
    logical_bytes: int
    logical_sha256: str

    def document(self) -> dict[str, Any]:
        """La parte como la cita el manifiesto de `BacktestResult`, sin `object_sha256` ni
        `object_bytes`."""
        return {
            "logical_bytes": self.logical_bytes,
            "logical_sha256": self.logical_sha256,
            "part_class": "decisions",
            "part_index": self.part_index,
            "row_count": self.row_count,
        }


def decisions_logical_sha256(parts: Sequence[DecisionPart]) -> str:
    """El hash lógico de las decisiones: el SHA-256 del JCS de la lista de sus partes."""
    return hashlib.sha256(canonical_json([part.document() for part in parts])).hexdigest()


_LOGICAL_KEYS: Final = ("logical_bytes", "logical_sha256", "part_class", "part_index", "row_count")


def result_decisions_logical_sha256(result: Mapping[str, Any]) -> str | None:
    """El hash lógico de las decisiones de un `BacktestResult`, o `None` si no es `completed`: uno
    `failed` no tiene partes, y su paridad es `not_compared` (ADR-0024 §9)."""
    errors = load_validator("backtest-result").errors(result)
    if errors:
        raise ValueError("El resultado no es un BacktestResult.")
    if result["status"] != "completed":
        return None
    parts = [
        {key: part[key] for key in _LOGICAL_KEYS}
        for part in result["parts"]
        if part["part_class"] == "decisions"
    ]
    return hashlib.sha256(canonical_json(parts)).hexdigest()


class _Parts:
    """Las partes de NDJSON de las decisiones, de fila en fila, sin guardarlas: de cada una, su
    número de filas, sus bytes y su SHA-256."""

    def __init__(self) -> None:
        self.parts: list[DecisionPart] = []
        self.hash: Any = None
        self.rows = 0
        self.bytes = 0

    def add(self, row: Mapping[str, Any]) -> None:
        line = canonical_json(row) + b"\n"
        if len(line) - 1 > PART_MAX_LINE_BYTES:
            raise ResultTooLargeError("Una fila pasa de 64 KiB.")
        if self.rows == PART_ROWS:
            self._close()
        if self.hash is None:
            self.hash = hashlib.sha256()
        self.hash.update(line)
        self.bytes += len(line)
        self.rows += 1
        if self.bytes > PART_MAX_LOGICAL_BYTES:
            raise ResultTooLargeError("Una parte pasa de 64 MiB.")

    def _close(self) -> None:
        if self.hash is None:
            return
        self.parts.append(
            DecisionPart(
                part_index=len(self.parts),
                row_count=self.rows,
                logical_bytes=self.bytes,
                logical_sha256=self.hash.hexdigest(),
            )
        )
        self.hash = None
        self.rows = 0
        self.bytes = 0

    def finish(self) -> tuple[DecisionPart, ...]:
        self._close()
        return tuple(self.parts)


_EPOCH: Final = datetime.datetime(1970, 1, 1, tzinfo=datetime.UTC)


def utc_text(ms: int) -> str:
    """Un instante como `toISOString` de JavaScript: `AAAA-MM-DDTHH:MM:SS.mmmZ`. Es
    `service.utc_text`, que no se importa de ahí porque `service` importa la búsqueda."""
    instant = _EPOCH + datetime.timedelta(milliseconds=ms)
    if not 1970 <= instant.year <= 9999:
        raise ValueError("El instante no cabe en los contratos.")
    return instant.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _place(place: ev.EvaluatorPlace) -> dict[str, Any]:
    return {
        "log_number": place.log_number,
        "observation_id": place.observation_id,
        "sequence": place.sequence,
        "source_time_utc": utc_text(place.source_time_ms),
    }


@functools.cache
def _validators() -> Mapping[str, ContractValidator]:
    """El validador de cada decisión: cada rama del `oneOf` del JSON Schema de `BacktestDecision`
    fija su `decision` con `const`, así que una fila solo puede casar con la suya, y validarla con
    ella da lo mismo que con el `oneOf` entero, y más rápido."""
    with (SCHEMA_DIRECTORY / "backtest-decision.schema.json").open("rb") as file:
        schema = json.load(file)
    branches = schema["$defs"]["BacktestDecision"]["oneOf"]
    return {
        branch["properties"]["decision"]["const"]: ContractValidator(
            {"$schema": schema["$schema"], **branch}
        )
        for branch in branches
    }


def _check_row(row: Mapping[str, Any]) -> None:
    """La forma de `BacktestDecision` y sus reglas entre campos (`backtestDecisionSchema`)."""
    validator = _validators().get(row["decision"])
    if validator is None or validator.errors(row):
        raise ValueError(f"Una decisión no cumple BacktestDecision ({row['decision']}).")
    # Los instantes del contrato tienen todos la misma forma, así que se comparan como texto.
    if row["decision"] == "omitir" and (
        row["last_instant_utc"] < row["instant_utc"]
        or (row["count"] == 1 and row["last_instant_utc"] != row["instant_utc"])
    ):
        raise ValueError("Una omisión agrupada no termina después de empezar.")
    if row["decision"] == "entrar" and (
        row["purchase_utc"] < row["place"]["source_time_utc"]
        or (
            row["signal_expires_utc"] is not None
            and row["signal_expires_utc"] <= row["purchase_utc"]
        )
    ):
        raise ValueError("Una entrada compra antes de su dato o vence antes de comprar.")


class DecisionRows:
    """Las filas de las decisiones de un backtest, en su orden (`DecisionRows` de
    `apps/backtest/src/run.ts`).

    `add` recibe cada decisión del evaluador; `finish` da las partes. Con `on_row`, cada fila sale
    también por ahí al escribirse, como en las pruebas. Una decisión que un backtest no da, como
    las de `shadow`, es un `ValueError`; un resultado que pasa de sus límites, un
    `ResultTooLargeError`.
    """

    def __init__(self, stake: str, on_row: Callable[[dict[str, Any]], None] | None = None) -> None:
        self.stake = stake
        self.on_row = on_row
        self.parts = _Parts()
        self.next = 0
        self.positions = 0
        self.pending: dict[str, Any] | None = None

    def _write(self, row: dict[str, Any]) -> None:
        _check_row(row)
        self.parts.add(row)
        if self.on_row is not None:
            self.on_row(row)

    def _flush(self) -> None:
        if self.pending is not None:
            row, self.pending = self.pending, None
            self._write(row)

    def add(self, decision: ev.EvaluatorDecision) -> bool:
        """Añade una decisión; da si se agrupó con la omisión anterior."""
        merged = self._add(decision)
        if decision.decision == "liquidar":
            self.positions += 1
        if self.next + self.positions > MAX_ROWS:
            raise ResultTooLargeError("El resultado pasa de 1 000 000 de filas.")
        return merged

    def _add(self, decision: ev.EvaluatorDecision) -> bool:
        instant = utc_text(decision.instant_ms)
        common: dict[str, Any] = {
            "instant_utc": instant,
            "place": None if decision.place is None else _place(decision.place),
            "quality_profile_id": decision.profile.id,
            "quality_profile_sha256": decision.profile.sha256,
            "schema_version": BACKTEST_SCHEMA_VERSION,
        }
        if decision.decision == "omitir":
            pending = self.pending
            if (
                pending is not None
                and pending["cause"] == decision.cause
                and pending["omitted"] == decision.omitted
            ):
                pending["count"] += 1
                pending["last_instant_utc"] = instant
                return True
            self._flush()
            self.pending = common | {
                "cause": decision.cause,
                "count": 1,
                "decision": "omitir",
                "decision_number": self.next,
                "last_instant_utc": instant,
                "omitted": decision.omitted,
            }
            self.next += 1
            return False
        self._flush()
        row = common | {"decision": decision.decision, "decision_number": self.next}
        self.next += 1
        match decision.decision:
            case "entrar":
                if decision.place is None or decision.purchase_ms is None:
                    raise ValueError("Una entrada tiene su dato y su compra.")
                expires = decision.signal_expires_ms
                row |= {
                    "cause": "entry_rule",
                    "contract": dict(_required(decision.contract)),
                    "purchase_utc": utc_text(decision.purchase_ms),
                    "signal_expires_utc": None if expires is None else utc_text(expires),
                    "stake": self.stake,
                }
            case "salir":
                row |= {"cause": "exit_rule", "position_number": decision.position_number}
            case "liquidar":
                # El contrato de su posición; el bucle compilado, que no arma la posición, lo da
                # en `contract`, y es el mismo: el de la definición.
                contract = (
                    decision.contract if decision.position is None else decision.position.contract
                )
                row |= {
                    "cause": decision.cause,
                    "contract": dict(_required(contract)),
                    "position_number": decision.position_number,
                    "result_cents": decision.result_cents,
                }
            case "detener" | "reanudar":
                # El JSON Schema solo admite las causas de un backtest: `reanudar` con
                # `data_policy_met`, y `detener` sin las que vuelven solo a mano en `shadow`.
                row |= {"cause": decision.cause}
        self._write(row)
        return False

    def finish(self) -> tuple[DecisionPart, ...]:
        self._flush()
        return self.parts.finish()


def _required(contract: Mapping[str, Any] | None) -> Mapping[str, Any]:
    if contract is None:
        raise ValueError("La decisión lleva su contrato.")
    return contract


def decision_parts(
    stake: str, decisions: Iterable[ev.EvaluatorDecision]
) -> tuple[DecisionPart, ...]:
    """Las partes de las decisiones, en su orden."""
    rows = DecisionRows(stake)
    for decision in decisions:
        rows.add(decision)
    return rows.finish()


# ---------------------------------------------------------------------------------------------
# Las decisiones del bucle compilado


def _merged(rows: NDArray[np.int64]) -> NDArray[np.bool_]:
    """Las filas de `run_candidate` que se agrupan con la omisión anterior, como en `DecisionRows`:
    una omisión que sigue a otra de la misma decisión y la misma causa."""
    merged = np.zeros(rows.shape[0], dtype=np.bool_)
    if rows.shape[0] > 1:
        omit = rows[:, loop.O_KIND] == loop.D_OMIT
        cause = rows[:, loop.O_CAUSE]
        omitted = rows[:, loop.O_OMITTED]
        merged[1:] = (
            omit[1:] & omit[:-1] & (cause[1:] == cause[:-1]) & (omitted[1:] == omitted[:-1])
        )
    return merged


type EventRefs = dict[int, tuple[ev.EvaluatorPlace | None, ev.EvaluatorProfile | None]]


def needed_events(rows: NDArray[np.int64]) -> set[int]:
    """Los índices de los eventos de la serie cuyo lugar o perfil llevan las filas de
    `run_candidate` (`compiled_decisions`)."""
    kept = rows[~_merged(rows)]
    return {int(index) for index in kept[:, loop.O_PLACE] if index >= 0} | {
        int(index) for index in kept[:, loop.O_PROFILE] if index >= 0
    }


def event_refs(
    needed: Iterable[int], events: Callable[[], Iterable[ev.EvaluatorEvent]]
) -> EventRefs:
    """El lugar y el perfil de cada evento de `needed`, de una pasada por `events`, que da los
    eventos de la serie en su orden, solo hasta el último que hace falta. Con los índices de las
    filas de varias candidatas del mismo grupo, una sola pasada sirve para todas
    (`compiled_decisions`)."""
    wanted = set(needed)
    refs: EventRefs = {}
    last = max(wanted, default=-1)
    if last >= 0:
        for index, event in enumerate(events()):
            if index in wanted:
                if isinstance(event, ev.TickEvent | ev.DerivCandleEvent):
                    profile = ev.EvaluatorProfile(id=event.profile.id, sha256=event.profile.sha256)
                    try:
                        place: ev.EvaluatorPlace | None = loop._place(event)
                    except ValueError:
                        place = None
                    refs[index] = (place, profile)
                else:
                    refs[index] = (None, None)
            if index >= last:
                break
    return refs


def compiled_decisions(
    rows: NDArray[np.int64],
    definition: Mapping[str, Any],
    events: Callable[[], Iterable[ev.EvaluatorEvent]],
    refs: EventRefs | None = None,
) -> Iterator[ev.EvaluatorDecision]:
    """Las decisiones de las filas de `run_candidate`, como las de `compiled_loop.decode`, sin
    guardar los eventos ni armar las posiciones, que las filas no usan: el lugar y el perfil de
    cada una salen de una pasada por `events`, que da los mismos eventos que recibió la serie, en
    su orden, solo hasta el último que hace falta (`event_refs`). Con `refs`, los de esa pasada,
    hecha ya para varias candidatas del grupo, no recorre `events`.

    Una omisión que se agrupa con la anterior solo suma su número y su último instante, así que no
    lleva su lugar; `DecisionRows.add` comprueba que la agrupa (`compiled_parts`).
    """
    merged = _merged(rows)
    needed = needed_events(rows)
    if refs is None:
        refs = event_refs(needed, events)
    if not needed <= refs.keys():
        raise ValueError("Las filas nombran eventos que no son de la serie.")
    market = definition["market"]
    declared = ev.EvaluatorProfile(
        id=market["quality_profile_id"], sha256=market["quality_profile_sha256"]
    )
    contract = ev._contract(definition)
    for row, is_merged in zip(rows, merged, strict=True):
        kind = int(row[loop.O_KIND])
        place_index = int(row[loop.O_PLACE])
        profile_index = int(row[loop.O_PROFILE])
        place = None
        profile = declared
        if not is_merged:
            if place_index >= 0:
                place = refs[place_index][0]
                if place is None:
                    raise ValueError("El lugar es el de un tick o una vela de 1 minuto.")
            if profile_index >= 0:
                found = refs[profile_index][1]
                if found is None:
                    raise ValueError("El perfil es el de un dato.")
                profile = found
        fields: dict[str, Any] = {}
        if kind == loop.D_ENTER:
            expires = int(row[loop.O_EXPIRES])
            fields = {
                "contract": contract,
                "purchase_ms": int(row[loop.O_PURCHASE]),
                "signal_expires_ms": None if expires < 0 else expires,
            }
        elif kind == loop.D_EXIT:
            fields = {"position_number": int(row[loop.O_POSITION])}
        elif kind == loop.D_SETTLE:
            fields = {
                "contract": contract,
                "position_number": int(row[loop.O_POSITION]),
                "result_cents": int(row[loop.O_RESULT]),
            }
        elif kind == loop.D_OMIT:
            fields = {"omitted": "entrar" if row[loop.O_OMITTED] == 0 else "salir"}
        yield ev.EvaluatorDecision(
            decision=loop.DECISIONS[kind],
            cause=loop.CAUSES[int(row[loop.O_CAUSE])],
            instant_ms=int(row[loop.O_INSTANT]),
            place=place,
            profile=profile,
            **fields,
        )


def compiled_parts(
    rows: NDArray[np.int64],
    definition: Mapping[str, Any],
    events: Callable[[], Iterable[ev.EvaluatorEvent]],
    refs: EventRefs | None = None,
) -> tuple[DecisionPart, ...]:
    """Las partes de las decisiones de las filas de `run_candidate` (`compiled_decisions`)."""
    writer = DecisionRows(definition["position"]["stake"])
    merged = _merged(rows)
    for decision, expected in zip(
        compiled_decisions(rows, definition, events, refs), merged, strict=True
    ):
        if writer.add(decision) != bool(expected):
            raise ValueError("Las omisiones agrupadas no son las de DecisionRows.")
    return writer.finish()


# ---------------------------------------------------------------------------------------------
# La huella de las decisiones (ADR-0023 §6, precisión del PR de la búsqueda y la agenda)

# Las columnas de la huella de cada fila de `DecisionRows`: su decisión, su causa, su instante, su
# compra, su caducidad, su posición, su resultado, lo que omite, cuántas omisiones agrupa y el
# instante de la última. Lo que una fila no lleva va con -1, y también la causa de `entrar` y de
# `salir`, que `DecisionRows` fija.
_FINGERPRINT_COLUMNS: Final = 10
_DECISION_CODES: Final = {decision: code for code, decision in enumerate(loop.DECISIONS)}
_CAUSE_CODES: Final = {cause: code for code, cause in enumerate(loop.CAUSES)}


# Las filas de `run_candidate` cuya huella se arma a la vez: así la memoria que pide la huella no
# crece con las filas de la candidata, y entran en el SHA-256 los mismos bytes que de una vez.
_FINGERPRINT_ROWS: Final = 65_536


def _fingerprint(
    definition: Mapping[str, Any], trades: bool, tables: Iterable[NDArray[np.int64]]
) -> str:
    """El SHA-256 de las filas de la huella, de las tablas de `tables` en su orden, y antes, si
    alguna entra o liquida (`trades`), del contrato y la apuesta de la definición, que esas filas
    llevan."""
    digest = hashlib.sha256()
    if trades:
        digest.update(
            canonical_json(
                {"contract": ev._contract(definition), "stake": definition["position"]["stake"]}
            )
        )
    digest.update(b"\n")
    for table in tables:
        digest.update(np.ascontiguousarray(table, dtype="<i8").tobytes())
    return digest.hexdigest()


def _fingerprint_table(
    rows: NDArray[np.int64], kept: NDArray[np.intp], ends: NDArray[np.intp]
) -> NDArray[np.int64]:
    """Las filas de la huella de las filas `kept` de `run_candidate`, cada una con `ends`, la
    última fila de su grupo de omisiones."""
    data = rows[kept]
    kinds = data[:, loop.O_KIND]
    enter, leave = kinds == loop.D_ENTER, kinds == loop.D_EXIT
    settle, omit = kinds == loop.D_SETTLE, kinds == loop.D_OMIT
    expires = data[:, loop.O_EXPIRES]
    table = np.full((kept.size, _FINGERPRINT_COLUMNS), -1, dtype=np.int64)
    table[:, 0] = kinds
    table[:, 1] = np.where(enter | leave, -1, data[:, loop.O_CAUSE])
    table[:, 2] = data[:, loop.O_INSTANT]
    table[:, 3] = np.where(enter, data[:, loop.O_PURCHASE], -1)
    table[:, 4] = np.where(enter & (expires >= 0), expires, -1)
    table[:, 5] = np.where(leave | settle, data[:, loop.O_POSITION], -1)
    table[:, 6] = np.where(settle, data[:, loop.O_RESULT], -1)
    table[:, 7] = np.where(omit, (data[:, loop.O_OMITTED] != 0).astype(np.int64), -1)
    table[:, 8] = np.where(omit, ends - kept + 1, -1)
    table[:, 9] = np.where(omit, rows[ends, loop.O_INSTANT], -1)
    return table


def rows_fingerprint(rows: NDArray[np.int64], definition: Mapping[str, Any]) -> str:
    """La huella de las decisiones de las filas de `run_candidate`: lo que llevan sus filas de
    `DecisionRows`, con las omisiones agrupadas igual, sin su lugar ni su perfil, que piden una
    pasada por los eventos (`event_refs`). Dos candidatas con el mismo hash lógico de sus
    decisiones (`decisions_logical_sha256`) tienen la misma huella, y con la de las decisiones de
    la referencia (`decisions_fingerprint`) es la misma. Sus filas se arman de
    `_FINGERPRINT_ROWS` en `_FINGERPRINT_ROWS`."""
    kept = np.flatnonzero(~_merged(rows))
    # La última fila de cada grupo de omisiones, que una fila que no es omisión no tiene.
    ends = np.append(kept[1:] - 1, rows.shape[0] - 1) if kept.size else kept
    # Las filas que se agrupan son omisiones: las de `entrar` y `liquidar` quedan todas.
    trades = bool(np.isin(rows[:, loop.O_KIND], (loop.D_ENTER, loop.D_SETTLE)).any())
    size = _FINGERPRINT_ROWS
    tables = (
        _fingerprint_table(rows, kept[start : start + size], ends[start : start + size])
        for start in range(0, kept.size, size)
    )
    return _fingerprint(definition, trades, tables)


def decisions_fingerprint(
    decisions: Iterable[ev.EvaluatorDecision], definition: Mapping[str, Any]
) -> str:
    """La huella de las decisiones del evaluador, como `rows_fingerprint`: las omisiones seguidas de
    la misma decisión y la misma causa van en una fila, como en `DecisionRows`."""
    out: list[list[int]] = []
    pending: list[int] | None = None
    for decision in decisions:
        kind = _DECISION_CODES[decision.decision]
        if kind == loop.D_OMIT:
            omitted = 0 if decision.omitted == "entrar" else 1
            cause = _CAUSE_CODES[decision.cause]
            if pending is not None and pending[1] == cause and pending[7] == omitted:
                pending[8] += 1
                pending[9] = decision.instant_ms
                continue
            if pending is not None:
                out.append(pending)
            pending = [kind, cause, decision.instant_ms, -1, -1, -1, -1, omitted, 1, -1]
            pending[9] = decision.instant_ms
            continue
        if pending is not None:
            out.append(pending)
            pending = None
        row = [kind, -1, decision.instant_ms, -1, -1, -1, -1, -1, -1, -1]
        if kind == loop.D_ENTER:
            if decision.purchase_ms is not None:
                row[3] = decision.purchase_ms
            if decision.signal_expires_ms is not None:
                row[4] = decision.signal_expires_ms
        elif kind == loop.D_EXIT:
            row[5] = _required_int(decision.position_number)
        elif kind == loop.D_SETTLE:
            row[1] = _CAUSE_CODES[decision.cause]
            row[5] = _required_int(decision.position_number)
            row[6] = _required_int(decision.result_cents)
        else:
            row[1] = _CAUSE_CODES[decision.cause]
        out.append(row)
    if pending is not None:
        out.append(pending)
    table = np.array(out, dtype=np.int64).reshape(-1, _FINGERPRINT_COLUMNS)
    trades = bool(np.isin(table[:, 0], (loop.D_ENTER, loop.D_SETTLE)).any())
    return _fingerprint(definition, trades, (table,))


def _required_int(value: int | None) -> int:
    if value is None:
        raise ValueError("La decisión lleva su número.")
    return value
