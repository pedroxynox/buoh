"""Los filtros de ADR-0025 §4 en Python, para los controles (PR 6b de su §15).

La estadística de la evidencia es TypeScript (`@buoh/backtest/estadistica`; ADR-0025 §8): este
módulo la repite solo para lo que afirma el VPS, los filtros de los controles negativos, que
`apps/backtest` no puede recorrer porque la serie barajada no es un dataset (§4, «Controles
negativos»). Da los mismos bits que TypeScript, y los vectores compartidos de
`test-vectors/evaluation-filters/v1` lo fijan:

- la exponencial y el logaritmo de fdlibm, la distribución de la normal de Cody y su inversa con AS
  241, solo con las operaciones básicas y la raíz cuadrada de binario64, en el orden de
  `apps/backtest/src/estadistica/funciones.ts`; Python no usa `math.exp`, `math.log` ni `math.erf`,
  que dependen de la biblioteca de C;
- el Sharpe diario y sus momentos, el esperado del mejor de `N` y el deflactado, como `sharpe.ts`;
- los resultados diarios, los tramos, `V_val` y los filtros de una candidata, como `filtros.ts`: el
  deflactado pasa con 0,950000 o más, redondeado a 6 decimales; una variante o una vecina sin
  resultado no cuenta como positiva; una validación sin resultado no pasa la muestra, el deflactado
  ni los tramos, y una de menos de 3 días no tiene tramos.
"""

import datetime
import math
import struct
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from fractions import Fraction
from typing import Any, Final

from buoh_research import statistics as st

DAY_MS: Final = 86_400_000
_EPOCH: Final = datetime.datetime(1970, 1, 1, tzinfo=datetime.UTC)
CAPITAL_CENTS: Final = st.CAPITAL_CENTS

#: Los filtros, con los nombres y en el orden de `RESEARCH_FILTERS`.
FILTERS: Final = ("costs_and_latency", "deflated_sharpe", "min_sample", "neighbors", "subwindows")
#: Los umbrales de ADR-0025 §4 (`RESEARCH_FILTER_THRESHOLDS`).
MIN_DAYS: Final = 30
MIN_TRADES: Final = 30
DEFLATED_SHARPE_MICROS: Final = 950_000
SUBWINDOWS: Final = 2

# ---------------------------------------------------------------------------------------------
# Las funciones elementales (`funciones.ts`)


def _high_word(x: float) -> int:
    return int(struct.unpack(">i", struct.pack(">d", x)[:4])[0])


def _low_word(x: float) -> int:
    return int(struct.unpack(">I", struct.pack(">d", x)[4:])[0])


def _with_high_word(x: float, high: int) -> float:
    return float(struct.unpack(">d", struct.pack(">i", high) + struct.pack(">d", x)[4:])[0])


def _power_of_two(k: int) -> float:
    """`2^k`, exacto, para un `k` entero de −1022 a 1023."""
    return math.ldexp(1.0, k)


_LN2_HI: Final = 6.9314718036912381649e-1
_LN2_LO: Final = 1.90821492927058770002e-10
_INV_LN2: Final = 1.442695040888963387
_EXP_OVERFLOW: Final = 7.09782712893383973096e2
_EXP_UNDERFLOW: Final = -7.4513321910194110842e2
_P1: Final = 1.66666666666666019037e-1
_P2: Final = -2.77777777770155933842e-3
_P3: Final = 6.61375632143793436117e-5
_P4: Final = -1.6533902205465251539e-6
_P5: Final = 4.13813679705723846039e-8


def exp(x: float) -> float:
    """`e^x`, como `__ieee754_exp` de fdlibm y `exp` de `funciones.ts`."""
    if math.isnan(x):
        return x
    if x > _EXP_OVERFLOW:
        return math.inf
    if x < _EXP_UNDERFLOW:
        return 0.0
    negative = x < 0
    hx = _high_word(x) & 0x7FFFFFFF
    hi = lo = 0.0
    k = 0
    if hx > 0x3FD62E42:
        if hx < 0x3FF0A2B2:
            k = -1 if negative else 1
        else:
            k = math.trunc(_INV_LN2 * x + (-0.5 if negative else 0.5))
        hi = x - k * _LN2_HI
        lo = k * _LN2_LO
        x = hi - lo
    elif hx < 0x3E300000:
        return 1 + x
    t = x * x
    c = x - t * (_P1 + t * (_P2 + t * (_P3 + t * (_P4 + t * _P5))))
    if k == 0:
        return 1 - ((x * c) / (c - 2) - x)
    y = 1 - (lo - (x * c) / (2 - c) - hi)
    if k >= -1021:
        return y * 2 * _power_of_two(1023) if k == 1024 else y * _power_of_two(k)
    return y * _power_of_two(k + 1000) * _power_of_two(-1000)


_TWO54: Final = 1.8014398509481984e16
_LG1: Final = 6.66666666666673513e-1
_LG2: Final = 3.999999999940941908e-1
_LG3: Final = 2.857142874366239149e-1
_LG4: Final = 2.222219843214978396e-1
_LG5: Final = 1.818357216161805012e-1
_LG6: Final = 1.531383769920937332e-1
_LG7: Final = 1.479819860511658591e-1


def log(x: float) -> float:
    """`ln x`, como `__ieee754_log` de fdlibm y `log` de `funciones.ts`."""
    hx = _high_word(x)
    lx = _low_word(x)
    k = 0
    if hx < 0x00100000:
        if ((hx & 0x7FFFFFFF) | lx) == 0:
            return -math.inf
        if hx < 0:
            return math.nan
        k -= 54
        x *= _TWO54
        hx = _high_word(x)
    if hx >= 0x7FF00000:
        return x + x
    k += (hx >> 20) - 1023
    hx &= 0x000FFFFF
    i = (hx + 0x95F64) & 0x100000
    x = _with_high_word(x, hx | (i ^ 0x3FF00000))
    k += i >> 20
    f = x - 1
    if (0x000FFFFF & (2 + hx)) < 3:
        if f == 0:
            if k == 0:
                return 0.0
            return k * _LN2_HI + k * _LN2_LO
        r = f * f * (0.5 - 0.33333333333333333 * f)
        if k == 0:
            return f - r
        return k * _LN2_HI - (r - k * _LN2_LO - f)
    s = f / (2 + f)
    z = s * s
    i = hx - 0x6147A
    w = z * z
    j = 0x6B851 - hx
    t1 = w * (_LG2 + w * (_LG4 + w * _LG6))
    t2 = z * (_LG1 + w * (_LG3 + w * (_LG5 + w * _LG7)))
    i |= j
    r = t2 + t1
    if i > 0:
        hfsq = 0.5 * f * f
        if k == 0:
            return f - (hfsq - s * (hfsq + r))
        return k * _LN2_HI - (hfsq - (s * (hfsq + r) + k * _LN2_LO) - f)
    if k == 0:
        return f - s * (f - r)
    return k * _LN2_HI - (s * (f - r) - k * _LN2_LO - f)


_A: Final = (
    2.2352520354606839287,
    161.02823106855587881,
    1067.6894854603709582,
    18154.981253343561249,
    0.065682337918207449113,
)
_B: Final = (
    47.20258190468824187,
    976.09855173777669322,
    10260.932208618978205,
    45507.789335026729956,
)
_C: Final = (
    0.39894151208813466764,
    8.8831497943883759412,
    93.506656132177855979,
    597.27027639480026226,
    2494.5375852903726711,
    6848.1904505362823326,
    11602.651437647350124,
    9842.7148383839780218,
    1.0765576773720192317e-8,
)
_D: Final = (
    22.266688044328115691,
    235.38790178262499861,
    1519.377599407554805,
    6485.558298266760755,
    18615.571640885098091,
    34900.952721145977266,
    38912.003286093271411,
    19685.429676859990727,
)
_P: Final = (
    0.21589853405795699,
    0.1274011611602473639,
    0.022235277870649807,
    0.001421619193227893466,
    2.9112874951168792e-5,
    0.02307344176494017303,
)
_Q: Final = (
    1.28426009614491121,
    0.468238212480865118,
    0.0659881378689285515,
    0.00378239633202758244,
    7.29751555083966205e-5,
)
_SQRT_32: Final = 5.656854249492380195206754896838
_ONE_OVER_SQRT_2PI: Final = 0.398942280401432677939946059934
_HALF_EPSILON: Final = 2.220446049250313e-16 * 0.5


def _gaussian_tail(x: float, ratio: float) -> float:
    """`e^(−x²/2)` partido en dos, como `do_del` de R."""
    square = math.trunc(x * 16) / 16
    rest = (x - square) * (x + square)
    return exp(-square * square * 0.5) * exp(-rest * 0.5) * ratio


def normal_cdf(x: float) -> float:
    """`Φ(x)`, como `pnorm` de R (Cody) y `normalCdf` de `funciones.ts`."""
    if math.isnan(x):
        return x
    y = abs(x)
    if y <= 0.67448975:
        numerator = 0.0
        denominator = 0.0
        if y > _HALF_EPSILON:
            square = x * x
            numerator = _A[4] * square
            denominator = square
            for a, b in zip(_A[:3], _B[:3], strict=True):
                numerator = (numerator + a) * square
                denominator = (denominator + b) * square
        return 0.5 + (x * (numerator + _A[3])) / (denominator + _B[3])
    if y <= _SQRT_32:
        numerator = _C[8] * y
        denominator = y
        for c, d in zip(_C[:7], _D[:7], strict=True):
            numerator = (numerator + c) * y
            denominator = (denominator + d) * y
        lower = _gaussian_tail(y, (numerator + _C[7]) / (denominator + _D[7]))
    elif -37.5193 < x < 8.2924:
        inverse = 1 / (x * x)
        numerator = _P[5] * inverse
        denominator = inverse
        for p, q in zip(_P[:4], _Q[:4], strict=True):
            numerator = (numerator + p) * inverse
            denominator = (denominator + q) * inverse
        ratio = (inverse * (numerator + _P[4])) / (denominator + _Q[4])
        lower = _gaussian_tail(x, (_ONE_OVER_SQRT_2PI - ratio) / y)
    else:
        return 1.0 if x > 0 else 0.0
    return 1 - lower if x > 0 else lower


def normal_quantile(p: float) -> float:
    """`Φ⁻¹(p)` con AS 241 (PPND16), como `normalQuantile` de `funciones.ts`."""
    if not 0 <= p <= 1:
        raise ValueError("La probabilidad no está en [0, 1].")
    if p == 0:
        return -math.inf
    if p == 1:
        return math.inf
    q = p - 0.5
    if abs(q) <= 0.425:
        r = 0.180625 - q * q
        return (
            q
            * (
                (
                    (
                        (
                            (
                                (
                                    (2.5090809287301226727e3 * r + 3.3430575583588128105e4) * r
                                    + 6.7265770927008700853e4
                                )
                                * r
                                + 4.5921953931549871457e4
                            )
                            * r
                            + 1.3731693765509461125e4
                        )
                        * r
                        + 1.9715909503065514427e3
                    )
                    * r
                    + 1.3314166789178437745e2
                )
                * r
                + 3.387132872796366608
            )
        ) / (
            (
                (
                    (
                        (
                            (
                                (5.226495278852854561e3 * r + 2.8729085735721942674e4) * r
                                + 3.930789580009271061e4
                            )
                            * r
                            + 2.1213794301586595867e4
                        )
                        * r
                        + 5.3941960214247511077e3
                    )
                    * r
                    + 6.871870074920579083e2
                )
                * r
                + 4.2313330701600911252e1
            )
            * r
            + 1
        )
    r = p if q < 0 else 1 - p
    r = math.sqrt(-log(r))
    if r <= 5:
        r -= 1.6
        value = (
            (
                (
                    (
                        (
                            (
                                (7.7454501427834140764e-4 * r + 2.27238449892691845833e-2) * r
                                + 2.4178072517745061177e-1
                            )
                            * r
                            + 1.27045825245236838258
                        )
                        * r
                        + 3.64784832476320460504
                    )
                    * r
                    + 5.7694972214606914055
                )
                * r
                + 4.6303378461565452959
            )
            * r
            + 1.42343711074968357734
        ) / (
            (
                (
                    (
                        (
                            (
                                (1.05075007164441684324e-9 * r + 5.475938084995344946e-4) * r
                                + 1.51986665636164571966e-2
                            )
                            * r
                            + 1.4810397642748007459e-1
                        )
                        * r
                        + 6.8976733498510000455e-1
                    )
                    * r
                    + 1.6763848301838038494
                )
                * r
                + 2.05319162663775882187
            )
            * r
            + 1
        )
    else:
        r -= 5
        value = (
            (
                (
                    (
                        (
                            (
                                (2.01033439929228813265e-7 * r + 2.71155556874348757815e-5) * r
                                + 1.2426609473880784386e-3
                            )
                            * r
                            + 2.6532189526576123093e-2
                        )
                        * r
                        + 2.9656057182850489123e-1
                    )
                    * r
                    + 1.7848265399172913358
                )
                * r
                + 5.4637849111641143699
            )
            * r
            + 6.6579046435011037772
        ) / (
            (
                (
                    (
                        (
                            (
                                (2.04426310338993978564e-15 * r + 1.4215117583164458887e-7) * r
                                + 1.8463183175100546818e-5
                            )
                            * r
                            + 7.868691311456132591e-4
                        )
                        * r
                        + 1.4875361290850614852e-2
                    )
                    * r
                    + 1.3692988092273580531e-1
                )
                * r
                + 5.9983220655588793769e-1
            )
            * r
            + 1
        )
    return -value if q < 0 else value


# ---------------------------------------------------------------------------------------------
# El Sharpe diario y el deflactado (`sharpe.ts`)

_EULER_GAMMA: Final = 0.5772156649015329
_E: Final = 2.718281828459045


@dataclass(frozen=True, slots=True)
class Moments:
    """El Sharpe diario de `days` días, su asimetría y su curtosis (γ₄ = 3 en una normal)."""

    days: int
    sharpe: float
    skewness: float
    kurtosis: float


def daily_moments(cents: Sequence[int]) -> Moments | None:
    """Los momentos de los centavos de cada día, o `None` si el Sharpe no está definido."""
    sharpe = st.daily_sharpe(cents)
    if sharpe is None:
        return None
    returns = [value / CAPITAL_CENTS for value in cents]
    total = 0.0
    for value in returns:
        total += value
    mean = total / len(returns)
    second = third = fourth = 0.0
    for value in returns:
        difference = value - mean
        square = difference * difference
        second += square
        third += square * difference
        fourth += square * difference * difference
    count = len(returns)
    deviation = math.sqrt(second / count)
    return Moments(
        days=count,
        sharpe=sharpe,
        skewness=third / count / (deviation * deviation * deviation),
        kurtosis=fourth / count / (deviation * deviation * deviation * deviation),
    )


def expected_max_sharpe(trials: int, variance: float) -> float:
    """`SR₀ = √V · ((1 − g) Φ⁻¹(1 − 1/N) + g Φ⁻¹(1 − 1/(N e)))`, con `g` la constante de
    Euler-Mascheroni; 0 con `N = 1`."""
    if isinstance(trials, bool) or not isinstance(trials, int) or trials < 1:
        raise ValueError("El número de intentos es un entero positivo.")
    if not (variance >= 0 and math.isfinite(variance)):
        raise ValueError("La varianza es finita y no negativa.")
    if trials == 1:
        return 0.0
    return math.sqrt(variance) * (
        (1 - _EULER_GAMMA) * normal_quantile(1 - 1 / trials)
        + _EULER_GAMMA * normal_quantile(1 - 1 / (trials * _E))
    )


def probabilistic_sharpe(moments: Moments, benchmark: float = 0.0) -> float | None:
    """`Φ((SR − SR*) √(T − 1) / √(1 − γ₃ SR + (γ₄ − 1)/4 · SR²))`, o `None` si el radicando no es
    positivo."""
    sharpe, days = moments.sharpe, moments.days
    radicand = 1 - moments.skewness * sharpe + ((moments.kurtosis - 1) / 4) * sharpe * sharpe
    if not radicand > 0:
        return None
    return normal_cdf(((sharpe - benchmark) * math.sqrt(days - 1)) / math.sqrt(radicand))


# ---------------------------------------------------------------------------------------------
# Los filtros (`filtros.ts`)


@dataclass(frozen=True, slots=True)
class Subwindow:
    from_ms: int
    to_ms: int
    net_result_cents: int


@dataclass(frozen=True, slots=True)
class DailyResults:
    """Lo que da una ventana para los filtros: `r_d` en centavos, día a día, los días con
    horario, las liquidadas y los tres tramos, o `None` con menos de 3 días."""

    daily_cents: tuple[int, ...]
    schedule_days: int
    trades: int
    subwindows: tuple[Subwindow, ...] | None


def subwindow_bounds(from_ms: int, to_ms: int) -> tuple[tuple[int, int], ...] | None:
    """Los tres tramos de `[desde, hasta)`: los dos primeros con los mismos días naturales,
    enteros, y el último con los que sobran; `None` con menos de 3 días."""
    third = (to_ms - from_ms) // (3 * DAY_MS) * DAY_MS
    if third <= 0:
        return None
    return (
        (from_ms, from_ms + third),
        (from_ms + third, from_ms + 2 * third),
        (from_ms + 2 * third, to_ms),
    )


def daily_results(
    settlements: Iterable[tuple[int, int]], open_days: Iterable[int], from_ms: int, to_ms: int
) -> DailyResults:
    """Los resultados de una ventana desde el instante y los centavos de cada liquidada, en orden,
    y los días UTC con horario (`statistics.schedule_days`), como `DailyAccumulator`: una liquidada
    al cerrar la ventana cuenta su último día y su último tramo."""
    if not to_ms > from_ms:
        raise ValueError("La ventana termina después de empezar.")
    first, last = from_ms // DAY_MS, (to_ms - 1) // DAY_MS
    opened = sorted(day for day in set(open_days) if first <= day <= last)
    bounds = subwindow_bounds(from_ms, to_ms)
    tramos = [0, 0, 0]
    totals = dict.fromkeys(opened, 0)
    trades = 0
    for instant, cents in settlements:
        moment = min(instant, to_ms - 1)
        day = moment // DAY_MS
        totals[day] = totals.get(day, 0) + cents
        trades += 1
        if bounds is not None:
            index = next(index for index, (_start, end) in enumerate(bounds) if moment < end)
            tramos[index] += cents
    return DailyResults(
        daily_cents=tuple(totals[day] for day in sorted(totals)),
        schedule_days=len(opened),
        trades=trades,
        subwindows=None
        if bounds is None
        else tuple(
            Subwindow(start, end, tramos[index]) for index, (start, end) in enumerate(bounds)
        ),
    )


@dataclass(frozen=True, slots=True)
class Family:
    """`N_val` y los estadísticos de las mediciones en validación de una familia (ADR-0025 §3)."""

    n: int
    statistics: st.Statistics

    @classmethod
    def of(cls, document: Mapping[str, Any]) -> Family:
        """Desde `{n, statistics}`, como la lleva el encargo 1.1.0."""
        statistics = document["statistics"]
        return cls(
            int(document["n"]),
            st.Statistics(
                int(statistics["count"]),
                int(statistics["sum_micros"]),
                int(statistics["sum_squares_micros"]),
            ),
        )

    def document(self) -> dict[str, Any]:
        return {"n": self.n, "statistics": self.statistics.document()}


def family_variance(statistics: st.Statistics) -> float | None:
    """`V_val`: el binario64 más cercano a `(m·Σx² − (Σx)²) / (m·(m − 1)·10¹²)`, o `None` con
    menos de 2 mediciones, como `familyVariance`."""
    count = statistics.count
    if count < 2:
        return None
    numerator = count * statistics.sum_squares_micros - statistics.sum_micros**2
    if numerator < 0:
        raise ValueError("Los estadísticos no salen de unas mediciones.")
    if numerator == 0:
        return 0.0
    value = float(Fraction(numerator, count * (count - 1) * 10**12))
    if not (value >= 2.0**-1022 and math.isfinite(value)):
        raise ValueError("La fracción no cabe en un binario64 normal.")
    return value


def passes_deflated_sharpe(value: float | None) -> bool:
    """0,950000 o más, redondeado a 6 decimales como se muestra."""
    return value is not None and st.micros(value) >= DEFLATED_SHARPE_MICROS


def fixed6(value: float) -> str:
    """Un binario64 en millonésimas exactas, redondeado al par, como `fixed6` de `redondeo.ts`."""
    amount = st.micros(value)
    magnitude = abs(amount)
    return f"{'-' if amount < 0 else ''}{magnitude // 1_000_000}.{magnitude % 1_000_000:06d}"


@dataclass(frozen=True, slots=True)
class Deflated:
    n: int
    variance: float | None
    expected_max: float | None
    value: float | None


@dataclass(frozen=True, slots=True)
class CandidateFilters:
    """Los filtros de una finalista, con lo que los decide y los que no pasa, en orden."""

    validation: DailyResults | None
    moments: Moments | None
    deflated: Deflated
    variants: tuple[int | None, int | None]
    neighbors: tuple[int | None, ...]
    failed: tuple[str, ...]

    def document(self) -> dict[str, Any]:
        """Lo que da `ResearchCandidateFilters` de estas cifras, sin las identidades."""

        def optional(value: float | None) -> str | None:
            return None if value is None else fixed6(value)

        validation, moments, deflated = self.validation, self.moments, self.deflated
        return {
            "daily_sharpe": None
            if validation is None
            else {
                "days": len(validation.daily_cents),
                "kurtosis": optional(None if moments is None else moments.kurtosis),
                "sharpe": optional(None if moments is None else moments.sharpe),
                "skewness": optional(None if moments is None else moments.skewness),
            },
            "deflated_sharpe": {
                "expected_max": optional(deflated.expected_max),
                "n": deflated.n,
                "value": optional(deflated.value),
                "variance": optional(deflated.variance),
            },
            "failed": list(self.failed),
            "sample": None
            if validation is None
            else {"schedule_days": validation.schedule_days, "trades": validation.trades},
            "subwindows": None
            if validation is None or validation.subwindows is None
            else [
                {
                    "from_utc": st_utc(item.from_ms),
                    "net_result_cents": item.net_result_cents,
                    "to_utc": st_utc(item.to_ms),
                }
                for item in validation.subwindows
            ],
        }


def st_utc(ms: int) -> str:
    """Un instante como lo escriben los contratos: `AAAA-MM-DDTHH:MM:SS.mmmZ`."""
    instant = _EPOCH + datetime.timedelta(milliseconds=ms)
    return instant.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def candidate_filters(
    validation: DailyResults | None,
    family: Family,
    variants: tuple[int | None, int | None],
    neighbors: Sequence[int | None],
) -> CandidateFilters:
    """Los filtros de una finalista (ADR-0025 §4), como `candidateFilters`: su validación, o `None`
    si no tiene resultado; la familia; el resultado neto de sus variantes de `cost_scale` 1,5 y de
    2000 ms; y el de cada vecina, en su orden, `None` sin resultado."""
    if isinstance(family.n, bool) or not isinstance(family.n, int) or family.n < 1:
        raise ValueError("N_val es un entero positivo.")
    variance = family_variance(family.statistics)
    expected: float | None
    if family.n == 1:
        expected = 0.0
    elif variance is None:
        expected = None
    else:
        expected = expected_max_sharpe(family.n, variance)
    moments = None if validation is None else daily_moments(validation.daily_cents)
    value = None
    if validation is not None and expected is not None and moments is not None:
        value = probabilistic_sharpe(moments, expected)
    failed: list[str] = []
    costs, latency = variants
    if costs is None or costs <= 0 or latency is None or latency <= 0:
        failed.append("costs_and_latency")
    if not passes_deflated_sharpe(value):
        failed.append("deflated_sharpe")
    if validation is None or validation.schedule_days < MIN_DAYS or validation.trades < MIN_TRADES:
        failed.append("min_sample")
    positive = sum(1 for cents in neighbors if cents is not None and cents > 0)
    if not neighbors or 3 * positive < 2 * len(neighbors):
        failed.append("neighbors")
    windows = () if validation is None or validation.subwindows is None else validation.subwindows
    if sum(1 for item in windows if item.net_result_cents > 0) < SUBWINDOWS:
        failed.append("subwindows")
    return CandidateFilters(
        validation=validation,
        moments=moments,
        deflated=Deflated(family.n, variance, expected, value),
        variants=variants,
        neighbors=tuple(neighbors),
        failed=tuple(failed),
    )


def failed_of(document: Mapping[str, Any]) -> list[str]:
    """Los filtros que no pasa un `ResearchCandidateFilters`, en orden, desde sus cifras, como
    `researchFailedFilters`: lo que el motor comprueba de lo que deja `buoh-backtest`."""
    failed: list[str] = []
    variants = document["variants"]
    costs, latency = variants["cost_scale_1.5"], variants["latency_2000"]
    if costs is None or costs <= 0 or latency is None or latency <= 0:
        failed.append("costs_and_latency")
    value = document["deflated_sharpe"]["value"]
    if value is None or Fraction(value) < Fraction(DEFLATED_SHARPE_MICROS, 1_000_000):
        failed.append("deflated_sharpe")
    sample = document["sample"]
    if sample is None or sample["schedule_days"] < MIN_DAYS or sample["trades"] < MIN_TRADES:
        failed.append("min_sample")
    neighbors = document["neighbors"]
    positive = sum(1 for item in neighbors if (item["validation_net_result_cents"] or 0) > 0)
    if not neighbors or 3 * positive < 2 * len(neighbors):
        failed.append("neighbors")
    windows = document["subwindows"] or []
    if sum(1 for item in windows if item["net_result_cents"] > 0) < SUBWINDOWS:
        failed.append("subwindows")
    return failed
