"""El evaluador de ADR-0022 §8 (`strategy-evaluator-1.0.0`), con lo que le suman ADR-0024 §3 a §6 y
ADR-0026 §2 a §5 y la precisión del PR 3c en §13, como `packages/strategy-sdk/src/evaluator.ts`.

Da, para cada evento, las mismas decisiones que TypeScript y el próximo plazo (`nextDeadline`), y
lo fijan los vectores compartidos de `test-vectors/strategy-evaluator/v1`. No lee el reloj, la
red, el azar ni ningún archivo salvo el JSON Schema de `packages/contracts`: lo que necesita llega
en cada evento.

A diferencia de TypeScript, que recibe un evento cada vez, aquí se evalúa la serie entera de
eventos de una ventana de una vez (`evaluate`), porque los indicadores (`buoh_research.indicators`)
y las reglas (`buoh_research.rules`) se calculan con Numba sobre la serie entera (ADR-0023 §3). Los
puntos de esa serie son los de TypeScript: cada tick con la temporalidad `tick`, cada vela de buoh
que cierra y, con velas de Deriv, cada vela de 1 minuto o cada agregado que cierra, hasta el cierre
de la ventana. Los importes de la posición van por los núcleos de `buoh_research.position_kernels`
y, cerca de un umbral, por el punto fijo (`buoh_research.position`). El paso de cada evento, con la
política de datos, el horario y las señales, es Python; el bucle compilado de la búsqueda
(`buoh_research.compiled_loop`, PR 4a de ADR-0023) da las mismas decisiones, con este de referencia.
"""

import bisect
import dataclasses
import functools
import re
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Final, Literal, Protocol

import numpy as np

from buoh_research.amounts import MAX_SAFE_INTEGER, fixed_product, format_fixed, parse_fixed
from buoh_research.contracts import ContractValidator, load_validator
from buoh_research.indicators import (
    IndicatorSeries,
    compute_indicator,
    decimal_to_binary64,
)
from buoh_research.position import (
    CandleCallPutState,
    CandleMultiplierState,
    DrawdownState,
    PositionCandle,
    PositionClose,
    PositionCloseCause,
    PositionState,
    PositionTick,
    TickCallPutState,
    TickMultiplierState,
    defer_tick_sales,
    drawdown_reached,
    initial_drawdown_state,
    liquidate_candle_position,
    liquidate_tick_position,
    open_candle_position,
    open_tick_position,
    position_mark_cents,
    request_tick_sale,
    sell_candle_position_at_close,
    step_candle_position,
    step_drawdown,
    step_tick_position,
)
from buoh_research.rules import RuleSeries, compute_rules

STRATEGY_EVALUATOR_VERSION: Final = "strategy-evaluator-1.0.0"

type DataStopCause = Literal[
    "connection_lost",
    "event_gap_unresolved",
    "pending_continuity",
    "health_not_healthy",
    "data_stale",
]
type ManualStopCause = Literal[
    "log_not_derivable",
    "schema_incompatible",
    "profile_mismatch",
    "integrity_incident",
    "owner_pause",
    "drift",
    "max_drawdown",
]
type StopCause = DataStopCause | ManualStopCause
type BlockCause = Literal["market_closed", "schedule_unknown"]
type OmitCause = (
    StopCause
    | BlockCause
    | Literal[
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
    ]
)

# Las causas que vuelven solas cuando los datos cumplen la política (ADR-0022 §7).
DATA_STOP_CAUSES: Final[tuple[DataStopCause, ...]] = (
    "connection_lost",
    "event_gap_unresolved",
    "pending_continuity",
    "health_not_healthy",
    "data_stale",
)
# Las que solo vuelven con la reanudación del propietario, en su orden de precedencia.
MANUAL_STOP_CAUSES: Final[tuple[ManualStopCause, ...]] = (
    "log_not_derivable",
    "schema_incompatible",
    "profile_mismatch",
    "integrity_incident",
    "owner_pause",
    "drift",
    "max_drawdown",
)
_STOP_ORDER: Final[tuple[StopCause, ...]] = (*MANUAL_STOP_CAUSES, *DATA_STOP_CAUSES)

_DAY_MS: Final = 86_400_000
_MINUTE_MS: Final = 60_000
_TIMEFRAME_MS: Final[Mapping[str, int]] = {
    "tick": 0,
    "5s": 5_000,
    "15s": 15_000,
    "1m": 60_000,
    "5m": 300_000,
    "15m": 900_000,
    "60m": 3_600_000,
}
# Los eventos de una estrategia sobre velas de Deriv: solo de backtest, sin salud en vivo.
_CANDLE_EVENTS: Final = frozenset(
    {"deriv_candle", "offer", "quote", "schedule", "time", "window_close", "window_open"}
)
# El mínimo de un take profit de Deriv, en USD, y el margen del stop loss mínimo sobre la comisión
# cotizada (precisión del PR 3b y del PR 3c en ADR-0022 §13).
_TAKE_PROFIT_MINIMUM: Final = parse_fixed("0.1")
_STOP_LOSS_MARGIN: Final = parse_fixed("0.01")
# Los días que representa un `Date` de ECMAScript; después, `toISOString` falla.
_MAX_DATE_DAY: Final = 100_000_000
_DATE: Final = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", re.ASCII)
_SERVICE_HEALTH: Final = frozenset(
    {"starting", "healthy", "degraded", "recovering", "paused", "failed"}
)


# ---------------------------------------------------------------------------------------------
# Los tipos de entrada y de salida, los de `evaluator.ts` en `snake_case`


@dataclass(frozen=True, slots=True)
class EvaluatorExecution:
    """Lo que el backtest varía (ADR-0024 §6)."""

    # De la hora de la fuente del tick que decide a la orden, de 0 a 5000 ms.
    latency_ms: int
    cost_scale: Literal["1", "1.5", "2"]


@dataclass(frozen=True, slots=True)
class ObservationRef:
    """El lugar de un dato en su log: secuencia, número de log y `observation_id`."""

    sequence: str
    log_number: int
    observation_id: str


@dataclass(frozen=True, slots=True)
class EvaluatorPlace:
    """El dato que decidió o con el que entra o sale una posición (`BacktestDecision`)."""

    sequence: str
    log_number: int
    observation_id: str
    source_time_ms: int


@dataclass(frozen=True, slots=True)
class EvaluatorProfile:
    id: str
    sha256: str


@dataclass(frozen=True, slots=True)
class DataProfile:
    """El perfil del dato, y si el anfitrión lo declara equivalente al declarado (ADR-0024 §4)."""

    id: str
    sha256: str
    equivalent: bool


@dataclass(frozen=True, slots=True)
class EvaluatorCandle:
    """Una vela de buoh que cierra con el tick que la acompaña, o un agregado de velas de Deriv."""

    start_ms: int
    end_ms: int
    open: str
    high: str
    low: str
    close: str
    # Se solapa con un intervalo sin datos registrados dentro del horario: su cierre no decide.
    incomplete: bool


@dataclass(frozen=True, slots=True)
class EvaluatorTick:
    price: str
    source_time_ms: int
    origin: Literal["stream", "history_recovery", "history_download"]
    place: ObservationRef
    # Hubo un intervalo sin datos desde el tick usado anterior (ADR-0024 §2).
    after_unrecorded: bool


@dataclass(frozen=True, slots=True)
class EvaluatorDerivCandle:
    """Una vela de 1 minuto de Deriv (`MarketCandle`); su hora de la fuente es su apertura."""

    start_ms: int
    end_ms: int
    open: str
    high: str
    low: str
    close: str
    place: ObservationRef
    after_unrecorded: bool


@dataclass(frozen=True, slots=True)
class EvaluatorHealth:
    """La salud que se deriva del log y lo que la impone (ADR-0024 §2; ADR-0026 §2)."""

    service_health: Literal["starting", "healthy", "degraded", "recovering", "paused", "failed"]
    open_condition_types: tuple[str, ...]
    pending_continuity: bool
    # Con `failed`, si es por un log que no se deriva o un esquema incompatible.
    failure: Literal["log_not_derivable", "schema_incompatible"] | None


@dataclass(frozen=True, slots=True)
class QuoteRef:
    sequence: str
    log_number: int
    observation_id: str
    received_at_ms: int


@dataclass(frozen=True, slots=True)
class EvaluatorQuote:
    """La cotización del contrato, o la primera aplicada hacia atrás (ADR-0024 §4 y §6)."""

    # La comisión de un multiplicador o el pago de un sube/baja, en USD, con la apuesta de 10 USD.
    amount: str
    basis: Literal["quote", "first_quote_backwards"]
    ref: QuoteRef


@dataclass(frozen=True, slots=True)
class TickEvent:
    instant_ms: int
    tick: EvaluatorTick
    profile: DataProfile
    # Con velas de buoh, la vela que cierra este tick; si no, `None`.
    closed_candle: EvaluatorCandle | None
    kind: Literal["tick"] = "tick"


@dataclass(frozen=True, slots=True)
class DerivCandleEvent:
    """Con `deriv_candles`, en el fin de una vela, que es su instante (ADR-0024 §4)."""

    instant_ms: int
    # La vela de 1 minuto que termina en este instante, o `None` si solo cierra un agregado.
    candle: EvaluatorDerivCandle | None
    profile: DataProfile
    # Con 5, 15 o 60 minutos, el agregado que cierra en este instante; si no, `None`.
    closed_candle: EvaluatorCandle | None
    kind: Literal["deriv_candle"] = "deriv_candle"


@dataclass(frozen=True, slots=True)
class HealthEvent:
    instant_ms: int
    health: EvaluatorHealth
    kind: Literal["health"] = "health"


@dataclass(frozen=True, slots=True)
class ScheduleEvent:
    """El horario de un día UTC (`TradingSession`): intervalos `[desde, hasta)`, en orden."""

    instant_ms: int
    date: str
    intervals: tuple[tuple[int, int], ...]
    kind: Literal["schedule"] = "schedule"


@dataclass(frozen=True, slots=True)
class OfferEvent:
    instant_ms: int
    offered: bool
    basis: Literal["offer", "first_offer_backwards"]
    kind: Literal["offer"] = "offer"


@dataclass(frozen=True, slots=True)
class QuoteEvent:
    instant_ms: int
    quote: EvaluatorQuote
    kind: Literal["quote"] = "quote"


@dataclass(frozen=True, slots=True)
class TimeEvent:
    instant_ms: int
    kind: Literal["time"] = "time"


@dataclass(frozen=True, slots=True)
class WindowOpenEvent:
    instant_ms: int
    # `None` en `shadow`, que sigue sin cerrar la ventana.
    window_to_ms: int | None
    kind: Literal["window_open"] = "window_open"


@dataclass(frozen=True, slots=True)
class WindowCloseEvent:
    instant_ms: int
    kind: Literal["window_close"] = "window_close"


@dataclass(frozen=True, slots=True)
class ResumeEvent:
    instant_ms: int
    kind: Literal["resume"] = "resume"


@dataclass(frozen=True, slots=True)
class PauseEvent:
    instant_ms: int
    cause: Literal["owner_pause", "drift"]
    kind: Literal["pause"] = "pause"


@dataclass(frozen=True, slots=True)
class IntegrityEvent:
    instant_ms: int
    cause: Literal["integrity_incident", "log_not_derivable"]
    kind: Literal["integrity"] = "integrity"


@dataclass(frozen=True, slots=True)
class EngineUnavailableEvent:
    """La falta del motor `shadow` (ADR-0026 §5), del último evento aplicado a `until_ms`."""

    instant_ms: int
    until_ms: int
    kind: Literal["engine_unavailable"] = "engine_unavailable"


type EvaluatorEvent = (
    TickEvent
    | DerivCandleEvent
    | HealthEvent
    | ScheduleEvent
    | OfferEvent
    | QuoteEvent
    | TimeEvent
    | WindowOpenEvent
    | WindowCloseEvent
    | ResumeEvent
    | PauseEvent
    | IntegrityEvent
    | EngineUnavailableEvent
)


@dataclass(frozen=True, slots=True)
class PositionCosts:
    kind: Literal["commission", "payout"]
    quoted: str
    applied: str
    basis: Literal["quote", "first_quote_backwards"]
    quote: QuoteRef


@dataclass(frozen=True, slots=True)
class EvaluatorPosition:
    """Lo que guarda `BacktestPosition` de cada posición, al liquidarla."""

    position_number: int
    contract: Mapping[str, Any]
    purchase_ms: int
    entry_place: EvaluatorPlace
    entry_price: str
    exit_cause: PositionCloseCause
    exit_place: EvaluatorPlace
    # `None` si una vela de Deriv tocó un umbral y vale el umbral exacto.
    exit_price: str | None
    result_cents: int
    won: bool | None
    costs: PositionCosts
    offer_basis: Literal["offer", "first_offer_backwards"]
    estimated: bool
    liquidated_at_window_close: bool


@dataclass(frozen=True, slots=True)
class EvaluatorDecision:
    """Una decisión, con los campos de su tipo en `evaluator.ts`; los demás quedan en `None`."""

    decision: Literal["entrar", "salir", "liquidar", "omitir", "detener", "reanudar"]
    cause: str
    instant_ms: int
    # El dato que decidió, o `None` si decidió otro evento.
    place: EvaluatorPlace | None
    profile: EvaluatorProfile
    # `entrar`: la compra y el vencimiento de la señal, `None` con velas de Deriv.
    contract: Mapping[str, Any] | None = None
    purchase_ms: int | None = None
    signal_expires_ms: int | None = None
    # `salir` y `liquidar`.
    position_number: int | None = None
    # `liquidar`.
    result_cents: int | None = None
    position: EvaluatorPosition | None = None
    # `omitir`.
    omitted: Literal["entrar", "salir"] | None = None


@dataclass(frozen=True, slots=True)
class EvaluatorStep:
    """Las decisiones de un evento y el próximo plazo del estado después de él (`nextDeadline`)."""

    decisions: tuple[EvaluatorDecision, ...]
    next_deadline: int | None


# ---------------------------------------------------------------------------------------------
# El estado interno


@dataclass(frozen=True, slots=True)
class _Schedule:
    date: str
    intervals: tuple[tuple[int, int], ...]


@dataclass(frozen=True, slots=True)
class _LastData:
    """El último dato usado: su hora, la de la fuente de un tick o el fin de una vela de Deriv."""

    price: str
    time_ms: int
    place: EvaluatorPlace


@dataclass(frozen=True, slots=True)
class _Offer:
    offered: bool
    basis: Literal["offer", "first_offer_backwards"]


@dataclass(frozen=True, slots=True)
class _Pending:
    decision_ms: int
    deciding_source_time_ms: int
    purchase_ms: int
    # `None` con velas de Deriv.
    expires_ms: int | None
    # Con velas de Deriv, la cotización y la oferta de la decisión, que es la compra.
    at_purchase: tuple[EvaluatorQuote, Literal["offer", "first_offer_backwards"]] | None


@dataclass(frozen=True, slots=True)
class _OpenPosition:
    number: int
    state: PositionState
    purchase_ms: int
    entry_place: EvaluatorPlace
    last_place: EvaluatorPlace
    # En un sube/baja de tiempo, el último tick o la última vela a la hora del vencimiento o antes.
    place_at_or_before_expiry: EvaluatorPlace
    costs: PositionCosts
    offer_basis: Literal["offer", "first_offer_backwards"]
    estimated: bool


@dataclass(frozen=True, slots=True)
class _Policy:
    # La causa de datos degradados en este instante; fuera del horario, la que había.
    data_cause: DataStopCause | None
    # Por qué no decide sin estar detenida: fuera del horario o en la gracia de la reapertura.
    block_cause: BlockCause | None


def _check_time(value: object, name: str) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or not 0 <= value <= MAX_SAFE_INTEGER:
        raise ValueError(f"{name} es un entero de milisegundos no negativo.")
    return value


def _day_of(instant_ms: int) -> int:
    return instant_ms // _DAY_MS


#: Los días más recientes de `_date_of`: al armar un grupo, cada evento pide los mismos pocos.
DATE_CACHE: Final = 1024


@functools.lru_cache(maxsize=DATE_CACHE, typed=True)
def _date_of(day: int) -> str:
    """El día UTC como `new Date(día·86 400 000).toISOString().slice(0, 10)` en ECMAScript."""
    if abs(day) > _MAX_DATE_DAY:
        raise ValueError("El instante no cabe en una fecha.")
    # Los días desde 1970 en el calendario gregoriano proléptico (el algoritmo `civil_from_days`
    # de Howard Hinnant), sin `datetime`, que no pasa del año 9999.
    shifted = day + 719_468
    era = shifted // 146_097
    day_of_era = shifted - era * 146_097
    year_of_era = (
        day_of_era - day_of_era // 1460 + day_of_era // 36_524 - day_of_era // 146_096
    ) // 365
    day_of_year = day_of_era - (365 * year_of_era + year_of_era // 4 - year_of_era // 100)
    month_index = (5 * day_of_year + 2) // 153
    day_of_month = day_of_year - (153 * month_index + 2) // 5 + 1
    month = month_index + 3 if month_index < 10 else month_index - 9
    year = year_of_era + era * 400 + (1 if month <= 2 else 0)
    if 0 <= year <= 9999:
        text = f"{year:04d}-{month:02d}-{day_of_month:02d}"
    else:
        sign = "+" if year > 0 else "-"
        text = f"{sign}{abs(year):06d}-{month:02d}-{day_of_month:02d}"
    return text[:10]


def _contract(definition: Mapping[str, Any]) -> Mapping[str, Any]:
    contract: Mapping[str, Any] = definition["contract"]
    return contract


def _is_multiplier(definition: Mapping[str, Any]) -> bool:
    return "multiplier" in _contract(definition)


@functools.cache
def _validator() -> ContractValidator:
    return load_validator("strategy-definition")


def _check_definition(definition: Mapping[str, Any]) -> None:
    errors = _validator().errors(definition)
    if errors:
        raise ValueError(
            "La definición no es válida: "
            + ", ".join("/".join(str(part) for part in error.path) for error in errors)
            + "."
        )
    market = definition["market"]
    if market["timeframe"] not in _TIMEFRAME_MS:
        raise ValueError("La temporalidad no es de ADR-0022 §2.")
    if market["data"] == "deriv_candles" and _TIMEFRAME_MS[market["timeframe"]] < _MINUTE_MS:
        raise ValueError("Con velas de Deriv, la temporalidad es de 1 minuto o más.")


def _check_execution(execution: EvaluatorExecution) -> None:
    _check_time(execution.latency_ms, "La latencia")
    if execution.latency_ms > 5000:
        raise ValueError("La latencia va de 0 a 5000 ms.")
    if execution.cost_scale not in ("1", "1.5", "2"):
        raise ValueError("cost_scale es 1, 1.5 o 2.")


# ---------------------------------------------------------------------------------------------
# La serie de los indicadores


def _point_of(
    definition: Mapping[str, Any], event: EvaluatorEvent
) -> tuple[float, float, float] | None:
    """El punto de la serie de los indicadores que da un evento, como `stepIndicators`."""
    interval = _TIMEFRAME_MS[definition["market"]["timeframe"]]
    if isinstance(event, TickEvent):
        if interval == 0:
            price = decimal_to_binary64(event.tick.price)
            return price, price, price
        candle: EvaluatorCandle | EvaluatorDerivCandle | None = event.closed_candle
    elif isinstance(event, DerivCandleEvent):
        candle = event.candle if interval == _MINUTE_MS else event.closed_candle
    else:
        return None
    if candle is None:
        return None
    return (
        decimal_to_binary64(candle.close),
        decimal_to_binary64(candle.high),
        decimal_to_binary64(candle.low),
    )


def _rules(definition: Mapping[str, Any], events: Iterable[EvaluatorEvent]) -> RuleSeries:
    """Las reglas en cada punto, con los indicadores calculados sobre la serie hasta el cierre de
    la ventana: después, el evaluador no recibe nada."""
    close: list[float] = []
    high: list[float] = []
    low: list[float] = []
    instants: list[int] = []
    for event in events:
        if isinstance(event, WindowCloseEvent):
            break
        point = _point_of(definition, event)
        if point is not None:
            close.append(point[0])
            high.append(point[1])
            low.append(point[2])
            instants.append(_check_time(event.instant_ms, "El instante"))
    series = IndicatorSeries(
        close=np.array(close, dtype=np.float64),
        high=np.array(high, dtype=np.float64),
        low=np.array(low, dtype=np.float64),
        instant_ms=np.array(instants, dtype=np.int64),
    )
    indicators = [compute_indicator(indicator, series) for indicator in definition["indicators"]]
    return compute_rules(definition, indicators, series.instant_ms)


# ---------------------------------------------------------------------------------------------
# La política de datos (ADR-0022 §7; ADR-0024 §5; ADR-0026 §4)


def _health_cause(health: EvaluatorHealth | None) -> DataStopCause | None:
    # Sin ninguna salud todavía, como en la historia descargada, la política solo mira la
    # antigüedad de los datos (precisión del PR 4c de ADR-0024 §12).
    if health is None:
        return None
    if "connection_lost" in health.open_condition_types:
        return "connection_lost"
    if "event_gap_unresolved" in health.open_condition_types:
        return "event_gap_unresolved"
    if health.pending_continuity:
        return "pending_continuity"
    return None if health.service_health == "healthy" else "health_not_healthy"


def _primary_cause(
    data_cause: DataStopCause | None, manual: Sequence[ManualStopCause]
) -> StopCause | None:
    active: set[str] = set(manual)
    if data_cause is not None:
        active.add(data_cause)
    return next((cause for cause in _STOP_ORDER if cause in active), None)


def _applied_cost(definition: Mapping[str, Any], quoted: str, cost_scale: str) -> str:
    scale = parse_fixed(cost_scale)
    amount = parse_fixed(quoted)
    if _is_multiplier(definition):
        return format_fixed(fixed_product(amount, scale))
    # El pago pasa a `2·apuesta − cost_scale·(2·apuesta − pago)`, y nunca menos que la apuesta.
    stake = parse_fixed(definition["position"]["stake"])
    double = stake * 2
    payout = double - fixed_product(scale, double - amount)
    return format_fixed(stake if payout < stake else payout)


def _check_candle_prices(candle: EvaluatorCandle | EvaluatorDerivCandle) -> None:
    for value in (candle.open, candle.high, candle.low, candle.close):
        decimal_to_binary64(value)
    open_ = parse_fixed(candle.open)
    high = parse_fixed(candle.high)
    low = parse_fixed(candle.low)
    close = parse_fixed(candle.close)
    if low <= 0 or high < max(open_, close) or low > min(open_, close):
        raise ValueError(
            "Los precios de la vela son positivos y su máximo y su mínimo la contienen."
        )


class DaySchedule(Protocol):
    """El horario de un día UTC, como lo guardan el evaluador y el anfitrión."""

    @property
    def date(self) -> str: ...

    @property
    def intervals(self) -> tuple[tuple[int, int], ...]: ...


def data_age_limit(definition: Mapping[str, Any]) -> int:
    """La antigüedad máxima de los datos de la estrategia, con el intervalo de su temporalidad
    (ADR-0022 §7): desde el último dato usado, el primer milisegundo después la detiene."""
    market = definition["market"]
    return int(definition["data_policy"]["max_data_age_ms"]) + _TIMEFRAME_MS[market["timeframe"]]


def _schedule_of[S: DaySchedule](schedules: Sequence[S], day: int) -> S | None:
    date = _date_of(day)
    return next((item for item in schedules if item.date == date), None)


def _status_at(
    schedules: Sequence[DaySchedule], instant_ms: int
) -> Literal["open", "closed", "unknown"]:
    schedule = _schedule_of(schedules, _day_of(instant_ms))
    if schedule is None:
        return "unknown"
    if any(start <= instant_ms < end for start, end in schedule.intervals):
        return "open"
    return "closed"


def _reopen_at(schedules: Sequence[DaySchedule], instant_ms: int) -> int | None:
    """El inicio del intervalo abierto en `instant_ms`, si el milisegundo anterior el mercado
    estaba cerrado según el horario guardado."""
    schedule = _schedule_of(schedules, _day_of(instant_ms))
    if schedule is None:
        return None
    interval = next(
        ((start, end) for start, end in schedule.intervals if start <= instant_ms < end), None
    )
    if interval is None:
        return None
    return interval[0] if _status_at(schedules, interval[0] - 1) == "closed" else None


class DeadlinePlan:
    """Lo que `policy_deadline` saca de unos horarios, para no recorrerlos en cada plazo: el
    anfitrión pide uno con cada evento y sus horarios cambian pocas veces al día. Los horarios no
    cambian mientras se usa."""

    __slots__ = ("_boundaries", "_by_date")

    def __init__(self, schedules: Sequence[DaySchedule]) -> None:
        boundaries: set[int] = set()
        for schedule in schedules:
            for start, end in schedule.intervals:
                boundaries.update((start, end))
        self._boundaries = sorted(boundaries)
        # El primero de cada día, como `_schedule_of`.
        self._by_date: dict[str, tuple[tuple[int, int], ...]] = {}
        for schedule in schedules:
            self._by_date.setdefault(schedule.date, tuple(schedule.intervals))

    def _open_interval(self, instant_ms: int) -> tuple[int, int] | Literal[False] | None:
        """El intervalo abierto en `instant_ms`, `None` si el horario de su día lo da cerrado y
        `False` si no hay horario de su día."""
        intervals = self._by_date.get(_date_of(_day_of(instant_ms)))
        if intervals is None:
            return False
        return next(((start, end) for start, end in intervals if start <= instant_ms < end), None)

    def span(self, now_ms: int) -> tuple[int, bool, int | None]:
        """Lo que `deadline` saca de `now_ms` sin el último dato: el siguiente día UTC o el
        siguiente cambio del horario, el que llegue antes; si el horario da abierto el mercado en
        `now_ms`; y, entonces, el inicio de su intervalo si el milisegundo anterior estaba cerrado
        (`_reopen_at`). Es lo mismo para cualquier instante desde `now_ms` hasta antes de ese
        límite, porque ni el día ni el horario cambian entre ellos: el anfitrión lo usa para un
        tramo de ticks (`buoh_research.host.StrategyHost.step_block`)."""
        best = (_day_of(now_ms) + 1) * _DAY_MS
        boundaries = self._boundaries
        index = bisect.bisect_right(boundaries, now_ms)
        if index < len(boundaries) and boundaries[index] < best:
            best = boundaries[index]
        interval = self._open_interval(now_ms)
        if not interval:
            return best, False, None
        # `_reopen_at`: el inicio del intervalo, si el milisegundo anterior estaba cerrado.
        return best, True, interval[0] if self._open_interval(interval[0] - 1) is None else None

    def deadline(self, now_ms: int, last_data_ms: int | None, max_age_ms: int) -> int:
        best, open_, reopen = self.span(now_ms)
        if open_:
            bases = [value for value in (last_data_ms, reopen) if value is not None]
            extra = []
            if bases:
                extra.append(max(bases) + max_age_ms + 1)
            if reopen is not None:
                extra.append(reopen + max_age_ms + 1)
            for value in extra:
                if now_ms < value < best:
                    best = value
        return best


def policy_deadline(
    schedules: Sequence[DaySchedule], now_ms: int, last_data_ms: int | None, max_age_ms: int
) -> int | None:
    """El próximo plazo después del último evento, en `now_ms` (`nextDeadline`): el siguiente día
    UTC, el siguiente cambio del horario guardado, el primer milisegundo con los datos más viejos
    que su máximo y el fin de la gracia de una reapertura. Depende de los horarios, del último dato
    usado y de la antigüedad máxima, no de las reglas ni de la posición, así que el anfitrión lo
    calcula sin evaluar la estrategia (PR 4b de ADR-0023 §14), con un `DeadlinePlan` por horarios.
    El siguiente día UTC siempre es futuro, así que siempre hay un plazo."""
    return DeadlinePlan(schedules).deadline(now_ms, last_data_ms, max_age_ms)


def _place_of(ref: ObservationRef, source_time_ms: int) -> EvaluatorPlace:
    return EvaluatorPlace(
        sequence=ref.sequence,
        log_number=ref.log_number,
        observation_id=ref.observation_id,
        source_time_ms=source_time_ms,
    )


class _Evaluator:
    """El estado de `evaluator.ts` y sus pasos, sobre las reglas ya calculadas de la serie."""

    def __init__(
        self,
        definition: Mapping[str, Any],
        execution: EvaluatorExecution,
        rules: RuleSeries,
    ) -> None:
        self.definition = definition
        self.execution = execution
        self.rules = rules
        market = definition["market"]
        self.candles = market["data"] == "deriv_candles"
        self.interval = _TIMEFRAME_MS[market["timeframe"]]
        self.max_age = data_age_limit(definition)
        self.point = -1
        self.last_instant_ms: int | None = None
        self.window: Literal["before", "open", "closed"] = "before"
        self.window_to_ms: int | None = None
        self.last_data: _LastData | None = None
        self.profile = EvaluatorProfile(
            id=market["quality_profile_id"], sha256=market["quality_profile_sha256"]
        )
        self.health: EvaluatorHealth | None = None
        self.health_degraded_while_closed = False
        self.schedules: list[_Schedule] = []
        self.offer: _Offer | None = None
        self.quote: EvaluatorQuote | None = None
        self.data_cause: DataStopCause | None = None
        self.manual_causes: list[ManualStopCause] = []
        self.stop_cause: StopCause | None = None
        self.engine_unavailable_until_ms: int | None = None
        self.pending: _Pending | None = None
        self.position: _OpenPosition | None = None
        self.position_count = 0
        self.last_entry_decision_ms: int | None = None
        self.entries_today = (-1, 0)
        self.realized_cents = 0
        self.drawdown: DrawdownState = initial_drawdown_state(0)
        self.decisions: list[EvaluatorDecision] = []

    # -- El horario (ADR-0021 §3; ADR-0024 §4)

    def _schedule_of(self, day: int) -> _Schedule | None:
        return _schedule_of(self.schedules, day)

    def _status_at(self, instant_ms: int) -> Literal["open", "closed", "unknown"]:
        return _status_at(self.schedules, instant_ms)

    def _reopen_at(self, instant_ms: int) -> int | None:
        return _reopen_at(self.schedules, instant_ms)

    def _overlaps_hours(self, from_ms: int, to_ms: int) -> bool:
        """Si un intervalo sin datos `(desde, hasta)` se solapa con el horario; sin horario, sí."""
        if not to_ms - from_ms > 1:
            return False
        for day in range(_day_of(from_ms + 1), _day_of(to_ms - 1) + 1):
            schedule = self._schedule_of(day)
            if schedule is None:
                return True
            if any(start < to_ms and end > from_ms + 1 for start, end in schedule.intervals):
                return True
        return False

    def _prune_schedules(self, instant_ms: int) -> None:
        """Los horarios que sirven: desde el día anterior, o desde la entrada de la posición."""
        keep_from = _day_of(instant_ms) - 1
        if self.position is not None:
            keep_from = min(keep_from, _day_of(self.position.entry_place.source_time_ms))
        first = _date_of(keep_from)
        self.schedules = [item for item in self.schedules if item.date >= first]

    # -- La política

    def _policy_at(self, instant_ms: int) -> _Policy:
        status = self._status_at(instant_ms)
        if status == "unknown":
            return _Policy(data_cause=self.data_cause, block_cause="schedule_unknown")
        if status == "closed":
            return _Policy(data_cause=self.data_cause, block_cause="market_closed")
        reopen = self._reopen_at(instant_ms)
        in_grace = reopen is not None and instant_ms <= reopen + self.max_age
        bases = [value for value in (self._last_time(), reopen) if value is not None]
        stale = not bases or not instant_ms - max(bases) <= self.max_age
        # Las velas de Deriv no tienen salud en vivo: un tramo sin datos las detiene por datos
        # viejos (ADR-0024 §5).
        health = None if self.candles else _health_cause(self.health)
        if health is not None and in_grace and self.health_degraded_while_closed:
            return _Policy(data_cause=self.data_cause, block_cause="market_closed")
        if health is not None:
            return _Policy(data_cause=health, block_cause=None)
        return _Policy(data_cause="data_stale" if stale else None, block_cause=None)

    def _last_time(self) -> int | None:
        return None if self.last_data is None else self.last_data.time_ms

    def _emit(
        self,
        decision: Literal["entrar", "salir", "liquidar", "omitir", "detener", "reanudar"],
        cause: str,
        instant_ms: int,
        place: EvaluatorPlace | None,
        **fields: Any,
    ) -> None:
        """Solo hay decisiones con la ventana abierta (ADR-0024 §3)."""
        if self.window != "open":
            return
        self.decisions.append(
            EvaluatorDecision(
                decision=decision,
                cause=cause,
                instant_ms=instant_ms,
                place=place,
                profile=self.profile,
                **fields,
            )
        )

    def _apply_policy(
        self,
        instant_ms: int,
        place: EvaluatorPlace | None,
        resume_cause: Literal["data_policy_met", "owner_resume"] = "data_policy_met",
    ) -> _Policy:
        policy = self._policy_at(instant_ms)
        before = self.stop_cause
        after = _primary_cause(policy.data_cause, self.manual_causes)
        self.data_cause = policy.data_cause
        self.stop_cause = after
        if after is not None and after != before:
            self._emit("detener", after, instant_ms, place)
            if before is None:
                self._omit_pending(after, instant_ms, place)
        elif after is None and before is not None:
            self._emit("reanudar", resume_cause, instant_ms, place)
        return policy

    def _omit_pending(
        self, cause: OmitCause, instant_ms: int, place: EvaluatorPlace | None
    ) -> None:
        if self.pending is None:
            return
        self.pending = None
        self._emit("omitir", cause, instant_ms, place, omitted="entrar")

    def _latch(self, cause: ManualStopCause) -> None:
        if cause not in self.manual_causes:
            self.manual_causes.append(cause)

    def _mark(self) -> int:
        if self.position is None:
            return 0
        return position_mark_cents(self.position.state) or 0

    def _settle(
        self,
        close: PositionClose,
        exit_place: EvaluatorPlace,
        instant_ms: int,
        decision_place: EvaluatorPlace | None,
        at_window_close: bool,
    ) -> None:
        """Liquida y suma el resultado a la curva (§5)."""
        open_ = self.position
        if open_ is None:
            return
        position = EvaluatorPosition(
            position_number=open_.number,
            contract=_contract(self.definition),
            purchase_ms=open_.purchase_ms,
            entry_place=open_.entry_place,
            entry_price=open_.state.entry_price,
            exit_cause=close.cause,
            exit_place=exit_place,
            exit_price=close.exit_price,
            result_cents=close.result_cents,
            won=close.won,
            costs=open_.costs,
            offer_basis=open_.offer_basis,
            estimated=open_.estimated,
            liquidated_at_window_close=at_window_close,
        )
        self.position = None
        self.realized_cents += close.result_cents
        self._emit(
            "liquidar",
            close.cause,
            instant_ms,
            decision_place,
            position=position,
            position_number=open_.number,
            result_cents=close.result_cents,
        )

    def _mark_drawdown(self) -> None:
        if self.window != "open":
            return
        step = step_drawdown(self.drawdown, self.realized_cents + self._mark())
        self.drawdown = step.state
        position = self.definition["position"]
        if drawdown_reached(
            step.drawdown_cents, position["max_drawdown_percent"], position["initial_capital"]
        ):
            self._latch("max_drawdown")

    def _entry_obstacle(self, instant_ms: int, purchase_ms: int) -> OmitCause | None:
        """Lo que haría que Deriv no aceptara la señal o que no se abra (ADR-0024 §3 a §6)."""
        if self.offer is None or self.offer.offered is not True:
            return "contract_not_offered"
        if self.quote is None:
            raise ValueError(
                "Falta la cotización del contrato: el anfitrión la pasa antes de la ventana."
            )
        contract = _contract(self.definition)
        if "multiplier" in contract:
            commission = parse_fixed(self.quote.amount)
            stop_loss = contract["stop_loss"]
            if stop_loss is not None and parse_fixed(stop_loss) < commission + _STOP_LOSS_MARGIN:
                return "stop_loss_below_minimum"
            take_profit = contract["take_profit"]
            if take_profit is not None and parse_fixed(take_profit) < _TAKE_PROFIT_MINIMUM:
                return "take_profit_below_minimum"
        signals = self.definition["signals"]
        if (
            self.last_entry_decision_ms is not None
            and instant_ms - self.last_entry_decision_ms
            < signals["min_seconds_between_entries"] * 1000
        ):
            return "min_seconds_between_entries"
        day, count = self.entries_today
        if day == _day_of(instant_ms) and count >= signals["max_entries_per_day"]:
            return "max_entries_per_day"
        if self._status_at(purchase_ms) == "closed":
            return "market_closed"
        if "duration" in contract and contract["duration"]["duration_unit"] != "t":
            unit = 1000 if contract["duration"]["duration_unit"] == "s" else _MINUTE_MS
            expiry = purchase_ms + contract["duration"]["duration"] * unit
            # Con velas de Deriv, la vela que termina en el cierre de la ventana llega fuera de
            # ella: un sube/baja que vencería en el cierre tampoco se abre.
            to_ms = self.window_to_ms
            if to_ms is not None and (expiry >= to_ms if self.candles else expiry > to_ms):
                return "window_closing"
            # Solo un vencimiento con el mercado cerrado según el horario guardado.
            if self._status_at(expiry) == "closed":
                return "market_closed"
        return None

    # -- Evaluar

    def evaluate(self, event: EvaluatorEvent) -> EvaluatorStep:
        instant = _check_time(event.instant_ms, "El instante")
        if self.last_instant_ms is not None and instant < self.last_instant_ms:
            raise ValueError("Los eventos llegan en el orden de su instante.")
        self.last_instant_ms = instant
        self.decisions = []
        if self.window == "closed":
            return EvaluatorStep(decisions=(), next_deadline=None)
        if self.candles and event.kind not in _CANDLE_EVENTS:
            raise ValueError(
                "Con velas de Deriv, que no van a shadow ni tienen salud en vivo, no hay eventos "
                f"{event.kind}."
            )
        if not self.candles and isinstance(event, DerivCandleEvent):
            raise ValueError("Una estrategia sobre ticks no recibe velas de Deriv.")
        self._prune_schedules(instant)
        match event:
            case TickEvent():
                self._on_tick(event)
            case DerivCandleEvent():
                self._on_deriv_candle(event)
            case HealthEvent():
                self._on_health(event)
            case ScheduleEvent():
                self._on_schedule(event)
            case OfferEvent():
                self.offer = _Offer(offered=event.offered, basis=event.basis)
                self._apply_policy(instant, None)
            case QuoteEvent():
                parse_fixed(event.quote.amount)
                self.quote = event.quote
                self._apply_policy(instant, None)
            case TimeEvent():
                self._apply_policy(instant, None)
            case WindowOpenEvent():
                self._on_window_open(event)
            case WindowCloseEvent():
                self._on_window_close(instant)
            case ResumeEvent():
                had_drawdown = "max_drawdown" in self.manual_causes
                self.manual_causes = []
                if had_drawdown:
                    # La caída se vuelve a contar desde el resultado de este instante (ADR-0026 §4).
                    self.drawdown = initial_drawdown_state(self.realized_cents + self._mark())
                self._apply_policy(instant, None, "owner_resume")
            case PauseEvent() | IntegrityEvent():
                self._latch(event.cause)
                self._apply_policy(instant, None)
            case EngineUnavailableEvent():
                self._on_engine_unavailable(event)
        return EvaluatorStep(decisions=tuple(self.decisions), next_deadline=self.next_deadline())

    def _on_health(self, event: HealthEvent) -> None:
        health = event.health
        if health.service_health not in _SERVICE_HEALTH:
            raise ValueError("La salud no es de HealthReport.")
        # La degradación empieza al pasar de `healthy`, o de ninguna, a otra salud; un cambio entre
        # dos saludes degradadas conserva cuándo empezó (precisión de ADR-0026 §4).
        degraded = _health_cause(health) is not None
        was_degraded = self.health is not None and _health_cause(self.health) is not None
        while_closed = (
            self.health_degraded_while_closed
            if was_degraded
            else self._status_at(event.instant_ms) != "open"
        )
        self.health = health
        self.health_degraded_while_closed = degraded and while_closed
        if health.service_health == "failed" and health.failure is not None:
            self._latch(health.failure)
        self._apply_policy(event.instant_ms, None)

    def _on_schedule(self, event: ScheduleEvent) -> None:
        intervals: list[tuple[int, int]] = []
        for start, end in event.intervals:
            _check_time(start, "El inicio del intervalo")
            _check_time(end, "El fin del intervalo")
            if not start < end:
                raise ValueError("Un intervalo del horario no puede estar vacío.")
            intervals.append((start, end))
        if not isinstance(event.date, str) or _DATE.fullmatch(event.date) is None:
            raise ValueError("El día del horario es AAAA-MM-DD.")
        schedules = [item for item in self.schedules if item.date != event.date]
        schedules.append(_Schedule(date=event.date, intervals=tuple(intervals)))
        schedules.sort(key=lambda item: item.date)
        self.schedules = schedules
        self._prune_schedules(event.instant_ms)
        self._apply_policy(event.instant_ms, None)

    def _on_window_open(self, event: WindowOpenEvent) -> None:
        instant = event.instant_ms
        if self.window != "before":
            raise ValueError("La ventana se abre una sola vez.")
        if event.window_to_ms is None and self.candles:
            raise ValueError("Con velas de Deriv, la ventana se cierra: no van a shadow.")
        if event.window_to_ms is not None:
            _check_time(event.window_to_ms, "El cierre de la ventana")
            if not event.window_to_ms > instant:
                raise ValueError("La ventana no puede estar vacía.")
        self._apply_policy(instant, None)
        self.window = "open"
        self.window_to_ms = event.window_to_ms
        if self.stop_cause is not None:
            self._emit("detener", self.stop_cause, instant, None)

    def _on_engine_unavailable(self, event: EngineUnavailableEvent) -> None:
        instant = event.instant_ms
        _check_time(event.until_ms, "La vuelta del motor")
        if event.until_ms < instant:
            raise ValueError("La vuelta del motor no es anterior al instante.")
        self.engine_unavailable_until_ms = event.until_ms
        self._omit_pending("engine_unavailable", instant, None)
        if self.position is not None:
            self.position = dataclasses.replace(
                self.position, state=defer_tick_sales(self.position.state, event.until_ms)
            )
        self._apply_policy(instant, None)

    def _apply_profile(self, profile: DataProfile) -> None:
        """Un perfil que no es el declarado ni equivalente la detiene hasta una reanudación (§7)."""
        market = self.definition["market"]
        declared = (
            profile.id == market["quality_profile_id"]
            and profile.sha256 == market["quality_profile_sha256"]
        )
        self.profile = EvaluatorProfile(id=profile.id, sha256=profile.sha256)
        if not declared and not profile.equivalent:
            self._latch("profile_mismatch")

    def _next_point(self) -> int:
        self.point += 1
        if self.point >= self.rules.entry.size:
            raise ValueError("La serie de los indicadores no tiene este punto.")
        return self.point

    def _step_position(self, tick: EvaluatorTick, place: EvaluatorPlace, instant_ms: int) -> None:
        open_ = self.position
        if open_ is None:
            return
        state = open_.state
        estimated = open_.estimated
        previous = self.last_data
        if tick.after_unrecorded and previous is not None and not estimated:
            from_ms = previous.time_ms
            to_ms = tick.source_time_ms
            if self._overlaps_hours(from_ms, to_ms):
                if isinstance(state, TickCallPutState) and state.expiry_ms is not None:
                    estimated = from_ms < state.expiry_ms < to_ms
                else:
                    estimated = True
        expiry_before = (
            state.expiry_ms
            if isinstance(state, TickCallPutState) and state.expiry_ms is not None
            else None
        )
        step = step_tick_position(
            state,
            PositionTick(
                price=tick.price,
                source_time_ms=tick.source_time_ms,
                from_recovery=tick.origin == "history_recovery",
            ),
        )
        at_or_before = (
            place
            if expiry_before is not None and tick.source_time_ms <= expiry_before
            else open_.place_at_or_before_expiry
        )
        self.position = dataclasses.replace(
            open_,
            estimated=estimated,
            last_place=place,
            place_at_or_before_expiry=at_or_before,
            state=step.state,
        )
        if step.close is not None:
            exit_place = (
                open_.place_at_or_before_expiry
                if step.close.cause == "expiry" and expiry_before is not None
                else place
            )
            self._settle(step.close, exit_place, instant_ms, place, False)

    def _on_tick(self, event: TickEvent) -> None:
        tick, instant = event.tick, event.instant_ms
        _check_time(tick.source_time_ms, "La hora de la fuente")
        decimal_to_binary64(tick.price)
        if self.last_data is not None and tick.source_time_ms < self.last_data.time_ms:
            raise ValueError("Los ticks llegan en el orden de su hora de la fuente.")
        if tick.origin not in ("stream", "history_recovery", "history_download"):
            raise ValueError("El origen del tick no existe.")
        if self.interval == 0 and event.closed_candle is not None:
            raise ValueError("Con la temporalidad tick no hay velas.")
        place = _place_of(tick.place, tick.source_time_ms)
        self._apply_profile(event.profile)

        # 1. La posición abierta sigue con cada tick, también detenida (§7).
        self._step_position(tick, place, instant)
        self.last_data = _LastData(price=tick.price, time_ms=tick.source_time_ms, place=place)
        self._mark_drawdown()

        # 2. La política, con el tick ya usado: un dato fresco la reanuda y decide con él.
        self._apply_policy(instant, place)

        # 3. La señal pendiente: vence o abre en su tick de entrada (ADR-0024 §3 y §6).
        pending = self.pending
        if pending is not None and tick.origin != "history_recovery":
            if pending.expires_ms is not None and tick.source_time_ms > pending.expires_ms:
                self._omit_pending("signal_expired", instant, place)
            elif tick.source_time_ms >= pending.purchase_ms:
                self._open_position(pending, tick, place, instant)
        # Una entrada que cierra al abrir puede llevar la caída a su tope: la política otra vez.
        policy = self._apply_policy(instant, place)

        # 4. Los indicadores, con cada tick o con la vela que cierra, siempre (§7).
        candle = event.closed_candle
        if self.interval == 0:
            point = self._next_point()
        elif candle is not None:
            if (
                candle.end_ms - candle.start_ms != self.interval
                or candle.start_ms % self.interval != 0
            ):
                raise ValueError("La vela no es de la temporalidad de la estrategia.")
            if tick.source_time_ms < candle.end_ms:
                raise ValueError("La vela la cierra el primer tick de un intervalo posterior.")
            point = self._next_point()
        else:
            return

        # 5. Decide, si está en la ventana (ADR-0024 §3).
        self._decide(instant, place, policy, candle is not None and candle.incomplete, point)

    def _on_deriv_candle(self, event: DerivCandleEvent) -> None:
        """Con velas de Deriv (§5 y ADR-0024 §6): el mismo orden que con un tick, con la vela de 1
        minuto que llega en su fin. La señal pendiente entra con la apertura de la primera que
        llega, sin latencia."""
        candle, closed, instant = event.candle, event.closed_candle, event.instant_ms
        if candle is None and closed is None:
            raise ValueError(
                "El evento trae la vela de 1 minuto, el agregado que cierra o los dos."
            )
        if self.interval == _MINUTE_MS and (candle is None or closed is not None):
            raise ValueError("Con 1 minuto, el evento trae su vela de 1 minuto y ningún agregado.")
        if candle is not None:
            _check_time(candle.start_ms, "El inicio de la vela")
            if (
                candle.end_ms != instant
                or candle.end_ms - candle.start_ms != _MINUTE_MS
                or candle.start_ms % _MINUTE_MS != 0
            ):
                raise ValueError("La vela de Deriv es de 1 minuto, alineada, y llega en su fin.")
            _check_candle_prices(candle)
            if self.last_data is not None and candle.start_ms < self.last_data.time_ms:
                raise ValueError("Las velas llegan en orden y sin solaparse.")
        if closed is not None:
            if (
                closed.end_ms != instant
                or closed.end_ms - closed.start_ms != self.interval
                or closed.start_ms % self.interval != 0
            ):
                raise ValueError(
                    "El agregado es de la temporalidad de la estrategia y cierra en su fin."
                )
            _check_candle_prices(closed)
        self._apply_profile(event.profile)

        # 1. La posición abierta recibe la vela, también detenida (§7).
        if candle is not None:
            place = _place_of(candle.place, candle.start_ms)
            self._step_candle(candle, place, instant)
            self.last_data = _LastData(price=candle.close, time_ms=candle.end_ms, place=place)
            self._mark_drawdown()
        else:
            # Un agregado sin la vela de su último minuto lo decide la última vela usada.
            last = self.last_data
            if last is None or closed is None or last.time_ms <= closed.start_ms:
                raise ValueError("Un agregado cierra después de alguna de sus velas de 1 minuto.")
            place = last.place

        # 2. La política, con la vela ya usada.
        self._apply_policy(instant, place)

        # 3. La señal pendiente entra con la apertura de esta vela, salvo un sube/baja que ya
        # habría vencido (ADR-0024 §6).
        pending = self.pending
        if pending is not None and candle is not None:
            contract = _contract(self.definition)
            if (
                "duration" in contract
                and candle.start_ms
                >= pending.purchase_ms + contract["duration"]["duration"] * _MINUTE_MS
            ):
                self._omit_pending("signal_expired", instant, place)
            else:
                self._open_candle(pending, candle, place, instant)
        policy = self._apply_policy(instant, place)

        # 4. Los indicadores, con la vela de 1 minuto o con el agregado que cierra.
        if (candle if self.interval == _MINUTE_MS else closed) is None:
            return
        point = self._next_point()

        # 5. Decide, si está en la ventana.
        self._decide(instant, place, policy, closed is not None and closed.incomplete, point)

    def _step_candle(
        self, candle: EvaluatorDerivCandle, place: EvaluatorPlace, instant_ms: int
    ) -> None:
        open_ = self.position
        if open_ is None:
            return
        state = open_.state
        expiry = state.expiry_ms if isinstance(state, CandleCallPutState) else None
        estimated = open_.estimated
        previous = self.last_data
        # El intervalo sin datos va del fin de la vela usada anterior a la apertura de esta. Un
        # sube/baja solo es estimado si dentro falta la vela que termina en su vencimiento.
        if (
            candle.after_unrecorded
            and previous is not None
            and not estimated
            and self._overlaps_hours(previous.time_ms - 1, candle.start_ms)
        ):
            estimated = expiry is None or previous.time_ms < expiry <= candle.start_ms
        step = step_candle_position(
            state,
            PositionCandle(
                open=candle.open,
                high=candle.high,
                low=candle.low,
                close=candle.close,
                start_ms=candle.start_ms,
                end_ms=candle.end_ms,
            ),
        )
        at_or_before = (
            place
            if expiry is not None and candle.end_ms <= expiry
            else open_.place_at_or_before_expiry
        )
        self.position = dataclasses.replace(
            open_,
            estimated=estimated,
            last_place=place,
            place_at_or_before_expiry=at_or_before,
            state=step.state,
        )
        if step.close is not None:
            exit_place = at_or_before if step.close.cause == "expiry" else place
            self._settle(step.close, exit_place, instant_ms, place, False)

    def _decide(
        self,
        instant_ms: int,
        place: EvaluatorPlace,
        policy: _Policy,
        incomplete: bool,
        point: int,
    ) -> None:
        """La salida por reglas de la posición abierta o la entrada, cada una omitida con su causa
        si no se puede dar (ADR-0024 §3)."""
        if self.window != "open":
            return
        block: OmitCause | None
        if (
            self.engine_unavailable_until_ms is not None
            and instant_ms < self.engine_unavailable_until_ms
        ):
            block = "engine_unavailable"
        elif self.stop_cause is not None:
            block = self.stop_cause
        elif policy.block_cause is not None:
            block = policy.block_cause
        else:
            block = "candle_incomplete" if incomplete else None
        open_ = self.position
        if open_ is not None:
            state = open_.state
            sellable = isinstance(state, CandleMultiplierState) or (
                isinstance(state, TickMultiplierState) and state.sale_at_ms is None
            )
            if self.definition["exit"] is not None and sellable and self.rules.exit[point]:
                if block is not None:
                    self._emit("omitir", block, instant_ms, place, omitted="salir")
                elif isinstance(state, TickMultiplierState):
                    self.position = dataclasses.replace(
                        open_, state=request_tick_sale(state, place.source_time_ms)
                    )
                    self._emit(
                        "salir", "exit_rule", instant_ms, place, position_number=open_.number
                    )
                else:
                    # Con velas de Deriv, sale con el cierre de la vela en que se decide.
                    self._emit(
                        "salir", "exit_rule", instant_ms, place, position_number=open_.number
                    )
                    step = sell_candle_position_at_close(state)
                    if step.close is not None:
                        self._settle(step.close, open_.last_place, instant_ms, place, False)
            return
        if not self.rules.entry[point]:
            return
        if block is not None:
            self._emit("omitir", block, instant_ms, place, omitted="entrar")
            return
        if self.pending is not None:
            self._emit("omitir", "signal_pending", instant_ms, place, omitted="entrar")
            return
        # Con velas de Deriv, la compra es el fin de la vela que decide, sin latencia ni
        # vencimiento de la señal: entra con la apertura de la vela siguiente (§5).
        purchase_ms = (
            instant_ms if self.candles else place.source_time_ms + self.execution.latency_ms
        )
        obstacle = self._entry_obstacle(instant_ms, purchase_ms)
        if obstacle is not None:
            self._emit("omitir", obstacle, instant_ms, place, omitted="entrar")
            return
        expires_ms = (
            None if self.candles else purchase_ms + self.definition["signals"]["signal_expiry_ms"]
        )
        offer, quote = self.offer, self.quote
        self.pending = _Pending(
            decision_ms=instant_ms,
            deciding_source_time_ms=place.source_time_ms,
            purchase_ms=purchase_ms,
            expires_ms=expires_ms,
            at_purchase=(
                (quote, offer.basis)
                if self.candles and offer is not None and quote is not None
                else None
            ),
        )
        self._emit(
            "entrar",
            "entry_rule",
            instant_ms,
            place,
            contract=_contract(self.definition),
            purchase_ms=purchase_ms,
            signal_expires_ms=expires_ms,
        )

    def _start_position(
        self,
        pending: _Pending,
        *,
        place: EvaluatorPlace,
        state: PositionState,
        quote: EvaluatorQuote,
        offer_basis: Literal["offer", "first_offer_backwards"],
        applied: str,
        estimated: bool,
    ) -> None:
        """Abre la posición de la señal pendiente, que cuenta en los límites de frecuencia."""
        day = _day_of(pending.decision_ms)
        previous_day, count = self.entries_today
        self.entries_today = (day, count + 1) if previous_day == day else (day, 1)
        number = self.position_count
        self.last_entry_decision_ms = pending.decision_ms
        self.pending = None
        self.position = _OpenPosition(
            number=number,
            state=state,
            purchase_ms=pending.purchase_ms,
            entry_place=place,
            last_place=place,
            place_at_or_before_expiry=place,
            costs=PositionCosts(
                kind="commission" if _is_multiplier(self.definition) else "payout",
                # El lexema de Deriv puede llevar ceros finales: la posición da el canónico.
                quoted=format_fixed(parse_fixed(quote.amount)),
                applied=applied,
                basis=quote.basis,
                quote=quote.ref,
            ),
            offer_basis=offer_basis,
            estimated=estimated,
        )
        self.position_count = number + 1

    def _costs(self, applied: str) -> dict[str, str]:
        return {"commission": applied} if _is_multiplier(self.definition) else {"payout": applied}

    def _open_position(
        self, pending: _Pending, tick: EvaluatorTick, place: EvaluatorPlace, instant_ms: int
    ) -> None:
        quote, offer = self.quote, self.offer
        if quote is None or offer is None:
            raise ValueError("Falta la cotización o la oferta del contrato al abrir la posición.")
        applied = _applied_cost(self.definition, quote.amount, self.execution.cost_scale)
        step = open_tick_position(
            contract=_contract(self.definition),
            costs=self._costs(applied),
            entry=PositionTick(
                price=tick.price,
                source_time_ms=tick.source_time_ms,
                from_recovery=tick.origin == "history_recovery",
            ),
            latency_ms=self.execution.latency_ms,
            purchase_ms=pending.purchase_ms,
            stake=self.definition["position"]["stake"],
        )
        self._start_position(
            pending,
            place=place,
            state=step.state,
            quote=quote,
            offer_basis=offer.basis,
            applied=applied,
            estimated=False,
        )
        if step.close is not None:
            self._settle(step.close, place, instant_ms, place, False)
        self._mark_drawdown()

    def _open_candle(
        self,
        pending: _Pending,
        candle: EvaluatorDerivCandle,
        place: EvaluatorPlace,
        instant_ms: int,
    ) -> None:
        """Abre con la apertura de la primera vela después de la decisión. Si no empieza en la
        compra, porque faltan velas en medio, el resultado es estimado (ADR-0024 §5)."""
        if pending.at_purchase is None:
            raise ValueError("Falta la cotización de la compra.")
        if candle.start_ms < pending.purchase_ms:
            raise ValueError("La vela de entrada empieza en la compra o después.")
        quote, offer_basis = pending.at_purchase
        applied = _applied_cost(self.definition, quote.amount, self.execution.cost_scale)
        state = open_candle_position(
            contract=_contract(self.definition),
            costs=self._costs(applied),
            entry_open=candle.open,
            entry_start_ms=candle.start_ms,
            purchase_ms=pending.purchase_ms,
            stake=self.definition["position"]["stake"],
        )
        self._start_position(
            pending,
            place=place,
            state=state,
            quote=quote,
            offer_basis=offer_basis,
            applied=applied,
            estimated=candle.start_ms > pending.purchase_ms,
        )
        # La vela de entrada es la primera que recibe la posición; el último dato usado ya es ella.
        self._step_candle(candle, place, instant_ms)
        self._mark_drawdown()

    def _on_window_close(self, instant_ms: int) -> None:
        if self.window != "open":
            raise ValueError("La ventana se cierra después de abrirse.")
        self._omit_pending("window_closing", instant_ms, None)
        open_ = self.position
        if open_ is not None:
            state = open_.state
            candles = isinstance(state, CandleMultiplierState | CandleCallPutState)
            step = (
                liquidate_candle_position(state, instant_ms)
                if candles
                else liquidate_tick_position(state, instant_ms)
            )
            last = self.last_data
            if candles and last is not None and not open_.estimated:
                # Cada vela llega en su fin, así que al cerrar ya se sabe si falta una anterior:
                # la del vencimiento de un sube/baja, o cualquiera desde la última usada en un
                # multiplicador. Dentro del horario, el resultado es estimado (ADR-0024 §5).
                until = (
                    state.expiry_ms
                    if isinstance(state, CandleCallPutState)
                    else (instant_ms - 1) // _MINUTE_MS * _MINUTE_MS
                )
                if last.time_ms < until and self._overlaps_hours(last.time_ms - 1, until):
                    self.position = dataclasses.replace(open_, estimated=True)
            if step.close is not None:
                exit_place = (
                    open_.place_at_or_before_expiry
                    if isinstance(state, CandleCallPutState)
                    or (isinstance(state, TickCallPutState) and state.expiry_ms is not None)
                    else open_.last_place
                )
                self._settle(step.close, exit_place, instant_ms, None, True)
                self._mark_drawdown()
        self.window = "closed"

    def next_deadline(self) -> int | None:
        """El primer instante posterior al último evento en que cambia la política sin que llegue
        nada (precisión de ADR-0024 §3 en ADR-0022 §8): el siguiente día UTC, el siguiente cambio
        del horario guardado, el primer milisegundo con los datos más viejos que su máximo y el
        fin de la gracia de una reapertura."""
        if self.window == "closed" or self.last_instant_ms is None:
            return None
        return policy_deadline(
            self.schedules, self.last_instant_ms, self._last_time(), self.max_age
        )


def evaluate(
    definition: Mapping[str, Any],
    execution: EvaluatorExecution,
    events: Sequence[EvaluatorEvent],
) -> tuple[EvaluatorStep, ...]:
    """Evalúa los eventos de una ventana, en orden, desde el estado inicial.

    `definition` es un `StrategyDefinition`, que se valida con su JSON Schema. Da un paso por
    evento, con sus decisiones y el próximo plazo, como llamar a `evaluate` y a `nextDeadline` de
    TypeScript con cada evento. Rechaza un evento anterior al último, un tick anterior al último
    usado, un evento de otro tipo de datos o una serie que un indicador no acepta.
    """
    _check_definition(definition)
    _check_execution(execution)
    evaluator = _Evaluator(definition, execution, _rules(definition, events))
    return tuple(evaluator.evaluate(event) for event in events)


def evaluate_stream(
    definition: Mapping[str, Any],
    execution: EvaluatorExecution,
    events: Callable[[], Iterable[EvaluatorEvent]],
) -> Iterator[EvaluatorStep]:
    """Los pasos de `evaluate`, sin guardar los eventos ni los pasos (PR 4d1 de ADR-0023 §14).

    `events` da los mismos eventos cada vez que se llama: se recorren dos veces, una para los
    indicadores y otra para los pasos. Valida y rechaza lo mismo que `evaluate`, en el mismo orden,
    al pedir el primer paso.
    """
    _check_definition(definition)
    _check_execution(execution)
    evaluator = _Evaluator(definition, execution, _rules(definition, events()))
    for event in events():
        yield evaluator.evaluate(event)
