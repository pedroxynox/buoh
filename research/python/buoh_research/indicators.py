"""La biblioteca de indicadores 1.0.0 (ADR-0022 §3), compilada con Numba (ADR-0023 §3).

Las reglas de números son las de ADR-0022 §8: binario64 de IEEE 754 desde los decimales
canónicos, solo con suma, resta, multiplicación, división, raíz cuadrada, máximo, mínimo y valor
absoluto, cada operación por separado y en el orden de su definición, y las sumas de izquierda a
derecha, del valor más antiguo al más reciente, empezando por él. Sin `sum()`, `math.fsum`, las
reducciones de NumPy, sumas acumuladas que restan el valor que sale de la ventana ni sumas
compensadas: cambiarían los bits frente a TypeScript (§11).

A diferencia de `packages/strategy-sdk`, que da un paso por punto, aquí cada indicador se calcula
de una vez sobre la serie entera, para que todas las candidatas que lo usan lo reutilicen (ADR-0023
§3). El valor en cada punto es el mismo que daría el paso de TypeScript después de ese punto, y lo
fijan los vectores compartidos de `test-vectors/strategy-indicators/v1`.

Las precisiones del PR 3a de ADR-0022 §13 valen igual: `rsi` y `atr` necesitan el cierre
anterior, así que su primer valor llega con el punto `n + 1`, y `atr` no usa `h − l` en el primer
punto; `zscore` y `bollinger_pct` comparan los valores en binario64; y `hour_utc` y `weekday_utc`
cuentan desde 1970 los milisegundos del instante.
"""

import functools
import math
import re
import struct
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Final

import numpy as np
from numpy.typing import NDArray

from buoh_research.amounts import TEXT_CACHE
from buoh_research.jit import compiled

INDICATOR_LIBRARY_VERSION: Final = "1.0.0"

# El decimal canónico de `packages/contracts` (`decimalStringSchema`), solo con dígitos ASCII.
_DECIMAL: Final = re.compile(r"-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?", re.ASCII)

# El mayor entero que binario64 representa sin hueco, como `Number.MAX_SAFE_INTEGER`.
_MAX_SAFE_INTEGER: Final = 2**53 - 1

_HOUR_MS: Final = 3_600_000
_DAY_MS: Final = 86_400_000

# El rango de `n` de cada indicador con parámetros (ADR-0022 §3).
_N_RANGES: Final[Mapping[str, tuple[int, int]]] = {
    "return": (1, 500),
    "sma": (2, 500),
    "ema": (2, 500),
    "rsi": (2, 100),
    "atr": (2, 100),
    "volatility": (2, 500),
    "highest": (2, 500),
    "lowest": (2, 500),
    "zscore": (2, 500),
    "bollinger_pct": (2, 500),
}
_STATELESS: Final = frozenset({"price", "hour_utc", "weekday_utc"})
_BOLLINGER_K: Final = frozenset({"1", "1.5", "2", "2.5", "3"})

INDICATOR_NAMES: Final = frozenset(_N_RANGES) | _STATELESS


def decimal_to_binary64(value: str) -> float:
    """Un decimal canónico en binario64, redondeado al más cercano, como `Number()` en TypeScript.

    Rechaza lo que no es un decimal canónico, lo que no cabe en binario64 y `-0`.
    """
    # Como `parse_fixed`: un `str` exacto pasa por la caché, con el mismo resultado y el mismo
    # error.
    if type(value) is str:
        return _binary64_text(value)
    return _decimal_to_binary64(value)


@functools.lru_cache(maxsize=TEXT_CACHE)
def _binary64_text(value: str) -> float:
    return _decimal_to_binary64(value)


def _decimal_to_binary64(value: str) -> float:
    if not isinstance(value, str) or _DECIMAL.fullmatch(value) is None:
        raise ValueError("El valor no es un decimal canónico.")
    number = float(value)
    if not _is_usable(number):
        raise ValueError("El decimal no cabe en binario64 o es -0.")
    return number


def binary64_bits(value: float) -> str:
    """Los 64 bits de un binario64, en hexadecimal y en el orden de la red, como en los vectores."""
    return struct.pack(">d", value).hex()


def _is_usable(value: float) -> bool:
    """Finito y distinto de `-0`, como exige el estado de TypeScript para guardarse en JSON."""
    return math.isfinite(value) and not (value == 0.0 and math.copysign(1.0, value) < 0.0)


def indicator_key(indicator: Mapping[str, object]) -> str:
    """El nombre del indicador con sus parámetros, como `sma(20)` o `bollinger_pct(20, 2)`."""
    name, n, k = _checked(indicator)
    if n is None:
        return name
    if k is not None:
        return f"bollinger_pct({n}, {k})"
    return f"{name}({n})"


def _checked(indicator: Mapping[str, object]) -> tuple[str, int | None, str | None]:
    """El nombre, `n` y `k` de un indicador de la biblioteca 1.0.0, o un error si no lo es."""
    name = indicator.get("indicator")
    # En JSON, 20 y 20.0 son el mismo número, y la identidad de la definición no cambia (JCS).
    n = indicator.get("n")
    if isinstance(n, float) and n.is_integer():
        indicator = {**indicator, "n": int(n)}
    if not isinstance(name, str) or name not in INDICATOR_NAMES:
        raise ValueError("El indicador no es de la biblioteca 1.0.0.")
    if name in _STATELESS:
        if set(indicator) != {"indicator"}:
            raise ValueError("El indicador no lleva parámetros.")
        return name, None, None
    expected = {"indicator", "n", "k"} if name == "bollinger_pct" else {"indicator", "n"}
    if set(indicator) != expected:
        raise ValueError("Los parámetros del indicador no son los suyos.")
    n = indicator["n"]
    low, high = _N_RANGES[name]
    if not isinstance(n, int) or isinstance(n, bool) or not low <= n <= high:
        raise ValueError("El parámetro n está fuera de su rango.")
    if name != "bollinger_pct":
        return name, n, None
    k = indicator["k"]
    if not isinstance(k, str) or k not in _BOLLINGER_K:
        raise ValueError("El parámetro k está fuera de su rango.")
    return name, n, k


@dataclass(frozen=True, slots=True)
class IndicatorSeries:
    """Una serie: el cierre `x`, el máximo `h` y el mínimo `l` de cada punto, y su instante.

    Con `tick`, `h = l = x`. El instante es el del evento, en milisegundos UTC desde 1970 (ADR-0022
    §2). Los arrays no se copian ni se modifican: el motor los comparte en modo de solo lectura.
    """

    close: NDArray[np.float64]
    high: NDArray[np.float64]
    low: NDArray[np.float64]
    instant_ms: NDArray[np.int64]

    def __post_init__(self) -> None:
        length = self.close.shape
        for prices in (self.close, self.high, self.low):
            if prices.dtype != np.float64 or prices.ndim != 1 or prices.shape != length:
                raise ValueError("Los precios no son arrays de binario64 de la misma longitud.")
            if not bool(np.all(np.isfinite(prices))) or bool(
                np.any((prices == 0.0) & np.signbit(prices))
            ):
                raise ValueError("La serie tiene un precio no finito o -0.")
        instants = self.instant_ms
        if instants.dtype != np.int64 or instants.ndim != 1 or instants.shape != length:
            raise ValueError("Los instantes no son un array de enteros de la misma longitud.")
        if instants.size and (int(instants.min()) < 0 or int(instants.max()) > _MAX_SAFE_INTEGER):
            raise ValueError("El instante no es un entero de milisegundos desde 1970.")


@dataclass(frozen=True, slots=True)
class IndicatorValues:
    """El valor del indicador después de cada punto, y si está definido (ADR-0022 §3).

    Donde `defined` es falso, `values` vale 0 y no significa nada.
    """

    values: NDArray[np.float64]
    defined: NDArray[np.bool_]


def compute_indicator(indicator: Mapping[str, object], series: IndicatorSeries) -> IndicatorValues:
    """El indicador después de cada punto de la serie.

    Con velas, cada punto es una vela cerrada; con `tick`, un tick durable (ADR-0022 §2). Como en
    TypeScript, un cálculo que da un valor no finito o `-0`, o que lo deja en lo que el indicador
    arrastra de un punto al siguiente, es un error.
    """
    name, n, k = _checked(indicator)
    close = series.close
    match name:
        case "price":
            values, defined, ok = _price(close)
        case "hour_utc":
            values, defined, ok = _calendar(series.instant_ms, _HOUR_MS, 0, 24)
        case "weekday_utc":
            # El 1970-01-01 fue jueves, el día 3 si el lunes es el 0.
            values, defined, ok = _calendar(series.instant_ms, _DAY_MS, 3, 7)
        case "return":
            values, defined, ok = _return(close, _n(n))
        case "sma":
            values, defined, ok = _sma(close, _n(n))
        case "ema":
            values, defined, ok = _ema(close, _n(n))
        case "rsi":
            values, defined, ok = _wilder(close, close, close, _n(n), True)
        case "atr":
            values, defined, ok = _wilder(close, series.high, series.low, _n(n), False)
        case "volatility":
            values, defined, ok = _volatility(close, _n(n))
        case "highest":
            values, defined, ok = _extreme(series.high, _n(n), True)
        case "lowest":
            values, defined, ok = _extreme(series.low, _n(n), False)
        case "zscore":
            values, defined, ok = _deviation(close, _n(n), 0.0, False)
        case _:
            values, defined, ok = _deviation(close, _n(n), decimal_to_binary64(_k(k)), True)
    if not ok:
        raise ValueError("El indicador dio un valor no finito o -0.")
    return IndicatorValues(values=values, defined=defined)


def _n(n: int | None) -> int:
    if n is None:
        raise ValueError("Falta el parámetro n.")
    return n


def _k(k: str | None) -> str:
    if k is None:
        raise ValueError("Falta el parámetro k.")
    return k


type _Kernel = tuple[NDArray[np.float64], NDArray[np.bool_], bool]


@compiled
def _usable(value: float) -> bool:
    return math.isfinite(value) and not (value == 0.0 and math.copysign(1.0, value) < 0.0)


@compiled
def _left_sum(values: NDArray[np.float64], start: int, stop: int) -> float:
    """La suma de `values[start:stop]` de izquierda a derecha, empezando por el más antiguo."""
    total = float(values[start])
    for index in range(start + 1, stop):
        total = total + values[index]
    return total


@compiled
def _valid(values: NDArray[np.float64], defined: NDArray[np.bool_]) -> bool:
    # Numba no compila `all()` con un generador.
    for index in range(values.size):  # noqa: SIM110
        if defined[index] and not _usable(values[index]):
            return False
    return True


@compiled
def _price(close: NDArray[np.float64]) -> _Kernel:
    values = close.copy()
    defined = np.ones(close.size, dtype=np.bool_)
    return values, defined, True


@compiled
def _calendar(instant_ms: NDArray[np.int64], unit_ms: int, offset: int, modulus: int) -> _Kernel:
    # Con enteros: el cociente entero es el `Math.floor` de TypeScript para instantes desde 1970.
    values = np.zeros(instant_ms.size, dtype=np.float64)
    defined = np.ones(instant_ms.size, dtype=np.bool_)
    for index in range(instant_ms.size):
        values[index] = float((instant_ms[index] // unit_ms + offset) % modulus)
    return values, defined, True


@compiled
def _return(close: NDArray[np.float64], n: int) -> _Kernel:
    values = np.zeros(close.size, dtype=np.float64)
    defined = np.zeros(close.size, dtype=np.bool_)
    for index in range(n, close.size):
        values[index] = close[index] / close[index - n] - 1.0
        defined[index] = True
    return values, defined, _valid(values, defined)


@compiled
def _sma(close: NDArray[np.float64], n: int) -> _Kernel:
    values = np.zeros(close.size, dtype=np.float64)
    defined = np.zeros(close.size, dtype=np.bool_)
    for index in range(n - 1, close.size):
        values[index] = _left_sum(close, index - n + 1, index + 1) / n
        defined[index] = True
    return values, defined, _valid(values, defined)


@compiled
def _ema(close: NDArray[np.float64], n: int) -> _Kernel:
    """Empieza con `sma(n)` en el valor `n`, y después `e_t = e_{t−1} + α·(x_t − e_{t−1})`."""
    values = np.zeros(close.size, dtype=np.float64)
    defined = np.zeros(close.size, dtype=np.bool_)
    if close.size < n:
        return values, defined, True
    alpha = 2.0 / (n + 1)
    level = _left_sum(close, 0, n) / n
    values[n - 1] = level
    defined[n - 1] = True
    for index in range(n, close.size):
        level = level + alpha * (close[index] - level)
        values[index] = level
        defined[index] = True
    return values, defined, _valid(values, defined)


@compiled
def _wilder(
    close: NDArray[np.float64],
    high: NDArray[np.float64],
    low: NDArray[np.float64],
    n: int,
    rsi: bool,
) -> _Kernel:
    """`rsi` y `atr`, de Wilder: la media simple de los `n` primeros movimientos y después
    `(anterior·(n−1) + nuevo)/n`. El primer punto solo da el cierre anterior."""
    values = np.zeros(close.size, dtype=np.float64)
    defined = np.zeros(close.size, dtype=np.bool_)
    seed_up = np.zeros(n, dtype=np.float64)
    seed_down = np.zeros(n, dtype=np.float64)
    up_level = 0.0
    down_level = 0.0
    for index in range(1, close.size):
        previous = close[index - 1]
        if rsi:
            up = max(close[index] - previous, 0.0)
            down = max(previous - close[index], 0.0)
        else:
            up = max(
                high[index] - low[index],
                abs(high[index] - previous),
                abs(low[index] - previous),
            )
            down = 0.0
        # Como en TypeScript, un movimiento no finito no entra ni en la semilla.
        if not (_usable(up) and _usable(down)):
            return values, defined, False
        if index < n:
            seed_up[index - 1] = up
            seed_down[index - 1] = down
            continue
        if index == n:
            seed_up[n - 1] = up
            seed_down[n - 1] = down
            up_level = _left_sum(seed_up, 0, n) / n
            down_level = _left_sum(seed_down, 0, n) / n
        else:
            up_level = (up_level * (n - 1) + up) / n
            down_level = (down_level * (n - 1) + down) / n
        if not (_usable(up_level) and _usable(down_level)):
            return values, defined, False
        defined[index] = True
        if not rsi:
            values[index] = up_level
        elif up_level == 0.0 and down_level == 0.0:
            values[index] = 50.0
        elif down_level == 0.0:
            values[index] = 100.0
        else:
            values[index] = 100.0 - 100.0 / (1.0 + up_level / down_level)
    return values, defined, _valid(values, defined)


@compiled
def _volatility(close: NDArray[np.float64], n: int) -> _Kernel:
    """La desviación típica poblacional de `return(1)` en los `n` últimos, en dos pasadas."""
    values = np.zeros(close.size, dtype=np.float64)
    defined = np.zeros(close.size, dtype=np.bool_)
    returns = np.zeros(n, dtype=np.float64)
    squares = np.zeros(n, dtype=np.float64)
    for index in range(n, close.size):
        first = index - n + 1
        for offset in range(n):
            returns[offset] = close[first + offset] / close[first + offset - 1] - 1.0
        average = _left_sum(returns, 0, n) / n
        for offset in range(n):
            difference = returns[offset] - average
            squares[offset] = difference * difference
        values[index] = math.sqrt(_left_sum(squares, 0, n) / n)
        defined[index] = True
    return values, defined, _valid(values, defined)


@compiled
def _extreme(prices: NDArray[np.float64], n: int, highest: bool) -> _Kernel:
    """El máximo de `h` (o el mínimo de `l`) en los `n` puntos anteriores, sin el actual."""
    values = np.zeros(prices.size, dtype=np.float64)
    defined = np.zeros(prices.size, dtype=np.bool_)
    for index in range(n, prices.size):
        extreme = prices[index - n]
        for previous in range(index - n + 1, index):
            extreme = max(extreme, prices[previous]) if highest else min(extreme, prices[previous])
        values[index] = extreme
        defined[index] = True
    return values, defined, _valid(values, defined)


@compiled
def _deviation(close: NDArray[np.float64], n: int, k: float, bollinger: bool) -> _Kernel:
    """`zscore` y `bollinger_pct`, indefinidos si los `n` valores son todos iguales."""
    values = np.zeros(close.size, dtype=np.float64)
    defined = np.zeros(close.size, dtype=np.bool_)
    squares = np.zeros(n, dtype=np.float64)
    for index in range(n - 1, close.size):
        first = index - n + 1
        flat = True
        for offset in range(1, n):
            if close[first + offset] != close[first]:
                flat = False
                break
        if flat:
            continue
        average = _left_sum(close, first, index + 1) / n
        for offset in range(n):
            difference = close[first + offset] - average
            squares[offset] = difference * difference
        deviation = math.sqrt(_left_sum(squares, 0, n) / n)
        if bollinger:
            lower = average - k * deviation
            values[index] = (close[index] - lower) / (2.0 * k * deviation)
        else:
            values[index] = (close[index] - average) / deviation
        defined[index] = True
    return values, defined, _valid(values, defined)
