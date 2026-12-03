"""El estudio de un mercado (ADR-0023 §1, paso 2, y §10; PR 4d3b de su §14).

Antes de buscar, el motor mide en la ventana de entrenamiento los patrones descriptivos del mercado
de la búsqueda, que van al informe semanal (`patterns` de `ResearchWeeklyReport`). No son propuestas
ni evidencia, y lo que cambien de la agenda llega en un PR. El estudio corre después del registro,
porque los datos son los del conjunto que registra la API, y no cambia la especificación, ya
registrada; su estado es `study` (`ResearchEngineStatus`).

Todos salen de los cierres de cada minuto UTC: el último tick de cada minuto o el cierre de su vela
de 1 minuto. El retorno de un minuto es su cierre entre el del minuto anterior, menos 1, solo si
los dos minutos tienen cierre. Cada patrón lleva su muestra (`sample`), y su valor va con 6
decimales:

- `autocorrelation`: la correlación de Pearson de los retornos de un minuto con los de `bucket`
  minutos antes, de 1 a 5; la muestra, los pares;
- `hour_of_day` y `day_of_week`: la desviación típica de los retornos de un minuto de cada hora
  UTC (de 0 a 23) o de cada día de la semana UTC (de 0, el domingo, a 6, como `weekday_utc` de
  ADR-0022), en puntos básicos (por 10 000); la muestra, los retornos;
- `volatility_regime`: la volatilidad de cada hora es la raíz de la suma de los cuadrados de sus
  retornos, en las horas con 30 o más. Sus terciles dan tres regímenes (0, el más tranquilo, a 2),
  y el valor es la fracción de las horas de cada régimen cuya hora siguiente sigue en él: con un
  tercio, la volatilidad no se agrupa; la muestra, los pares de horas seguidas;
- `cross_market`: la correlación de Pearson de los retornos de cada hora del mercado con los del
  otro (`other_symbol`), del cierre de una hora al de la siguiente, en las horas que comparten sus
  ventanas de entrenamiento. Los cierres de cada hora de los otros mercados son los de su último
  estudio, que el motor guarda en el disco del VPS como una caché que se vuelve a armar al
  estudiarlos otra vez; los de R_100, en una búsqueda del oro con su control, son los de esa misma
  búsqueda.

Un patrón sin muestra suficiente para su valor (dos pares, o una desviación nula en una
correlación) no sale. El estudio recorre la serie una vez, de registro en registro, y guarda solo
sumas y los cierres de cada hora, así que su memoria no depende de los ticks.
"""

import json
import math
import os
import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Final, Literal

from buoh_research import host as hs
from buoh_research import search as se
from buoh_research.service import utc_text

type PatternName = Literal[
    "autocorrelation", "cross_market", "day_of_week", "hour_of_day", "volatility_regime"
]

MINUTE_MS: Final = 60_000
HOUR_MS: Final = 3_600_000
AUTOCORRELATION_LAGS: Final = 5
#: Los retornos de una hora para que cuente en los regímenes.
REGIME_MIN_RETURNS: Final = 30
#: De una fracción de retorno a puntos básicos.
BASIS_POINTS: Final = 10_000
_DIRECTORY: Final = "estudio"
_FORMAT: Final = "buoh-research-hourly-closes"
_SYMBOL: Final = re.compile(r"[A-Za-z0-9_]{1,32}\Z", re.ASCII)
#: Los cierres de cada hora de un mercado que guarda el estudio: algo más de un año.
MAX_HOURS: Final = 24 * 400


def signed_fixed6(micros: int) -> str:
    """Unas millonésimas con signo como `SignedFixed6`, sin `-0.000000`."""
    sign = "-" if micros < 0 else ""
    magnitude = abs(micros)
    return f"{sign}{magnitude // 1_000_000}.{magnitude % 1_000_000:06d}"


@dataclass(frozen=True, slots=True)
class Pattern:
    """Un patrón del estudio, como lo lleva `ResearchWeeklyReport`."""

    pattern: PatternName
    symbol: str
    other_symbol: str | None
    bucket: int | None
    from_ms: int
    to_ms: int
    value_micros: int
    sample: int

    def document(self) -> dict[str, Any]:
        return {
            "bucket": self.bucket,
            "other_symbol": self.other_symbol,
            "pattern": self.pattern,
            "sample": self.sample,
            "symbol": self.symbol,
            "value": signed_fixed6(self.value_micros),
            "window": {"from_utc": utc_text(self.from_ms), "to_utc": utc_text(self.to_ms)},
        }


@dataclass(frozen=True, slots=True)
class HourlyCloses:
    """Los cierres de cada hora de un mercado en una ventana, por el número de la hora desde
    1970."""

    symbol: str
    from_ms: int
    to_ms: int
    closes: Mapping[int, float]


@dataclass(frozen=True, slots=True)
class StudyResult:
    patterns: tuple[Pattern, ...]
    closes: tuple[HourlyCloses, ...]


@dataclass(slots=True)
class _Sums:
    """Las sumas de una correlación o de una desviación típica."""

    n: int = 0
    x: float = 0.0
    y: float = 0.0
    xx: float = 0.0
    yy: float = 0.0
    xy: float = 0.0

    def add(self, x: float, y: float = 0.0) -> None:
        self.n += 1
        self.x += x
        self.y += y
        self.xx += x * x
        self.yy += y * y
        self.xy += x * y

    def correlation(self) -> float | None:
        if self.n < 2:
            return None
        n = self.n
        var_x = self.xx / n - (self.x / n) ** 2
        var_y = self.yy / n - (self.y / n) ** 2
        if var_x <= 0 or var_y <= 0:
            return None
        value = (self.xy / n - self.x * self.y / (n * n)) / math.sqrt(var_x * var_y)
        return max(-1.0, min(1.0, value))

    def deviation(self) -> float | None:
        if self.n < 2:
            return None
        return math.sqrt(max(0.0, self.xx / self.n - (self.x / self.n) ** 2))


@dataclass(slots=True)
class _Series:
    """Lo que acumula el estudio de una serie, minuto a minuto."""

    lags: list[_Sums] = field(
        default_factory=lambda: [_Sums() for _ in range(AUTOCORRELATION_LAGS)]
    )
    hours: list[_Sums] = field(default_factory=lambda: [_Sums() for _ in range(24)])
    weekdays: list[_Sums] = field(default_factory=lambda: [_Sums() for _ in range(7)])
    hour_squares: dict[int, float] = field(default_factory=dict)
    hour_counts: dict[int, int] = field(default_factory=dict)
    closes: dict[int, float] = field(default_factory=dict)
    recent: dict[int, float] = field(default_factory=dict)
    previous: tuple[int, float] | None = None

    def close(self, minute: int, price: float) -> None:
        if self.previous is not None and self.previous[0] == minute - 1 and self.previous[1] > 0:
            self._return(minute, price / self.previous[1] - 1.0)
        self.previous = (minute, price)
        self.closes[minute // 60] = price

    def _return(self, minute: int, value: float) -> None:
        for lag in range(1, AUTOCORRELATION_LAGS + 1):
            earlier = self.recent.get(minute - lag)
            if earlier is not None:
                self.lags[lag - 1].add(earlier, value)
        self.recent[minute] = value
        self.recent.pop(minute - AUTOCORRELATION_LAGS, None)
        hour = minute // 60
        self.hours[hour % 24].add(value)
        # El 1970-01-01 fue jueves: con el domingo en 0, el día 0 es el 4.
        self.weekdays[(minute // 1440 + 4) % 7].add(value)
        self.hour_squares[hour] = self.hour_squares.get(hour, 0.0) + value * value
        self.hour_counts[hour] = self.hour_counts.get(hour, 0) + 1


def _price(item: hs.HostItem, symbol: str) -> tuple[int, str] | None:
    """El instante y el precio de un tick o del cierre de una vela de 1 minuto del mercado."""
    value = item.input
    if isinstance(value, hs.ViewTickInput | hs.HistoryTickInput) and value.symbol == symbol:
        return item.instant_ms, value.price
    if isinstance(value, hs.DerivCandleInput) and value.symbol == symbol:
        return value.start_ms, value.close
    return None


def _accumulate(items: Iterable[hs.HostItem], symbol: str, from_ms: int, to_ms: int) -> _Series:
    series = _Series()
    minute: int | None = None
    close: float | None = None
    for item in items:
        found = _price(item, symbol)
        if found is None or not from_ms <= found[0] < to_ms:
            continue
        current = found[0] // MINUTE_MS
        if current != minute:
            if minute is not None and close is not None:
                series.close(minute, close)
            minute = current
        close = float(found[1])
    if minute is not None and close is not None:
        series.close(minute, close)
    return series


def _micros(value: float | None) -> int | None:
    if value is None or not math.isfinite(value):
        return None
    return round(value * 1_000_000)


def _regimes(series: _Series) -> list[tuple[int, int]]:
    """Por régimen, de 0 a 2: los pares de horas seguidas que empiezan en él y los que siguen."""
    volatility = {
        hour: math.sqrt(series.hour_squares[hour])
        for hour, count in series.hour_counts.items()
        if count >= REGIME_MIN_RETURNS
    }
    if len(volatility) < 3:
        return []
    ordered = sorted(volatility.values())
    low, high = ordered[len(ordered) // 3], ordered[2 * len(ordered) // 3]

    def regime(value: float) -> int:
        return 0 if value < low else 1 if value < high else 2

    counts = [[0, 0] for _ in range(3)]
    for hour, value in volatility.items():
        following = volatility.get(hour + 1)
        if following is not None:
            item = counts[regime(value)]
            item[0] += 1
            item[1] += regime(following) == regime(value)
    return [(total, same) for total, same in counts]


def _hourly_returns(closes: Mapping[int, float], from_ms: int, to_ms: int) -> dict[int, float]:
    return {
        hour: price / closes[hour - 1] - 1.0
        for hour, price in closes.items()
        if hour - 1 in closes and closes[hour - 1] > 0 and from_ms <= hour * HOUR_MS < to_ms
    }


def _cross(market: HourlyCloses, other: HourlyCloses) -> Pattern | None:
    from_ms, to_ms = max(market.from_ms, other.from_ms), min(market.to_ms, other.to_ms)
    if from_ms >= to_ms:
        return None
    mine = _hourly_returns(market.closes, from_ms, to_ms)
    theirs = _hourly_returns(other.closes, from_ms, to_ms)
    sums = _Sums()
    for hour in sorted(mine.keys() & theirs.keys()):
        sums.add(mine[hour], theirs[hour])
    value = _micros(sums.correlation())
    if value is None:
        return None
    return Pattern("cross_market", market.symbol, other.symbol, None, from_ms, to_ms, value, sums.n)


def study(
    data: Mapping[str, se.SeriesData],
    window: tuple[int, int],
    others: Mapping[str, HourlyCloses],
) -> StudyResult:
    """Los patrones del mercado de una búsqueda (`data["market"]`) en su ventana de entrenamiento
    (`window`), con los de `cross_market` frente a `others` y a la serie de R_100 de la búsqueda, si
    la tiene, y los cierres de cada hora de las series de la búsqueda, para guardarlos."""
    from_ms, to_ms = window
    studied: dict[str, tuple[HourlyCloses, _Series]] = {}
    for role in sorted(data):
        source = data[role]
        series = _accumulate(source.items, source.symbol, from_ms, to_ms)
        closes = dict(sorted(series.closes.items())[-MAX_HOURS:])
        studied[role] = (HourlyCloses(source.symbol, from_ms, to_ms, closes), series)
    market_closes, market = studied["market"]
    symbol = market_closes.symbol
    patterns: list[Pattern] = []

    def add(name: PatternName, bucket: int | None, value: float | None, sample: int) -> None:
        micros = _micros(value)
        if micros is not None:
            patterns.append(Pattern(name, symbol, None, bucket, from_ms, to_ms, micros, sample))

    for lag, sums in enumerate(market.lags, start=1):
        add("autocorrelation", lag, sums.correlation(), sums.n)
    grouped: tuple[tuple[PatternName, list[_Sums]], ...] = (
        ("day_of_week", market.weekdays),
        ("hour_of_day", market.hours),
    )
    for name, groups in grouped:
        for bucket, sums in enumerate(groups):
            deviation = sums.deviation()
            add(name, bucket, None if deviation is None else deviation * BASIS_POINTS, sums.n)
    for bucket, (total, same) in enumerate(_regimes(market)):
        if total >= 2:
            add("volatility_regime", bucket, same / total, total)
    compared = {name: item for name, item in others.items() if name != symbol}
    for role, (loaded, _series) in studied.items():
        if role != "market" and loaded.symbol != symbol:
            compared[loaded.symbol] = loaded
    for other in sorted(compared):
        pattern = _cross(market_closes, compared[other])
        if pattern is not None:
            patterns.append(pattern)
    patterns.sort(key=lambda item: (item.pattern, item.other_symbol or "", item.bucket or 0))
    return StudyResult(tuple(patterns), tuple(closes for closes, _series in studied.values()))


class ClosesStore:
    """Los cierres de cada hora del último estudio de cada mercado, en `<state_dir>/estudio/`. Es
    una caché: lo que no se puede leer no cuenta, y vuelve con el próximo estudio del mercado."""

    def __init__(self, state_dir: Path) -> None:
        self._root: Final = state_dir / _DIRECTORY

    def save(self, closes: HourlyCloses) -> None:
        if _SYMBOL.match(closes.symbol) is None:
            raise ValueError("El símbolo no es el de un mercado.")
        document = {
            "closes": [[hour, price] for hour, price in sorted(closes.closes.items())],
            "format": _FORMAT,
            "from_ms": closes.from_ms,
            "symbol": closes.symbol,
            "to_ms": closes.to_ms,
        }
        self._root.mkdir(parents=True, exist_ok=True)
        path = self._root / f"{closes.symbol}.json"
        partial = path.with_name(path.name + ".parcial")
        partial.write_text(json.dumps(document, separators=(",", ":")), encoding="utf-8")
        os.replace(partial, path)

    def load(self) -> dict[str, HourlyCloses]:
        found: dict[str, HourlyCloses] = {}
        try:
            paths = sorted(self._root.glob("*.json"))
        except OSError:
            return found
        for path in paths:
            closes = _parse_closes(path)
            if closes is not None and path.stem == closes.symbol:
                found[closes.symbol] = closes
        return found


def _parse_closes(path: Path) -> HourlyCloses | None:
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
    except OSError, ValueError:
        return None
    if not isinstance(document, dict) or set(document) != {
        "closes",
        "format",
        "from_ms",
        "symbol",
        "to_ms",
    }:
        return None
    symbol, from_ms, to_ms, items = (
        document["symbol"],
        document["from_ms"],
        document["to_ms"],
        document["closes"],
    )
    if (
        document["format"] != _FORMAT
        or not isinstance(symbol, str)
        or _SYMBOL.match(symbol) is None
        or not isinstance(from_ms, int)
        or not isinstance(to_ms, int)
        or not isinstance(items, list)
        or len(items) > MAX_HOURS
    ):
        return None
    closes: dict[int, float] = {}
    for item in items:
        if (
            not isinstance(item, list)
            or len(item) != 2
            or not isinstance(item[0], int)
            or isinstance(item[0], bool)
            or not isinstance(item[1], int | float)
            or isinstance(item[1], bool)
            or not math.isfinite(item[1])
        ):
            return None
        closes[item[0]] = float(item[1])
    return HourlyCloses(symbol, from_ms, to_ms, closes)
