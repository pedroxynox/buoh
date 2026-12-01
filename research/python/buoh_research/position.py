"""La posición hipotética de ADR-0022 §5, con sus precisiones de ADR-0024 §3 y §6 y la del PR 3b en
§13, como `packages/strategy-sdk/src/position.ts`. Una posición nunca es una orden (ADR-0002): es
lo que habría pasado con un contrato de Deriv.

Cada importe se calcula primero en binario64, con los núcleos de `buoh_research.position_kernels`,
y si el núcleo no lo decide, cerca de un umbral o de un medio centavo, con los enteros de punto
fijo de `buoh_research.amounts`, que deciden (ADR-0023 §3). Así, los cierres y los resultados son
los de TypeScript.

Con ticks, quien la abre le da el tick de entrada y la hora de la compra; después, cada tick en el
orden de su hora de la fuente. Con velas de Deriv, que solo sirven para investigar, le da las
velas de 1 minuto desde la de la entrada. Cada paso es puro: devuelve otro estado, sin modificar
el anterior, y el cierre si lo hubo. El evaluador (PR 2c de ADR-0023) decide cuándo abrir, cuándo
vender por reglas y qué hacer con un hueco, el mercado cerrado o el fin de la ventana.

A diferencia de TypeScript, el estado guarda el resultado abierto ya en centavos, así que un
resultado abierto que no cabe en centavos enteros seguros falla al abrir o en el paso, y no al
pedir su marca.
"""

import dataclasses
import math
import re
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Final, Literal

from buoh_research import position_kernels as kernels
from buoh_research.amounts import (
    MAX_SAFE_INTEGER,
    cents_to_fixed,
    fixed_product,
    parse_fixed,
)

type PositionCloseCause = Literal[
    "exit_rule",
    "expiry",
    "max_duration",
    "stop_loss",
    "stop_out",
    "take_profit",
    "window_close",
]

_CAUSES: Final[Mapping[int, PositionCloseCause]] = {
    kernels.STOP_OUT: "stop_out",
    kernels.STOP_LOSS: "stop_loss",
    kernels.TAKE_PROFIT: "take_profit",
    kernels.MAX_DURATION: "max_duration",
    kernels.EXIT_RULE: "exit_rule",
}

_MINUTE_MS: Final = 60_000
_STAKE: Final = re.compile(r"[1-9][0-9]*", re.ASCII)


@dataclass(frozen=True, slots=True)
class PositionTick:
    """Un tick que recibe la posición."""

    price: str
    # La hora de la fuente, en milisegundos UTC.
    source_time_ms: int
    # Si lo trajo la recuperación de un hueco: ninguna venta de buoh sale con él (ADR-0024 §6).
    from_recovery: bool


@dataclass(frozen=True, slots=True)
class PositionCandle:
    """Una vela de 1 minuto de Deriv."""

    open: str
    high: str
    low: str
    close: str
    start_ms: int
    end_ms: int


@dataclass(frozen=True, slots=True)
class PositionClose:
    cause: PositionCloseCause
    # El precio de salida, o `None` si una vela de Deriv tocó un umbral y vale el umbral exacto.
    exit_price: str | None
    exit_time_ms: int
    # El resultado, en centavos, redondeado al par (§5).
    result_cents: int
    # En un sube/baja, si ganó.
    won: bool | None = None


@dataclass(frozen=True, slots=True)
class _Amount:
    """Un importe con sus dos escrituras: en punto fijo, que decide, y en binario64."""

    fixed: int
    binary64: float


def _amount(value: str) -> _Amount:
    fixed = parse_fixed(value)
    # `float` redondea al más cercano, como `Number()`; un valor enorme da un infinito, que los
    # núcleos de un multiplicador no deciden.
    return _Amount(fixed=fixed, binary64=float(value))


def _positive(value: str, name: str) -> _Amount:
    amount = _amount(value)
    if amount.fixed <= 0:
        raise ValueError(f"{name} es mayor que cero.")
    return amount


def _non_negative(value: str, name: str) -> _Amount:
    amount = _amount(value)
    if amount.fixed < 0:
        raise ValueError(f"{name} no puede ser negativo.")
    return amount


def _check_time(value: int, name: str) -> None:
    if not isinstance(value, int) or isinstance(value, bool) or not 0 <= value <= MAX_SAFE_INTEGER:
        raise ValueError(f"{name} es un entero de milisegundos no negativo.")


@dataclass(frozen=True, slots=True)
class _Multiplier:
    """Lo que la posición usa de un contrato `MULTUP` o `MULTDOWN` de `StrategyDefinition`."""

    up: bool
    multiplier: int
    max_duration_ms: int
    stop_loss: _Amount | None
    take_profit: _Amount | None


@dataclass(frozen=True, slots=True)
class _CallPut:
    """Lo que la posición usa de un contrato `CALL` o `PUT` de `StrategyDefinition`."""

    call: bool
    duration: int
    unit: Literal["t", "s", "m"]

    def length_ms(self) -> int | None:
        if self.unit == "t":
            return None
        return self.duration * (1000 if self.unit == "s" else _MINUTE_MS)


def _contract(contract: Mapping[str, object]) -> _Multiplier | _CallPut:
    """El contrato de una definición ya validada con su JSON Schema (`buoh_research.contracts`)."""
    kind = contract.get("contract_type")
    if kind in ("MULTUP", "MULTDOWN"):
        multiplier = contract.get("multiplier")
        duration = contract.get("max_duration_ms")
        if not isinstance(multiplier, int) or isinstance(multiplier, bool) or multiplier < 1:
            raise ValueError("El multiplicador es un entero mayor que cero.")
        if not isinstance(duration, int) or isinstance(duration, bool) or duration < 1:
            raise ValueError("El tiempo máximo es un entero de milisegundos mayor que cero.")

        def limit(name: str) -> _Amount | None:
            value = contract.get(name)
            if value is None:
                return None
            if not isinstance(value, str):
                raise ValueError(f"{name} es un importe o null.")
            return _positive(value, name)

        return _Multiplier(
            up=kind == "MULTUP",
            multiplier=multiplier,
            max_duration_ms=duration,
            stop_loss=limit("stop_loss"),
            take_profit=limit("take_profit"),
        )
    if kind in ("CALL", "PUT"):
        duration = contract.get("duration")
        if not isinstance(duration, Mapping):
            raise ValueError("Un sube/baja lleva su duración.")
        length = duration.get("duration")
        unit = duration.get("duration_unit")
        if not isinstance(length, int) or isinstance(length, bool) or length < 1:
            raise ValueError("La duración es un entero mayor que cero.")
        if unit not in ("t", "s", "m"):
            raise ValueError("La unidad de la duración es t, s o m.")
        return _CallPut(call=kind == "CALL", duration=length, unit=unit)
    raise ValueError("El contrato no es MULTUP, MULTDOWN, CALL ni PUT.")


@dataclass(frozen=True, slots=True)
class _Costs:
    """La apuesta y lo que cobra Deriv: la comisión de un multiplicador o el pago de un sube/baja,
    en USD, de la cotización con la misma apuesta (ADR-0021 §3)."""

    stake: _Amount
    cost: _Amount
    # Si los importes caben en los núcleos de binario64: la apuesta y el multiplicador, enteros
    # exactos en binario64.
    fast: bool


def _costs(contract: _Multiplier | _CallPut, costs: Mapping[str, str], stake: str) -> _Costs:
    """La apuesta es un entero de USD, como los 10 de `StrategyDefinition`, para que su producto
    con el cociente de 18 decimales sea exacto. Si Deriv vendería el contrato, con los mínimos de su
    stop loss y de su take profit, lo comprueba el evaluador con la cotización (PR 2c)."""
    if not isinstance(stake, str) or _STAKE.fullmatch(stake) is None:
        raise ValueError("La apuesta es un entero de USD mayor que cero.")
    if isinstance(contract, _Multiplier):
        if "commission" not in costs:
            raise ValueError("Un multiplicador lleva la comisión de su cotización.")
        cost = _non_negative(costs["commission"], "La comisión")
        fast = contract.multiplier <= MAX_SAFE_INTEGER
    else:
        if "payout" not in costs:
            raise ValueError("Un sube/baja lleva el pago de su cotización.")
        cost = _non_negative(costs["payout"], "El pago")
        fast = True
    amount = _amount(stake)
    fast = fast and int(stake) <= MAX_SAFE_INTEGER
    return _Costs(stake=amount, cost=cost, fast=fast)


@dataclass(frozen=True, slots=True)
class TickMultiplierState:
    contract: _Multiplier
    costs: _Costs
    entry: _Amount
    entry_price: str
    entry_time_ms: int
    closed: PositionClose | None
    # El resultado con el último precio, en centavos redondeados al par, para la caída máxima.
    mark_cents: int
    last_price: str
    last_time_ms: int
    latency_ms: int
    # La hora de la fuente desde la que sale una venta por reglas ya decidida.
    sale_at_ms: int | None
    # La vuelta del motor `shadow` tras una falta más la latencia: antes, ninguna venta de buoh
    # sale (precisión de ADR-0026 §5 en ADR-0022 §8). `None` si no faltó.
    sales_not_before_ms: int | None


@dataclass(frozen=True, slots=True)
class TickCallPutState:
    contract: _CallPut
    costs: _Costs
    entry: _Amount
    entry_price: str
    entry_time_ms: int
    closed: PositionClose | None
    expiry_ms: int | None
    last_price: str
    last_time_ms: int
    # El precio y la hora del último tick a la hora del vencimiento o antes.
    last_at_or_before_expiry: tuple[str, int]
    ticks_after_entry: int


@dataclass(frozen=True, slots=True)
class CandleMultiplierState:
    contract: _Multiplier
    costs: _Costs
    entry: _Amount
    entry_price: str
    entry_time_ms: int
    closed: PositionClose | None
    # Con velas, el resultado con el extremo adverso de la última, el prudente.
    mark_cents: int
    # El cierre y el fin de la última vela que recibió.
    last_candle: tuple[str, int] | None


@dataclass(frozen=True, slots=True)
class CandleCallPutState:
    contract: _CallPut
    costs: _Costs
    entry: _Amount
    entry_price: str
    entry_time_ms: int
    closed: PositionClose | None
    expiry_ms: int
    last_candle: tuple[str, int] | None


type PositionState = (
    TickMultiplierState | TickCallPutState | CandleMultiplierState | CandleCallPutState
)


@dataclass(frozen=True, slots=True)
class PositionStep:
    close: PositionClose | None
    state: PositionState


def _nan(amount: _Amount | None) -> float:
    return math.nan if amount is None else amount.binary64


def _fixed(amount: _Amount | None) -> int | None:
    return None if amount is None else amount.fixed


type _MultiplierState = TickMultiplierState | CandleMultiplierState


def _tick_multiplier(state: _MultiplierState, price: _Amount, sale: int) -> tuple[int, int]:
    """El código y los centavos de un tick, en binario64 y, si no se decide, en punto fijo."""
    contract, costs = state.contract, state.costs
    if costs.fast:
        code, cents = kernels.tick_multiplier_step(
            contract.up,
            costs.stake.binary64,
            float(contract.multiplier),
            costs.cost.binary64,
            _nan(contract.stop_loss),
            _nan(contract.take_profit),
            state.entry.binary64,
            price.binary64,
            sale,
        )
        if code != kernels.UNDECIDED:
            return code, cents
    return kernels.exact_tick_multiplier_step(
        contract.up,
        costs.stake.fixed,
        contract.multiplier,
        costs.cost.fixed,
        _fixed(contract.stop_loss),
        _fixed(contract.take_profit),
        state.entry.fixed,
        price.fixed,
        sale,
    )


def _multiplier_cents(state: _MultiplierState, price: _Amount) -> int:
    contract, costs = state.contract, state.costs
    if costs.fast:
        decided, cents = kernels.multiplier_cents(
            contract.up,
            costs.stake.binary64,
            float(contract.multiplier),
            costs.cost.binary64,
            state.entry.binary64,
            price.binary64,
        )
        if decided:
            return cents
    return kernels.exact_multiplier_cents(
        contract.up,
        costs.stake.fixed,
        contract.multiplier,
        costs.cost.fixed,
        state.entry.fixed,
        price.fixed,
    )


def _settle(
    state: TickCallPutState | CandleCallPutState,
    exit_price: str,
    exit_time_ms: int,
    cause: PositionCloseCause = "expiry",
) -> PositionClose:
    """Un sube/baja al vencer: un empate pierde (§5)."""
    exit_ = _amount(exit_price)
    code = kernels.UNDECIDED
    cents = 0
    if state.costs.fast:
        code, cents = kernels.callput_settle(
            state.contract.call,
            state.costs.stake.binary64,
            state.costs.cost.binary64,
            state.entry.binary64,
            exit_.binary64,
        )
    if code == kernels.UNDECIDED:
        code, cents = kernels.exact_callput_settle(
            state.contract.call,
            state.costs.stake.fixed,
            state.costs.cost.fixed,
            state.entry.fixed,
            exit_.fixed,
        )
    return PositionClose(
        cause=cause,
        exit_price=exit_price,
        exit_time_ms=exit_time_ms,
        result_cents=cents,
        won=code == kernels.WON,
    )


def _close(code: int, cents: int, price: str | None, time_ms: int) -> PositionClose:
    return PositionClose(
        cause=_CAUSES[code], exit_price=price, exit_time_ms=time_ms, result_cents=cents
    )


def _check_tick(tick: PositionTick) -> _Amount:
    _check_time(tick.source_time_ms, "La hora de la fuente")
    return _positive(tick.price, "El precio")


def _assert_open(state: PositionState) -> None:
    if state.closed is not None:
        raise ValueError("La posición ya está cerrada.")


def open_tick_position(
    *,
    contract: Mapping[str, object],
    costs: Mapping[str, str],
    entry: PositionTick,
    latency_ms: int,
    purchase_ms: int,
    stake: str,
) -> PositionStep:
    """Abre una posición con ticks en su tick de entrada, el primero usado posterior al que decidió
    con una hora de la fuente igual o posterior a la compra (ADR-0024 §6), que elige el evaluador.

    `purchase_ms` es la hora de la fuente del tick que decidió más la latencia declarada,
    `latency_ms`. En un multiplicador, el tick de entrada ya aplica los cierres de Deriv, con el
    resultado `−comisión`: con la comisión de una variante de costos mayor (ADR-0024 §6) puede
    cumplirse el stop loss.
    """
    entry_price = _check_tick(entry)
    _check_time(purchase_ms, "La compra")
    _check_time(latency_ms, "La latencia")
    if entry.from_recovery:
        raise ValueError("Una posición nunca empieza con un tick de la recuperación de un hueco.")
    if entry.source_time_ms < purchase_ms:
        raise ValueError("El tick de entrada es igual o posterior a la compra.")
    parsed = _contract(contract)
    amounts = _costs(parsed, costs, stake)
    if isinstance(parsed, _Multiplier):
        opened = TickMultiplierState(
            contract=parsed,
            costs=amounts,
            entry=entry_price,
            entry_price=entry.price,
            entry_time_ms=entry.source_time_ms,
            closed=None,
            mark_cents=0,
            last_price=entry.price,
            last_time_ms=entry.source_time_ms,
            latency_ms=latency_ms,
            sale_at_ms=None,
            sales_not_before_ms=None,
        )
        code, cents = _tick_multiplier(opened, entry_price, kernels.OPEN)
        if code == kernels.OPEN:
            return PositionStep(close=None, state=dataclasses.replace(opened, mark_cents=cents))
        closed = _close(code, cents, entry.price, entry.source_time_ms)
        return PositionStep(close=closed, state=dataclasses.replace(opened, closed=closed))
    length = parsed.length_ms()
    expiry_ms = None if length is None else purchase_ms + length
    if expiry_ms is not None and entry.source_time_ms > expiry_ms:
        raise ValueError("El tick de entrada llega después del vencimiento.")
    return PositionStep(
        close=None,
        state=TickCallPutState(
            contract=parsed,
            costs=amounts,
            entry=entry_price,
            entry_price=entry.price,
            entry_time_ms=entry.source_time_ms,
            closed=None,
            expiry_ms=expiry_ms,
            last_price=entry.price,
            last_time_ms=entry.source_time_ms,
            last_at_or_before_expiry=(entry.price, entry.source_time_ms),
            ticks_after_entry=0,
        ),
    )


def step_tick_position(state: PositionState, tick: PositionTick) -> PositionStep:
    """Pasa un tick a una posición con ticks.

    En un multiplicador, primero los cierres de Deriv, que también aplica a un tick de la
    recuperación de un hueco; después las ventas de buoh, que nunca salen con uno: el tiempo
    máximo, en el primer tick con una hora igual o posterior a la de la entrada más el tiempo máximo
    y la latencia, y la venta por reglas ya decidida. En un sube/baja de ticks, vence con el enésimo
    tick después del de entrada, y en uno de tiempo, al llegar el primer tick posterior al
    vencimiento, con el último a esa hora o antes.
    """
    _assert_open(state)
    if not isinstance(state, TickMultiplierState | TickCallPutState):
        raise ValueError("Esta posición es de velas de Deriv.")
    price = _check_tick(tick)
    if tick.source_time_ms < state.last_time_ms:
        raise ValueError("Los ticks llegan en el orden de su hora de la fuente.")
    if isinstance(state, TickMultiplierState):
        sale = kernels.tick_sale(
            tick.source_time_ms,
            tick.from_recovery,
            state.entry_time_ms + state.contract.max_duration_ms + state.latency_ms,
            -1 if state.sale_at_ms is None else state.sale_at_ms,
            -1 if state.sales_not_before_ms is None else state.sales_not_before_ms,
        )
        code, cents = _tick_multiplier(state, price, sale)
        moved = dataclasses.replace(state, last_price=tick.price, last_time_ms=tick.source_time_ms)
        if code == kernels.OPEN:
            return PositionStep(close=None, state=dataclasses.replace(moved, mark_cents=cents))
        closed = _close(code, cents, tick.price, tick.source_time_ms)
        return PositionStep(close=closed, state=dataclasses.replace(moved, closed=closed))
    moved_callput = dataclasses.replace(
        state, last_price=tick.price, last_time_ms=tick.source_time_ms
    )
    if state.expiry_ms is None:
        ticks_after_entry = state.ticks_after_entry + 1
        closed_or_none = (
            _settle(state, tick.price, tick.source_time_ms)
            if ticks_after_entry == state.contract.duration
            else None
        )
        return PositionStep(
            close=closed_or_none,
            state=dataclasses.replace(
                moved_callput, closed=closed_or_none, ticks_after_entry=ticks_after_entry
            ),
        )
    if tick.source_time_ms <= state.expiry_ms:
        return PositionStep(
            close=None,
            state=dataclasses.replace(
                moved_callput, last_at_or_before_expiry=(tick.price, tick.source_time_ms)
            ),
        )
    exit_price, exit_time_ms = state.last_at_or_before_expiry
    closed = _settle(state, exit_price, exit_time_ms)
    return PositionStep(close=closed, state=dataclasses.replace(moved_callput, closed=closed))


def request_tick_sale(state: PositionState, deciding_source_time_ms: int) -> PositionState:
    """Una venta por reglas de un multiplicador con ticks, decidida con el último tick que recibió
    la posición: sale en el primer tick posterior que no trae la recuperación de un hueco y tiene
    una hora de la fuente igual o posterior a la de ese tick más la latencia (ADR-0024 §6)."""
    _assert_open(state)
    if not isinstance(state, TickMultiplierState):
        raise ValueError("Solo se vende por reglas un multiplicador con ticks.")
    if state.sale_at_ms is not None:
        raise ValueError("La venta ya está decidida.")
    if deciding_source_time_ms != state.last_time_ms:
        raise ValueError("La venta se decide con el último tick que recibió la posición.")
    return dataclasses.replace(state, sale_at_ms=deciding_source_time_ms + state.latency_ms)


def defer_tick_sales(state: PositionState, return_ms: int) -> PositionState:
    """La falta del motor `shadow` hasta `return_ms` (precisión de ADR-0026 §5 en ADR-0022 §8).

    Una venta de buoh, la salida por reglas o el tiempo máximo de un multiplicador, espera a la
    vuelta del motor y paga su latencia desde ella. Los cierres de Deriv siguen con los ticks. Un
    sube/baja no tiene ventas de buoh y no cambia.
    """
    _assert_open(state)
    _check_time(return_ms, "La vuelta del motor")
    if not isinstance(state, TickMultiplierState):
        return state
    not_before = return_ms + state.latency_ms
    if state.sales_not_before_ms is not None:
        not_before = max(state.sales_not_before_ms, not_before)
    return dataclasses.replace(state, sales_not_before_ms=not_before)


def liquidate_tick_position(state: PositionState, window_close_ms: int) -> PositionStep:
    """Liquida al cerrar la ventana una posición con ticks (ADR-0024 §3).

    Es un cierre del backtest, no una venta en Deriv. Un multiplicador, con el último tick usado y
    la causa `window_close`; un sube/baja de ticks, con el último tick usado; y uno de tiempo, con
    el último tick usado a la hora de su vencimiento o antes, con la causa `expiry` si ese
    vencimiento ya pasó en `window_close_ms`.
    """
    _assert_open(state)
    _check_time(window_close_ms, "El cierre de la ventana")
    if isinstance(state, TickMultiplierState):
        cents = _multiplier_cents(state, _amount(state.last_price))
        closed = PositionClose(
            cause="window_close",
            exit_price=state.last_price,
            exit_time_ms=state.last_time_ms,
            result_cents=cents,
        )
        return PositionStep(close=closed, state=dataclasses.replace(state, closed=closed))
    if not isinstance(state, TickCallPutState):
        raise ValueError("Esta posición es de velas de Deriv.")
    if state.expiry_ms is None:
        closed = _settle(state, state.last_price, state.last_time_ms, "window_close")
    else:
        price, time_ms = state.last_at_or_before_expiry
        cause: PositionCloseCause = (
            "expiry" if state.expiry_ms <= window_close_ms else "window_close"
        )
        closed = _settle(state, price, time_ms, cause)
    return PositionStep(close=closed, state=dataclasses.replace(state, closed=closed))


@dataclass(frozen=True, slots=True)
class _CandleValues:
    open: _Amount
    high: _Amount
    low: _Amount
    close: _Amount


def _check_candle(candle: PositionCandle) -> _CandleValues:
    _check_time(candle.start_ms, "El inicio de la vela")
    if candle.end_ms - candle.start_ms != _MINUTE_MS:
        raise ValueError("La posición recibe velas de 1 minuto de Deriv.")
    values = _CandleValues(
        open=_positive(candle.open, "La apertura"),
        high=_positive(candle.high, "El máximo"),
        low=_positive(candle.low, "El mínimo"),
        close=_positive(candle.close, "El cierre"),
    )
    top = max(values.open.fixed, values.close.fixed)
    bottom = min(values.open.fixed, values.close.fixed)
    if values.high.fixed < top or values.low.fixed > bottom:
        raise ValueError("El máximo y el mínimo contienen la apertura y el cierre.")
    return values


def open_candle_position(
    *,
    contract: Mapping[str, object],
    costs: Mapping[str, str],
    entry_open: str,
    entry_start_ms: int,
    stake: str,
    purchase_ms: int | None = None,
) -> PositionState:
    """Abre una posición con velas de Deriv, con la apertura de la vela siguiente a la decisión,
    sin latencia (ADR-0024 §6). La primera vela que recibe es esa. Un sube/baja dura 1 minuto o
    más.

    `purchase_ms` es la compra, desde la que vence un sube/baja: la decisión, sin latencia. Si
    falta, el inicio de la vela de entrada, que es la compra cuando no falta la vela siguiente.
    """
    purchase = entry_start_ms if purchase_ms is None else purchase_ms
    _check_time(entry_start_ms, "El inicio de la vela de entrada")
    _check_time(purchase, "La compra")
    if entry_start_ms < purchase:
        raise ValueError("La vela de entrada empieza en la compra o después.")
    entry = _positive(entry_open, "La apertura")
    parsed = _contract(contract)
    amounts = _costs(parsed, costs, stake)
    if isinstance(parsed, _Multiplier):
        opened = CandleMultiplierState(
            contract=parsed,
            costs=amounts,
            entry=entry,
            entry_price=entry_open,
            entry_time_ms=entry_start_ms,
            closed=None,
            mark_cents=0,
            last_candle=None,
        )
        return dataclasses.replace(opened, mark_cents=_multiplier_cents(opened, entry))
    if parsed.unit != "m":
        raise ValueError("Con velas de Deriv, un sube/baja dura 1 minuto o más.")
    expiry_ms = purchase + parsed.duration * _MINUTE_MS
    if entry_start_ms >= expiry_ms:
        raise ValueError("La vela de entrada empieza antes del vencimiento.")
    return CandleCallPutState(
        contract=parsed,
        costs=amounts,
        entry=entry,
        entry_price=entry_open,
        entry_time_ms=entry_start_ms,
        closed=None,
        expiry_ms=expiry_ms,
        last_candle=None,
    )


def _candle_multiplier(
    state: CandleMultiplierState, values: _CandleValues, from_deadline: bool
) -> tuple[int, int, bool]:
    contract, costs = state.contract, state.costs
    if costs.fast:
        code, cents, at_open = kernels.candle_multiplier_step(
            contract.up,
            costs.stake.binary64,
            float(contract.multiplier),
            costs.cost.binary64,
            _nan(contract.stop_loss),
            _nan(contract.take_profit),
            state.entry.binary64,
            values.open.binary64,
            values.high.binary64,
            values.low.binary64,
            from_deadline,
        )
        if code != kernels.UNDECIDED:
            return code, cents, at_open
    return kernels.exact_candle_multiplier_step(
        contract.up,
        costs.stake.fixed,
        contract.multiplier,
        costs.cost.fixed,
        _fixed(contract.stop_loss),
        _fixed(contract.take_profit),
        state.entry.fixed,
        values.open.fixed,
        values.high.fixed,
        values.low.fixed,
        from_deadline,
    )


def step_candle_position(state: PositionState, candle: PositionCandle) -> PositionStep:
    """Pasa una vela de 1 minuto de Deriv, en orden, sin solaparse con la anterior.

    Un multiplicador, desde su tiempo máximo, cierra con la apertura de la primera vela que empieza
    en él o después, con la precedencia de §5; si no, mira el máximo y el mínimo, con los extremos
    antes que la apertura (`position_kernels.candle_multiplier_step`). Un sube/baja sale con el
    cierre de la última vela que termina en su vencimiento o antes, en cuanto se sabe: con la vela
    que termina en él o con la primera que termina después.
    """
    _assert_open(state)
    if not isinstance(state, CandleMultiplierState | CandleCallPutState):
        raise ValueError("Esta posición es de ticks.")
    values = _check_candle(candle)
    if state.last_candle is None:
        if candle.start_ms != state.entry_time_ms or values.open.fixed != state.entry.fixed:
            raise ValueError("La primera vela es la de la entrada.")
    elif candle.start_ms < state.last_candle[1]:
        raise ValueError("Las velas llegan en orden y sin solaparse.")
    last_candle = (candle.close, candle.end_ms)
    if isinstance(state, CandleMultiplierState):
        from_deadline = candle.start_ms >= state.entry_time_ms + state.contract.max_duration_ms
        code, cents, at_open = _candle_multiplier(state, values, from_deadline)
        if code == kernels.OPEN:
            return PositionStep(
                close=None,
                state=dataclasses.replace(state, last_candle=last_candle, mark_cents=cents),
            )
        closed = (
            _close(code, cents, candle.open, candle.start_ms)
            if at_open
            else _close(code, cents, None, candle.end_ms)
        )
        return PositionStep(
            close=closed,
            state=dataclasses.replace(state, closed=closed, last_candle=last_candle),
        )
    at_or_before = last_candle if candle.end_ms <= state.expiry_ms else state.last_candle
    if candle.end_ms < state.expiry_ms:
        return PositionStep(close=None, state=dataclasses.replace(state, last_candle=last_candle))
    if at_or_before is None:
        raise ValueError("Falta la vela de la entrada.")
    closed = _settle(state, at_or_before[0], at_or_before[1])
    return PositionStep(
        close=closed, state=dataclasses.replace(state, closed=closed, last_candle=last_candle)
    )


def sell_candle_position_at_close(state: PositionState) -> PositionStep:
    """Una venta por reglas de un multiplicador con velas de Deriv: sale con el cierre de la vela
    en que se decide, la última que recibió (ADR-0024 §6)."""
    _assert_open(state)
    if not isinstance(state, CandleMultiplierState) or state.last_candle is None:
        raise ValueError("Solo se vende así un multiplicador con velas que ya recibió una.")
    price, end_ms = state.last_candle
    cents = _multiplier_cents(state, _amount(price))
    closed = _close(kernels.EXIT_RULE, cents, price, end_ms)
    return PositionStep(close=closed, state=dataclasses.replace(state, closed=closed))


def liquidate_candle_position(state: PositionState, window_close_ms: int) -> PositionStep:
    """Liquida al cerrar la ventana una posición con velas de Deriv (ADR-0024 §3 y §6), con el
    cierre de la última vela que recibió: un multiplicador, con la causa `window_close`; y un
    sube/baja, que todavía no recibió la vela que termina en su vencimiento, con la causa `expiry`
    si ese vencimiento ya pasó en `window_close_ms`."""
    _assert_open(state)
    _check_time(window_close_ms, "El cierre de la ventana")
    if not isinstance(state, CandleMultiplierState | CandleCallPutState):
        raise ValueError("Esta posición es de ticks.")
    if state.last_candle is None:
        raise ValueError("La posición todavía no recibió su vela de entrada.")
    price, end_ms = state.last_candle
    if isinstance(state, CandleMultiplierState):
        closed = PositionClose(
            cause="window_close",
            exit_price=price,
            exit_time_ms=end_ms,
            result_cents=_multiplier_cents(state, _amount(price)),
        )
    else:
        cause: PositionCloseCause = (
            "expiry" if state.expiry_ms <= window_close_ms else "window_close"
        )
        closed = _settle(state, price, end_ms, cause)
    return PositionStep(close=closed, state=dataclasses.replace(state, closed=closed))


def position_mark_cents(state: PositionState) -> int | None:
    """El resultado de un multiplicador abierto con su último precio, en centavos redondeados al
    par: el que suma la curva de resultados para la caída máxima (§5). Con velas de Deriv, el del
    extremo adverso de la última vela. `None` si está cerrada o es un sube/baja, que solo cuenta al
    vencer."""
    if state.closed is not None or isinstance(state, TickCallPutState | CandleCallPutState):
        return None
    return state.mark_cents


@dataclass(frozen=True, slots=True)
class DrawdownState:
    """El máximo anterior de la curva de resultados acumulados, en centavos (§5)."""

    peak_cents: int


@dataclass(frozen=True, slots=True)
class DrawdownStep:
    # La bajada desde el máximo anterior, en centavos.
    drawdown_cents: int
    state: DrawdownState


def initial_drawdown_state(equity_cents: int = 0) -> DrawdownState:
    """El estado de la caída al empezar, o al reanudar a mano tras la caída máxima, que se vuelve a
    contar desde el resultado de ese instante (precisión de ADR-0026 §4)."""
    cents_to_fixed(equity_cents)
    return DrawdownState(peak_cents=equity_cents)


def step_drawdown(state: DrawdownState, equity_cents: int) -> DrawdownStep:
    """Suma un punto de la curva: el resultado acumulado de las cerradas más el del multiplicador
    abierto. Son centavos enteros, exactos: la caída no necesita el margen de ADR-0023 §3."""
    cents_to_fixed(equity_cents)
    peak_cents = max(state.peak_cents, equity_cents)
    return DrawdownStep(
        drawdown_cents=peak_cents - equity_cents, state=DrawdownState(peak_cents=peak_cents)
    )


def drawdown_reached(drawdown_cents: int, max_drawdown_percent: str, initial_capital: str) -> bool:
    """Si la caída llega a su tope, en % del capital inicial: `caída ≥ tope %·capital`, exacto,
    en centavos (§5)."""
    limit = fixed_product(
        _positive(max_drawdown_percent, "El tope de la caída").fixed,
        _positive(initial_capital, "El capital inicial").fixed,
    )
    if (
        not isinstance(drawdown_cents, int)
        or isinstance(drawdown_cents, bool)
        or not 0 <= drawdown_cents <= MAX_SAFE_INTEGER
    ):
        raise ValueError("La caída es un entero de centavos no negativo.")
    # El tope en centavos es `tope·capital`: el 50 % de 1000 USD son 500 USD, 50 000 centavos.
    return parse_fixed(str(drawdown_cents)) >= limit
