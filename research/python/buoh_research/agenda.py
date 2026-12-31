"""La agenda del motor (ADR-0023 §1, paso 1; PR 4d3b de su §14).

La agenda es un archivo versionado de `research/python`, `agenda.json`, que dice qué estudiar: en
cada entrada, el mercado y sus datos, la parte de la gramática que se recorre, las series con sus
secuencias, el presupuesto de cada etapa, la latencia y cuántos días de la serie van al arranque de
los indicadores, al entrenamiento y a la validación. Cambiarla es un PR. El motor la recorre en
orden (`buoh_research.cycle`) y, de cada entrada, compone la especificación de su búsqueda con los
datos que hay (`compose_spec`):

- de cada serie, el tramo de sus secuencias de datos (ticks o velas) que llega al dataset más
  reciente, como lo compone la API (contratos de dominio, «Mensajes de la API», «El conjunto»): el
  último tramo de la secuencia que empieza más tarde y, si empieza en el log 1, el último de la
  anterior, que llega hasta ella;
- el final de la serie es el principio del día UTC del final de ese tramo, en la serie que termina
  antes, así que una entrada da otra búsqueda como mucho una vez al día, cuando hay datos nuevos;
- la serie va hacia atrás desde su final: la validación, el entrenamiento y el arranque, con sus
  días. Si algún tramo no llega tan atrás, la entrada no tiene datos suficientes y espera. Cada
  serie lleva solo las secuencias de datos que tocan su período, porque la API rechaza una que no
  lo toca: cuando la captura en vivo cubra sola el período, la historia sale de la especificación;
- la semilla sale del SHA-256 del JCS de la entrada y del período, así que los mismos datos dan la
  misma especificación, con la misma identidad, y el motor no la vuelve a correr si ya la resumió.

Una entrada puede llevar además un final fijo (`end_utc`, el principio de un día UTC): entonces la
serie termina ahí, y no en los datos más recientes, y va hacia atrás con sus días. En cada serie,
los tramos de sus secuencias de datos que tocan ese período, seguidos como arriba, tienen que
empezar en su arranque o antes y llegar a su final; si no, la entrada espera. Las secuencias que no
lo tocan, como la captura en vivo de una serie que termina en la historia, salen de la
especificación. Mientras sean las mismas, con las mismas versiones del motor y del evaluador, la
entrada da siempre la misma búsqueda, y el motor la corre una vez: no vuelve a correr una búsqueda
que su registro tiene resumida. El registro guarda las de los últimos 90 días
(`buoh_research.journal`), así que una entrada fija sale de la agenda antes; si no, su búsqueda
volvería a correr entera, y la API la daría por resumida (`already_summarized`).

Al cargarla, la agenda rechaza una entrada cuyo arranque no cubre el indicador más largo de su
gramática en su temporalidad más larga, con la regla de `apps/backtest` (`warmup_too_short`,
ADR-0024 §7): `3 * (n + 1)` intervalos de la temporalidad, con `tick` en 2 s, de horas de mercado
entre el principio de la serie y el del entrenamiento. Como la entrada no sabe en qué días cae su
arranque, cuenta las horas de su símbolo en el peor caso (`worst_market_ms`): sin los fines de
semana y, en cada semana empezada, con un día cerrado por un festivo y otro con un cierre temprano
(precisión del PR del arranque de la agenda en ADR-0023 §14). Una entrada de un símbolo sin sus
horas en `MARKET_HOURS` no carga.

Al cargarla, la agenda rechaza también una entrada cuya búsqueda no cabe en su tope de 48 horas
(`search_too_long`; precisión del PR que avisa antes de una entrada que no cabe en ADR-0023 §14):
lo estima `estimate_search` con los grupos de cada serie, los eventos de los días de cada grupo y
los tiempos medidos en el VPS, en el peor caso de lo que no se sabe sin correrla. Como cualquier
cambio de la agenda, llega al VPS con el actualizador, que antes pasa las pruebas: una agenda que
no carga no llega.

Desde el PR de la agenda (ADR-0023 §14, precisión de ese PR), la agenda lee los datos de
`GET /api/v2/investigacion/datasets`, que da también, de cada secuencia, si su último dataset está
en un tramo y cuándo se publicó, y no compone una búsqueda que la API rechazaría por ellos:

- una secuencia de datos solo sigue a la anterior si el último tramo de la anterior termina en su
  último dataset publicado y tiene instantes, como pide la API entre la historia y la captura en
  vivo (`seriesJoins`): un dataset sin verificar al final de la historia deja un hueco hasta la
  captura, y la serie empieza entonces en la captura;
- las secuencias de datos que quedan en la serie, las que tocan su período, llegan a sus dos
  extremos: un período que empieza o termina entre el último tick de la historia y el primero en
  vivo deja una sola de las dos, que no llega a ese extremo, y la entrada espera;
- cada secuencia de registros va entera en un solo tramo, desde su log 1 y hasta su último
  dataset, y la serie no termina después de la publicación de ese dataset, que es semanal en
  `lotes_horarios`: sin final fijo, termina como tarde al principio del día de esa publicación, y
  con final fijo, la entrada espera a la publicación siguiente. Una historia de registros
  (`CLOSED_RECORD_SEQUENCES`) no recibe nada más, así que no limita el final, pero tiene que tener
  todos sus datasets.

La API sigue decidiendo si los datos cubren el período: si no, rechaza el registro
(`datasets_not_covered`), y el motor lo vuelve a intentar en la vuelta siguiente. No puede ver, como
tampoco la API, si la historia publicada llega hasta el primer tick en vivo: lo comprueba el
backtest.

La agenda no reparte el presupuesto entre entradas: ADR-0023 §1 lo permite, según lo visto en
entrenamiento, y llegará con un PR propio si hace falta.
"""

import hashlib
import json
import math
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final

from buoh_research import grammar as gr
from buoh_research import search as se
from buoh_research.contracts import canonical_json, load_validator
from buoh_research.evaluator import STRATEGY_EVALUATOR_VERSION
from buoh_research.service import utc_text
from buoh_research.view import instant_ms

#: La agenda de `research/python`.
AGENDA_PATH: Final = Path(__file__).resolve().parents[1] / "agenda.json"
FORMAT: Final = "buoh-research-agenda"
FORMAT_VERSION: Final = 1
DAY_MS: Final = 86_400_000
MAX_ENTRIES: Final = 64
#: Los días de una serie, como mucho: algo más de un año (ADR-0023 §11).
MAX_DAYS: Final = 400
AGENDA_MAX_BYTES: Final = 1024 * 1024
#: La versión del evaluador de la especificación, la de `packages/strategy-sdk`.
EVALUATOR_VERSION: Final = STRATEGY_EVALUATOR_VERSION.removeprefix("strategy-evaluator-")
_ENTRY_KEYS: Final = frozenset(
    {"days", "grammar", "latency_ms", "market", "methods", "name", "series"}
)
#: La clave que puede llevar una entrada, además de las de `_ENTRY_KEYS`.
_END_KEY: Final = "end_utc"
_DAYS_KEYS: Final = frozenset({"train", "validation", "warmup"})
_NAME: Final = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*\Z", re.ASCII)
_DATA_KINDS: Final = frozenset({"candles", "ticks"})
# Un final cualquiera, para comprobar al cargar la agenda que cada entrada da una especificación
# válida: 400 días después del lunes 2026-01-05 a las 00:00 UTC.
_PROBE_END_MS: Final = 1_767_571_200_000 + 400 * DAY_MS
#: El intervalo de cada temporalidad en el arranque mínimo, con `tick` en 2 s, como `TIMEFRAME_MS`
#: de `apps/backtest/src/execute.ts` (ADR-0024 §7).
WARMUP_INTERVAL_MS: Final[Mapping[str, int]] = {
    "tick": 2_000,
    "5s": 5_000,
    "15s": 15_000,
    "1m": 60_000,
    "5m": 300_000,
    "15m": 900_000,
    "60m": 3_600_000,
}


@dataclass(frozen=True, slots=True)
class MarketHours:
    """Las horas de mercado de un símbolo en el peor caso, del horario de Deriv (`trading_times`).

    `weekdays` son los días de la semana con mercado (0, el lunes); `day_ms`, lo menos que cotiza
    uno de ellos sin festivo ni cierre temprano; y `short_day_ms`, lo menos que cotiza uno con un
    cierre temprano. Con `closures`, cada semana empezada de un tramo puede tener uno de esos días
    cerrado entero, por un festivo, y otro con un cierre temprano."""

    weekdays: frozenset[int]
    day_ms: int
    short_day_ms: int
    closures: bool


#: R_100 cotiza todos los días, de 00:00 a 23:59:59, que el horario cuenta hasta las 00:00 del día
#: siguiente. El oro, de lunes a viernes: de lunes a jueves, 23 horas, con una hora de cierre
#: diario; los viernes, hasta las 20:55; y su cierre temprano más corto, hasta las 16:30. Son los
#: horarios de Deriv del 2025-11-01 al 2027-03-31, leídos el 2026-12-24 (ADR-0023 §14, precisión
#: del PR del arranque de la agenda).
MARKET_HOURS: Final[Mapping[str, MarketHours]] = {
    "R_100": MarketHours(frozenset(range(7)), DAY_MS, DAY_MS, closures=False),
    "frxXAUUSD": MarketHours(frozenset(range(5)), 75_300_000, 59_400_000, closures=True),
}


class AgendaError(ValueError):
    """La agenda no es la del motor."""


def _worst_aligned_ms(hours: MarketHours, days: int) -> int:
    open_days = min(
        sum(1 for offset in range(days) if (start + offset) % 7 in hours.weekdays)
        for start in range(7)
    )
    weeks = math.ceil(days / 7) if hours.closures else 0
    closed = min(weeks, open_days)
    short = min(weeks, open_days - closed)
    return (open_days - closed - short) * hours.day_ms + short * hours.short_day_ms


def worst_market_ms(symbol: str, days: int) -> int:
    """El tiempo de mercado de `symbol` en `days` días UTC seguidos, en el peor caso: con el
    principio en el día de la semana que deja menos días con mercado y, en cada semana empezada,
    un día cerrado y otro con un cierre temprano si el símbolo los tiene (`MarketHours`). Un tramo
    contiene los más cortos que empiezan en su mismo día, así que cuenta el mayor de los de 1 a
    `days` días: con más días nunca da menos."""
    hours = MARKET_HOURS[symbol]
    return max(_worst_aligned_ms(hours, length) for length in range(1, days + 1))


def warmup_needed_ms(grammar: Mapping[str, Any]) -> int:
    """El arranque que pide la candidata más exigente de una gramática, como tiempo de mercado:
    `3 * (n + 1)` intervalos de su temporalidad más larga, con `n` el mayor máximo de los `n` de sus
    indicadores, 1 si no tiene (`warmup_too_short` de `apps/backtest`, ADR-0024 §7)."""
    n: int = max(
        [1, *(int(item["n"]["max"]) for item in grammar["indicators"] if item["n"] is not None)]
    )
    interval = max(WARMUP_INTERVAL_MS[item] for item in grammar["timeframes"])
    return 3 * (n + 1) * interval


def _warmup(document: Mapping[str, Any], name: str) -> None:
    symbols = sorted(
        {document["market"]["symbol"], *(series["symbol"] for series in document["series"])}
    )
    days = document["days"]["warmup"]
    needed = warmup_needed_ms(document["grammar"])
    for symbol in symbols:
        if symbol not in MARKET_HOURS:
            raise AgendaError(f"{name}: no se conocen las horas de mercado de {symbol}.")
        worst = worst_market_ms(symbol, days)
        if worst < needed:
            raise AgendaError(
                f"{name}: su arranque de {days} días da {worst} ms de mercado de {symbol} en el "
                f"peor caso, y su gramática pide {needed} (warmup_too_short)."
            )


# ---------------------------------------------------------------------------------------------
# Lo que tardaría la búsqueda de una entrada (precisión del PR que avisa antes de una entrada que
# no cabe en ADR-0023 §14)

#: Los procesos de la búsqueda en el VPS del motor: los 4 núcleos de su VPS-2, que `preparar.sh`
#: da a `processes` con `nproc` (ADR-0023 §11).
VPS_PROCESSES: Final = 4
#: Los ticks de cada símbolo por día de calendario en producción: R_100, uno cada 2 segundos; el
#: oro, unos 56 500 (ADR-0023 §14, precisión de la búsqueda del oro).
TICKS_PER_DAY: Final[Mapping[str, int]] = {"R_100": 43_200, "frxXAUUSD": 56_500}
#: Las velas de Deriv de un día, como mucho: una por minuto.
CANDLES_PER_DAY: Final = 1440
#: Lo que cuesta armar un grupo en el VPS, en nanosegundos de un proceso por evento: unos 143 µs
#: antes del PR que arma cada grupo más barato, calibrados con las tandas de la búsqueda del oro
#: del 2026-12-26 (descripción del PR #296, «El modelo»), y unas 12 veces menos desde él, como lo
#: midió en local (descripción del PR #300, «En local»).
GROUP_NS_PER_EVENT: Final = 12_000
#: Lo que cuesta medir una candidata en el VPS, en nanosegundos de un proceso por evento de su
#: grupo, según su temporalidad. Sale de las dos búsquedas medidas en el VPS (descripción del PR
#: #296, «El modelo»): unos 1,125 s por candidata con 1m y 5m en la de R_100 del 2026-12-14, con
#: 92 días de arranque y entrenamiento (3 974 400 eventos), y unos 1,26 s con tick, 15s, 1m y 5m en
#: la del oro del 2026-12-26, con 46 días (2 599 000). Dan unos 283 ns en las temporalidades que
#: no son `tick` y unos 1091 con `tick`, que se redondean hacia arriba. `5s`, sin medir, cuenta como
#: `tick`. El PR que arma cada grupo más barato no cambió el bucle, las reglas ni los indicadores.
CANDIDATE_NS_PER_EVENT: Final[Mapping[str, int]] = {
    "tick": 1_100,
    "5s": 1_100,
    "15s": 300,
    "1m": 300,
    "5m": 300,
    "15m": 300,
    "60m": 300,
}
#: Lo que ocupa en el disco un grupo por evento, sin los huecos de sus archivos: unos 80 bytes, y
#: unos 105 con `tick`, con ticks sintéticos del oro (ADR-0023 §14, precisión del PR que hace
#: caber los grupos en la carpeta de trabajo).
GROUP_BYTES_PER_EVENT: Final[Mapping[str, int]] = {
    "tick": 105,
    "5s": 105,
    "15s": 80,
    "1m": 80,
    "5m": 80,
    "15m": 80,
    "60m": 80,
}
#: La lectura de los datos y el estudio del mercado, antes de las series: unas 1,4 horas en la
#: búsqueda del oro del 2026-12-26, redondeadas a 1,5.
PREPARE_MS: Final = 5_400_000


@dataclass(frozen=True, slots=True)
class SeriesEstimate:
    """Lo que tardaría una serie de una búsqueda en el VPS, con lo que lo decide."""

    role: str
    #: Los grupos distintos de su entrenamiento: temporalidad, contrato sin sus importes, lado y
    #: antigüedad máxima de los datos (`search._group_key`).
    groups: int
    #: Los eventos de un grupo de entrenamiento (el arranque y el entrenamiento) y de uno de
    #: validación (la serie entera), con los ticks o las velas de un día de calendario.
    train_events: int
    validation_events: int
    #: Los grupos de entrenamiento que arma la serie, con los que vuelve a armar si no caben en la
    #: carpeta de trabajo (`search.WORK_BYTES`).
    builds: int
    duration_ms: int


@dataclass(frozen=True, slots=True)
class SearchEstimate:
    """Lo que tardaría la búsqueda de una entrada en el VPS: la lectura de los datos y el estudio,
    y sus series, una detrás de otra."""

    series: tuple[SeriesEstimate, ...]
    duration_ms: int


def _role_options(grammar: gr.Grammar, role: str, symbol: str) -> int:
    """Los contratos distintos sin sus importes de una serie: los multiplicadores y las duraciones,
    que en el control de R_100 son los más cercanos a los de la búsqueda (`Grammar.role`)."""
    found = grammar.role(role, symbol, "", "")
    return len(set(found.multipliers)) + len(set(found.durations))


def _series_estimate(
    spec: Mapping[str, Any],
    grammar: gr.Grammar,
    series: Mapping[str, Any],
    days: Mapping[str, int],
    *,
    group_ns: int,
    bytes_per_event: Mapping[str, int],
) -> SeriesEstimate:
    """El modelo de una serie, en segundos de los procesos del VPS repartidos entre
    `VPS_PROCESSES`: armar sus grupos y medir sus candidatas, en las tres etapas, en validación y en
    la PBO.

    - Cada grupo de entrenamiento se arma una vez si todos caben en `search.WORK_BYTES`. Si no,
      cada lote, de la etapa al azar (`search.RANDOM_BATCH`), de cada generación y de cada
      estructura de Optuna, vuelve a armar los que no caben, como en el peor caso de la
      descripción del PR #296 («Lo que no se sabe sin correrlo: la evolución»): todos los lotes
      usan todos los grupos.
    - Las candidatas al azar se reparten entre las temporalidades; las de la evolución y de Optuna,
      las finalistas y las de la PBO cuentan todas con la más cara, porque se concentran en las
      mejores, que pueden ser de cualquiera.
    - La validación arma un grupo por finalista, como mucho uno por grupo de entrenamiento.
    - No cuenta los grupos de entrenamiento que la PBO volvería a armar si la validación los sacó
      de la carpeta: con las entradas de la agenda desde el PR de la búsqueda y la agenda, en las
      de ticks los grupos de entrenamiento y los de validación de una serie no caben juntos, y
      volver a armarlos todos costaría, con los costos de hoy, como mucho unas 0,3 horas por
      serie."""
    per_day = TICKS_PER_DAY[series["symbol"]] if spec["market"]["data"] == "ticks" else None
    per_day = CANDLES_PER_DAY if per_day is None else per_day
    train_events = per_day * (days["warmup"] + days["train"])
    validation_events = per_day * (days["warmup"] + days["train"] + days["validation"])
    timeframes = grammar.timeframes
    per_timeframe = (
        _role_options(grammar, series["role"], series["symbol"])
        * len(grammar.sides)
        * len(grammar.data_ages)
    )
    groups = per_timeframe * len(timeframes)
    group_bytes = sum(per_timeframe * train_events * bytes_per_event[item] for item in timeframes)
    methods = spec["methods"]
    lots = (
        -(-methods["random"]["candidates"] // se.RANDOM_BATCH)
        + methods["evolutionary"]["generations"]
        + methods["optuna"]["structures"]
    )
    builds = groups
    if group_bytes > se.WORK_BYTES:
        fitting = se.WORK_BYTES * groups // group_bytes
        builds += max(0, lots - 1) * (groups - fitting)
    finalists = int(series["validation_finalists"])
    mean_ns = sum(CANDIDATE_NS_PER_EVENT[item] for item in timeframes) // len(timeframes)
    top_ns = max(CANDIDATE_NS_PER_EVENT[item] for item in timeframes)
    focused = (
        methods["evolutionary"]["generations"] * methods["evolutionary"]["population"]
        + methods["optuna"]["structures"] * methods["optuna"]["trials_per_structure"]
    )
    process_ns = (
        builds * train_events * group_ns
        + min(groups, finalists) * validation_events * group_ns
        + methods["random"]["candidates"] * train_events * mean_ns
        + (focused + se.PBO_STRUCTURES) * train_events * top_ns
        + finalists * validation_events * top_ns
    )
    duration_ms = -(-process_ns // (VPS_PROCESSES * 1_000_000))
    return SeriesEstimate(
        role=series["role"],
        groups=groups,
        train_events=train_events,
        validation_events=validation_events,
        builds=builds,
        duration_ms=duration_ms,
    )


def estimate_search(
    spec: Mapping[str, Any],
    *,
    group_ns: int = GROUP_NS_PER_EVENT,
    bytes_per_event: Mapping[str, int] = GROUP_BYTES_PER_EVENT,
) -> SearchEstimate:
    """Lo que tardaría en el VPS una búsqueda con la especificación `spec`, con los días de sus
    ventanas: una estimación, con los tiempos medidos de este módulo. `group_ns` y
    `bytes_per_event` dejan rehacerla con los de una versión anterior del motor."""
    grammar = gr.Grammar(spec)
    windows = spec["windows"]
    period_from = instant_ms(spec["period"]["from_utc"])
    train_from = instant_ms(windows["train"]["from_utc"])
    validation_from = instant_ms(windows["validation"]["from_utc"])
    end = instant_ms(windows["validation"]["to_utc"])
    days = {
        "warmup": (train_from - period_from) // DAY_MS,
        "train": (validation_from - train_from) // DAY_MS,
        "validation": (end - validation_from) // DAY_MS,
    }
    series = tuple(
        _series_estimate(
            spec, grammar, item, days, group_ns=group_ns, bytes_per_event=bytes_per_event
        )
        for item in spec["series"]
    )
    return SearchEstimate(series, PREPARE_MS + sum(item.duration_ms for item in series))


def _fits(probe: Mapping[str, Any], name: str) -> None:
    """Rechaza una entrada cuya búsqueda no cabe en su tope de 48 horas (`search.MAX_SEARCH_MS`)
    según `estimate_search`, con sus grupos, los eventos de cada grupo y las horas de cada serie."""
    estimate = estimate_search(probe)
    if estimate.duration_ms <= se.MAX_SEARCH_MS:
        return
    parts = "; ".join(
        f"{item.role}: {item.groups} grupos de {item.train_events} eventos en entrenamiento y "
        f"{item.validation_events} en validación, {item.builds} armados, unas "
        f"{item.duration_ms / 3_600_000:.1f} horas"
        for item in estimate.series
    )
    raise AgendaError(
        f"{name}: su búsqueda tardaría unas {estimate.duration_ms / 3_600_000:.1f} horas en el "
        f"VPS, más que su tope de {se.MAX_SEARCH_MS // 3_600_000} ({parts}) (search_too_long)."
    )


@dataclass(frozen=True, slots=True)
class AgendaEntry:
    name: str
    document: Mapping[str, Any]

    @property
    def total_days(self) -> int:
        days = self.document["days"]
        return int(days["warmup"]) + int(days["train"]) + int(days["validation"])

    @property
    def end_ms(self) -> int | None:
        """El final fijo de su serie, o `None` si termina en los datos más recientes."""
        end = self.document.get(_END_KEY)
        return None if end is None else instant_ms(end)


@dataclass(frozen=True, slots=True)
class Agenda:
    entries: tuple[AgendaEntry, ...]


def _days(value: Any, name: str) -> None:
    if not isinstance(value, dict) or set(value) != _DAYS_KEYS:
        raise AgendaError(f"{name}: days tiene warmup, train y validation.")
    for key in sorted(_DAYS_KEYS):
        item = value[key]
        low = 0 if key == "warmup" else 1
        if not isinstance(item, int) or isinstance(item, bool) or not low <= item <= MAX_DAYS:
            raise AgendaError(f"{name}: days.{key} es un entero de {low} a {MAX_DAYS}.")
    if sum(value.values()) > MAX_DAYS:
        raise AgendaError(f"{name}: la serie tiene {MAX_DAYS} días como mucho.")


def _end(value: Any, name: str, total_days: int) -> None:
    try:
        ms = instant_ms(value)
        canonical = utc_text(ms)
        # El principio de la serie también tiene que caber en los contratos.
        utc_text(ms - total_days * DAY_MS)
    except ValueError, OverflowError:
        ms, canonical = None, None
    if ms is None or ms % DAY_MS != 0 or canonical != value:
        raise AgendaError(
            f"{name}: end_utc es el principio de un día UTC, AAAA-MM-DDT00:00:00.000Z, y su "
            "serie empieza en 1970 o después."
        )


def _spec(
    entry: AgendaEntry,
    from_ms: int,
    end_ms: int,
    series: Sequence[Mapping[str, Any]] | None = None,
) -> dict[str, Any]:
    document = entry.document
    days = document["days"]
    train_from = from_ms + days["warmup"] * DAY_MS
    validation_from = train_from + days["train"] * DAY_MS
    period = {"from_utc": utc_text(from_ms), "to_utc": utc_text(end_ms)}
    digest = hashlib.sha256(canonical_json({"entry": document, "period": period})).digest()
    return {
        "execution": {
            "before_first_quote": "first_quote_backwards",
            "cost_scale": "1",
            "latency_ms": document["latency_ms"],
        },
        "grammar": document["grammar"],
        "market": document["market"],
        "methods": document["methods"],
        "period": period,
        "primary_metric": "daily_sharpe",
        "schema_version": "1.0.0",
        "seed": str(int.from_bytes(digest[:8], "big")),
        "series": document["series"] if series is None else list(series),
        "versions": {"engine": gr.ENGINE_VERSION, "evaluator": EVALUATOR_VERSION},
        "windows": {
            "train": {"from_utc": utc_text(train_from), "to_utc": utc_text(validation_from)},
            "validation": {"from_utc": utc_text(validation_from), "to_utc": utc_text(end_ms)},
        },
    }


def spec_errors(spec: Mapping[str, Any]) -> list[str]:
    """Lo que no cumple una especificación: su JSON Schema y sus reglas entre campos."""
    errors = load_validator("research-search-spec").errors(spec)
    if errors:
        return ["/".join(str(part) for part in error.path) for error in errors]
    return gr.spec_rule_errors(spec)


def parse_agenda(document: Any) -> Agenda:
    """La agenda de un documento ya leído, con cada entrada comprobada: sus claves, sus días, la
    especificación que da con un período cualquiera y su arranque (`_warmup`)."""
    if not isinstance(document, dict) or set(document) != {"entries", "format", "format_version"}:
        raise AgendaError("La agenda tiene format, format_version y entries.")
    if document["format"] != FORMAT or document["format_version"] != FORMAT_VERSION:
        raise AgendaError("La agenda no es de este formato.")
    raw = document["entries"]
    if not isinstance(raw, list) or not 1 <= len(raw) <= MAX_ENTRIES:
        raise AgendaError(f"La agenda tiene de 1 a {MAX_ENTRIES} entradas.")
    entries: list[AgendaEntry] = []
    for index, item in enumerate(raw):
        if not isinstance(item, dict) or not _ENTRY_KEYS <= set(item) <= _ENTRY_KEYS | {_END_KEY}:
            raise AgendaError(
                f"La entrada {index} tiene solo {', '.join(sorted(_ENTRY_KEYS))} y, si quiere, "
                f"{_END_KEY}."
            )
        name = item["name"]
        if not isinstance(name, str) or len(name) > 64 or _NAME.match(name) is None:
            raise AgendaError(f"La entrada {index} tiene un nombre en minúsculas, con guiones.")
        if any(entry.name == name for entry in entries):
            raise AgendaError(f"{name}: el nombre se repite.")
        _days(item["days"], name)
        if _END_KEY in item:
            _end(item[_END_KEY], name, sum(item["days"].values()))
        entry = AgendaEntry(name, item)
        probe_end = _PROBE_END_MS if entry.end_ms is None else entry.end_ms
        probe = _spec(entry, probe_end - entry.total_days * DAY_MS, probe_end)
        errors = spec_errors(probe)
        if errors:
            raise AgendaError(f"{name}: no da una especificación válida: {', '.join(errors)}.")
        try:
            gr.Grammar(probe)
        except ValueError as error:
            # Las reglas de la gramática que su contrato no comprueba, como la del take profit
            # (ADR-0023 §6, precisión del PR de la búsqueda y la agenda).
            raise AgendaError(f"{name}: su gramática no vale: {error}") from None
        _warmup(item, name)
        _fits(probe, name)
        entries.append(entry)
    return Agenda(tuple(entries))


def load_agenda(path: Path = AGENDA_PATH) -> Agenda:
    """La agenda de `path`."""
    try:
        data = path.read_bytes()
    except OSError:
        raise AgendaError("No se puede leer la agenda.") from None
    if len(data) > AGENDA_MAX_BYTES:
        raise AgendaError("La agenda pasa de su tope.")
    try:
        document = json.loads(data.decode("utf-8"))
    except UnicodeDecodeError, json.JSONDecodeError:
        raise AgendaError("La agenda no es JSON en UTF-8.") from None
    return parse_agenda(document)


#: Las historias de registros, pedidas una vez y terminadas, con cuántos datasets tienen enteras,
#: como `CLOSED_RECORD_SEQUENCES` de `apps/api/src/research/datasets.ts`: no limitan el final de la
#: serie, pero tienen que estar enteras (contratos de dominio, «El conjunto»).
CLOSED_RECORD_SEQUENCES: Final[Mapping[str, int]] = {
    "lotes_historia_horarios": 25,
    "lotes_historia_horarios_b": 1,
}


@dataclass(frozen=True, slots=True)
class _Interval:
    from_ms: int
    to_ms: int
    first_log: int


def _intervals(item: Mapping[str, Any]) -> list[_Interval]:
    found = [
        _Interval(
            instant_ms(interval["from_utc"]), instant_ms(interval["to_utc"]), interval["first_log"]
        )
        for interval in item["intervals"]
        if interval["from_utc"] is not None and interval["to_utc"] is not None
    ]
    return sorted(found, key=lambda interval: (interval.from_ms, interval.to_ms))


def _reaches_last(item: Mapping[str, Any]) -> bool:
    """Si el último tramo de una secuencia de datos termina en su último dataset publicado y tiene
    instantes: así lo elegido de ella llega a su último dataset, como pide la API a la secuencia
    anterior de una serie (`seriesJoins`)."""
    intervals = item["intervals"]
    return bool(item["last_in_interval"]) and intervals[-1]["to_utc"] is not None


def _block(
    sequences: Sequence[str],
    coverage: Mapping[str, Mapping[str, Any]],
    period: tuple[int, int] | None = None,
) -> _Interval | None:
    """El tramo de las secuencias de datos de una serie que llega al dataset más reciente o, con un
    período fijo (`period`), el de los tramos que lo tocan: una secuencia sin ninguno no entra en la
    serie. Una secuencia sigue a la anterior si empieza en su log 1 y la anterior llega hasta su
    último dataset (`_reaches_last`)."""
    chains: list[tuple[Mapping[str, Any], list[_Interval]]] = []
    for name in sequences:
        item = coverage.get(name)
        if item is None:
            return None
        if item["data"] not in _DATA_KINDS:
            continue
        intervals = _intervals(item)
        if period is not None:
            intervals = [
                interval for interval in intervals if _overlaps(interval, period[0], period[1])
            ]
            if not intervals:
                continue
        if not intervals:
            return None
        chains.append((item, intervals))
    if not chains:
        return None
    chains.sort(key=lambda chain: (chain[1][0].from_ms, chain[1][-1].to_ms))
    last = chains[-1][1][-1]
    from_ms, first_log = last.from_ms, last.first_log
    for item, intervals in reversed(chains[:-1]):
        # La secuencia siguiente empieza en el segmento 0 de su log 1 y sigue a la anterior hasta
        # su último dataset (contratos de dominio, «El conjunto»).
        if first_log != 1 or not _reaches_last(item):
            break
        previous = intervals[-1]
        if previous.from_ms >= from_ms:
            break
        from_ms, first_log = previous.from_ms, previous.first_log
    return _Interval(from_ms, last.to_ms, first_log)


def _records_limit(name: str, item: Mapping[str, Any]) -> tuple[bool, int | None]:
    """Si una secuencia de registros cubre una serie y, si limita su final, hasta dónde: va entera
    en un solo tramo, desde su log 1 y hasta su último dataset publicado, y la serie no termina
    después de la publicación de ese último dataset, en el orden del log. Una historia de registros
    no la limita, pero tiene todos sus datasets (`recordsSelection` de la API)."""
    intervals = item["intervals"]
    if len(intervals) != 1 or intervals[0]["first_log"] != 1 or not item["last_in_interval"]:
        return False, None
    closed = CLOSED_RECORD_SEQUENCES.get(name)
    if closed is not None:
        return intervals[0]["dataset_count"] == closed, None
    return True, instant_ms(item["last_published_at_utc"])


def _touches(item: Mapping[str, Any], from_ms: int, to_ms: int) -> bool:
    """Si una secuencia toca el período: una de registros, siempre, porque va entera."""
    if item["data"] not in _DATA_KINDS:
        return True
    return any(_overlaps(interval, from_ms, to_ms) for interval in _intervals(item))


def _covers(
    sequences: Sequence[str], coverage: Mapping[str, Mapping[str, Any]], from_ms: int, to_ms: int
) -> bool:
    """Si los tramos de las secuencias de datos que quedan en una serie, los que tocan el período,
    llegan a sus dos extremos, como pide la API (`bounds` en `selectResearchDatasets`): un período
    que empieza o termina entre el último tick de la historia y el primero en vivo deja en la serie
    una sola de las dos, que no llega a ese extremo."""
    touching = [
        interval
        for name in sequences
        if coverage[name]["data"] in _DATA_KINDS
        for interval in _intervals(coverage[name])
        if _overlaps(interval, from_ms, to_ms)
    ]
    return (
        bool(touching)
        and min(interval.from_ms for interval in touching) <= from_ms
        and max(interval.to_ms for interval in touching) >= to_ms
    )


def _overlaps(interval: _Interval, from_ms: int, to_ms: int) -> bool:
    """Si un tramo toca el período, con los extremos incluidos, como `dataSelection` de la API."""
    return interval.from_ms <= to_ms and interval.to_ms >= from_ms


def compose_spec(entry: AgendaEntry, coverage_document: Mapping[str, Any]) -> dict[str, Any] | None:
    """La especificación de `entry` con los datos de `coverage_document` (lo que da
    `GET /api/v2/investigacion/datasets`), hasta su final fijo si lo tiene, o `None` si no hay datos
    suficientes."""
    coverage = {item["sequence"]: item for item in coverage_document["sequences"]}
    fixed_ms = entry.end_ms
    period = None if fixed_ms is None else (fixed_ms - entry.total_days * DAY_MS, fixed_ms)
    blocks = []
    limits: list[int] = []
    for series in entry.document["series"]:
        block = _block(series["sequences"], coverage, period)
        if block is None:
            return None
        blocks.append(block)
        for name in series["sequences"]:
            if coverage[name]["data"] in _DATA_KINDS:
                continue
            usable, limit = _records_limit(name, coverage[name])
            if not usable:
                return None
            if limit is not None:
                limits.append(limit)
    if fixed_ms is None:
        end_ms = min([*(block.to_ms for block in blocks), *limits]) // DAY_MS * DAY_MS
    elif any(block.to_ms < fixed_ms for block in blocks) or any(
        limit < fixed_ms for limit in limits
    ):
        return None
    else:
        end_ms = fixed_ms
    from_ms = end_ms - entry.total_days * DAY_MS
    if any(block.from_ms > from_ms for block in blocks):
        return None
    series = [
        {
            **item,
            "sequences": [
                name for name in item["sequences"] if _touches(coverage[name], from_ms, end_ms)
            ],
        }
        for item in entry.document["series"]
    ]
    if not all(_covers(item["sequences"], coverage, from_ms, end_ms) for item in series):
        return None
    spec = _spec(entry, from_ms, end_ms, series)
    errors = spec_errors(spec)
    if errors:
        raise AgendaError(f"{entry.name}: no da una especificación válida: {', '.join(errors)}.")
    return spec


def search_id_of(spec: Mapping[str, Any]) -> str:
    """La identidad de una especificación (`deriveResearchSearchId`)."""
    return "sha256:" + hashlib.sha256(canonical_json(spec)).hexdigest()
