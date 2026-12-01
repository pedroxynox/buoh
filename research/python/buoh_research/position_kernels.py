"""Los importes de la posición en binario64, con Numba, y el cálculo exacto que decide cerca de un
umbral (ADR-0023 §3).

Cada núcleo compilado responde lo mismo que la posición de `packages/strategy-sdk`, que calcula en
punto fijo (ADR-0022 §5), o responde `UNDECIDED`. Responde `UNDECIDED` cuando el resultado queda a
menos de `MARGIN_USD` (0,000001 USD) de un umbral (perder la apuesta, el stop loss o el take
profit) o, al pasarlo a centavos, de un medio centavo, y también cuando la cota de su error no
cabe en la mitad de ese margen. Entonces quien llama repite la pregunta con su gemelo `exact_*`,
con los enteros de punto fijo de `buoh_research.amounts`, fuera de Numba, y ese decide. La caída
máxima no necesita margen: se mide con centavos enteros, que ya salen exactos.

La cota (la pide ADR-0023 §3). Con `u = 2^−53`, el redondeo de binario64, cada decimal pasa a
binario64 con un error relativo de `u` como mucho, y cada operación suma otro (IEEE 754, sin
`fastmath`). El resultado de un multiplicador es `p = apuesta·mov·multiplicador − comisión`, con
`q = x/x_entrada` y `mov = q − 1` (o `1 − q`), y el de punto fijo, `P`, redondea `q` a 18
decimales (5·10^−19 como mucho). Siguiendo las operaciones,

    |p − P| ≤ apuesta·mult·(3,02u·q + 3,02u·|mov| + 5·10^−19) + 1,01u·(|comisión| + |p|),

y cada núcleo usa una cota mayor, `4u·(apuesta·mult·(q + |mov|) + |comisión| + |p|) +
apuesta·mult·10^−18`, que se calcula en cada paso. Comparar con un umbral `T` suma
`2u·(|T| + |p − T|)`, y pasar a centavos, `2u·|100·p|`. Con la apuesta de 10 USD, el
multiplicador más alto que admite `StrategyDefinition` (10 000) y un precio de hasta el doble del
de entrada, la cota no pasa de unos 1,8·10^−10 USD, más de tres órdenes por debajo del margen; con
los multiplicadores de los mercados de hoy, de 500 como mucho, de unos 9·10^−12. Las pruebas lo
miden con entradas al azar.
Fuera del margen, el binario64 y el punto fijo deciden igual. En un multiplicador, un precio o una
entrada por debajo del menor binario64 normal (unos 2,2·10^−308), donde el error relativo deja de
valer `u`, no se decide aquí, ni uno que no es finito.

Un sube/baja compara el precio de salida con el de entrada. Pasar a binario64 conserva el orden
(redondear al más cercano es monótono), así que dos binario64 distintos deciden como sus decimales,
y dos iguales se deciden con los decimales.
"""

import math
from typing import Final

from buoh_research.amounts import MAX_SAFE_INTEGER, fixed_product, fixed_quotient, fixed_to_cents
from buoh_research.jit import compiled

# Lo que responde cada núcleo.
UNDECIDED: Final = -1
OPEN: Final = 0
STOP_OUT: Final = 1
STOP_LOSS: Final = 2
TAKE_PROFIT: Final = 3
MAX_DURATION: Final = 4
EXIT_RULE: Final = 5
# En un sube/baja.
LOST: Final = 0
WON: Final = 1

# El margen de ADR-0023 §3, en USD y en centavos.
MARGIN_USD: Final = 1e-6
_CENTS_MARGIN: Final = 1e-4

_U: Final = 2.0**-53
_MIN_NORMAL: Final = 2.2250738585072014e-308
_MAX_FINITE: Final = 1.7976931348623157e308
_MAX_SAFE: Final = float(MAX_SAFE_INTEGER)

_ONE: Final = 10**18


@compiled
def multiplier_pnl(
    up: bool, stake: float, multiplier: float, commission: float, entry: float, price: float
) -> tuple[float, float]:
    """El resultado de un multiplicador con el precio `price`, en USD, y la cota de su error.

    `apuesta·multiplicador·(x / x_entrada − 1)` en `MULTUP`, con el signo contrario en
    `MULTDOWN`, menos la comisión, en el orden de `packages/strategy-sdk`. La cota es infinita si
    un precio no es un binario64 normal y finito: un decimal enorme da un infinito.
    """
    ratio = price / entry
    move = ratio - 1.0 if up else 1.0 - ratio
    pnl = stake * move * multiplier - commission
    exposure = stake * multiplier
    bound = 4.0 * _U * (exposure * (ratio + abs(move)) + abs(commission) + abs(pnl))
    bound = bound + exposure * 1e-18
    if not (_MIN_NORMAL <= entry <= _MAX_FINITE and _MIN_NORMAL <= price <= _MAX_FINITE):
        bound = math.inf
    return pnl, bound


@compiled
def compare(value: float, bound: float, threshold: float) -> int:
    """1 si `value` es mayor que `threshold`, −1 si es menor y 0 si no se decide aquí.

    No se decide a menos de `MARGIN_USD` del umbral, ni si el error, con la cota de `value`, pasa
    de la mitad del margen. Un valor no finito tampoco se decide.
    """
    difference = value - threshold
    error = bound + 2.0 * _U * (abs(threshold) + abs(difference))
    if not error <= MARGIN_USD / 2.0 or abs(difference) < MARGIN_USD:
        return 0
    return 1 if difference > 0.0 else -1


@compiled
def to_cents(value: float, bound: float) -> tuple[bool, int]:
    """El valor en centavos, redondeado al más cercano, si se decide aquí.

    No se decide a menos de `MARGIN_USD` de un medio centavo, donde decide el redondeo al par, ni
    si el error pasa de la mitad del margen. Eso ya deja fuera un valor de más de unos 2·10^11
    centavos, así que cada centavo que sale cabe en un entero seguro.
    """
    scaled = value * 100.0
    error = 100.0 * bound + 2.0 * _U * abs(scaled)
    if not error <= _CENTS_MARGIN / 2.0:
        return False, 0
    low = math.floor(scaled)
    fraction = scaled - low
    if abs(fraction - 0.5) < _CENTS_MARGIN:
        return False, 0
    return True, int(low) + (1 if fraction > 0.5 else 0)


@compiled
def _stake_loss(stake: float) -> tuple[int, int]:
    """Perder la apuesta entera, en centavos: la apuesta es un entero de USD."""
    cents = stake * 100.0
    if not cents <= _MAX_SAFE:
        return UNDECIDED, 0
    return STOP_OUT, -int(cents)


@compiled
def _limit(pnl: float, bound: float, stake: float, stop_loss: float, take_profit: float) -> int:
    """Los cierres de Deriv con un resultado, en su orden de precedencia (ADR-0022 §5).

    `stop_loss` y `take_profit` son NaN si la estrategia no los declara.
    """
    side = compare(pnl, bound, -stake)
    if side == 0:
        return UNDECIDED
    if side < 0:
        return STOP_OUT
    if not math.isnan(stop_loss):
        side = compare(pnl, bound, -stop_loss)
        if side == 0:
            return UNDECIDED
        if side < 0:
            return STOP_LOSS
    if not math.isnan(take_profit):
        side = compare(pnl, bound, take_profit)
        if side == 0:
            return UNDECIDED
        if side > 0:
            return TAKE_PROFIT
    return OPEN


@compiled
def tick_sale(
    time_ms: int,
    from_recovery: bool,
    deadline_ms: int,
    sale_at_ms: int,
    sales_not_before_ms: int,
) -> int:
    """La venta de buoh de un multiplicador con ticks en este tick, si hay una (ADR-0024 §6).

    El tiempo máximo, en el primer tick con una hora igual o posterior a `deadline_ms` (la entrada
    más el tiempo máximo y la latencia), y si no, la venta por reglas ya decidida. Nunca con un
    tick de la recuperación de un hueco, ni antes de la vuelta del motor `shadow`. `sale_at_ms` y
    `sales_not_before_ms` son −1 si no hay.
    """
    if from_recovery or (sales_not_before_ms >= 0 and time_ms < sales_not_before_ms):
        return OPEN
    if time_ms >= deadline_ms:
        return MAX_DURATION
    if sale_at_ms >= 0 and time_ms >= sale_at_ms:
        return EXIT_RULE
    return OPEN


@compiled
def tick_multiplier_step(
    up: bool,
    stake: float,
    multiplier: float,
    commission: float,
    stop_loss: float,
    take_profit: float,
    entry: float,
    price: float,
    sale: int,
) -> tuple[int, int]:
    """Un tick de un multiplicador: el código y su resultado en centavos.

    Primero los cierres de Deriv y después, si no cierra, la venta de buoh `sale` (`OPEN` si no
    hay, `MAX_DURATION` o `EXIT_RULE`, de `tick_sale`). Con `OPEN`, los centavos son los del
    resultado abierto, el que suma la curva de la caída máxima.
    """
    pnl, bound = multiplier_pnl(up, stake, multiplier, commission, entry, price)
    code = _limit(pnl, bound, stake, stop_loss, take_profit)
    if code == UNDECIDED:
        return UNDECIDED, 0
    if code == STOP_OUT:
        return _stake_loss(stake)
    if code == OPEN:
        code = sale
    decided, cents = to_cents(pnl, bound)
    if not decided:
        return UNDECIDED, 0
    return code, cents


@compiled
def multiplier_cents(
    up: bool, stake: float, multiplier: float, commission: float, entry: float, price: float
) -> tuple[bool, int]:
    """El resultado de un multiplicador con un precio, en centavos, si se decide aquí."""
    pnl, bound = multiplier_pnl(up, stake, multiplier, commission, entry, price)
    return to_cents(pnl, bound)


@compiled
def candle_multiplier_step(
    up: bool,
    stake: float,
    multiplier: float,
    commission: float,
    stop_loss: float,
    take_profit: float,
    entry: float,
    open_: float,
    high: float,
    low: float,
    from_deadline: bool,
) -> tuple[int, int, bool]:
    """Una vela de 1 minuto de un multiplicador: el código, los centavos y si sale en la apertura.

    Desde su tiempo máximo (`from_deadline`) cierra con la apertura, con la precedencia de §5. Si
    no, los extremos van antes que la apertura, la lectura prudente: perder la apuesta, el stop
    loss y el take profit, con el valor exacto del umbral o, si la vela ya abre más allá de él, el
    de la apertura (precisión del PR 3b de ADR-0022 §13). Sin cierre, los centavos son los del
    extremo adverso de la vela.
    """
    if from_deadline:
        pnl, bound = multiplier_pnl(up, stake, multiplier, commission, entry, open_)
        code = _limit(pnl, bound, stake, stop_loss, take_profit)
        if code == UNDECIDED:
            return UNDECIDED, 0, True
        if code == STOP_OUT:
            code, cents = _stake_loss(stake)
            return code, cents, True
        decided, cents = to_cents(pnl, bound)
        if not decided:
            return UNDECIDED, 0, True
        return (MAX_DURATION if code == OPEN else code), cents, True
    adverse, adverse_bound = multiplier_pnl(
        up, stake, multiplier, commission, entry, low if up else high
    )
    side = compare(adverse, adverse_bound, -stake)
    if side == 0:
        return UNDECIDED, 0, False
    if side < 0:
        code, cents = _stake_loss(stake)
        return code, cents, False
    if not math.isnan(stop_loss):
        side = compare(adverse, adverse_bound, -stop_loss)
        if side == 0:
            return UNDECIDED, 0, False
        if side < 0:
            return _candle_limit(
                STOP_LOSS, -stop_loss, -1, up, stake, multiplier, commission, entry, open_
            )
    if not math.isnan(take_profit):
        favorable, favorable_bound = multiplier_pnl(
            up, stake, multiplier, commission, entry, high if up else low
        )
        side = compare(favorable, favorable_bound, take_profit)
        if side == 0:
            return UNDECIDED, 0, False
        if side > 0:
            return _candle_limit(
                TAKE_PROFIT, take_profit, 1, up, stake, multiplier, commission, entry, open_
            )
    decided, cents = to_cents(adverse, adverse_bound)
    return (OPEN if decided else UNDECIDED), cents, False


@compiled
def _candle_limit(
    code: int,
    threshold: float,
    beyond: int,
    up: bool,
    stake: float,
    multiplier: float,
    commission: float,
    entry: float,
    open_: float,
) -> tuple[int, int, bool]:
    """Un umbral tocado dentro de la vela: su valor exacto, o el de la apertura si ya abre más
    allá de él (`beyond` es el lado de la apertura que lo pasa: −1 en el stop loss y 1 en el take
    profit, con la igualdad incluida)."""
    at_open, bound = multiplier_pnl(up, stake, multiplier, commission, entry, open_)
    side = compare(at_open, bound, threshold)
    if side == 0:
        return UNDECIDED, 0, False
    if side == beyond:
        decided, cents = to_cents(at_open, bound)
        return (code if decided else UNDECIDED), cents, True
    decided, cents = to_cents(threshold, 2.0 * _U * abs(threshold))
    return (code if decided else UNDECIDED), cents, False


@compiled
def callput_settle(
    call: bool, stake: float, payout: float, entry: float, exit_: float
) -> tuple[int, int]:
    """Un sube/baja al vencer: `WON` o `LOST` y su resultado en centavos.

    Gana si el precio de salida es estrictamente mayor (`CALL`) o menor (`PUT`), y un empate
    pierde (ADR-0022 §5). Con dos binario64 iguales no se decide aquí.
    """
    if exit_ == entry:
        return UNDECIDED, 0
    won = exit_ > entry if call else exit_ < entry
    if not won:
        code, cents = _stake_loss(stake)
        return (LOST if code == STOP_OUT else UNDECIDED), cents
    result = payout - stake
    decided, cents = to_cents(result, 2.0 * _U * (abs(payout) + abs(result)))
    return (WON if decided else UNDECIDED), cents


# Los gemelos exactos, con los enteros de punto fijo: `stake`, `commission`, los umbrales y los
# precios son importes de `buoh_research.amounts`, y un umbral que no se declara es `None`.


def exact_multiplier_pnl(
    up: bool, stake: int, multiplier: int, commission: int, entry: int, price: int
) -> int:
    """El resultado de un multiplicador en punto fijo, como `multiplierPnl` en TypeScript."""
    ratio = fixed_quotient(price, entry)
    move = ratio - _ONE if up else _ONE - ratio
    return fixed_product(stake, move) * multiplier - commission


def _exact_limit(pnl: int, stake: int, stop_loss: int | None, take_profit: int | None) -> int:
    if pnl <= -stake:
        return STOP_OUT
    if stop_loss is not None and pnl <= -stop_loss:
        return STOP_LOSS
    if take_profit is not None and pnl >= take_profit:
        return TAKE_PROFIT
    return OPEN


def exact_tick_multiplier_step(
    up: bool,
    stake: int,
    multiplier: int,
    commission: int,
    stop_loss: int | None,
    take_profit: int | None,
    entry: int,
    price: int,
    sale: int,
) -> tuple[int, int]:
    """`tick_multiplier_step` en punto fijo."""
    pnl = exact_multiplier_pnl(up, stake, multiplier, commission, entry, price)
    code = _exact_limit(pnl, stake, stop_loss, take_profit)
    if code == STOP_OUT:
        return STOP_OUT, fixed_to_cents(-stake)
    return (sale if code == OPEN else code), fixed_to_cents(pnl)


def exact_multiplier_cents(
    up: bool, stake: int, multiplier: int, commission: int, entry: int, price: int
) -> int:
    """`multiplier_cents` en punto fijo."""
    return fixed_to_cents(exact_multiplier_pnl(up, stake, multiplier, commission, entry, price))


def exact_candle_multiplier_step(
    up: bool,
    stake: int,
    multiplier: int,
    commission: int,
    stop_loss: int | None,
    take_profit: int | None,
    entry: int,
    open_: int,
    high: int,
    low: int,
    from_deadline: bool,
) -> tuple[int, int, bool]:
    """`candle_multiplier_step` en punto fijo, como `candleMultiplierClose` en TypeScript."""

    def pnl(price: int) -> int:
        return exact_multiplier_pnl(up, stake, multiplier, commission, entry, price)

    if from_deadline:
        at_open = pnl(open_)
        code = _exact_limit(at_open, stake, stop_loss, take_profit)
        if code == STOP_OUT:
            return STOP_OUT, fixed_to_cents(-stake), True
        return (MAX_DURATION if code == OPEN else code), fixed_to_cents(at_open), True
    adverse = pnl(low if up else high)
    if adverse <= -stake:
        return STOP_OUT, fixed_to_cents(-stake), False
    if stop_loss is not None and adverse <= -stop_loss:
        at_open = pnl(open_)
        if at_open <= -stop_loss:
            return STOP_LOSS, fixed_to_cents(at_open), True
        return STOP_LOSS, fixed_to_cents(-stop_loss), False
    if take_profit is not None and pnl(high if up else low) >= take_profit:
        at_open = pnl(open_)
        if at_open >= take_profit:
            return TAKE_PROFIT, fixed_to_cents(at_open), True
        return TAKE_PROFIT, fixed_to_cents(take_profit), False
    return OPEN, fixed_to_cents(adverse), False


def exact_callput_settle(
    call: bool, stake: int, payout: int, entry: int, exit_: int
) -> tuple[int, int]:
    """`callput_settle` en punto fijo."""
    won = exit_ > entry if call else exit_ < entry
    if not won:
        return LOST, fixed_to_cents(-stake)
    return WON, fixed_to_cents(payout - stake)
