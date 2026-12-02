"""La métrica principal de la búsqueda, sus estadísticos suficientes y la PBO (ADR-0025 §2 a §4;
PR 4c de ADR-0023 §14).

- **Los resultados diarios.** `r_d` es la suma de los resultados de las posiciones liquidadas el
  día UTC `d`, sobre el capital inicial de 1000 USD, para cada día de la ventana con horario; un
  día sin operaciones cuenta 0. Una posición liquidada al cerrar la ventana cuenta el último día de
  la ventana, y un día sin horario con alguna liquidada cuenta también: así ningún resultado se
  pierde.
- **El Sharpe diario** (`daily_sharpe`), en binario64 desde los centavos, como pide ADR-0025 §8:
  cada `r_d` es `centavos / 100000`; la media, la suma de izquierda a derecha en orden
  cronológico entre `T`; la varianza, la suma de los cuadrados de las diferencias con la media, en
  ese orden, entre `T − 1`; y el Sharpe, la media entre la raíz de la varianza. Con menos de dos
  días o todos los `r_d` iguales, en centavos, no está definido.
- **En la lista**, en millonésimas: el binario64 exacto, redondeado a 6 decimales al par, y 0 sin
  definir.
- **Los estadísticos suficientes**, enteros exactos: el número de mediciones, la suma y la suma de
  los cuadrados de sus millonésimas.
- **La PBO**, con la validación cruzada combinatoria de 16 bloques seguidos de días: cada
  combinación de 8 bloques es el tramo dentro de la muestra, y los otros 8, el de fuera. La mejor
  estrategia dentro (la de mayor Sharpe; con un empate, la de menor número) tiene en el tramo de
  fuera el lugar `ω = rango / (N + 1)`, con el rango de 1 a `N` de menor a mayor Sharpe y los
  empates por el número; la PBO es la fracción de combinaciones con `ω ≤ 1/2` (`λ ≤ 0`). Los
  bloques tienen `T // 16` días, y el último, los que sobran. El Sharpe de cada tramo sale de las
  sumas enteras de sus centavos y es 0 si no está definido.
"""

import itertools
import math
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from fractions import Fraction
from typing import Any, Final

import numpy as np
from numpy.typing import NDArray

from buoh_research import evaluator as ev

DAY_MS: Final = 86_400_000
# El capital inicial de 1000 USD (`initial_capital`), en centavos.
CAPITAL_CENTS: Final = 100_000
PBO_BLOCKS: Final = 16


def schedule_days(events: Iterable[ev.EvaluatorEvent], from_ms: int, to_ms: int) -> frozenset[int]:
    """Los días UTC de `[desde, hasta)` con horario: los que tienen algún intervalo en el último
    horario de su día que llegó antes del cierre de la ventana (ADR-0021 §3)."""
    last: dict[str, bool] = {}
    for event in events:
        if isinstance(event, ev.WindowCloseEvent):
            break
        if isinstance(event, ev.ScheduleEvent):
            last[event.date] = bool(event.intervals)
    first, final = from_ms // DAY_MS, (to_ms - 1) // DAY_MS
    return frozenset(day for day in range(first, final + 1) if last.get(ev._date_of(day), False))


def daily_cents(
    settlements: Iterable[tuple[int, int]], days: Iterable[int], window_to_ms: int
) -> list[int]:
    """Los centavos de cada día, en orden: los días con horario y los que tienen alguna
    liquidada. `settlements` son el instante y el resultado de cada posición liquidada."""
    totals = dict.fromkeys(days, 0)
    for instant, cents in settlements:
        day = min(instant, window_to_ms - 1) // DAY_MS
        totals[day] = totals.get(day, 0) + cents
    return [totals[day] for day in sorted(totals)]


def daily_sharpe(cents: Sequence[int]) -> float | None:
    """El Sharpe diario en binario64, o `None` si no está definido (ADR-0025 §2)."""
    count = len(cents)
    if count < 2 or all(value == cents[0] for value in cents):
        return None
    returns = [value / CAPITAL_CENTS for value in cents]
    total = 0.0
    for value in returns:
        total += value
    mean = total / count
    squares = 0.0
    for value in returns:
        difference = value - mean
        squares += difference * difference
    deviation = math.sqrt(squares / (count - 1))
    if not deviation > 0.0:
        return None
    return mean / deviation


def micros(value: float | None) -> int:
    """Un binario64 en millonésimas, exacto, redondeado al par; 0 sin definir."""
    if value is None:
        return 0
    return round(Fraction(value) * 1_000_000)


def max_drawdown_cents(settlements: Iterable[tuple[int, int]]) -> int:
    """La mayor caída del resultado acumulado de las liquidadas, en orden, desde 0.

    Es el segundo objetivo de NSGA-II en la tercera etapa (ADR-0023 §6). No valora la posición
    abierta, a diferencia de la caída del backtest (ADR-0024 §10): no es evidencia."""
    peak = equity = worst = 0
    for _instant, cents in settlements:
        equity += cents
        peak = max(peak, equity)
        worst = max(worst, peak - equity)
    return worst


@dataclass(frozen=True, slots=True)
class Statistics:
    """Los estadísticos suficientes de la métrica en una ventana (ADR-0025 §3)."""

    count: int
    sum_micros: int
    sum_squares_micros: int

    def add(self, value: int) -> Statistics:
        return Statistics(
            self.count + 1, self.sum_micros + value, self.sum_squares_micros + value * value
        )

    def document(self) -> dict[str, object]:
        return {
            "count": self.count,
            "sum_micros": str(self.sum_micros),
            "sum_squares_micros": str(self.sum_squares_micros),
        }


EMPTY_STATISTICS: Final = Statistics(0, 0, 0)


def statistics_of(values: Iterable[int]) -> Statistics:
    result = EMPTY_STATISTICS
    for value in values:
        result = result.add(value)
    return result


def _sharpe_from_sums(count: np.ndarray, total: np.ndarray, squares: np.ndarray) -> np.ndarray:
    """El Sharpe de cada tramo desde sus sumas enteras, 0 donde no está definido."""
    spread = count * squares - total * total
    defined = (count >= 2) & (spread > 0)
    safe_count = np.where(defined, count, 2).astype(np.float64)
    safe_spread = np.where(defined, spread, 1).astype(np.float64)
    mean = total.astype(np.float64) / safe_count
    deviation = np.sqrt(safe_spread / (safe_count * (safe_count - 1.0)))
    return np.where(defined, mean / deviation, 0.0)


def pbo_micros(daily: Sequence[Sequence[int]]) -> int | None:
    """La PBO en millonésimas, redondeada al par, de unas estrategias en el orden de su número,
    con sus centavos de cada día de la ventana de entrenamiento; `None` con menos de 2
    estrategias o de 16 días."""
    strategies = len(daily)
    if strategies < 2:
        return None
    days = len(daily[0])
    if any(len(item) != days for item in daily):
        raise ValueError("Las estrategias de la PBO tienen los mismos días.")
    if days < PBO_BLOCKS:
        return None
    size = days // PBO_BLOCKS
    bounds = [(block * size, (block + 1) * size) for block in range(PBO_BLOCKS - 1)]
    bounds.append(((PBO_BLOCKS - 1) * size, days))
    largest = max((abs(value) for item in daily for value in item), default=0)
    # Las sumas caben en int64 si `T²·M²` cabe; si no, van como enteros de Python.
    exact = days * days * largest * largest < 2**62
    dtype: type = np.int64 if exact else object
    cents: NDArray[Any] = np.array([list(item) for item in daily], dtype=dtype)
    block_count: NDArray[Any] = np.array([end - start for start, end in bounds], dtype=dtype)
    block_sum = np.stack([cents[:, start:end].sum(axis=1) for start, end in bounds], axis=1)
    block_squares = np.stack(
        [(cents[:, start:end] * cents[:, start:end]).sum(axis=1) for start, end in bounds], axis=1
    )
    half = PBO_BLOCKS // 2
    combinations = list(itertools.combinations(range(PBO_BLOCKS), half))
    inside: NDArray[Any] = np.zeros((len(combinations), PBO_BLOCKS), dtype=dtype)
    for row, chosen in enumerate(combinations):
        inside[row, list(chosen)] = 1
    outside = 1 - inside
    # Van en el orden de su número: su lugar desempata.
    numbers = np.arange(strategies)
    overfit = 0
    in_count = inside @ block_count
    out_count = outside @ block_count
    in_sum = inside @ block_sum.T
    out_sum = outside @ block_sum.T
    in_squares = inside @ block_squares.T
    out_squares = outside @ block_squares.T
    in_sharpe = _sharpe_from_sums(in_count[:, None], in_sum, in_squares)
    out_sharpe = _sharpe_from_sums(out_count[:, None], out_sum, out_squares)
    for row in range(len(combinations)):
        best = int(np.argmax(in_sharpe[row]))
        value = out_sharpe[row, best]
        rank = (
            1
            + int(np.sum(out_sharpe[row] < value))
            + int(np.sum((out_sharpe[row] == value) & (numbers < best)))
        )
        if 2 * rank <= strategies + 1:
            overfit += 1
    return round(Fraction(overfit * 1_000_000, len(combinations)))


def fixed6(value: int) -> str:
    """Unas millonésimas de 0 a 1 como `Fixed6`."""
    if not 0 <= value <= 1_000_000:
        raise ValueError("Una fracción va de 0 a 1.")
    return f"{value // 1_000_000}.{value % 1_000_000:06d}"
