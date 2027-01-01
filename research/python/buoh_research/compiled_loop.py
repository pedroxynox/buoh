"""El bucle compilado del evaluador (PR 4a de ADR-0023 §14), el que usa la búsqueda.

Da las mismas decisiones que `buoh_research.evaluator`, el evaluador del PR 2c, que es su
referencia, pero recorre los eventos de una ventana con Numba. Se divide en dos partes:

- **La serie** (`compile_series`), una vez por grupo de candidatas que comparten el mercado, la
  política de datos, el contrato salvo el stop loss, el take profit y la duración máxima
  (`group_contract`, desde el PR 4c), la apuesta y los supuestos de ejecución: los eventos en
  arrays, ya comprobados como los comprueba la referencia, y la política de datos de cada evento,
  que no depende de la candidata (la causa de datos degradados y el bloqueo por el horario).
- **La candidata** (`run_candidate`): las señales, la posición, la caída máxima y las decisiones,
  con las reglas ya calculadas (`buoh_research.rules`).

Cerca de un umbral o de un medio centavo decide el punto fijo, que no cabe en Numba (ADR-0023 §3):
el bucle para en ese evento, `run_candidate` calcula la respuesta con los gemelos exactos de
`buoh_research.position_kernels` y el evento se repite desde su principio con ella. En lo que el
bucle no cubre decide la referencia entera, con el mismo resultado (`evaluate` lo hace sola): un
importe que no cabe en sus enteros o en los núcleos, más de 8 respuestas en un evento, un valor de
un tipo distinto del declarado, unos eventos que no son una lista ni una tupla, o un dato que la
referencia rechaza o que el anfitrión no da, como un día que no es del calendario. Una serie
con un evento que la referencia rechaza en su paso, o que el anfitrión no da, no se compila
(`compile_series` da `None`); lo que la referencia solo rechaza al entrar o con la posición, como
una entrada sin cotización o un precio de 0, deja decidir a la referencia desde `run_candidate`.

No calcula el próximo plazo (`next_deadline`): lo usa el anfitrión para pasar el tiempo, y depende
solo de la serie y de la antigüedad máxima de los datos, no de la candidata.
"""

import hashlib
import itertools
import json
import os
import re
from collections import OrderedDict
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final

import numpy as np
from numpy.typing import NDArray

from buoh_research import evaluator as ev
from buoh_research import host as hs
from buoh_research import position_kernels as kernels
from buoh_research.amounts import MAX_SAFE_INTEGER, fixed_product, format_fixed, parse_fixed
from buoh_research.indicators import decimal_to_binary64
from buoh_research.jit import compiled, compiled_inline
from buoh_research.rules import RuleSeries

_DAY_MS: Final = 86_400_000
_MINUTE_MS: Final = 60_000
_ONE: Final = 10**18
# El último día con margen para `_date_of` de la referencia, que falla después de 10^8 días.
_MAX_DAY: Final = 99_999_990
# El último instante, el 9999-12-31: la referencia poda los horarios comparando sus fechas como
# texto, y desde el año 10000 `_date_of` las escribe con seis cifras y signo, y deja de podar.
_MAX_INSTANT_DAY: Final = 2_932_896
_SAFE: Final = MAX_SAFE_INTEGER

# Los tipos de evento.
K_TICK: Final = 0
K_DERIV: Final = 1
K_HEALTH: Final = 2
K_SCHEDULE: Final = 3
K_OFFER: Final = 4
K_QUOTE: Final = 5
K_TIME: Final = 6
K_WINDOW_OPEN: Final = 7
K_WINDOW_CLOSE: Final = 8
K_RESUME: Final = 9
K_PAUSE: Final = 10
K_INTEGRITY: Final = 11
K_ENGINE: Final = 12

# Las columnas enteras de cada evento.
E_KIND: Final = 0
E_INSTANT: Final = 1
# La hora de la fuente de un tick, o la apertura de la vela de 1 minuto de Deriv (−1 si no hay).
E_SRC: Final = 2
# 0 `stream`, 1 `history_recovery`, 2 `history_download`.
E_ORIGIN: Final = 3
E_AFTER: Final = 4
E_HAS_MINUTE: Final = 5
# La vela de buoh que cierra un tick, o el agregado de Deriv que cierra.
E_HAS_CLOSED: Final = 6
E_INCOMPLETE: Final = 7
E_MINUTE_END: Final = 8
# El perfil del dato es el declarado o uno equivalente.
E_PROFILE_OK: Final = 9
E_HEALTH_CAUSE: Final = 10
# La causa manual que deja una salud `failed` (su lugar en `_STOP_ORDER`), o −1.
E_HEALTH_FAILURE: Final = 11
E_SCHEDULE_DAY: Final = 12
E_SCHEDULE_FROM: Final = 13
E_SCHEDULE_COUNT: Final = 14
E_OFFERED: Final = 15
E_BASIS: Final = 16
E_WINDOW_TO: Final = 17
E_CAUSE: Final = 18
E_UNTIL: Final = 19
# El precio de un tick es un importe positivo que cabe en punto fijo, como pide la posición.
E_PRICE_OK: Final = 20
# El costo aplicado de una cotización se puede calcular, y su comisión más 0,01 USD, en punto fijo
# partido en su parte entera y sus 18 decimales, para el stop loss mínimo.
E_APPLIED_OK: Final = 21
E_MINIMUM_WHOLE: Final = 22
E_MINIMUM_FRACTION: Final = 23
_E_COLUMNS: Final = 24

# Las columnas de coma flotante: el precio de un tick, la vela de 1 minuto y el costo aplicado.
F_PRICE: Final = 0
F_OPEN: Final = 1
F_HIGH: Final = 2
F_LOW: Final = 3
F_CLOSE: Final = 4
F_APPLIED: Final = 5
_F_COLUMNS: Final = 6

# El estado del horario en un instante.
_OPEN: Final = 0
_CLOSED: Final = 1
_UNKNOWN: Final = 2

# Las causas de las decisiones: las de detención en su orden de precedencia, y después las demás.
CAUSES: Final[tuple[str, ...]] = (
    *ev.MANUAL_STOP_CAUSES,
    *ev.DATA_STOP_CAUSES,
    "market_closed",
    "schedule_unknown",
    "candle_incomplete",
    "contract_not_offered",
    "engine_unavailable",
    "max_entries_per_day",
    "min_seconds_between_entries",
    "signal_expired",
    "signal_pending",
    "stop_loss_below_minimum",
    "take_profit_below_minimum",
    "window_closing",
    "data_policy_met",
    "owner_resume",
    "entry_rule",
    "exit_rule",
    "expiry",
    "max_duration",
    "stop_loss",
    "stop_out",
    "take_profit",
    "window_close",
)
_CAUSE: Final = {cause: code for code, cause in enumerate(CAUSES)}
_PROFILE_MISMATCH: Final = _CAUSE["profile_mismatch"]
_MAX_DRAWDOWN: Final = _CAUSE["max_drawdown"]
_DATA_BASE: Final = len(ev.MANUAL_STOP_CAUSES) - 1
_MANUAL_COUNT: Final = len(ev.MANUAL_STOP_CAUSES)
C_MARKET_CLOSED: Final = _CAUSE["market_closed"]
C_SCHEDULE_UNKNOWN: Final = _CAUSE["schedule_unknown"]
C_CANDLE_INCOMPLETE: Final = _CAUSE["candle_incomplete"]
C_NOT_OFFERED: Final = _CAUSE["contract_not_offered"]
C_ENGINE: Final = _CAUSE["engine_unavailable"]
C_MAX_ENTRIES: Final = _CAUSE["max_entries_per_day"]
C_MIN_SECONDS: Final = _CAUSE["min_seconds_between_entries"]
C_SIGNAL_EXPIRED: Final = _CAUSE["signal_expired"]
C_SIGNAL_PENDING: Final = _CAUSE["signal_pending"]
C_STOP_LOSS_MINIMUM: Final = _CAUSE["stop_loss_below_minimum"]
C_TAKE_PROFIT_MINIMUM: Final = _CAUSE["take_profit_below_minimum"]
C_WINDOW_CLOSING: Final = _CAUSE["window_closing"]
C_POLICY_MET: Final = _CAUSE["data_policy_met"]
C_OWNER_RESUME: Final = _CAUSE["owner_resume"]
C_ENTRY_RULE: Final = _CAUSE["entry_rule"]
C_EXIT_RULE: Final = _CAUSE["exit_rule"]
C_EXPIRY: Final = _CAUSE["expiry"]
C_MAX_DURATION: Final = _CAUSE["max_duration"]
C_STOP_LOSS: Final = _CAUSE["stop_loss"]
C_STOP_OUT: Final = _CAUSE["stop_out"]
C_TAKE_PROFIT: Final = _CAUSE["take_profit"]
C_WINDOW_CLOSE: Final = _CAUSE["window_close"]

# Las decisiones.
DECISIONS: Final = ("entrar", "salir", "liquidar", "omitir", "detener", "reanudar")
D_ENTER: Final = 0
D_EXIT: Final = 1
D_SETTLE: Final = 2
D_OMIT: Final = 3
D_STOP: Final = 4
D_RESUME: Final = 5

# Las columnas de cada decisión. Los lugares son el índice del evento del dato, o −1.
O_EVENT: Final = 0
O_KIND: Final = 1
O_CAUSE: Final = 2
O_INSTANT: Final = 3
O_PLACE: Final = 4
O_PROFILE: Final = 5
O_PURCHASE: Final = 6
O_EXPIRES: Final = 7
O_POSITION: Final = 8
O_RESULT: Final = 9
# 0 `entrar`, 1 `salir`.
O_OMITTED: Final = 10
O_P_PURCHASE: Final = 11
O_P_ENTRY: Final = 12
O_P_EXIT_PLACE: Final = 13
O_P_EXIT_PRICE: Final = 14
# De dónde sale el precio de salida: 0 ninguno, 1 el tick, 2 la apertura y 3 el cierre de la vela.
O_P_EXIT_FIELD: Final = 15
O_P_WON: Final = 16
O_P_QUOTE: Final = 17
O_P_BASIS: Final = 18
O_P_ESTIMATED: Final = 19
O_P_AT_CLOSE: Final = 20
O_COLUMNS: Final = 21
_FIELD_NONE: Final = 0
_FIELD_PRICE: Final = 1
_FIELD_OPEN: Final = 2
_FIELD_CLOSE: Final = 3

# Los parámetros enteros de la candidata.
P_MULTIPLIER_KIND: Final = 0
P_UP: Final = 1
P_MAX_DURATION_MS: Final = 2
P_DURATION: Final = 3
# 0 ticks, 1 segundos y 2 minutos.
P_UNIT: Final = 4
P_UNIT_MS: Final = 5
P_HAS_STOP_LOSS: Final = 6
P_STOP_LOSS_WHOLE: Final = 7
P_STOP_LOSS_FRACTION: Final = 8
P_TAKE_PROFIT_BELOW: Final = 9
P_MIN_GAP_MS: Final = 10
P_MAX_ENTRIES: Final = 11
P_SIGNAL_EXPIRY_MS: Final = 12
P_HAS_EXIT: Final = 13
P_LATENCY_MS: Final = 14
P_DRAWDOWN_LIMIT: Final = 15
P_CANDLES: Final = 16
P_INTERVAL_MS: Final = 17
_P_COLUMNS: Final = 18
# Los de coma flotante: la apuesta, el multiplicador y los umbrales (NaN si no se declaran).
CF_STAKE: Final = 0
CF_MULTIPLIER: Final = 1
CF_STOP_LOSS: Final = 2
CF_TAKE_PROFIT: Final = 3
_CF_COLUMNS: Final = 4

# El estado de la candidata.
_S_POINT: Final = 0
_S_WINDOW: Final = 1
_S_WINDOW_TO: Final = 2
_S_LAST: Final = 3
_S_LAST_TIME: Final = 4
_S_PROFILE: Final = 5
_S_MANUAL: Final = 6
_S_STOP: Final = 7
_S_ENGINE_UNTIL: Final = 8
_S_PENDING: Final = 9
_S_P_DECISION: Final = 10
_S_P_PURCHASE: Final = 11
_S_P_EXPIRES: Final = 12
_S_P_QUOTE: Final = 13
_S_P_BASIS: Final = 14
_S_OFFER: Final = 15
_S_OFFERED: Final = 16
_S_OFFER_BASIS: Final = 17
_S_QUOTE: Final = 18
_S_OPEN: Final = 19
_S_KIND: Final = 20
_S_NUMBER: Final = 21
_S_PURCHASE: Final = 22
_S_ENTRY: Final = 23
_S_PLACE: Final = 24
_S_AT_OR_BEFORE: Final = 25
_S_POS_QUOTE: Final = 26
_S_POS_BASIS: Final = 27
_S_ESTIMATED: Final = 28
_S_ENTRY_TIME: Final = 29
_S_MARK: Final = 30
_S_SALE_AT: Final = 31
_S_SALES_NOT_BEFORE: Final = 32
_S_EXPIRY: Final = 33
_S_TICKS: Final = 34
_S_LAST_CANDLE: Final = 35
_S_COUNT: Final = 36
_S_LAST_ENTRY: Final = 37
_S_ENTRIES_DAY: Final = 38
_S_ENTRIES: Final = 39
_S_REALIZED: Final = 40
_S_PEAK: Final = 41
_S_PRUNED: Final = 42
_S_ROWS: Final = 43
# 1 si la referencia tiene que decidir y 2 si falta una respuesta en punto fijo (`_S_REQUEST`).
_S_FAIL: Final = 44
# Las llamadas a un núcleo de binario64 en el evento en curso, y si ese evento ya tiene respuestas.
_S_CALLS: Final = 45
_S_ANSWER_EVENT: Final = 46
_S_ANSWERING: Final = 47
# El resultado acumulado con el que se miró la caída por última vez.
_S_CHECKED: Final = 48
# La petición de una respuesta en punto fijo: el núcleo, la llamada, el precio, la entrada, la
# cotización y la venta o el tiempo máximo (`R_*`).
_S_REQUEST: Final = 49
# Las respuestas del evento, por llamada: el código, los centavos y si sale en la apertura.
_S_ANSWERS: Final = 57
_ANSWERS: Final = 8
_S_COLUMNS: Final = _S_ANSWERS + 3 * _ANSWERS
_NEED_FAIL: Final = 1
_NEED_EXACT: Final = 2
_UNASKED: Final = -9

# La petición.
R_KERNEL: Final = 0
R_CALL: Final = 1
R_PRICE: Final = 2
R_PRICE_FIELD: Final = 3
R_ENTRY: Final = 4
R_ENTRY_FIELD: Final = 5
R_QUOTE: Final = 6
R_FLAG: Final = 7
KERNEL_TICK: Final = 1
KERNEL_CANDLE: Final = 2
KERNEL_CENTS: Final = 3
KERNEL_CALL_PUT: Final = 4
_SF_ENTRY: Final = 0
_SF_APPLIED: Final = 1

_W_BEFORE: Final = 0
_W_OPEN: Final = 1
_W_CLOSED: Final = 2

# Las posiciones.
_TICK_MULTIPLIER: Final = 0
_TICK_CALL_PUT: Final = 1
_CANDLE_MULTIPLIER: Final = 2
_CANDLE_CALL_PUT: Final = 3

# Lo que da `_run`: terminó, decide la referencia, falta una respuesta en punto fijo, o faltan
# filas para las decisiones del evento siguiente.
_DONE: Final = 0
_FALLBACK: Final = 1
_EXACT: Final = 2
_GROW: Final = 3
# Las decisiones de un evento son pocas: con este margen de filas libres, ninguna se pierde.
_ROW_MARGIN: Final = 32
# Las filas con las que empieza cada candidata; `run_candidate` las dobla cuando faltan.
_FIRST_ROWS = 256

_TAKE_PROFIT_MINIMUM: Final = parse_fixed("0.1")
_STOP_LOSS_MARGIN: Final = parse_fixed("0.01")
_STAKE: Final = re.compile(r"[1-9][0-9]*", re.ASCII)
_DATE: Final = re.compile(r"([0-9]{4})-([0-9]{2})-([0-9]{2})", re.ASCII)
_ORIGINS: Final = {"stream": 0, "history_recovery": 1, "history_download": 2}
_BASES: Final = ("offer", "first_offer_backwards")
_HEALTH_CAUSES: Final = {None: 0} | {
    cause: code for code, cause in enumerate(ev.DATA_STOP_CAUSES, start=1)
}


# ---------------------------------------------------------------------------------------------
# El horario, con los horarios de cada día en un array: el índice del evento del último recibido
# para ese día, o −1.


@compiled
def _status_at(
    schedules: NDArray[np.int64],
    day_from: int,
    events: NDArray[np.int64],
    starts: NDArray[np.int64],
    ends: NDArray[np.int64],
    instant: int,
) -> int:
    index = instant // _DAY_MS - day_from
    if index < 0 or index >= schedules.size or schedules[index] < 0:
        return _UNKNOWN
    event = schedules[index]
    first = events[event, E_SCHEDULE_FROM]
    for item in range(first, first + events[event, E_SCHEDULE_COUNT]):
        if starts[item] <= instant < ends[item]:
            return _OPEN
    return _CLOSED


@compiled
def _reopen_at(
    schedules: NDArray[np.int64],
    day_from: int,
    events: NDArray[np.int64],
    starts: NDArray[np.int64],
    ends: NDArray[np.int64],
    instant: int,
) -> int:
    """El inicio del intervalo abierto en `instant` si el milisegundo anterior estaba cerrado, o
    −1, como `_reopen_at` de la referencia."""
    index = instant // _DAY_MS - day_from
    if index < 0 or index >= schedules.size or schedules[index] < 0:
        return -1
    event = schedules[index]
    first = events[event, E_SCHEDULE_FROM]
    for item in range(first, first + events[event, E_SCHEDULE_COUNT]):
        if starts[item] <= instant < ends[item]:
            start = starts[item]
            closed = _status_at(schedules, day_from, events, starts, ends, start - 1) == _CLOSED
            return start if closed else -1
    return -1


@compiled
def _overlaps_hours(
    schedules: NDArray[np.int64],
    day_from: int,
    events: NDArray[np.int64],
    starts: NDArray[np.int64],
    ends: NDArray[np.int64],
    from_ms: int,
    to_ms: int,
) -> bool:
    """Si el intervalo sin datos `(desde, hasta)` se solapa con el horario; sin horario, sí."""
    if not to_ms - from_ms > 1:
        return False
    for day in range((from_ms + 1) // _DAY_MS, (to_ms - 1) // _DAY_MS + 1):
        index = day - day_from
        if index < 0 or index >= schedules.size or schedules[index] < 0:
            return True
        event = schedules[index]
        first = events[event, E_SCHEDULE_FROM]
        for item in range(first, first + events[event, E_SCHEDULE_COUNT]):
            if starts[item] < to_ms and ends[item] > from_ms + 1:
                return True
    return False


# ---------------------------------------------------------------------------------------------
# La política de datos de cada evento, que no depende de la candidata (`_policy_at`)


@compiled
def _group_policy(
    events: NDArray[np.int64],
    starts: NDArray[np.int64],
    ends: NDArray[np.int64],
    day_from: int,
    days: int,
    max_age: int,
    candles: bool,
    data: NDArray[np.int64],
    block: NDArray[np.int64],
) -> None:
    """La causa de datos degradados (0, o 1 a 5 en el orden de `DATA_STOP_CAUSES`) y el bloqueo
    (0, 1 fuera del horario y 2 con el horario desconocido) después de cada evento, en `data` y
    `block`, que llegan en 0.

    La referencia los calcula con el último dato usado, la salud y los horarios del día y del
    anterior, que los guarda siempre, así que son los mismos para todas las candidatas.
    """
    count = events.shape[0]
    schedules = np.full(days, -1, dtype=np.int64)
    last_time = -1
    health = 0
    has_health = False
    degraded_while_closed = False
    cause = 0
    for index in range(count):
        kind = events[index, E_KIND]
        instant = events[index, E_INSTANT]
        if kind == K_WINDOW_CLOSE:
            break
        if kind == K_TICK:
            last_time = events[index, E_SRC]
        elif kind == K_DERIV:
            if events[index, E_HAS_MINUTE] == 1:
                last_time = events[index, E_MINUTE_END]
        elif kind == K_HEALTH:
            new = events[index, E_HEALTH_CAUSE]
            if has_health and health != 0:
                while_closed = degraded_while_closed
            else:
                status = _status_at(schedules, day_from, events, starts, ends, instant)
                while_closed = status != _OPEN
            health = new
            has_health = True
            degraded_while_closed = new != 0 and while_closed
        elif kind == K_SCHEDULE:
            schedules[events[index, E_SCHEDULE_DAY] - day_from] = index
        status = _status_at(schedules, day_from, events, starts, ends, instant)
        blocked = 0
        if status == _UNKNOWN:
            blocked = 2
        elif status == _CLOSED:
            blocked = 1
        else:
            reopen = _reopen_at(schedules, day_from, events, starts, ends, instant)
            in_grace = reopen >= 0 and instant <= reopen + max_age
            base = last_time
            if reopen >= 0 and reopen > base:
                base = reopen
            stale = base < 0 or not instant - base <= max_age
            degraded = 0 if candles else health
            if degraded != 0 and in_grace and degraded_while_closed:
                blocked = 1
            elif degraded != 0:
                cause = degraded
            else:
                cause = 5 if stale else 0
        data[index] = cause
        block[index] = blocked


# ---------------------------------------------------------------------------------------------
# La candidata


@compiled_inline
def _emit(
    out: NDArray[np.int64],
    state: NDArray[np.int64],
    event: int,
    kind: int,
    cause: int,
    instant: int,
    place: int,
) -> int:
    """Una fila de decisión, solo con la ventana abierta (si no, −1). `_run` deja antes de cada
    evento las filas libres de `_ROW_MARGIN`."""
    if state[_S_WINDOW] != _W_OPEN:
        return -1
    row = int(state[_S_ROWS])
    state[_S_ROWS] = row + 1
    for column in range(O_COLUMNS):
        out[row, column] = -1
    out[row, O_EVENT] = event
    out[row, O_KIND] = kind
    out[row, O_CAUSE] = cause
    out[row, O_INSTANT] = instant
    out[row, O_PLACE] = place
    out[row, O_PROFILE] = state[_S_PROFILE]
    return row


@compiled_inline
def _omit_pending(
    out: NDArray[np.int64],
    state: NDArray[np.int64],
    event: int,
    cause: int,
    instant: int,
    place: int,
) -> None:
    if state[_S_PENDING] == 0:
        return
    state[_S_PENDING] = 0
    row = _emit(out, state, event, D_OMIT, cause, instant, place)
    if row >= 0:
        out[row, O_OMITTED] = 0


@compiled_inline
def _primary(data: int, manual: int) -> int:
    if manual == 0:
        return _DATA_BASE + data if data > 0 else -1
    for cause in range(_MANUAL_COUNT):
        if manual & (1 << cause):
            return cause
    return _DATA_BASE + data if data > 0 else -1


@compiled_inline
def _apply_policy(
    out: NDArray[np.int64],
    state: NDArray[np.int64],
    data: NDArray[np.int64],
    event: int,
    instant: int,
    place: int,
    resume_cause: int,
) -> None:
    before = state[_S_STOP]
    after = _primary(data[event], state[_S_MANUAL])
    state[_S_STOP] = after
    if after >= 0 and after != before:
        _emit(out, state, event, D_STOP, after, instant, place)
        if before < 0:
            _omit_pending(out, state, event, after, instant, place)
    elif after < 0 and before >= 0:
        _emit(out, state, event, D_RESUME, resume_cause, instant, place)


@compiled_inline
def _policy_changes(state: NDArray[np.int64], data: int) -> bool:
    """Si `_apply_policy` cambiaría algo con la causa de datos `data` de este evento: con la misma
    causa de detención que antes, no escribe ninguna fila ni cambia el estado.

    Llamar siempre a `_apply_policy`, insertada con sus arrays, costaba en el bucle más de la
    mitad del tiempo de cada dato sin posición (medido en el PR que la añadió).
    """
    return bool(_primary(data, state[_S_MANUAL]) != state[_S_STOP])


@compiled_inline
def _mark(state: NDArray[np.int64]) -> int:
    if state[_S_OPEN] == 1 and (
        state[_S_KIND] == _TICK_MULTIPLIER or state[_S_KIND] == _CANDLE_MULTIPLIER
    ):
        return int(state[_S_MARK])
    return 0


@compiled_inline
def _mark_drawdown(state: NDArray[np.int64], candidate: NDArray[np.int64]) -> None:
    """La curva de la caída máxima, en centavos enteros (`_mark_drawdown` de la referencia)."""
    if state[_S_WINDOW] != _W_OPEN:
        return
    equity = state[_S_REALIZED] + _mark(state)
    # Con el mismo resultado que la vez anterior, la curva y la caída no cambian.
    if equity == state[_S_CHECKED]:
        return
    state[_S_CHECKED] = equity
    if abs(equity) > _SAFE:
        state[_S_FAIL] = _NEED_FAIL
        return
    state[_S_PEAK] = max(state[_S_PEAK], equity)
    drawdown = state[_S_PEAK] - equity
    if drawdown > _SAFE:
        state[_S_FAIL] = _NEED_FAIL
        return
    if drawdown >= candidate[P_DRAWDOWN_LIMIT]:
        state[_S_MANUAL] |= 1 << _MAX_DRAWDOWN


@compiled
def _settle(
    out: NDArray[np.int64],
    state: NDArray[np.int64],
    event: int,
    cause: int,
    cents: int,
    won: int,
    exit_place: int,
    exit_price: int,
    exit_field: int,
    instant: int,
    place: int,
    at_close: int,
) -> None:
    """Liquida la posición y suma su resultado (`_settle` de la referencia)."""
    state[_S_OPEN] = 0
    state[_S_REALIZED] += cents
    if abs(state[_S_REALIZED]) > _SAFE:
        state[_S_FAIL] = _NEED_FAIL
    row = _emit(out, state, event, D_SETTLE, cause, instant, place)
    if row < 0:
        return
    out[row, O_POSITION] = state[_S_NUMBER]
    out[row, O_RESULT] = cents
    out[row, O_P_PURCHASE] = state[_S_PURCHASE]
    out[row, O_P_ENTRY] = state[_S_ENTRY]
    out[row, O_P_EXIT_PLACE] = exit_place
    out[row, O_P_EXIT_PRICE] = exit_price
    out[row, O_P_EXIT_FIELD] = exit_field
    out[row, O_P_WON] = won
    out[row, O_P_QUOTE] = state[_S_POS_QUOTE]
    out[row, O_P_BASIS] = state[_S_POS_BASIS]
    out[row, O_P_ESTIMATED] = state[_S_ESTIMATED]
    out[row, O_P_AT_CLOSE] = at_close


@compiled
def _multiplier_close(code: int) -> int:
    if code == kernels.STOP_OUT:
        return C_STOP_OUT
    if code == kernels.STOP_LOSS:
        return C_STOP_LOSS
    if code == kernels.TAKE_PROFIT:
        return C_TAKE_PROFIT
    if code == kernels.MAX_DURATION:
        return C_MAX_DURATION
    return C_EXIT_RULE


@compiled
def _exact(
    state: NDArray[np.int64],
    kernel: int,
    price: int,
    price_field: int,
    entry: int,
    entry_field: int,
    quote: int,
    flag: int,
) -> int:
    """Una llamada que el núcleo de binario64 no decide: el lugar de su respuesta en punto fijo en
    el estado, si ya la tiene; si no, la pide (`_S_REQUEST`) y da −1."""
    call = int(state[_S_CALLS]) - 1
    slot = _S_ANSWERS + 3 * call
    if state[_S_ANSWERING] == 1 and call < _ANSWERS and state[slot] != _UNASKED:
        return slot
    if call >= _ANSWERS:
        state[_S_FAIL] = _NEED_FAIL
        return -1
    request = _S_REQUEST
    state[request + R_KERNEL] = kernel
    state[request + R_CALL] = call
    state[request + R_PRICE] = price
    state[request + R_PRICE_FIELD] = price_field
    state[request + R_ENTRY] = entry
    state[request + R_ENTRY_FIELD] = entry_field
    state[request + R_QUOTE] = quote
    state[request + R_FLAG] = flag
    state[_S_FAIL] = _NEED_EXACT
    return -1


@compiled_inline
def _entry_field(state: NDArray[np.int64]) -> int:
    kind = state[_S_KIND]
    return _FIELD_PRICE if kind in (_TICK_MULTIPLIER, _TICK_CALL_PUT) else _FIELD_OPEN


@compiled
def _tick_multiplier(
    state: NDArray[np.int64],
    candidate: NDArray[np.int64],
    numbers: NDArray[np.float64],
    applied: float,
    entry_price: float,
    price: float,
    sale: int,
    event: int,
    entry: int,
    quote: int,
) -> tuple[int, int]:
    """`tick_multiplier_step`, o su gemelo exacto si no se decide en binario64."""
    code, cents = kernels.tick_multiplier_step(
        candidate[P_UP] == 1,
        numbers[CF_STAKE],
        numbers[CF_MULTIPLIER],
        applied,
        numbers[CF_STOP_LOSS],
        numbers[CF_TAKE_PROFIT],
        entry_price,
        price,
        sale,
    )
    state[_S_CALLS] += 1
    if code != kernels.UNDECIDED:
        return code, cents
    slot = _exact(state, KERNEL_TICK, event, _FIELD_PRICE, entry, _FIELD_PRICE, quote, sale)
    if slot < 0:
        return kernels.UNDECIDED, 0
    return state[slot], state[slot + 1]


@compiled
def _candle_multiplier(
    state: NDArray[np.int64],
    prices: NDArray[np.float64],
    candidate: NDArray[np.int64],
    numbers: NDArray[np.float64],
    floats: NDArray[np.float64],
    event: int,
    from_deadline: bool,
) -> tuple[int, int, bool]:
    """`candle_multiplier_step` de la posición abierta, o su gemelo exacto."""
    code, cents, at_open = kernels.candle_multiplier_step(
        candidate[P_UP] == 1,
        numbers[CF_STAKE],
        numbers[CF_MULTIPLIER],
        floats[_SF_APPLIED],
        numbers[CF_STOP_LOSS],
        numbers[CF_TAKE_PROFIT],
        floats[_SF_ENTRY],
        prices[event, F_OPEN],
        prices[event, F_HIGH],
        prices[event, F_LOW],
        from_deadline,
    )
    state[_S_CALLS] += 1
    if code != kernels.UNDECIDED:
        return code, cents, at_open
    slot = _exact(
        state,
        KERNEL_CANDLE,
        event,
        _FIELD_OPEN,
        state[_S_ENTRY],
        _FIELD_OPEN,
        state[_S_POS_QUOTE],
        1 if from_deadline else 0,
    )
    if slot < 0:
        return kernels.UNDECIDED, 0, False
    return state[slot], state[slot + 1], state[slot + 2] == 1


@compiled
def _multiplier_cents(
    state: NDArray[np.int64],
    candidate: NDArray[np.int64],
    numbers: NDArray[np.float64],
    applied: float,
    entry_price: float,
    price: float,
    event: int,
    field: int,
    entry: int,
    entry_field: int,
    quote: int,
) -> tuple[bool, int]:
    """`multiplier_cents`, o su gemelo exacto: si hay respuesta y sus centavos."""
    decided, cents = kernels.multiplier_cents(
        candidate[P_UP] == 1,
        numbers[CF_STAKE],
        numbers[CF_MULTIPLIER],
        applied,
        entry_price,
        price,
    )
    state[_S_CALLS] += 1
    if decided:
        return True, cents
    slot = _exact(state, KERNEL_CENTS, event, field, entry, entry_field, quote, 0)
    if slot < 0:
        return False, 0
    return True, state[slot + 1]


@compiled
def _call_put(
    state: NDArray[np.int64],
    floats: NDArray[np.float64],
    candidate: NDArray[np.int64],
    numbers: NDArray[np.float64],
    exit_price: float,
    event: int,
    field: int,
) -> tuple[int, int]:
    """Un sube/baja al vencer, o su gemelo exacto: 1 si ganó y 0 si no, y sus centavos; −1 si
    falta la respuesta."""
    code, cents = kernels.callput_settle(
        candidate[P_UP] == 1,
        numbers[CF_STAKE],
        floats[_SF_APPLIED],
        floats[_SF_ENTRY],
        exit_price,
    )
    state[_S_CALLS] += 1
    if code == kernels.UNDECIDED:
        slot = _exact(
            state,
            KERNEL_CALL_PUT,
            event,
            field,
            state[_S_ENTRY],
            _entry_field(state),
            state[_S_POS_QUOTE],
            0,
        )
        if slot < 0:
            return -1, 0
        code, cents = state[slot], state[slot + 1]
    return (1 if code == kernels.WON else 0), cents


@compiled
def _start_position(
    state: NDArray[np.int64],
    floats: NDArray[np.float64],
    kind: int,
    event: int,
    entry_time: int,
    entry_price: float,
    applied: float,
    quote: int,
    basis: int,
    estimated: int,
    expiry: int,
) -> None:
    """Abre la posición de la señal pendiente (`_start_position` de la referencia)."""
    day = state[_S_P_DECISION] // _DAY_MS
    if state[_S_ENTRIES_DAY] == day:
        state[_S_ENTRIES] += 1
    else:
        state[_S_ENTRIES_DAY] = day
        state[_S_ENTRIES] = 1
    state[_S_LAST_ENTRY] = state[_S_P_DECISION]
    state[_S_PENDING] = 0
    state[_S_OPEN] = 1
    state[_S_KIND] = kind
    state[_S_NUMBER] = state[_S_COUNT]
    state[_S_COUNT] += 1
    state[_S_PURCHASE] = state[_S_P_PURCHASE]
    state[_S_ENTRY] = event
    state[_S_PLACE] = event
    state[_S_AT_OR_BEFORE] = event
    state[_S_POS_QUOTE] = quote
    state[_S_POS_BASIS] = basis
    state[_S_ESTIMATED] = estimated
    state[_S_ENTRY_TIME] = entry_time
    state[_S_MARK] = 0
    state[_S_SALE_AT] = -1
    state[_S_SALES_NOT_BEFORE] = -1
    state[_S_EXPIRY] = expiry
    state[_S_TICKS] = 0
    state[_S_LAST_CANDLE] = -1
    floats[_SF_ENTRY] = entry_price
    floats[_SF_APPLIED] = applied


@compiled_inline
def _prune(
    state: NDArray[np.int64], schedules: NDArray[np.int64], day_from: int, instant: int
) -> None:
    """Los horarios que guarda la referencia: desde el día anterior o desde la entrada."""
    keep = instant // _DAY_MS - 1
    if state[_S_OPEN] == 1:
        entry_day = state[_S_ENTRY_TIME] // _DAY_MS
        keep = min(keep, entry_day)
    limit = min(keep - day_from, schedules.size)
    while state[_S_PRUNED] < limit:
        if state[_S_PRUNED] >= 0:
            schedules[state[_S_PRUNED]] = -1
        state[_S_PRUNED] += 1


@compiled
def _step_tick_position(
    events: NDArray[np.int64],
    prices: NDArray[np.float64],
    starts: NDArray[np.int64],
    ends: NDArray[np.int64],
    day_from: int,
    schedules: NDArray[np.int64],
    candidate: NDArray[np.int64],
    numbers: NDArray[np.float64],
    state: NDArray[np.int64],
    floats: NDArray[np.float64],
    out: NDArray[np.int64],
    event: int,
) -> None:
    """La posición abierta sigue con cada tick (`_step_position` de la referencia)."""
    if state[_S_OPEN] == 0:
        return
    kind = state[_S_KIND]
    source = events[event, E_SRC]
    expiry = state[_S_EXPIRY]
    estimated = state[_S_ESTIMATED]
    if events[event, E_AFTER] == 1 and state[_S_LAST] >= 0 and estimated == 0:
        from_ms = state[_S_LAST_TIME]
        if _overlaps_hours(schedules, day_from, events, starts, ends, from_ms, source):
            if kind == _TICK_CALL_PUT and expiry >= 0:
                estimated = 1 if from_ms < expiry < source else 0
            else:
                estimated = 1
    expiry_before = expiry if kind == _TICK_CALL_PUT and expiry >= 0 else -1
    if events[event, E_PRICE_OK] == 0:
        state[_S_FAIL] = _NEED_FAIL
        return
    price = prices[event, F_PRICE]
    cause = -1
    cents = 0
    won = -1
    exit_price = -1
    previous_at_or_before = state[_S_AT_OR_BEFORE]
    if kind == _TICK_MULTIPLIER:
        sale = kernels.tick_sale(
            source,
            events[event, E_ORIGIN] == 1,
            state[_S_ENTRY_TIME] + candidate[P_MAX_DURATION_MS] + candidate[P_LATENCY_MS],
            state[_S_SALE_AT],
            state[_S_SALES_NOT_BEFORE],
        )
        code, cents = _tick_multiplier(
            state,
            candidate,
            numbers,
            floats[_SF_APPLIED],
            floats[_SF_ENTRY],
            price,
            sale,
            event,
            state[_S_ENTRY],
            state[_S_POS_QUOTE],
        )
        if code == kernels.UNDECIDED:
            return
        if code == kernels.OPEN:
            state[_S_MARK] = cents
        else:
            cause = _multiplier_close(code)
            exit_price = event
    elif expiry < 0:
        state[_S_TICKS] += 1
        if state[_S_TICKS] == candidate[P_DURATION]:
            won, cents = _call_put(state, floats, candidate, numbers, price, event, _FIELD_PRICE)
            if won < 0:
                return
            cause = C_EXPIRY
            exit_price = event
    elif source > expiry:
        won, cents = _call_put(
            state,
            floats,
            candidate,
            numbers,
            prices[previous_at_or_before, F_PRICE],
            previous_at_or_before,
            _FIELD_PRICE,
        )
        if won < 0:
            return
        cause = C_EXPIRY
        exit_price = previous_at_or_before
    if expiry_before >= 0 and source <= expiry_before:
        state[_S_AT_OR_BEFORE] = event
    state[_S_ESTIMATED] = estimated
    state[_S_PLACE] = event
    if cause >= 0:
        exit_place = previous_at_or_before if cause == C_EXPIRY and expiry_before >= 0 else event
        _settle(
            out,
            state,
            event,
            cause,
            cents,
            won,
            exit_place,
            exit_price,
            _FIELD_PRICE,
            events[event, E_INSTANT],
            event,
            0,
        )


@compiled
def _step_candle_position(
    events: NDArray[np.int64],
    prices: NDArray[np.float64],
    starts: NDArray[np.int64],
    ends: NDArray[np.int64],
    day_from: int,
    schedules: NDArray[np.int64],
    candidate: NDArray[np.int64],
    numbers: NDArray[np.float64],
    state: NDArray[np.int64],
    floats: NDArray[np.float64],
    out: NDArray[np.int64],
    event: int,
) -> None:
    """La posición abierta recibe la vela de 1 minuto (`_step_candle` de la referencia)."""
    if state[_S_OPEN] == 0:
        return
    kind = state[_S_KIND]
    start = events[event, E_SRC]
    end = events[event, E_MINUTE_END]
    expiry = state[_S_EXPIRY] if kind == _CANDLE_CALL_PUT else -1
    estimated = state[_S_ESTIMATED]
    if (
        events[event, E_AFTER] == 1
        and state[_S_LAST] >= 0
        and estimated == 0
        and _overlaps_hours(
            schedules, day_from, events, starts, ends, state[_S_LAST_TIME] - 1, start
        )
    ):
        estimated = 1 if expiry < 0 or state[_S_LAST_TIME] < expiry <= start else 0
    cause = -1
    cents = 0
    won = -1
    exit_price = -1
    exit_field = _FIELD_NONE
    if kind == _CANDLE_MULTIPLIER:
        from_deadline = start >= state[_S_ENTRY_TIME] + candidate[P_MAX_DURATION_MS]
        code, cents, at_open = _candle_multiplier(
            state, prices, candidate, numbers, floats, event, from_deadline
        )
        if code == kernels.UNDECIDED:
            return
        if code == kernels.OPEN:
            state[_S_MARK] = cents
        else:
            cause = _multiplier_close(code)
            if at_open:
                exit_price = event
                exit_field = _FIELD_OPEN
    else:
        at_or_before = event if end <= expiry else state[_S_LAST_CANDLE]
        if end >= expiry:
            if at_or_before < 0:
                state[_S_FAIL] = _NEED_FAIL
                return
            won, cents = _call_put(
                state,
                floats,
                candidate,
                numbers,
                prices[at_or_before, F_CLOSE],
                at_or_before,
                _FIELD_CLOSE,
            )
            if won < 0:
                return
            cause = C_EXPIRY
            exit_price = at_or_before
            exit_field = _FIELD_CLOSE
    state[_S_LAST_CANDLE] = event
    if expiry >= 0 and end <= expiry:
        state[_S_AT_OR_BEFORE] = event
    state[_S_ESTIMATED] = estimated
    state[_S_PLACE] = event
    if cause >= 0:
        exit_place = state[_S_AT_OR_BEFORE] if cause == C_EXPIRY else event
        _settle(
            out,
            state,
            event,
            cause,
            cents,
            won,
            exit_place,
            exit_price,
            exit_field,
            events[event, E_INSTANT],
            event,
            0,
        )


@compiled
def _entry_obstacle(
    events: NDArray[np.int64],
    starts: NDArray[np.int64],
    ends: NDArray[np.int64],
    day_from: int,
    schedules: NDArray[np.int64],
    candidate: NDArray[np.int64],
    state: NDArray[np.int64],
    instant: int,
    purchase: int,
) -> int:
    """Lo que haría que Deriv no aceptara la señal (`_entry_obstacle`), o −1."""
    if state[_S_OFFER] == 0 or state[_S_OFFERED] == 0:
        return C_NOT_OFFERED
    quote = state[_S_QUOTE]
    if quote < 0:
        state[_S_FAIL] = _NEED_FAIL
        return -1
    if candidate[P_MULTIPLIER_KIND] == 1:
        if candidate[P_HAS_STOP_LOSS] == 1:
            whole = events[quote, E_MINIMUM_WHOLE]
            if candidate[P_STOP_LOSS_WHOLE] < whole or (
                candidate[P_STOP_LOSS_WHOLE] == whole
                and candidate[P_STOP_LOSS_FRACTION] < events[quote, E_MINIMUM_FRACTION]
            ):
                return C_STOP_LOSS_MINIMUM
        if candidate[P_TAKE_PROFIT_BELOW] == 1:
            return C_TAKE_PROFIT_MINIMUM
    if state[_S_LAST_ENTRY] >= 0 and instant - state[_S_LAST_ENTRY] < candidate[P_MIN_GAP_MS]:
        return C_MIN_SECONDS
    if (
        state[_S_ENTRIES_DAY] == instant // _DAY_MS
        and state[_S_ENTRIES] >= candidate[P_MAX_ENTRIES]
    ):
        return C_MAX_ENTRIES
    if _status_at(schedules, day_from, events, starts, ends, purchase) == _CLOSED:
        return C_MARKET_CLOSED
    if candidate[P_MULTIPLIER_KIND] == 0 and candidate[P_UNIT] != 0:
        expiry = purchase + candidate[P_DURATION] * candidate[P_UNIT_MS]
        if expiry // _DAY_MS > _MAX_DAY:
            state[_S_FAIL] = _NEED_FAIL
            return -1
        to_ms = state[_S_WINDOW_TO]
        if to_ms >= 0:
            closing = expiry >= to_ms if candidate[P_CANDLES] == 1 else expiry > to_ms
            if closing:
                return C_WINDOW_CLOSING
        if _status_at(schedules, day_from, events, starts, ends, expiry) == _CLOSED:
            return C_MARKET_CLOSED
    return -1


@compiled
def _decide(
    events: NDArray[np.int64],
    starts: NDArray[np.int64],
    ends: NDArray[np.int64],
    day_from: int,
    schedules: NDArray[np.int64],
    entry: NDArray[np.bool_],
    exit_rule: NDArray[np.bool_],
    candidate: NDArray[np.int64],
    numbers: NDArray[np.float64],
    prices: NDArray[np.float64],
    state: NDArray[np.int64],
    floats: NDArray[np.float64],
    out: NDArray[np.int64],
    event: int,
    place: int,
    blocked: int,
    incomplete: bool,
) -> None:
    """La salida por reglas de la posición abierta o la entrada (`_decide` de la referencia)."""
    if state[_S_WINDOW] != _W_OPEN:
        return
    instant = events[event, E_INSTANT]
    point = state[_S_POINT]
    block = -1
    if state[_S_ENGINE_UNTIL] >= 0 and instant < state[_S_ENGINE_UNTIL]:
        block = C_ENGINE
    elif state[_S_STOP] >= 0:
        block = state[_S_STOP]
    elif blocked == 1:
        block = C_MARKET_CLOSED
    elif blocked == 2:
        block = C_SCHEDULE_UNKNOWN
    elif incomplete:
        block = C_CANDLE_INCOMPLETE
    if state[_S_OPEN] == 1:
        kind = state[_S_KIND]
        sellable = kind == _CANDLE_MULTIPLIER or (
            kind == _TICK_MULTIPLIER and state[_S_SALE_AT] < 0
        )
        if candidate[P_HAS_EXIT] == 1 and sellable and exit_rule[point]:
            if block >= 0:
                row = _emit(out, state, event, D_OMIT, block, instant, place)
                if row >= 0:
                    out[row, O_OMITTED] = 1
            elif kind == _TICK_MULTIPLIER:
                state[_S_SALE_AT] = events[place, E_SRC] + candidate[P_LATENCY_MS]
                row = _emit(out, state, event, D_EXIT, C_EXIT_RULE, instant, place)
                if row >= 0:
                    out[row, O_POSITION] = state[_S_NUMBER]
            else:
                row = _emit(out, state, event, D_EXIT, C_EXIT_RULE, instant, place)
                if row >= 0:
                    out[row, O_POSITION] = state[_S_NUMBER]
                last = state[_S_LAST_CANDLE]
                if last < 0:
                    state[_S_FAIL] = _NEED_FAIL
                    return
                decided, cents = _multiplier_cents(
                    state,
                    candidate,
                    numbers,
                    floats[_SF_APPLIED],
                    floats[_SF_ENTRY],
                    prices[last, F_CLOSE],
                    last,
                    _FIELD_CLOSE,
                    state[_S_ENTRY],
                    _FIELD_OPEN,
                    state[_S_POS_QUOTE],
                )
                if not decided:
                    return
                _settle(
                    out,
                    state,
                    event,
                    C_EXIT_RULE,
                    cents,
                    -1,
                    state[_S_PLACE],
                    last,
                    _FIELD_CLOSE,
                    instant,
                    place,
                    0,
                )
        return
    if not entry[point]:
        return
    if block >= 0:
        row = _emit(out, state, event, D_OMIT, block, instant, place)
        if row >= 0:
            out[row, O_OMITTED] = 0
        return
    if state[_S_PENDING] == 1:
        row = _emit(out, state, event, D_OMIT, C_SIGNAL_PENDING, instant, place)
        if row >= 0:
            out[row, O_OMITTED] = 0
        return
    candles = candidate[P_CANDLES] == 1
    purchase = instant if candles else events[place, E_SRC] + candidate[P_LATENCY_MS]
    if purchase // _DAY_MS > _MAX_DAY:
        state[_S_FAIL] = _NEED_FAIL
        return
    obstacle = _entry_obstacle(
        events, starts, ends, day_from, schedules, candidate, state, instant, purchase
    )
    if state[_S_FAIL] != 0:
        return
    if obstacle >= 0:
        row = _emit(out, state, event, D_OMIT, obstacle, instant, place)
        if row >= 0:
            out[row, O_OMITTED] = 0
        return
    expires = -1 if candles else purchase + candidate[P_SIGNAL_EXPIRY_MS]
    state[_S_PENDING] = 1
    state[_S_P_DECISION] = instant
    state[_S_P_PURCHASE] = purchase
    state[_S_P_EXPIRES] = expires
    state[_S_P_QUOTE] = -1
    state[_S_P_BASIS] = state[_S_OFFER_BASIS]
    if candles and state[_S_OFFER] == 1 and state[_S_QUOTE] >= 0:
        state[_S_P_QUOTE] = state[_S_QUOTE]
    row = _emit(out, state, event, D_ENTER, C_ENTRY_RULE, instant, place)
    if row >= 0:
        out[row, O_PURCHASE] = purchase
        out[row, O_EXPIRES] = expires


@compiled
def _open_tick_position(
    events: NDArray[np.int64],
    prices: NDArray[np.float64],
    candidate: NDArray[np.int64],
    numbers: NDArray[np.float64],
    state: NDArray[np.int64],
    floats: NDArray[np.float64],
    out: NDArray[np.int64],
    event: int,
) -> None:
    """Abre la señal pendiente con su tick de entrada (`_open_position` de la referencia)."""
    quote = state[_S_QUOTE]
    if quote < 0 or state[_S_OFFER] == 0 or events[quote, E_APPLIED_OK] == 0:
        state[_S_FAIL] = _NEED_FAIL
        return
    if events[event, E_PRICE_OK] == 0:
        state[_S_FAIL] = _NEED_FAIL
        return
    source = events[event, E_SRC]
    price = prices[event, F_PRICE]
    applied = prices[quote, F_APPLIED]
    instant = events[event, E_INSTANT]
    basis = state[_S_OFFER_BASIS]
    if candidate[P_MULTIPLIER_KIND] == 1:
        code, cents = _tick_multiplier(
            state, candidate, numbers, applied, price, price, kernels.OPEN, event, event, quote
        )
        if code == kernels.UNDECIDED:
            return
        _start_position(
            state, floats, _TICK_MULTIPLIER, event, source, price, applied, quote, basis, 0, -1
        )
        if code == kernels.OPEN:
            state[_S_MARK] = cents
        else:
            _settle(
                out,
                state,
                event,
                _multiplier_close(code),
                cents,
                -1,
                event,
                event,
                _FIELD_PRICE,
                instant,
                event,
                0,
            )
    else:
        expiry = -1
        if candidate[P_UNIT] != 0:
            expiry = state[_S_P_PURCHASE] + candidate[P_DURATION] * candidate[P_UNIT_MS]
            if source > expiry:
                state[_S_FAIL] = _NEED_FAIL
                return
        _start_position(
            state, floats, _TICK_CALL_PUT, event, source, price, applied, quote, basis, 0, expiry
        )
    _mark_drawdown(state, candidate)


@compiled
def _open_candle_position(
    events: NDArray[np.int64],
    prices: NDArray[np.float64],
    starts: NDArray[np.int64],
    ends: NDArray[np.int64],
    day_from: int,
    schedules: NDArray[np.int64],
    candidate: NDArray[np.int64],
    numbers: NDArray[np.float64],
    state: NDArray[np.int64],
    floats: NDArray[np.float64],
    out: NDArray[np.int64],
    event: int,
) -> None:
    """Abre la señal pendiente con la apertura de la vela (`_open_candle` de la referencia)."""
    quote = state[_S_P_QUOTE]
    start = events[event, E_SRC]
    purchase = state[_S_P_PURCHASE]
    if quote < 0 or start < purchase or events[quote, E_APPLIED_OK] == 0:
        state[_S_FAIL] = _NEED_FAIL
        return
    applied = prices[quote, F_APPLIED]
    open_ = prices[event, F_OPEN]
    estimated = 1 if start > purchase else 0
    basis = state[_S_P_BASIS]
    if candidate[P_MULTIPLIER_KIND] == 1:
        decided, cents = _multiplier_cents(
            state,
            candidate,
            numbers,
            applied,
            open_,
            open_,
            event,
            _FIELD_OPEN,
            event,
            _FIELD_OPEN,
            quote,
        )
        if not decided:
            return
        _start_position(
            state,
            floats,
            _CANDLE_MULTIPLIER,
            event,
            start,
            open_,
            applied,
            quote,
            basis,
            estimated,
            -1,
        )
        state[_S_MARK] = cents
    else:
        if candidate[P_UNIT] != 2:
            state[_S_FAIL] = _NEED_FAIL
            return
        expiry = purchase + candidate[P_DURATION] * _MINUTE_MS
        if start >= expiry:
            state[_S_FAIL] = _NEED_FAIL
            return
        _start_position(
            state,
            floats,
            _CANDLE_CALL_PUT,
            event,
            start,
            open_,
            applied,
            quote,
            basis,
            estimated,
            expiry,
        )
    _step_candle_position(
        events,
        prices,
        starts,
        ends,
        day_from,
        schedules,
        candidate,
        numbers,
        state,
        floats,
        out,
        event,
    )
    if state[_S_FAIL] != 0:
        return
    _mark_drawdown(state, candidate)


@compiled
def _close_window(
    events: NDArray[np.int64],
    prices: NDArray[np.float64],
    starts: NDArray[np.int64],
    ends: NDArray[np.int64],
    day_from: int,
    schedules: NDArray[np.int64],
    candidate: NDArray[np.int64],
    numbers: NDArray[np.float64],
    state: NDArray[np.int64],
    floats: NDArray[np.float64],
    out: NDArray[np.int64],
    event: int,
) -> None:
    """Cierra la ventana y liquida la posición abierta (`_on_window_close` de la referencia)."""
    instant = events[event, E_INSTANT]
    _omit_pending(out, state, event, C_WINDOW_CLOSING, instant, -1)
    if state[_S_OPEN] == 1:
        kind = state[_S_KIND]
        expiry = state[_S_EXPIRY]
        won = -1
        cents = 0
        cause = C_WINDOW_CLOSE
        if kind in (_TICK_MULTIPLIER, _CANDLE_MULTIPLIER):
            if kind == _TICK_MULTIPLIER:
                exit_price = state[_S_PLACE]
                field = _FIELD_PRICE
                price = prices[exit_price, F_PRICE]
            else:
                exit_price = state[_S_LAST_CANDLE]
                field = _FIELD_CLOSE
                if exit_price < 0:
                    state[_S_FAIL] = _NEED_FAIL
                    return
                price = prices[exit_price, F_CLOSE]
            decided, cents = _multiplier_cents(
                state,
                candidate,
                numbers,
                floats[_SF_APPLIED],
                floats[_SF_ENTRY],
                price,
                exit_price,
                field,
                state[_S_ENTRY],
                _entry_field(state),
                state[_S_POS_QUOTE],
            )
            if not decided:
                return
        else:
            if kind == _TICK_CALL_PUT:
                exit_price = state[_S_PLACE] if expiry < 0 else state[_S_AT_OR_BEFORE]
                field = _FIELD_PRICE
                price = prices[exit_price, F_PRICE]
            else:
                exit_price = state[_S_LAST_CANDLE]
                field = _FIELD_CLOSE
                if exit_price < 0:
                    state[_S_FAIL] = _NEED_FAIL
                    return
                price = prices[exit_price, F_CLOSE]
            if expiry >= 0 and expiry <= instant:
                cause = C_EXPIRY
            won, cents = _call_put(state, floats, candidate, numbers, price, exit_price, field)
            if won < 0:
                return
        last = state[_S_LAST_TIME]
        if (
            (kind in (_CANDLE_MULTIPLIER, _CANDLE_CALL_PUT))
            and state[_S_LAST] >= 0
            and state[_S_ESTIMATED] == 0
        ):
            until = expiry if kind == _CANDLE_CALL_PUT else (instant - 1) // _MINUTE_MS * _MINUTE_MS
            if last < until and _overlaps_hours(
                schedules, day_from, events, starts, ends, last - 1, until
            ):
                state[_S_ESTIMATED] = 1
        at_or_before = kind == _CANDLE_CALL_PUT or (kind == _TICK_CALL_PUT and expiry >= 0)
        exit_place = state[_S_AT_OR_BEFORE] if at_or_before else state[_S_PLACE]
        _settle(out, state, event, cause, cents, won, exit_place, exit_price, field, instant, -1, 1)
        _mark_drawdown(state, candidate)
    state[_S_WINDOW] = _W_CLOSED


@compiled_inline
def _stopped(state: NDArray[np.int64]) -> int:
    return _EXACT if state[_S_FAIL] == _NEED_EXACT else _FALLBACK


@compiled
def _run(
    events: NDArray[np.int64],
    prices: NDArray[np.float64],
    starts: NDArray[np.int64],
    ends: NDArray[np.int64],
    day_from: int,
    data: NDArray[np.int64],
    block: NDArray[np.int64],
    entry: NDArray[np.bool_],
    exit_rule: NDArray[np.bool_],
    candidate: NDArray[np.int64],
    numbers: NDArray[np.float64],
    state: NDArray[np.int64],
    floats: NDArray[np.float64],
    schedules: NDArray[np.int64],
    snapshot: NDArray[np.int64],
    snapshot_floats: NDArray[np.float64],
    out: NDArray[np.int64],
    first: int,
) -> tuple[int, int]:
    """Recorre con una candidata los eventos de la ventana desde `first`, con su estado.

    Para en un evento si decide la referencia (`_FALLBACK`), si falta una respuesta en punto fijo
    (`_EXACT`) o si faltan filas (`_GROW`), y da ese evento. Con `_EXACT`, `snapshot` y
    `snapshot_floats` son el estado al empezar ese evento, desde el que se repite con la respuesta.
    """
    interval = candidate[P_INTERVAL_MS]
    for event in range(first, events.shape[0]):
        if state[_S_WINDOW] == _W_CLOSED:
            break
        if out.shape[0] - state[_S_ROWS] < _ROW_MARGIN:
            return _GROW, event
        kind = events[event, E_KIND]
        instant = events[event, E_INSTANT]
        if (kind in (K_TICK, K_DERIV, K_WINDOW_CLOSE)) and (
            state[_S_OPEN] == 1 or state[_S_PENDING] == 1
        ):
            snapshot[:_S_ANSWERS] = state[:_S_ANSWERS]
            snapshot_floats[:] = floats
        state[_S_CALLS] = 0
        state[_S_ANSWERING] = 1 if state[_S_ANSWER_EVENT] == event else 0
        _prune(state, schedules, day_from, instant)
        if kind in (K_TICK, K_DERIV):
            state[_S_PROFILE] = event
            if events[event, E_PROFILE_OK] == 0:
                state[_S_MANUAL] |= 1 << _PROFILE_MISMATCH
            if kind == K_TICK:
                place = event
                if state[_S_OPEN] == 1:
                    _step_tick_position(
                        events,
                        prices,
                        starts,
                        ends,
                        day_from,
                        schedules,
                        candidate,
                        numbers,
                        state,
                        floats,
                        out,
                        event,
                    )
                if state[_S_FAIL] != 0:
                    return _stopped(state), event
                state[_S_LAST] = event
                state[_S_LAST_TIME] = events[event, E_SRC]
                _mark_drawdown(state, candidate)
            elif events[event, E_HAS_MINUTE] == 1:
                place = event
                _step_candle_position(
                    events,
                    prices,
                    starts,
                    ends,
                    day_from,
                    schedules,
                    candidate,
                    numbers,
                    state,
                    floats,
                    out,
                    event,
                )
                if state[_S_FAIL] != 0:
                    return _stopped(state), event
                state[_S_LAST] = event
                state[_S_LAST_TIME] = events[event, E_MINUTE_END]
                _mark_drawdown(state, candidate)
            else:
                place = state[_S_LAST]
            # Casi siempre la causa de detención no cambia, y entonces `_apply_policy` no hace
            # nada: así no se ejecuta en cada dato (ver `_policy_changes`).
            if _policy_changes(state, data[event]):
                _apply_policy(out, state, data, event, instant, place, C_POLICY_MET)
            if state[_S_PENDING] == 1:
                if kind == K_TICK:
                    if events[event, E_ORIGIN] != 1:
                        source = events[event, E_SRC]
                        expires = state[_S_P_EXPIRES]
                        if expires >= 0 and source > expires:
                            _omit_pending(out, state, event, C_SIGNAL_EXPIRED, instant, place)
                        elif source >= state[_S_P_PURCHASE]:
                            _open_tick_position(
                                events, prices, candidate, numbers, state, floats, out, event
                            )
                elif events[event, E_HAS_MINUTE] == 1:
                    limit = state[_S_P_PURCHASE] + candidate[P_DURATION] * _MINUTE_MS
                    if candidate[P_MULTIPLIER_KIND] == 0 and events[event, E_SRC] >= limit:
                        _omit_pending(out, state, event, C_SIGNAL_EXPIRED, instant, place)
                    else:
                        _open_candle_position(
                            events,
                            prices,
                            starts,
                            ends,
                            day_from,
                            schedules,
                            candidate,
                            numbers,
                            state,
                            floats,
                            out,
                            event,
                        )
                if state[_S_FAIL] != 0:
                    return _stopped(state), event
            if _policy_changes(state, data[event]):
                _apply_policy(out, state, data, event, instant, place, C_POLICY_MET)
            if kind == K_TICK:
                has_point = interval == 0 or events[event, E_HAS_CLOSED] == 1
            elif interval == _MINUTE_MS:
                has_point = events[event, E_HAS_MINUTE] == 1
            else:
                has_point = events[event, E_HAS_CLOSED] == 1
            if not has_point:
                continue
            state[_S_POINT] += 1
            if state[_S_POINT] >= entry.size:
                return _FALLBACK, event
            incomplete = events[event, E_HAS_CLOSED] == 1 and events[event, E_INCOMPLETE] == 1
            _decide(
                events,
                starts,
                ends,
                day_from,
                schedules,
                entry,
                exit_rule,
                candidate,
                numbers,
                prices,
                state,
                floats,
                out,
                event,
                place,
                block[event],
                incomplete,
            )
        elif kind == K_HEALTH:
            failure = events[event, E_HEALTH_FAILURE]
            if failure >= 0:
                state[_S_MANUAL] |= 1 << failure
            _apply_policy(out, state, data, event, instant, -1, C_POLICY_MET)
        elif kind == K_SCHEDULE:
            index = events[event, E_SCHEDULE_DAY] - day_from
            schedules[index] = event
            state[_S_PRUNED] = min(state[_S_PRUNED], index)
            _prune(state, schedules, day_from, instant)
            _apply_policy(out, state, data, event, instant, -1, C_POLICY_MET)
        elif kind == K_OFFER:
            state[_S_OFFER] = 1
            state[_S_OFFERED] = events[event, E_OFFERED]
            state[_S_OFFER_BASIS] = events[event, E_BASIS]
            _apply_policy(out, state, data, event, instant, -1, C_POLICY_MET)
        elif kind == K_QUOTE:
            state[_S_QUOTE] = event
            _apply_policy(out, state, data, event, instant, -1, C_POLICY_MET)
        elif kind == K_WINDOW_OPEN:
            _apply_policy(out, state, data, event, instant, -1, C_POLICY_MET)
            state[_S_WINDOW] = _W_OPEN
            state[_S_WINDOW_TO] = events[event, E_WINDOW_TO]
            if state[_S_STOP] >= 0:
                _emit(out, state, event, D_STOP, state[_S_STOP], instant, -1)
        elif kind == K_WINDOW_CLOSE:
            _close_window(
                events,
                prices,
                starts,
                ends,
                day_from,
                schedules,
                candidate,
                numbers,
                state,
                floats,
                out,
                event,
            )
        elif kind == K_RESUME:
            had_drawdown = state[_S_MANUAL] & (1 << _MAX_DRAWDOWN)
            state[_S_MANUAL] = 0
            if had_drawdown:
                equity = state[_S_REALIZED] + _mark(state)
                if abs(equity) > _SAFE:
                    return _FALLBACK, event
                state[_S_PEAK] = equity
            _apply_policy(out, state, data, event, instant, -1, C_OWNER_RESUME)
        elif kind in (K_PAUSE, K_INTEGRITY):
            state[_S_MANUAL] |= 1 << events[event, E_CAUSE]
            _apply_policy(out, state, data, event, instant, -1, C_POLICY_MET)
        elif kind == K_ENGINE:
            until = events[event, E_UNTIL]
            state[_S_ENGINE_UNTIL] = until
            _omit_pending(out, state, event, C_ENGINE, instant, -1)
            if state[_S_OPEN] == 1 and state[_S_KIND] == _TICK_MULTIPLIER:
                not_before = until + candidate[P_LATENCY_MS]
                if state[_S_SALES_NOT_BEFORE] >= 0:
                    not_before = max(state[_S_SALES_NOT_BEFORE], not_before)
                state[_S_SALES_NOT_BEFORE] = not_before
            _apply_policy(out, state, data, event, instant, -1, C_POLICY_MET)
        else:
            _apply_policy(out, state, data, event, instant, -1, C_POLICY_MET)
        if state[_S_FAIL] != 0:
            return _stopped(state), event
    return _DONE, events.shape[0]


# ---------------------------------------------------------------------------------------------
# La serie en arrays


@dataclass(frozen=True, slots=True)
class CompiledSeries:
    """Los eventos de una ventana en arrays, con su política de datos, para las candidatas que
    comparten `market`, `data_policy`, `group_contract(contract)`, la apuesta y los supuestos de
    ejecución. Los arrays son de solo lectura: en memoria o abiertos de sus archivos
    (`SeriesBuilder`), y los de dos dimensiones, en orden de columnas (`_Sink`)."""

    # Los eventos, para dar las decisiones como la referencia (`decode`); `None` en una serie
    # armada sin guardarlos, que solo da las filas de `run_candidate`.
    events: Sequence[ev.EvaluatorEvent] | None
    market: Mapping[str, Any]
    data_policy: Mapping[str, Any]
    contract: Mapping[str, Any]
    stake: str
    execution: ev.EvaluatorExecution
    integers: NDArray[np.int64]
    numbers: NDArray[np.float64]
    starts: NDArray[np.int64]
    ends: NDArray[np.int64]
    day_from: int
    days: int
    # Los puntos de la serie de los indicadores hasta el cierre de la ventana.
    points: int
    data: NDArray[np.int64]
    block: NDArray[np.int64]
    # Los precios de cada dato en punto fijo, partidos en su parte entera y sus 18 decimales
    # (`_X_*`), para las respuestas exactas sin los eventos; una fracción de −1 es un precio que
    # `parse_fixed` no lee o que no cabe.
    exact: NDArray[np.int64]
    # El importe de cada cotización, por el índice de su evento.
    quote_amounts: Mapping[int, str]


_KINDS: Final[Mapping[type, int]] = {
    ev.TickEvent: K_TICK,
    ev.DerivCandleEvent: K_DERIV,
    ev.HealthEvent: K_HEALTH,
    ev.ScheduleEvent: K_SCHEDULE,
    ev.OfferEvent: K_OFFER,
    ev.QuoteEvent: K_QUOTE,
    ev.TimeEvent: K_TIME,
    ev.WindowOpenEvent: K_WINDOW_OPEN,
    ev.WindowCloseEvent: K_WINDOW_CLOSE,
    ev.ResumeEvent: K_RESUME,
    ev.PauseEvent: K_PAUSE,
    ev.IntegrityEvent: K_INTEGRITY,
    ev.EngineUnavailableEvent: K_ENGINE,
}
_KIND_NAMES: Final = (
    "tick",
    "deriv_candle",
    "health",
    "schedule",
    "offer",
    "quote",
    "time",
    "window_open",
    "window_close",
    "resume",
    "pause",
    "integrity",
    "engine_unavailable",
)
_PAUSES: Final = frozenset({"owner_pause", "drift"})
_INTEGRITY: Final = frozenset({"integrity_incident", "log_not_derivable"})
_FAILURES: Final = frozenset({"log_not_derivable", "schema_incompatible"})
# La parte entera de un importe partido cabe holgada en int64.
_WHOLE_LIMIT: Final = 2**62
# Las filas de cada bloque del codificador: lo que guarda en memoria mientras arma una serie.
_BLOCK_ROWS: Final = 65_536
# Las columnas de los precios exactos (`CompiledSeries.exact`): la parte entera y los decimales de
# cada uno, el de un tick o los de una vela de Deriv.
_X_PRICE: Final = 0
_X_OPEN: Final = 0
_X_HIGH: Final = 2
_X_LOW: Final = 4
_X_CLOSE: Final = 6
_X_TICK_COLUMNS: Final = 2
_X_CANDLE_COLUMNS: Final = 8
# Los archivos de una serie en su directorio (`SeriesBuilder`).
_ARRAY_FILES: Final = ("integers.bin", "numbers.bin", "exact.bin", "data.bin", "block.bin")
_LAYOUT_FILE: Final = "serie.json"
# La página de los archivos de una serie: una de 4 KiB en la que todos sus bytes son 0 no se
# escribe, y queda como un hueco del archivo (`_write_sparse`).
_PAGE_BYTES: Final = 4096
_PAGE_VALUES: Final = _PAGE_BYTES // 8
# Los valores que se copian de una vez al unir las columnas de un array: 512 KiB.
_COPY_VALUES: Final = 128 * _PAGE_VALUES


def _time_ok(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= _SAFE


def _day_of_date(text: str) -> int | None:
    """El día UTC de `AAAA-MM-DD` desde 1970 (`days_from_civil` de Howard Hinnant), si es una
    fecha del calendario que `_date_of` de la referencia escribe igual."""
    match = _DATE.fullmatch(text)
    if match is None:
        return None
    year, month, day = (int(part) for part in match.groups())
    if not 1 <= month <= 12 or not 1 <= day <= 31:
        return None
    shifted_year = year - 1 if month <= 2 else year
    era = shifted_year // 400
    year_of_era = shifted_year - era * 400
    day_of_year = (153 * ((month + 9) % 12) + 2) // 5 + day - 1
    day_of_era = year_of_era * 365 + year_of_era // 4 - year_of_era // 100 + day_of_year
    days = era * 146_097 + day_of_era - 719_468
    return days if ev._date_of(days) == text else None


def _price_ok(value: str) -> bool:
    """Un precio que la posición acepta: un importe de punto fijo mayor que cero."""
    try:
        return parse_fixed(value) > 0
    except ValueError:
        return False


def _candle_ok(candle: ev.EvaluatorCandle | ev.EvaluatorDerivCandle) -> bool:
    try:
        ev._check_candle_prices(candle)
    except ValueError:
        return False
    return True


# ---------------------------------------------------------------------------------------------
# Los tipos exactos de cada evento. Un valor de otro tipo, que el anfitrión no da, deja la serie
# sin compilar: la referencia lo trata a su manera, o da su error, y el bucle no tiene que imitarla.


def _int(value: object) -> bool:
    return type(value) is int


def _str(value: object) -> bool:
    return type(value) is str


def _bool(value: object) -> bool:
    return type(value) is bool


def _ref_typed(ref: object) -> bool:
    return (
        type(ref) is ev.ObservationRef
        and _str(ref.sequence)
        and _int(ref.log_number)
        and _str(ref.observation_id)
    )


def _profile_typed(profile: object) -> bool:
    return (
        type(profile) is ev.DataProfile
        and _str(profile.id)
        and _str(profile.sha256)
        and _bool(profile.equivalent)
    )


def _candle_typed(candle: object) -> bool:
    if candle is None:
        return True
    if type(candle) is ev.EvaluatorCandle:
        extra = _bool(candle.incomplete)
    elif type(candle) is ev.EvaluatorDerivCandle:
        extra = _ref_typed(candle.place) and _bool(candle.after_unrecorded)
    else:
        return False
    return (
        extra
        and _int(candle.start_ms)
        and _int(candle.end_ms)
        and all(_str(value) for value in (candle.open, candle.high, candle.low, candle.close))
    )


def _typed(event: ev.EvaluatorEvent) -> bool:
    """Si cada campo del evento es del tipo exacto que declara su clase."""
    if not _int(event.instant_ms) or not _str(event.kind):
        return False
    match event:
        case ev.TickEvent():
            tick = event.tick
            return (
                type(tick) is ev.EvaluatorTick
                and _str(tick.price)
                and _int(tick.source_time_ms)
                and _str(tick.origin)
                and _ref_typed(tick.place)
                and _bool(tick.after_unrecorded)
                and _profile_typed(event.profile)
                and (event.closed_candle is None or type(event.closed_candle) is ev.EvaluatorCandle)
                and _candle_typed(event.closed_candle)
            )
        case ev.DerivCandleEvent():
            return (
                (event.candle is None or type(event.candle) is ev.EvaluatorDerivCandle)
                and _candle_typed(event.candle)
                and (event.closed_candle is None or type(event.closed_candle) is ev.EvaluatorCandle)
                and _candle_typed(event.closed_candle)
                and _profile_typed(event.profile)
            )
        case ev.HealthEvent():
            health = event.health
            return (
                type(health) is ev.EvaluatorHealth
                and _str(health.service_health)
                and type(health.open_condition_types) is tuple
                and all(_str(value) for value in health.open_condition_types)
                and _bool(health.pending_continuity)
                and (health.failure is None or _str(health.failure))
            )
        case ev.ScheduleEvent():
            return (
                _str(event.date)
                and type(event.intervals) is tuple
                and all(
                    type(item) is tuple and len(item) == 2 and _int(item[0]) and _int(item[1])
                    for item in event.intervals
                )
            )
        case ev.OfferEvent():
            return _bool(event.offered) and _str(event.basis)
        case ev.QuoteEvent():
            quote = event.quote
            ref = quote.ref if type(quote) is ev.EvaluatorQuote else None
            return (
                type(quote) is ev.EvaluatorQuote
                and _str(quote.amount)
                and _str(quote.basis)
                and type(ref) is ev.QuoteRef
                and _str(ref.sequence)
                and _int(ref.log_number)
                and _str(ref.observation_id)
                and _int(ref.received_at_ms)
            )
        case ev.WindowOpenEvent():
            return event.window_to_ms is None or _int(event.window_to_ms)
        case ev.EngineUnavailableEvent():
            return _int(event.until_ms)
        case ev.PauseEvent() | ev.IntegrityEvent():
            return _str(event.cause)
    return True


def _profile_ok(market: Mapping[str, Any], profile: ev.DataProfile) -> int:
    declared = (
        profile.id == market["quality_profile_id"]
        and profile.sha256 == market["quality_profile_sha256"]
    )
    return 1 if declared or profile.equivalent else 0


def _split_fixed(text: str) -> tuple[int, int]:
    """Un precio en punto fijo, partido en su parte entera y sus 18 decimales, o `(0, −1)` si
    `parse_fixed` no lo lee o su parte entera no cabe holgada en int64."""
    try:
        value = parse_fixed(text)
    except ValueError:
        return 0, -1
    return _split_value(value)


def _split_value(value: int | None) -> tuple[int, int]:
    """Lo de `_split_fixed` con lo que da `parse_fixed`, o `None` si no lo lee."""
    if value is None:
        return 0, -1
    whole, fraction = divmod(value, _ONE)
    if abs(whole) >= _WHOLE_LIMIT:
        return 0, -1
    return whole, fraction


class _Encoder:
    """Pasa los eventos a arrays, de uno en uno y por bloques, y los comprueba como el paso de cada
    evento de la referencia, en el mismo orden: uno que rechazaría deja la serie sin compilar. Lo
    que solo rechaza al entrar o con la posición, como una entrada sin cotización o un precio de 0,
    lo ve `run_candidate`."""

    def __init__(
        self,
        definition: Mapping[str, Any],
        execution: ev.EvaluatorExecution,
        sink: _Sink,
    ) -> None:
        self.definition = definition
        self.execution = execution
        self.market: Mapping[str, Any] = definition["market"]
        self.candles = self.market["data"] == "deriv_candles"
        self.interval = ev._TIMEFRAME_MS[self.market["timeframe"]]
        self.width = _X_CANDLE_COLUMNS if self.candles else _X_TICK_COLUMNS
        self.sink = sink
        self.count = 0
        self.starts: list[int] = []
        self.ends: list[int] = []
        self.first_day: int | None = None
        self.last_day: int | None = None
        self.quote_amounts: dict[int, str] = {}
        self.last_data: int | None = None
        self.last_instant = -1
        self.window = _W_BEFORE
        self.points = 0
        # Lo de `_prices` de la última tabla de precios de un tramo de ticks.
        self._table: (
            tuple[hs.PriceTable, tuple[NDArray[np.int64], NDArray[np.int64], NDArray[np.int64]]]
            | None
        ) = None
        self._block()

    def _block(self) -> None:
        self.integers = np.zeros((_BLOCK_ROWS, _E_COLUMNS), dtype=np.int64)
        self.integers[:, E_SRC] = -1
        self.integers[:, E_HEALTH_FAILURE] = -1
        self.numbers = np.zeros((_BLOCK_ROWS, _F_COLUMNS), dtype=np.float64)
        self.exact = np.zeros((_BLOCK_ROWS, self.width), dtype=np.int64)
        self.row = 0

    def flush(self) -> None:
        if self.row:
            rows = self.row
            self.sink.write(self.integers[:rows], self.numbers[:rows], self.exact[:rows])
            self._block()

    def _day(self, day: int) -> None:
        if self.first_day is None or day < self.first_day:
            self.first_day = day
        if self.last_day is None or day > self.last_day:
            self.last_day = day

    def add(self, event: ev.EvaluatorEvent) -> bool:
        """Pasa un evento; `False` si la referencia lo rechazaría en su paso."""
        if self.row == _BLOCK_ROWS:
            self.flush()
        index = self.row
        instant = event.instant_ms
        if (
            not _time_ok(instant)
            or instant < self.last_instant
            or instant // _DAY_MS > _MAX_INSTANT_DAY
        ):
            return False
        self.last_instant = instant
        kind = _KINDS.get(type(event))
        # La referencia filtra por `kind` y decide por la clase: tienen que coincidir.
        if kind is None or event.kind != _KIND_NAMES[kind] or not _typed(event):
            return False
        row = self.integers[index]
        row[E_KIND] = kind
        row[E_INSTANT] = instant
        self._day(instant // _DAY_MS)
        self.row += 1
        self.count += 1
        if self.window == _W_CLOSED:
            return True
        if self.candles and event.kind not in ev._CANDLE_EVENTS:
            return False
        if not self.candles and kind == K_DERIV:
            return False
        return self._event(index, event)

    def add_ticks(self, events: hs.TickEvents) -> bool:
        """Pasa de una vez los `TickEvent` de un tramo de ticks (`StrategyHost.step_block`), con
        las mismas filas y el mismo estado que `add` con cada uno, y da `True`; si `add`
        rechazaría alguno, o no se sabe sin pasarlos de uno en uno, no pasa ninguno y da `False`.
        Lo comprueba como `add` y `_tick`, de una vez."""
        count = len(events)
        if count == 0:
            return True
        if self.window == _W_CLOSED or self.candles:
            return False
        columns = events.columns
        instants, sources = events.instants, columns.sources
        if (
            int(instants[0]) < max(self.last_instant, 0)
            or int(instants[-1]) > _SAFE
            or int(instants[-1]) // _DAY_MS > _MAX_INSTANT_DAY
            or (count > 1 and bool((instants[1:] < instants[:-1]).any()))
            or int(sources.min()) < 0
            or int(sources.max()) > _SAFE
            or int(sources.max()) // _DAY_MS > _MAX_DAY
            or (self.last_data is not None and int(sources[0]) < self.last_data)
            or (count > 1 and bool((sources[1:] < sources[:-1]).any()))
            or not bool(columns.table.valid[columns.codes].all())
            or not columns.typed()
            or not _profile_typed(events.profile)
        ):
            return False
        closed_at = events.closed_at
        if self.interval == 0:
            if closed_at.size:
                return False
        elif closed_at.size and bool(
            # Como `_tick` con cada vela que cierra: de su intervalo, y antes del dato del tick.
            (
                (events.closed_end - events.closed_start != self.interval)
                | (events.closed_start % self.interval != 0)
                | (sources[closed_at] < events.closed_end)
            ).any()
        ):
            return False
        whole, fraction, price_ok = self._prices(columns.table)
        codes = columns.codes
        if columns.history:
            origins: NDArray[np.int64] | int = _ORIGINS["history_download"]
        else:
            assert columns.origins is not None
            origins = np.where(
                columns.origins == 1, _ORIGINS["history_recovery"], _ORIGINS["stream"]
            )
        closed = np.zeros(count, dtype=np.int64)
        incomplete = np.zeros(count, dtype=np.int64)
        closed[closed_at] = 1
        incomplete[closed_at] = events.closed_incomplete
        profile_ok = _profile_ok(self.market, events.profile)
        prices = columns.table.values[codes]
        done = 0
        while done < count:
            if self.row == _BLOCK_ROWS:
                self.flush()
            rows = min(_BLOCK_ROWS - self.row, count - done)
            part = slice(done, done + rows)
            here = slice(self.row, self.row + rows)
            integers = self.integers
            integers[here, E_KIND] = K_TICK
            integers[here, E_INSTANT] = instants[part]
            integers[here, E_SRC] = sources[part]
            integers[here, E_ORIGIN] = origins if isinstance(origins, int) else origins[part]
            integers[here, E_PROFILE_OK] = profile_ok
            integers[here, E_PRICE_OK] = price_ok[codes[part]]
            if self.interval > 0:
                integers[here, E_HAS_CLOSED] = closed[part]
                integers[here, E_INCOMPLETE] = incomplete[part]
            self.numbers[here, F_PRICE] = prices[part]
            self.exact[here, _X_PRICE] = whole[codes[part]]
            self.exact[here, _X_PRICE + 1] = fraction[codes[part]]
            self.row += rows
            done += rows
        self.count += count
        self._day(int(instants[0]) // _DAY_MS)
        self._day(int(instants[-1]) // _DAY_MS)
        self.last_instant = int(instants[-1])
        self.last_data = int(sources[-1])
        self.points += count if self.interval == 0 else int(closed_at.size)
        return True

    def _prices(
        self, table: hs.PriceTable
    ) -> tuple[NDArray[np.int64], NDArray[np.int64], NDArray[np.int64]]:
        """De cada precio de `table`, su parte entera y sus decimales (`_split_fixed`) y si la
        posición lo acepta (`_price_ok`: `parse_fixed` lo lee y es mayor que cero), guardados
        para la tabla siguiente, que suele ser la misma."""
        if self._table is not None and self._table[0] is table:
            return self._table[1]
        parts = [_split_value(value) for value in table.fixed]
        found = (
            np.array([whole for whole, _fraction in parts], dtype=np.int64),
            np.array([fraction for _whole, fraction in parts], dtype=np.int64),
            np.array(
                [1 if value is not None and value > 0 else 0 for value in table.fixed],
                dtype=np.int64,
            ),
        )
        self._table = (table, found)
        return found

    def _event(self, index: int, event: ev.EvaluatorEvent) -> bool:
        row = self.integers[index]
        match event:
            case ev.TickEvent():
                return self._tick(index, event)
            case ev.DerivCandleEvent():
                return self._deriv_candle(index, event)
            case ev.HealthEvent():
                health = event.health
                if health.service_health not in ev._SERVICE_HEALTH:
                    return False
                row[E_HEALTH_CAUSE] = _HEALTH_CAUSES[ev._health_cause(health)]
                if health.service_health == "failed" and health.failure is not None:
                    if health.failure not in _FAILURES:
                        return False
                    row[E_HEALTH_FAILURE] = _CAUSE[health.failure]
            case ev.ScheduleEvent():
                return self._schedule(row, event)
            case ev.OfferEvent():
                if not isinstance(event.offered, bool) or event.basis not in _BASES:
                    return False
                row[E_OFFERED] = 1 if event.offered else 0
                row[E_BASIS] = _BASES.index(event.basis)
            case ev.QuoteEvent():
                return self._quote(index, event)
            case ev.WindowOpenEvent():
                if self.window != _W_BEFORE:
                    return False
                to_ms = event.window_to_ms
                if to_ms is None:
                    if self.candles:
                        return False
                    row[E_WINDOW_TO] = -1
                elif not _time_ok(to_ms) or not to_ms > event.instant_ms:
                    return False
                else:
                    row[E_WINDOW_TO] = to_ms
                self.window = _W_OPEN
            case ev.WindowCloseEvent():
                if self.window != _W_OPEN:
                    return False
                self.window = _W_CLOSED
            case ev.PauseEvent() | ev.IntegrityEvent():
                allowed = _PAUSES if isinstance(event, ev.PauseEvent) else _INTEGRITY
                if event.cause not in allowed:
                    return False
                row[E_CAUSE] = _CAUSE[event.cause]
            case ev.EngineUnavailableEvent():
                if not _time_ok(event.until_ms) or event.until_ms < event.instant_ms:
                    return False
                row[E_UNTIL] = event.until_ms
        return True

    def _tick(self, index: int, event: ev.TickEvent) -> bool:
        row = self.integers[index]
        tick = event.tick
        source = tick.source_time_ms
        # Después del día 10^8, la referencia falla al buscar el horario de un intervalo sin datos.
        if not _time_ok(source) or source // _DAY_MS > _MAX_DAY:
            return False
        try:
            price = decimal_to_binary64(tick.price)
        except ValueError:
            return False
        if self.last_data is not None and source < self.last_data:
            return False
        if tick.origin not in _ORIGINS:
            return False
        # La referencia arma el lugar de cada tick que usa: uno fuera de su tipo la hace fallar.
        ev._place_of(tick.place, source)
        candle = event.closed_candle
        if self.interval == 0:
            if candle is not None:
                return False
            self.points += 1
        elif candle is not None:
            if (
                candle.end_ms - candle.start_ms != self.interval
                or candle.start_ms % self.interval != 0
                or source < candle.end_ms
            ):
                return False
            row[E_HAS_CLOSED] = 1
            row[E_INCOMPLETE] = 1 if candle.incomplete else 0
            self.points += 1
        row[E_SRC] = source
        row[E_ORIGIN] = _ORIGINS[tick.origin]
        row[E_AFTER] = 1 if tick.after_unrecorded else 0
        row[E_PROFILE_OK] = _profile_ok(self.market, event.profile)
        row[E_PRICE_OK] = 1 if _price_ok(tick.price) else 0
        self.numbers[index, F_PRICE] = price
        self.exact[index, _X_PRICE : _X_PRICE + 2] = _split_fixed(tick.price)
        self.last_data = source
        return True

    def _deriv_candle(self, index: int, event: ev.DerivCandleEvent) -> bool:
        row = self.integers[index]
        candle, closed, instant = event.candle, event.closed_candle, event.instant_ms
        if candle is None and closed is None:
            return False
        if self.interval == _MINUTE_MS and (candle is None or closed is not None):
            return False
        if candle is not None:
            if not _time_ok(candle.start_ms):
                return False
            if (
                candle.end_ms != instant
                or candle.end_ms - candle.start_ms != _MINUTE_MS
                or candle.start_ms % _MINUTE_MS != 0
                or not _candle_ok(candle)
            ):
                return False
            if self.last_data is not None and candle.start_ms < self.last_data:
                return False
        if closed is not None and (
            closed.end_ms != instant
            or closed.end_ms - closed.start_ms != self.interval
            or closed.start_ms % self.interval != 0
            or not _candle_ok(closed)
        ):
            return False
        if candle is not None:
            ev._place_of(candle.place, candle.start_ms)
            row[E_HAS_MINUTE] = 1
            row[E_SRC] = candle.start_ms
            row[E_MINUTE_END] = candle.end_ms
            row[E_AFTER] = 1 if candle.after_unrecorded else 0
            numbers = self.numbers[index]
            numbers[F_OPEN] = float(candle.open)
            numbers[F_HIGH] = float(candle.high)
            numbers[F_LOW] = float(candle.low)
            numbers[F_CLOSE] = float(candle.close)
            exact = self.exact[index]
            for column, value in (
                (_X_OPEN, candle.open),
                (_X_HIGH, candle.high),
                (_X_LOW, candle.low),
                (_X_CLOSE, candle.close),
            ):
                exact[column : column + 2] = _split_fixed(value)
            self.last_data = candle.end_ms
        elif closed is None or self.last_data is None or self.last_data <= closed.start_ms:
            return False
        if closed is not None:
            row[E_HAS_CLOSED] = 1
            row[E_INCOMPLETE] = 1 if closed.incomplete else 0
        if (candle if self.interval == _MINUTE_MS else closed) is not None:
            self.points += 1
        row[E_PROFILE_OK] = _profile_ok(self.market, event.profile)
        return True

    def _schedule(self, row: NDArray[np.int64], event: ev.ScheduleEvent) -> bool:
        first = len(self.starts)
        for start, end in event.intervals:
            if not _time_ok(start) or not _time_ok(end) or not start < end:
                return False
            self.starts.append(start)
            self.ends.append(end)
        date: object = event.date
        if not isinstance(date, str):
            return False
        day = _day_of_date(date)
        if day is None:
            return False
        row[E_SCHEDULE_DAY] = day
        row[E_SCHEDULE_FROM] = first
        row[E_SCHEDULE_COUNT] = len(self.starts) - first
        self._day(day)
        return True

    def _quote(self, index: int, event: ev.QuoteEvent) -> bool:
        row = self.integers[index]
        # La referencia guarda la base y el lugar de la cotización con la posición.
        amount, _, _ = event.quote.amount, event.quote.basis, event.quote.ref
        try:
            commission = parse_fixed(amount)
        except ValueError:
            return False
        whole, fraction = divmod(commission + _STOP_LOSS_MARGIN, _ONE)
        if abs(whole) >= _WHOLE_LIMIT:
            return False
        row[E_MINIMUM_WHOLE] = whole
        row[E_MINIMUM_FRACTION] = fraction
        try:
            applied = ev._applied_cost(self.definition, amount, self.execution.cost_scale)
            ok = parse_fixed(applied) >= 0
        except ValueError:
            ok = False
        if ok:
            row[E_APPLIED_OK] = 1
            self.numbers[index, F_APPLIED] = float(applied)
        # El índice de la cotización en la serie: es el evento que se acaba de contar.
        self.quote_amounts[self.count - 1] = amount
        return True


def _write_sparse(fd: int, offset: int, values: NDArray[Any]) -> None:
    """Escribe `values`, de 8 bytes por valor, en el archivo `fd` desde el byte `offset`, múltiplo
    de 8, salvo las páginas de 4 KiB del archivo (`_PAGE_BYTES`) en las que todos sus bytes son 0:
    esas quedan como huecos, que no ocupan el disco y se leen como ceros. Una página que `values`
    llena solo en parte se escribe si su parte tiene algo distinto de 0; el resto de la página, si
    nadie lo escribe, se lee también como ceros. En un archivo que ya tiene su tamaño
    (`os.ftruncate`), el sistema de archivos no reserva bloques para los huecos."""
    raw = np.ascontiguousarray(values).reshape(-1).view(np.uint64)
    start = offset // 8
    head = min(raw.size, -start % _PAGE_VALUES)
    runs: list[tuple[int, int]] = []
    if head and raw[:head].any():
        runs.append((0, head))
    pages = (raw.size - head) // _PAGE_VALUES
    if pages:
        used = raw[head : head + pages * _PAGE_VALUES].reshape(pages, _PAGE_VALUES).any(axis=1)
        edges = np.flatnonzero(np.diff(np.concatenate(([False], used, [False])).astype(np.int8)))
        for first, last in zip(edges[0::2].tolist(), edges[1::2].tolist(), strict=True):
            runs.append((head + first * _PAGE_VALUES, head + last * _PAGE_VALUES))
    tail = head + pages * _PAGE_VALUES
    if tail < raw.size and raw[tail:].any():
        runs.append((tail, raw.size))
    for first, last in runs:
        data = raw[first:last].tobytes()
        position = offset + first * 8
        while data:
            written = os.pwrite(fd, data, position)
            data = data[written:]
            position += written


class _Column:
    """Una columna de un array mientras se arma la serie: sus valores, de 8 bytes cada uno, en un
    archivo aparte, de bloque en bloque y sin sus páginas en 0 (`_write_sparse`)."""

    def __init__(self, path: Path) -> None:
        self.path = path
        # Sin búfer: escribe con `os.pwrite`, y el archivo se cierra también si la serie se
        # abandona sin terminarla.
        self.file = path.open("wb", buffering=0)
        self.count = 0

    def append(self, values: NDArray[Any]) -> None:
        _write_sparse(self.file.fileno(), self.count * 8, values)
        self.count += values.shape[0]

    def close(self) -> None:
        if not self.file.closed:
            self.file.truncate(self.count * 8)
            self.file.close()


def _assemble(path: Path, columns: Sequence[_Column], dtype: type, count: int) -> None:
    """El archivo de un array de `count` filas y una columna por cada una de `columns`, en orden de
    columnas (el de Fortran, como lo abre `_open_array`): cada columna seguida, sin las páginas que
    solo tienen ceros, que quedan como huecos. Lee cada columna por partes y la borra."""
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
    try:
        os.ftruncate(fd, count * len(columns) * 8)
        for index, column in enumerate(columns):
            column.close()
            with column.path.open("rb") as file:
                done = 0
                while done < count:
                    part: NDArray[Any] = np.fromfile(
                        file, dtype=dtype, count=min(_COPY_VALUES, count - done)
                    )
                    if part.size == 0:
                        raise OSError(f"Le faltan valores a la columna {column.path.name}.")
                    _write_sparse(fd, (index * count + done) * 8, part)
                    done += part.size
            column.path.unlink()
    finally:
        os.close(fd)


class _Sink:
    """Dónde quedan los arrays de una serie: en memoria o, con `directory`, en sus archivos, que
    después se abren de solo lectura sin copiarlos (`numpy.memmap`).

    Los arrays de dos dimensiones van en orden de columnas (el de Fortran), también en memoria,
    para que el bucle compilado los lea siempre con la misma forma. En sus archivos, cada columna
    va seguida, y las páginas de 4 KiB que solo tienen ceros, como las de las columnas que un tick
    no usa, quedan como huecos del archivo: no ocupan el disco y se leen como ceros. Mientras se
    arma la serie, cada columna va en su archivo aparte (`_Column`), y `arrays` las une. Los
    valores son los mismos que en orden de filas; solo cambia dónde está cada uno. Un array de 0 o
    1 filas es a la vez de los dos órdenes, y Numba lo compila como de orden de filas, aparte: no
    pasa en la búsqueda, cuyos grupos tienen millones de eventos."""

    def __init__(self, directory: Path | None) -> None:
        self.directory = directory
        self.blocks: list[tuple[NDArray[np.int64], NDArray[np.float64], NDArray[np.int64]]] = []
        self.columns: list[list[_Column]] | None = None

    def _open_columns(self, widths: Sequence[int]) -> list[list[_Column]]:
        assert self.directory is not None
        directory = self.directory
        return [
            [_Column(directory / f"{name}.{column}.columna") for column in range(width)]
            for name, width in zip(_ARRAY_FILES[:3], widths, strict=True)
        ]

    def write(
        self, integers: NDArray[np.int64], numbers: NDArray[np.float64], exact: NDArray[np.int64]
    ) -> None:
        if self.directory is None:
            self.blocks.append((integers.copy(), numbers.copy(), exact.copy()))
            return
        arrays = (integers, numbers, exact)
        if self.columns is None:
            self.columns = self._open_columns([values.shape[1] for values in arrays])
        for columns, values in zip(self.columns, arrays, strict=True):
            for index, column in enumerate(columns):
                column.append(values[:, index])

    def close(self) -> None:
        """Cierra y borra los archivos de las columnas que no llegó a unir."""
        for column in itertools.chain.from_iterable(self.columns or ()):
            column.close()
            column.path.unlink(missing_ok=True)
        self.columns = None

    def arrays(
        self, count: int, width: int
    ) -> tuple[NDArray[np.int64], NDArray[np.float64], NDArray[np.int64]]:
        shapes = ((_E_COLUMNS, np.int64), (_F_COLUMNS, np.float64), (width, np.int64))
        if self.directory is None:
            arrays: list[NDArray[Any]] = []
            for position, (columns_of, dtype) in enumerate(shapes):
                rows = sum(block[position].shape[0] for block in self.blocks)
                # Cada bloque va a su lugar, sin unirlos antes: la memoria tiene como mucho los
                # bloques y los arrays, como en orden de filas.
                array = np.empty((rows, columns_of), dtype=dtype, order="F")
                start = 0
                for block in self.blocks:
                    values = block[position]
                    array[start : start + values.shape[0]] = values
                    start += values.shape[0]
                array.flags.writeable = False
                arrays.append(array)
            self.blocks = []
            return arrays[0], arrays[1], arrays[2]
        columns = self.columns or [[] for _shape in shapes]
        self.columns = None
        for name, items, (width_of, dtype) in zip(_ARRAY_FILES[:3], columns, shapes, strict=True):
            if items and len(items) != width_of:
                raise ValueError("Las columnas no son las del array.")
            _assemble(self.directory / name, items, dtype, count if items else 0)
        integers, numbers, exact = (
            _open_array(self.directory / name, dtype, (count, columns_of))
            for name, (columns_of, dtype) in zip(_ARRAY_FILES[:3], shapes, strict=True)
        )
        return integers, numbers, exact

    def outputs(self, count: int) -> tuple[NDArray[np.int64], NDArray[np.int64]]:
        """Los arrays de la política de datos, en 0, para que `_group_policy` los llene: con
        `directory`, en archivos aparte, que `finish_outputs` pasa a los suyos sin sus páginas en
        0."""
        if self.directory is None or count == 0:
            return np.zeros(count, dtype=np.int64), np.zeros(count, dtype=np.int64)
        outputs = []
        for name in _ARRAY_FILES[3:]:
            path = self.directory / f"{name}.columna"
            values = np.memmap(path, dtype=np.int64, mode="w+", shape=(count,))
            outputs.append(values)
        return outputs[0], outputs[1]

    def finish_outputs(
        self, data: NDArray[np.int64], block: NDArray[np.int64]
    ) -> tuple[NDArray[np.int64], NDArray[np.int64]]:
        if self.directory is None or data.size == 0:
            data.flags.writeable = False
            block.flags.writeable = False
            return data, block
        count = data.shape[0]
        for name, values in zip(_ARRAY_FILES[3:], (data, block), strict=True):
            assert isinstance(values, np.memmap)
            values.flush()
            path = self.directory / name
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
            try:
                os.ftruncate(fd, count * 8)
                for start in range(0, count, _COPY_VALUES):
                    _write_sparse(fd, start * 8, values[start : start + _COPY_VALUES])
            finally:
                os.close(fd)
            # El mapa de `values` sigue abierto hasta que lo suelta quien lo pidió: el disco libera
            # el archivo entonces.
            (self.directory / f"{name}.columna").unlink()
        return (
            _open_array(self.directory / _ARRAY_FILES[3], np.int64, (count,)),
            _open_array(self.directory / _ARRAY_FILES[4], np.int64, (count,)),
        )


def _open_array(path: Path, dtype: type, shape: tuple[int, ...]) -> NDArray[Any]:
    """Un array de su archivo, de solo lectura y sin copiarlo, en orden de columnas si tiene dos
    dimensiones (`_Sink`); vacío, sin abrir nada."""
    if 0 in shape:
        values: NDArray[Any] = np.zeros(shape, dtype=dtype, order="F")
        values.flags.writeable = False
        return values
    # `asarray` deja un `ndarray` sobre el mismo mapa: Numba lo compila como cualquier array de
    # solo lectura.
    return np.asarray(np.memmap(path, dtype=dtype, mode="r", shape=shape, order="F"))


class SeriesBuilder:
    """La serie de una ventana para el grupo de `definition`, de evento en evento, sin guardar los
    eventos (PR 4d1 de ADR-0023 §14): `add` recibe cada uno en su orden y `finish` da lo mismo que
    `compile_series` con todos, salvo los eventos, que no guarda.

    Con `directory`, un directorio vacío, sus arrays quedan en archivos y la serie los abre de solo
    lectura (`open_series` los vuelve a abrir desde otro proceso); sin él, quedan en memoria. Los
    de dos dimensiones van en orden de columnas, y en sus archivos las páginas que solo tienen
    ceros quedan como huecos (`_Sink`).
    """

    def __init__(
        self,
        definition: Mapping[str, Any],
        execution: ev.EvaluatorExecution,
        directory: Path | None = None,
    ) -> None:
        ev._check_definition(definition)
        ev._check_execution(execution)
        self.definition = definition
        self.execution = execution
        self.directory = directory
        self.sink = _Sink(directory)
        self.encoder = _Encoder(definition, execution, self.sink)
        self.ok = True

    def add(self, event: ev.EvaluatorEvent) -> None:
        if not self.ok:
            return
        try:
            self.ok = self.encoder.add(event)
        except AttributeError, KeyError, TypeError, ValueError:
            # Un evento que no es de su tipo: la referencia da su error, en su orden.
            self.ok = False

    def add_ticks(self, events: hs.TickEvents) -> None:
        """Lo de `add` con cada evento de un tramo de ticks (`StrategyHost.step_block`), de una
        vez; de uno en uno si alguno no se pasa así."""
        if self.ok and not self.encoder.add_ticks(events):
            self._add_each(events.events())

    def _add_each(self, events: Iterable[ev.EvaluatorEvent]) -> None:
        for event in events:
            if not self.ok:
                return
            self.add(event)

    def finish(self, events: Sequence[ev.EvaluatorEvent] | None = None) -> CompiledSeries | None:
        """La serie, o `None` si alguno de sus eventos no se compila. `events`, si se dan, son los
        mismos que recibió `add`, para `decode`."""
        encoder = self.encoder
        if not self.ok:
            self.sink.close()
            return None
        encoder.flush()
        count = encoder.count
        integers, numbers, exact = self.sink.arrays(count, encoder.width)
        if encoder.first_day is None or encoder.last_day is None:
            day_from, days = 0, 1
        else:
            day_from = encoder.first_day - 2
            days = encoder.last_day - day_from + 3
        starts = np.array(encoder.starts, dtype=np.int64)
        ends = np.array(encoder.ends, dtype=np.int64)
        starts.flags.writeable = False
        ends.flags.writeable = False
        max_age = int(self.definition["data_policy"]["max_data_age_ms"]) + encoder.interval
        data, block = self.sink.outputs(count)
        _group_policy(integers, starts, ends, day_from, days, max_age, encoder.candles, data, block)
        data, block = self.sink.finish_outputs(data, block)
        if self.directory is not None:
            layout = {
                "count": count,
                "day_from": day_from,
                "days": days,
                "ends": encoder.ends,
                "points": encoder.points,
                "quote_amounts": sorted(encoder.quote_amounts.items()),
                "starts": encoder.starts,
                "width": encoder.width,
            }
            (self.directory / _LAYOUT_FILE).write_text(json.dumps(layout), encoding="utf-8")
        return _series(
            self.definition,
            self.execution,
            events=None if events is None else tuple(events),
            arrays=(integers, numbers, exact, starts, ends, data, block),
            day_from=day_from,
            days=days,
            points=encoder.points,
            quote_amounts=dict(encoder.quote_amounts),
        )


def _series(
    definition: Mapping[str, Any],
    execution: ev.EvaluatorExecution,
    *,
    events: Sequence[ev.EvaluatorEvent] | None,
    arrays: tuple[NDArray[Any], ...],
    day_from: int,
    days: int,
    points: int,
    quote_amounts: Mapping[int, str],
) -> CompiledSeries:
    integers, numbers, exact, starts, ends, data, block = arrays
    return CompiledSeries(
        events=events,
        market=definition["market"],
        data_policy=definition["data_policy"],
        contract=definition["contract"],
        stake=definition["position"]["stake"],
        execution=execution,
        integers=integers,
        numbers=numbers,
        starts=starts,
        ends=ends,
        day_from=day_from,
        days=days,
        points=points,
        data=data,
        block=block,
        exact=exact,
        quote_amounts=quote_amounts,
    )


def open_series(
    directory: Path, definition: Mapping[str, Any], execution: ev.EvaluatorExecution
) -> CompiledSeries:
    """La serie que dejó `SeriesBuilder` en `directory`, para una candidata de su grupo, con sus
    arrays de solo lectura y sin copiarlos."""
    layout = json.loads((directory / _LAYOUT_FILE).read_text(encoding="utf-8"))
    count, width = int(layout["count"]), int(layout["width"])
    starts = np.array(layout["starts"], dtype=np.int64)
    ends = np.array(layout["ends"], dtype=np.int64)
    starts.flags.writeable = False
    ends.flags.writeable = False
    arrays = (
        _open_array(directory / _ARRAY_FILES[0], np.int64, (count, _E_COLUMNS)),
        _open_array(directory / _ARRAY_FILES[1], np.float64, (count, _F_COLUMNS)),
        _open_array(directory / _ARRAY_FILES[2], np.int64, (count, width)),
        starts,
        ends,
        _open_array(directory / _ARRAY_FILES[3], np.int64, (count,)),
        _open_array(directory / _ARRAY_FILES[4], np.int64, (count,)),
    )
    return _series(
        definition,
        execution,
        events=None,
        arrays=arrays,
        day_from=int(layout["day_from"]),
        days=int(layout["days"]),
        points=int(layout["points"]),
        quote_amounts={int(index): str(amount) for index, amount in layout["quote_amounts"]},
    )


def compile_series(
    definition: Mapping[str, Any],
    execution: ev.EvaluatorExecution,
    events: Sequence[ev.EvaluatorEvent],
) -> CompiledSeries | None:
    """La serie de una ventana para el grupo de `definition`, o `None` si `events` no es una lista
    ni una tupla o alguno de sus eventos no se compila: entonces decide la referencia, con el mismo
    resultado o el mismo error."""
    ev._check_definition(definition)
    ev._check_execution(execution)
    # Los eventos son una lista o una tupla, como los da el anfitrión: se recorren más de una vez.
    if type(events) not in (list, tuple):
        return None
    builder = SeriesBuilder(definition, execution)
    for event in events:
        builder.add(event)
        if not builder.ok:
            return None
    # Una copia: las filas de `run_candidate` nombran los eventos por su índice.
    return builder.finish(events)


# ---------------------------------------------------------------------------------------------
# La candidata


def _has_float(value: object) -> bool:
    """Si la definición tiene algún `float`. `StrategyDefinition` no tiene campos `number`, pero
    su JSON Schema acepta como `integer` un `float` sin decimales, como `60000.0`, que la
    referencia usa con su tipo."""
    if isinstance(value, float):
        return True
    if isinstance(value, Mapping):
        return any(_has_float(item) for item in value.values())
    if isinstance(value, list | tuple):
        return any(_has_float(item) for item in value)
    return False


def _split(value: int) -> tuple[int, int] | None:
    whole, fraction = divmod(value, _ONE)
    return None if abs(whole) >= _WHOLE_LIMIT else (whole, fraction)


def _candidate(
    definition: Mapping[str, Any], execution: ev.EvaluatorExecution
) -> tuple[NDArray[np.int64], NDArray[np.float64]] | None:
    """Los parámetros de la candidata, o `None` si sus importes no caben en los núcleos de
    binario64 o la referencia los rechazaría: entonces decide la referencia."""
    if _has_float(definition):
        return None
    integers = np.zeros(_P_COLUMNS, dtype=np.int64)
    numbers = np.full(_CF_COLUMNS, np.nan, dtype=np.float64)
    contract: Mapping[str, Any] = definition["contract"]
    position: Mapping[str, Any] = definition["position"]
    signals: Mapping[str, Any] = definition["signals"]
    stake = position["stake"]
    if not isinstance(stake, str) or _STAKE.fullmatch(stake) is None or int(stake) > _SAFE:
        return None
    numbers[CF_STAKE] = float(stake)
    try:
        if "multiplier" in contract:
            multiplier = contract["multiplier"]
            if not _time_ok(multiplier) or multiplier < 1:
                return None
            integers[P_MULTIPLIER_KIND] = 1
            integers[P_UP] = 1 if contract["contract_type"] == "MULTUP" else 0
            integers[P_MAX_DURATION_MS] = contract["max_duration_ms"]
            numbers[CF_MULTIPLIER] = float(multiplier)
            stop_loss = contract["stop_loss"]
            if stop_loss is not None:
                fixed = parse_fixed(stop_loss)
                split = _split(fixed)
                if fixed <= 0 or split is None:
                    return None
                integers[P_HAS_STOP_LOSS] = 1
                integers[P_STOP_LOSS_WHOLE], integers[P_STOP_LOSS_FRACTION] = split
                numbers[CF_STOP_LOSS] = float(stop_loss)
            take_profit = contract["take_profit"]
            if take_profit is not None:
                fixed = parse_fixed(take_profit)
                if fixed <= 0:
                    return None
                integers[P_TAKE_PROFIT_BELOW] = 1 if fixed < _TAKE_PROFIT_MINIMUM else 0
                numbers[CF_TAKE_PROFIT] = float(take_profit)
        else:
            duration = contract["duration"]
            unit = ("t", "s", "m").index(duration["duration_unit"])
            integers[P_UP] = 1 if contract["contract_type"] == "CALL" else 0
            integers[P_DURATION] = duration["duration"]
            integers[P_UNIT] = unit
            integers[P_UNIT_MS] = (0, 1000, _MINUTE_MS)[unit]
        percent = parse_fixed(position["max_drawdown_percent"])
        capital = parse_fixed(position["initial_capital"])
        if percent <= 0 or capital <= 0:
            return None
        limit = fixed_product(percent, capital)
    except ValueError, KeyError:
        return None
    # La caída llega a su tope con `centavos·10^18 ≥ tope·capital`, en punto fijo.
    integers[P_DRAWDOWN_LIMIT] = min(-(-limit // _ONE), _WHOLE_LIMIT)
    integers[P_MIN_GAP_MS] = signals["min_seconds_between_entries"] * 1000
    integers[P_MAX_ENTRIES] = signals["max_entries_per_day"]
    integers[P_SIGNAL_EXPIRY_MS] = signals["signal_expiry_ms"]
    integers[P_HAS_EXIT] = 0 if definition["exit"] is None else 1
    integers[P_LATENCY_MS] = execution.latency_ms
    market = definition["market"]
    integers[P_CANDLES] = 1 if market["data"] == "deriv_candles" else 0
    integers[P_INTERVAL_MS] = ev._TIMEFRAME_MS[market["timeframe"]]
    return integers, numbers


# Los campos del contrato que solo entran en los parámetros de la candidata (`_candidate`): ni el
# anfitrión ni `_Encoder` los leen, así que no cambian los eventos ni sus arrays (precisión del PR
# 4c de ADR-0023 §14).
_CANDIDATE_CONTRACT_FIELDS: Final = frozenset({"max_duration_ms", "stop_loss", "take_profit"})


def group_contract(contract: Mapping[str, Any]) -> dict[str, Any]:
    """Lo del contrato que comparte un grupo de candidatas: el tipo y el multiplicador, o el tipo
    y la duración del sube/baja, sin el stop loss, el take profit ni la duración máxima."""
    return {
        name: value for name, value in contract.items() if name not in _CANDIDATE_CONTRACT_FIELDS
    }


# Las definiciones que ya pasaron `ev._check_definition` en este proceso, por el SHA-256 de su
# `repr` (`_check_once`), con tope: unos 0,6 MiB llena. Se hereda con `fork` y cada proceso sigue
# con la suya.
_CHECKED: Final[OrderedDict[bytes, None]] = OrderedDict()
_CHECKED_SIZE: Final = 4096


def _plain(value: object) -> bool:
    """Si `value` es JSON con los tipos exactos de Python (`dict` con claves `str`, `list`,
    `str`, `int`, `bool`, `float` o `None`): entonces su `repr` lo identifica, con sus tipos."""
    kind = type(value)
    if kind is dict:
        return all(type(key) is str and _plain(item) for key, item in value.items())  # type: ignore[attr-defined]
    if kind is list:
        return all(_plain(item) for item in value)  # type: ignore[attr-defined]
    return value is None or kind in (str, int, bool, float)


def _check_once(definition: Mapping[str, Any]) -> None:
    """`ev._check_definition`, con el mismo resultado y el mismo error, sin repetirla con una
    definición igual que ya la pasó en este proceso: la búsqueda pasa la misma candidata por el
    bucle con el mercado y con el control barajado, y en entrenamiento y validación. La validación
    es una función pura del contenido, y la clave lo distingue con sus tipos (`_plain`); lo que no
    es JSON con tipos exactos, como una subclase, se valida siempre, y también lo que anida tanto
    que recorrerlo pasaría del límite de recursión. Los errores no se guardan."""
    try:
        plain = _plain(definition)
    except RecursionError:
        plain = False
    if not plain:
        ev._check_definition(definition)
        return
    key = hashlib.sha256(repr(definition).encode()).digest()
    if key in _CHECKED:
        _CHECKED.move_to_end(key)
        return
    ev._check_definition(definition)
    _CHECKED[key] = None
    if len(_CHECKED) > _CHECKED_SIZE:
        _CHECKED.popitem(last=False)


def run_candidate(
    series: CompiledSeries, definition: Mapping[str, Any], rules: RuleSeries
) -> NDArray[np.int64] | None:
    """Las decisiones de una candidata del grupo de `series`, una fila por decisión con las
    columnas `O_*`, en el orden de la referencia; o `None` si tiene que decidir la referencia.

    Valida `definition` con su JSON Schema, como la referencia, y da su mismo error. `rules`
    son sus reglas sobre la serie de `series`; las reglas (`ev._rules` o `compute_rules`) piden una
    definición ya válida, así que, si se calculan antes sin validarla, el error de una definición
    inválida puede ser el de las reglas.
    """
    _check_once(definition)
    if (
        definition["market"] != series.market
        or definition["data_policy"] != series.data_policy
        or group_contract(definition["contract"]) != group_contract(series.contract)
        or definition["position"]["stake"] != series.stake
    ):
        raise ValueError("La candidata no es del grupo de la serie.")
    if rules.entry.size != series.points or rules.exit.size != series.points:
        raise ValueError("Las reglas no son de la serie.")
    parameters = _candidate(definition, series.execution)
    if parameters is None:
        return None
    integers, numbers = parameters
    state = _initial_state()
    floats = np.zeros(2, dtype=np.float64)
    schedules = np.full(series.days, -1, dtype=np.int64)
    snapshot = np.empty_like(state)
    snapshot_floats = np.empty_like(floats)
    out = np.empty((_FIRST_ROWS, O_COLUMNS), dtype=np.int64)
    first = 0
    while True:
        status, event = _run(
            series.integers,
            series.numbers,
            series.starts,
            series.ends,
            series.day_from,
            series.data,
            series.block,
            rules.entry,
            rules.exit,
            integers,
            numbers,
            state,
            floats,
            schedules,
            snapshot,
            snapshot_floats,
            out,
            first,
        )
        first = event
        if status == _DONE:
            return out[: state[_S_ROWS]]
        if status == _FALLBACK:
            return None
        if status == _GROW:
            grown = np.empty((2 * out.shape[0], O_COLUMNS), dtype=np.int64)
            grown[: state[_S_ROWS]] = out[: state[_S_ROWS]]
            out = grown
            continue
        # Falta una respuesta en punto fijo: el evento se repite desde su principio con ella.
        answer = _exact_answer(series, definition, state)
        if answer is None:
            return None
        call = int(state[_S_REQUEST + R_CALL])
        state[:_S_ANSWERS] = snapshot[:_S_ANSWERS]
        floats[:] = snapshot_floats
        if state[_S_ANSWER_EVENT] != event:
            state[_S_ANSWERS:] = _UNASKED
            state[_S_ANSWER_EVENT] = event
        slot = _S_ANSWERS + 3 * call
        state[slot : slot + 3] = answer


def _initial_state() -> NDArray[np.int64]:
    """Sin dato, perfil, detención, cotización ni entrada (−1); lo demás, en 0."""
    state = np.full(_S_COLUMNS, -1, dtype=np.int64)
    for column in (
        _S_WINDOW,
        _S_MANUAL,
        _S_PENDING,
        _S_OFFER,
        _S_OFFERED,
        _S_OPEN,
        _S_COUNT,
        _S_ENTRIES,
        _S_REALIZED,
        _S_PEAK,
        _S_PRUNED,
        _S_ROWS,
        _S_FAIL,
    ):
        state[column] = 0
    state[_S_CHECKED] = _WHOLE_LIMIT
    state[_S_ANSWERS:] = _UNASKED
    return state


def _event_index(series: CompiledSeries, index: int) -> int:
    """El índice de un evento, con los negativos desde el final, como en una tupla."""
    count = series.integers.shape[0]
    if not -count <= index < count:
        raise IndexError("El evento no es de la serie.")
    return index + count if index < 0 else index


def _exact_value(series: CompiledSeries, index: int, column: int) -> int:
    whole, fraction = (int(value) for value in series.exact[index, column : column + 2])
    if fraction < 0:
        raise ValueError("El precio no se lee en punto fijo.")
    return whole * _ONE + fraction


def _fixed_price(series: CompiledSeries, index: int, field: int) -> int:
    """El precio de `_price` del evento `index`, en punto fijo, desde `series.exact`: lo que daría
    `parse_fixed` con el texto del evento."""
    index = _event_index(series, index)
    if field == _FIELD_NONE:
        raise ValueError("El precio es el de un tick o una vela de 1 minuto.")
    kind = int(series.integers[index, E_KIND])
    if kind == K_TICK:
        return _exact_value(series, index, _X_PRICE)
    if kind == K_DERIV and series.integers[index, E_HAS_MINUTE] == 1:
        return _exact_value(series, index, _X_OPEN if field == _FIELD_OPEN else _X_CLOSE)
    raise ValueError("El precio es el de un tick o una vela de 1 minuto.")


def _exact_answer(
    series: CompiledSeries, definition: Mapping[str, Any], state: NDArray[np.int64]
) -> tuple[int, int, int] | None:
    """La respuesta en punto fijo que pide `_run`, con los gemelos exactos de
    `buoh_research.position_kernels`, como la posición de la referencia; `None` si fallan, y
    entonces decide la referencia, que da su error. Lee los precios y la cotización de los arrays
    de la serie (`CompiledSeries.exact` y `quote_amounts`), no de sus eventos, que una serie armada
    por `SeriesBuilder` no guarda."""
    request = [int(value) for value in state[_S_REQUEST : _S_REQUEST + 8]]
    quote_index = _event_index(series, request[R_QUOTE])
    if series.integers[quote_index, E_KIND] != K_QUOTE:
        raise ValueError("La posición abre con una cotización.")
    amount = series.quote_amounts[quote_index]
    contract: Mapping[str, Any] = definition["contract"]
    kind = contract["contract_type"]
    try:
        applied = parse_fixed(ev._applied_cost(definition, amount, series.execution.cost_scale))
        stake = parse_fixed(definition["position"]["stake"])
        entry = _fixed_price(series, request[R_ENTRY], request[R_ENTRY_FIELD])
        kernel = request[R_KERNEL]
        if kernel == KERNEL_CALL_PUT:
            exit_ = _fixed_price(series, request[R_PRICE], request[R_PRICE_FIELD])
            won, cents = kernels.exact_callput_settle(kind == "CALL", stake, applied, entry, exit_)
            return won, cents, 0
        up = kind == "MULTUP"
        multiplier = contract["multiplier"]
        stop_loss = None if contract["stop_loss"] is None else parse_fixed(contract["stop_loss"])
        take_profit = (
            None if contract["take_profit"] is None else parse_fixed(contract["take_profit"])
        )
        price_index = request[R_PRICE]
        if kernel == KERNEL_TICK:
            code, cents = kernels.exact_tick_multiplier_step(
                up,
                stake,
                multiplier,
                applied,
                stop_loss,
                take_profit,
                entry,
                _fixed_price(series, price_index, _FIELD_PRICE),
                request[R_FLAG],
            )
            return code, cents, 0
        if kernel == KERNEL_CENTS:
            price = _fixed_price(series, price_index, request[R_PRICE_FIELD])
            cents = kernels.exact_multiplier_cents(up, stake, multiplier, applied, entry, price)
            return kernels.OPEN, cents, 0
        price_index = _event_index(series, price_index)
        if (
            series.integers[price_index, E_KIND] != K_DERIV
            or series.integers[price_index, E_HAS_MINUTE] != 1
        ):
            raise ValueError("La vela es de 1 minuto.")
        code, cents, at_open = kernels.exact_candle_multiplier_step(
            up,
            stake,
            multiplier,
            applied,
            stop_loss,
            take_profit,
            entry,
            _exact_value(series, price_index, _X_OPEN),
            _exact_value(series, price_index, _X_HIGH),
            _exact_value(series, price_index, _X_LOW),
            request[R_FLAG] == 1,
        )
        return code, cents, 1 if at_open else 0
    except ValueError:
        return None


# ---------------------------------------------------------------------------------------------
# Las decisiones como las de la referencia


def _place(event: ev.EvaluatorEvent) -> ev.EvaluatorPlace:
    if isinstance(event, ev.TickEvent):
        return ev._place_of(event.tick.place, event.tick.source_time_ms)
    if isinstance(event, ev.DerivCandleEvent) and event.candle is not None:
        return ev._place_of(event.candle.place, event.candle.start_ms)
    raise ValueError("El lugar es el de un tick o una vela de 1 minuto.")


def _price(event: ev.EvaluatorEvent, field: int) -> str | None:
    if field == _FIELD_NONE:
        return None
    if isinstance(event, ev.TickEvent):
        return event.tick.price
    if isinstance(event, ev.DerivCandleEvent) and event.candle is not None:
        return event.candle.open if field == _FIELD_OPEN else event.candle.close
    raise ValueError("El precio es el de un tick o una vela de 1 minuto.")


def _events(series: CompiledSeries) -> Sequence[ev.EvaluatorEvent]:
    if series.events is None:
        raise ValueError("La serie no guarda sus eventos: solo da las filas de run_candidate.")
    return series.events


def _profile(series: CompiledSeries, index: int) -> ev.EvaluatorProfile:
    if index < 0:
        return ev.EvaluatorProfile(
            id=series.market["quality_profile_id"],
            sha256=series.market["quality_profile_sha256"],
        )
    event = _events(series)[index]
    if not isinstance(event, ev.TickEvent | ev.DerivCandleEvent):
        raise ValueError("El perfil es el de un dato.")
    return ev.EvaluatorProfile(id=event.profile.id, sha256=event.profile.sha256)


def _position(
    series: CompiledSeries, definition: Mapping[str, Any], row: NDArray[np.int64]
) -> ev.EvaluatorPosition:
    events = _events(series)
    entry = events[int(row[O_P_ENTRY])]
    entry_price = _price(entry, _FIELD_PRICE if isinstance(entry, ev.TickEvent) else _FIELD_OPEN)
    quote_event = events[int(row[O_P_QUOTE])]
    if not isinstance(quote_event, ev.QuoteEvent) or entry_price is None:
        raise ValueError("La posición abre con una cotización y un precio.")
    quote = quote_event.quote
    exit_price = int(row[O_P_EXIT_PRICE])
    won = int(row[O_P_WON])
    return ev.EvaluatorPosition(
        position_number=int(row[O_POSITION]),
        contract=ev._contract(definition),
        purchase_ms=int(row[O_P_PURCHASE]),
        entry_place=_place(entry),
        entry_price=entry_price,
        exit_cause=CAUSES[int(row[O_CAUSE])],  # type: ignore[arg-type]
        exit_place=_place(events[int(row[O_P_EXIT_PLACE])]),
        exit_price=None if exit_price < 0 else _price(events[exit_price], int(row[O_P_EXIT_FIELD])),
        result_cents=int(row[O_RESULT]),
        won=None if won < 0 else won == 1,
        costs=ev.PositionCosts(
            kind="commission" if ev._is_multiplier(definition) else "payout",
            quoted=format_fixed(parse_fixed(quote.amount)),
            applied=ev._applied_cost(definition, quote.amount, series.execution.cost_scale),
            basis=quote.basis,
            quote=quote.ref,
        ),
        offer_basis=_BASES[int(row[O_P_BASIS])],
        estimated=bool(row[O_P_ESTIMATED] == 1),
        liquidated_at_window_close=bool(row[O_P_AT_CLOSE] == 1),
    )


def decode(
    series: CompiledSeries, definition: Mapping[str, Any], rows: NDArray[np.int64]
) -> tuple[tuple[ev.EvaluatorDecision, ...], ...]:
    """Las decisiones de cada evento, como `EvaluatorStep.decisions` de la referencia."""
    events = _events(series)
    by_event: list[list[ev.EvaluatorDecision]] = [[] for _ in events]
    for row in rows:
        kind = int(row[O_KIND])
        place = int(row[O_PLACE])
        fields: dict[str, Any] = {}
        if kind == D_ENTER:
            expires = int(row[O_EXPIRES])
            fields = {
                "contract": ev._contract(definition),
                "purchase_ms": int(row[O_PURCHASE]),
                "signal_expires_ms": None if expires < 0 else expires,
            }
        elif kind == D_EXIT:
            fields = {"position_number": int(row[O_POSITION])}
        elif kind == D_SETTLE:
            fields = {
                "position_number": int(row[O_POSITION]),
                "result_cents": int(row[O_RESULT]),
                "position": _position(series, definition, row),
            }
        elif kind == D_OMIT:
            fields = {"omitted": "entrar" if row[O_OMITTED] == 0 else "salir"}
        by_event[int(row[O_EVENT])].append(
            ev.EvaluatorDecision(
                decision=DECISIONS[kind],
                cause=CAUSES[int(row[O_CAUSE])],
                instant_ms=int(row[O_INSTANT]),
                place=None if place < 0 else _place(events[place]),
                profile=_profile(series, int(row[O_PROFILE])),
                **fields,
            )
        )
    return tuple(tuple(decisions) for decisions in by_event)


@dataclass(frozen=True, slots=True)
class CompiledEvaluation:
    # Las decisiones de cada evento, en su orden.
    decisions: tuple[tuple[ev.EvaluatorDecision, ...], ...]
    # Si las dio el bucle compilado; si no, la referencia.
    compiled: bool


def evaluate(
    definition: Mapping[str, Any],
    execution: ev.EvaluatorExecution,
    events: Sequence[ev.EvaluatorEvent],
) -> CompiledEvaluation:
    """Las decisiones de `buoh_research.evaluator.evaluate`, con el bucle compilado si puede.

    Valida y rechaza lo mismo que la referencia, en el mismo orden: la definición, los supuestos,
    las reglas y, si un evento no se compila, la referencia con todos.
    """
    if type(events) not in (list, tuple):
        # Un iterable de otro tipo se recorre una sola vez: lo recorre la referencia entera.
        steps = ev.evaluate(definition, execution, events)
        return CompiledEvaluation(decisions=tuple(step.decisions for step in steps), compiled=False)
    ev._check_definition(definition)
    ev._check_execution(execution)
    rules = ev._rules(definition, events)
    series = compile_series(definition, execution, events)
    if series is not None:
        rows = run_candidate(series, definition, rules)
        if rows is not None:
            return CompiledEvaluation(decisions=decode(series, definition, rows), compiled=True)
    steps = ev.evaluate(definition, execution, events)
    return CompiledEvaluation(decisions=tuple(step.decisions for step in steps), compiled=False)
