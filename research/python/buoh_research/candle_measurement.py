"""La medición de cuánto se parecen las velas de Deriv del oro y las de buoh (ADR-0033 §7; PR 1b de
su §9).

Antes del código de la confirmación, el motor mide una vez, entre dos búsquedas, en cuanto hay una
búsqueda del oro en velas de la versión 1.1.0 o posterior con su resumen (`measured_searches`):

1. **Las velas.** En el período de la más reciente de esas búsquedas, en 1, 5 y 15 minutos y
   dentro del horario, qué parte de las velas de Deriv tiene una de buoh con el mismo inicio, y al
   revés; en las que tienen pareja, qué parte tiene igual la apertura, el máximo, el mínimo y el
   cierre, y los cuantiles de la diferencia, en diezmilésimas del precio de Deriv; y cuánto tarda
   el primer tick de un intervalo después del fin de la vela anterior, que es cuándo decide la
   estrategia con las velas de buoh (`compare_candles`). Las velas son las que arma el anfitrión
   (`buoh_research.host`) con cada serie, como las ve la estrategia (`candle_series`).
2. **Las decisiones, solo en entrenamiento.** De las finalistas de esas búsquedas, qué parte de
   sus entradas en velas de Deriv tiene una en las de buoh, en la vela con el mismo inicio y con el
   mismo lado, y su resultado neto y sus operaciones en entrenamiento en las dos
   (`search.train_trades`, con la versión en ticks de `buoh_research.tick_version`). La medición
   no tiene ninguna forma de pedir la validación.
3. **El costo.** El tiempo y la memoria más alta del proceso al armar las velas de 1 minuto de buoh
   con los ticks del período, con la que ya tenía al empezar (`PeakMemory`), para estimar lo que
   tarda una confirmación.

Las finalistas son las definiciones de `permanente/estrategias/` cuyo origen es una de esas
búsquedas, comprobadas por su SHA-256, que la repetición sube antes de registrar sus backtests, y
solo las de las finalistas, nunca las de sus vecinas (`buoh_research.replay`); si un número tuviera
más de una, la primera que se escribió (`finalist_definitions`). El registro del ciclo dice cuántas
tiene cada búsqueda, y el documento dice cuántas encontró. La serie de velas de Deriv es la del
conjunto registrado de la búsqueda (`GET /api/v1/investigacion/busquedas/{id}`), y la de ticks del
oro, la que da la API para su período con `POST /api/v1/investigacion/datasets/seleccion`, sin
registrar nada (ADR-0033 §7, «Los datos»). Las dos se comprueban con sus hashes
(`buoh_research.datasets`) y se arman con el `view_loader` del ciclo.

Escribe solo cifras agregadas, sin ningún precio, en `permanente/mediciones/velas/`, con el
SHA-256 de su JCS por nombre (`MEASUREMENTS`), que no vence; el agente la lee con su token. Una
medición escrita no se repite (`written`).

**Lo que decide** (ADR-0033 §7): si menos de la mitad de las entradas en velas de Deriv de las
finalistas medidas tienen una en velas de buoh en la misma vela y con el mismo lado, `below_half`
es `true`, y el agente detiene el PR 3 y le presenta al propietario la medición.
"""

import functools
import hashlib
import json
import re
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final, Literal, Protocol

import numpy as np
from numpy.typing import NDArray

from buoh_research import evaluator as ev
from buoh_research import host as hs
from buoh_research import search as se
from buoh_research.contracts import canonical_json, load_validator
from buoh_research.datasets import (
    ObjectCache,
    VerifiedDataset,
    dataset_refs,
    fetch_datasets,
)
from buoh_research.grammar import ENGINE_VERSION, semantic_errors
from buoh_research.journal import SearchEntry
from buoh_research.replay import STRATEGIES
from buoh_research.retry import Retrying, retry
from buoh_research.service import utc_text
from buoh_research.storage import ListedObject, ObjectReader
from buoh_research.tick_version import TICK_PROFILES, tick_sequences, tick_version
from buoh_research.view import instant_ms

FORMAT: Final = "buoh-research-candle-measurement"
FORMAT_VERSION: Final = 1
#: Donde va la medición, por el SHA-256 de su JCS: `permanente/` no vence (ADR-0023 §7).
MEASUREMENTS: Final = "permanente/mediciones/velas/"
MEASUREMENT_MAX_BYTES: Final = 1024 * 1024
#: La definición de una finalista, como mucho, al leerla de `permanente/estrategias/`.
DEFINITION_MAX_BYTES: Final = 64 * 1024
#: Las temporalidades de las búsquedas del oro en velas (ADR-0033 §7).
TIMEFRAMES: Final = ("1m", "5m", "15m")
_TIMEFRAME_MS: Final[Mapping[str, int]] = {"1m": 60_000, "5m": 300_000, "15m": 900_000}
#: Los cuantiles de cada cifra: los de la muestra, sin interpolar.
QUANTILES: Final = (("p50", 0.5), ("p90", 0.9), ("p99", 0.99), ("max", 1.0))
#: La versión del motor desde la que una búsqueda del oro en velas se mide (ADR-0033 §1 y §7).
FIRST_VERSION: Final = (1, 1, 0)
#: Cada cuántas salidas del anfitrión avisa de que el motor sigue.
_PULSE_EVERY: Final = 256
_DAY_MS: Final = 86_400_000
_FIELDS: Final = ("open", "high", "low", "close")
_HEX: Final = re.compile(r"[0-9a-f]{64}\Z", re.ASCII)
_SEARCH_ID: Final = re.compile(r"sha256:[0-9a-f]{64}\Z", re.ASCII)
_COMMIT: Final = re.compile(r"[0-9a-f]{40}\Z", re.ASCII)
_BPS: Final = re.compile(r"[0-9]+\.[0-9]{4}\Z", re.ASCII)
_CONTRACT_TYPES: Final = frozenset({"MULTUP", "MULTDOWN", "CALL", "PUT"})
_VERSION: Final = re.compile(r"([0-9]+)\.([0-9]+)\.([0-9]+)\Z", re.ASCII)


class MeasurementError(Exception):
    """La medición no se puede hacer: su código va al estado (`RESEARCH_ENGINE_ERRORS`)."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code: Final = code


class MeasurementNotReadyError(Exception):
    """Ninguna de las búsquedas que mide tiene todavía definiciones de finalistas en
    `permanente/estrategias/`, como una cuya repetición no subió ninguna: no es un fallo, y el
    ciclo la vuelve a intentar entre las búsquedas siguientes (ADR-0023 §14, precisión del PR de
    las cotizaciones con ceros finales)."""


# ---------------------------------------------------------------------------------------------
# Las velas de cada serie


@dataclass(frozen=True, slots=True)
class CandleSeries:
    """Las velas que cierran en una serie, en una temporalidad, en su orden: su principio, su fin,
    el instante del evento que la cierra, que es cuándo decide con ella la estrategia, sus precios
    en binario64 y si está incompleta; y el horario de cada día UTC de la serie, por su fecha."""

    timeframe: str
    start_ms: NDArray[np.int64]
    end_ms: NDArray[np.int64]
    decided_ms: NDArray[np.int64]
    prices: Mapping[str, NDArray[np.float64]]
    incomplete: NDArray[np.bool_]
    schedules: Mapping[str, tuple[tuple[int, int], ...]]
    #: Los ticks que pasaron por el anfitrión; con velas de Deriv, 0.
    ticks: int

    def __len__(self) -> int:
        return len(self.start_ms)


class _Collector:
    def __init__(self) -> None:
        self.start: list[int] = []
        self.end: list[int] = []
        self.decided: list[int] = []
        self.prices: dict[str, list[float]] = {name: [] for name in _FIELDS}
        self.incomplete: list[bool] = []

    def add(
        self,
        candle: ev.EvaluatorCandle | ev.EvaluatorDerivCandle,
        decided: int,
        incomplete: bool,
    ) -> None:
        self.start.append(candle.start_ms)
        self.end.append(candle.end_ms)
        self.decided.append(decided)
        for name in _FIELDS:
            self.prices[name].append(float(getattr(candle, name)))
        self.incomplete.append(incomplete)


def candle_series(
    definition: Mapping[str, Any],
    data: se.SeriesData,
    period: tuple[int, int],
    *,
    pulse: Callable[[], None] | None = None,
) -> CandleSeries:
    """Las velas de la temporalidad de `definition` que el anfitrión cierra en `data` en el
    período `[desde, hasta)`, con los indicadores desde su principio: con ticks, las velas de buoh,
    cada una con el tick que la cierra; con velas de Deriv, las de 1 minuto o sus agregados. La
    definición solo da el mercado, el contrato y la política de datos: las velas no dependen de
    sus reglas."""
    from_ms, to_ms = period
    timeframe = definition["market"]["timeframe"]
    if timeframe not in _TIMEFRAME_MS:
        raise ValueError("La temporalidad es una de las búsquedas del oro en velas.")
    source = data.items if not isinstance(data.items, tuple) else se.ItemsSource(data.items)
    prelude = hs.prepare_host(definition, source.records())
    config = hs.HostConfig(
        indicators_from_ms=from_ms,
        window_from_ms=from_ms,
        window_to_ms=to_ms,
        history_profile=data.history_profile,
    )
    items = hs.blocks_until(se.source_blocks(source), to_ms)
    collected = _Collector()
    schedules: dict[str, tuple[tuple[int, int], ...]] = {}
    one_minute = timeframe == "1m"
    ticks = 0
    for count, output in enumerate(hs.host_blocks(definition, config, prelude, items, to_ms)):
        if pulse is not None and count % _PULSE_EVERY == 0:
            pulse()
        if isinstance(output, hs.TickEvents):
            ticks += len(output)
            instants = output.instants
            for at, candle in zip(output.closed_at.tolist(), output.candles(), strict=True):
                collected.add(candle, int(instants[at]), candle.incomplete)
            continue
        for event in output:
            match event:
                case ev.TickEvent():
                    ticks += 1
                    if event.closed_candle is not None:
                        candle = event.closed_candle
                        collected.add(candle, event.instant_ms, candle.incomplete)
                case ev.DerivCandleEvent():
                    if one_minute and event.candle is not None:
                        collected.add(event.candle, event.instant_ms, False)
                    elif not one_minute and event.closed_candle is not None:
                        candle = event.closed_candle
                        collected.add(candle, event.instant_ms, candle.incomplete)
                case ev.ScheduleEvent():
                    schedules[event.date] = event.intervals
                case _:
                    pass
    return CandleSeries(
        timeframe=timeframe,
        start_ms=np.array(collected.start, dtype=np.int64),
        end_ms=np.array(collected.end, dtype=np.int64),
        decided_ms=np.array(collected.decided, dtype=np.int64),
        prices={
            name: np.array(values, dtype=np.float64) for name, values in collected.prices.items()
        },
        incomplete=np.array(collected.incomplete, dtype=np.bool_),
        schedules=schedules,
        ticks=ticks,
    )


def _in_hours(
    candles: CandleSeries, schedules: Mapping[str, tuple[tuple[int, int], ...]]
) -> NDArray[np.bool_]:
    """Si cada vela cae entera dentro de un intervalo del horario de su día; un día sin horario
    no tiene horas."""
    inside = np.zeros(len(candles), dtype=np.bool_)
    days = candles.start_ms // _DAY_MS
    for day in np.unique(days).tolist():
        intervals = schedules.get(ev._date_of(int(day)), ())
        on_day = days == day
        for start, end in intervals:
            inside |= on_day & (candles.start_ms >= start) & (candles.end_ms <= end)
    return inside


def _quantiles(values: NDArray[Any], text: Callable[[Any], Any]) -> dict[str, Any] | None:
    if len(values) == 0:
        return None
    return {
        name: text(np.quantile(values, level, method="inverted_cdf")) for name, level in QUANTILES
    }


def _bps(value: Any) -> str:
    """Diezmilésimas del precio con cuatro decimales, sin el signo menos de un cero."""
    return f"{abs(float(value)):.4f}"


def compare_candles(deriv: CandleSeries, buoh: CandleSeries) -> dict[str, Any]:
    """Lo que §7 mide de las velas de una temporalidad dentro del horario, que es el de la serie
    de Deriv: cuántas hay de cada clase y cuántas tienen pareja, con el mismo inicio; en las
    parejas, cuántas tienen igual cada precio y los cuantiles de su diferencia, en diezmilésimas
    del precio de Deriv; y cuánto tarda en decidir cada vela de buoh después de su fin: en
    milisegundos, las que decide un tick del intervalo siguiente, y cuántas decide uno posterior,
    después de un intervalo sin ticks."""
    if deriv.timeframe != buoh.timeframe:
        raise ValueError("Las dos series son de la misma temporalidad.")
    hours = deriv.schedules
    deriv_in = np.flatnonzero(_in_hours(deriv, hours))
    buoh_in = np.flatnonzero(_in_hours(buoh, hours))
    _common, at_deriv, at_buoh = np.intersect1d(
        deriv.start_ms[deriv_in], buoh.start_ms[buoh_in], assume_unique=True, return_indices=True
    )
    left, right = deriv_in[at_deriv], buoh_in[at_buoh]
    equal: dict[str, int] = {}
    difference: dict[str, Any] = {}
    for name in _FIELDS:
        theirs, ours = deriv.prices[name][left], buoh.prices[name][right]
        equal[name] = int(np.count_nonzero(theirs == ours))
        difference[name] = _quantiles(np.abs(ours - theirs) / theirs * 10_000, _bps)
    interval = _TIMEFRAME_MS[buoh.timeframe]
    delays = buoh.decided_ms[buoh_in] - buoh.end_ms[buoh_in]
    following = delays[delays < interval]
    return {
        "timeframe": deriv.timeframe,
        "deriv": {"candles": len(deriv_in), "paired": len(left)},
        "buoh": {
            "candles": len(buoh_in),
            "paired": len(right),
            "incomplete": int(np.count_nonzero(buoh.incomplete[buoh_in])),
        },
        "equal": equal,
        "difference_bps": difference,
        "decision_delay_ms": {
            "next_interval": len(following),
            "later": len(delays) - len(following),
            "quantiles": _quantiles(following, int),
        },
    }


def entry_starts(entries: Sequence[int], candles: CandleSeries) -> list[int | None]:
    """El inicio de la vela con la que decide cada entrada: la última que cerró en su instante o
    antes; `None` si ninguna cerró antes."""
    if not entries:
        return []
    places = np.searchsorted(candles.decided_ms, np.array(entries, dtype=np.int64), side="right")
    return [None if place == 0 else int(candles.start_ms[place - 1]) for place in places.tolist()]


def matched_entries(
    deriv: Sequence[int | None], buoh: Sequence[int | None], *, same_side: bool
) -> int:
    """Cuántas entradas en velas de Deriv tienen una en velas de buoh en la vela con el mismo
    inicio y con el mismo lado; cada entrada de buoh cuenta para una sola."""
    if not same_side:
        return 0
    left: dict[int, int] = {}
    for start in buoh:
        if start is not None:
            left[start] = left.get(start, 0) + 1
    found = 0
    for start in deriv:
        if start is not None and left.get(start, 0) > 0:
            left[start] -= 1
            found += 1
    return found


# ---------------------------------------------------------------------------------------------
# La memoria más alta del proceso


class PeakMemory:
    """La memoria residente más alta del proceso (`VmHWM`), que se vuelve a contar desde ahora
    escribiendo `5` en `/proc/self/clear_refs` (Linux). Sin `/proc`, `None`."""

    def __init__(self, proc: Path = Path("/proc/self")) -> None:
        self._proc = proc

    def reset(self) -> bool:
        try:
            (self._proc / "clear_refs").write_text("5", encoding="ascii")
        except OSError:
            return False
        return True

    def _status(self, name: str) -> int | None:
        try:
            text = (self._proc / "status").read_text(encoding="ascii")
        except OSError:
            return None
        found = re.search(rf"^{name}:\s+([0-9]+) kB$", text, re.MULTILINE)
        return None if found is None else int(found.group(1)) * 1024

    def peak_bytes(self) -> int | None:
        """La memoria residente más alta desde `reset` (`VmHWM`)."""
        return self._status("VmHWM")

    def resident_bytes(self) -> int | None:
        """La memoria residente de ahora (`VmRSS`): lo que el proceso ya tenía antes de medir."""
        return self._status("VmRSS")


# ---------------------------------------------------------------------------------------------
# Qué se mide


def _version(text: str) -> tuple[int, int, int] | None:
    found = _VERSION.match(text)
    return None if found is None else (int(found[1]), int(found[2]), int(found[3]))


def measured_searches(entries: Iterable[SearchEntry]) -> list[SearchEntry]:
    """Las búsquedas del registro que mide §7: del oro en velas de Deriv, de la versión 1.1.0 o
    posterior, con su resumen y sin repetición en curso, de la más vieja a la más nueva por su
    fin."""
    found = [
        entry
        for entry in entries
        if entry.symbol in TICK_PROFILES
        and entry.data == "deriv_candles"
        and (_version(entry.engine_version) or (0, 0, 0)) >= FIRST_VERSION
        and entry.status in ("completed", "interrupted")
        and entry.summary_sha256 is not None
        and entry.finished_ms is not None
        and not entry.replaying
    ]
    return sorted(found, key=lambda entry: (entry.finished_ms or 0, entry.search_id))


class MeasurementBucket(Protocol):
    def list_prefix(self, prefix: str, *, delimiter: bool = False) -> tuple[ListedObject, ...]: ...

    def get(self, key: str, max_bytes: int) -> bytes: ...

    def put_if_absent(self, key: str, data: bytes) -> bool: ...


def written(bucket: MeasurementBucket, retrying: Retrying) -> bool:
    """Si ya hay una medición escrita en `permanente/mediciones/velas/`."""
    return bool(retry(lambda: bucket.list_prefix(MEASUREMENTS), retrying))


def finalist_definitions(
    bucket: MeasurementBucket, search_ids: Iterable[str], retrying: Retrying
) -> dict[str, list[dict[str, Any]]]:
    """Las finalistas de cada búsqueda de `search_ids`, en el orden de su número: las definiciones
    de `permanente/estrategias/` con ese origen. Solo la repetición escribe ahí, y solo las de las
    finalistas: de las vecinas no sube nada (`buoh_research.replay`). Si un número tuviera más de
    una, se toma la primera que se escribió, y un número cuyas dos más viejas tienen la misma hora
    no se mide. Una definición que no es la de su nombre, no está en JCS o no cumple su contrato o
    sus reglas no se usa."""
    targets = set(search_ids)
    found: dict[str, dict[int, list[tuple[int, dict[str, Any]]]]] = {
        search_id: {} for search_id in targets
    }
    validator = load_validator("strategy-definition")
    listed = retry(lambda: bucket.list_prefix(STRATEGIES), retrying)
    for item in sorted(listed, key=lambda listed_item: listed_item.key):
        name = item.key.removeprefix(STRATEGIES)
        if _HEX.match(name) is None or item.size > DEFINITION_MAX_BYTES:
            continue
        data = retry(functools.partial(bucket.get, item.key, DEFINITION_MAX_BYTES), retrying)
        if hashlib.sha256(data).hexdigest() != name:
            continue
        try:
            definition = json.loads(data.decode("utf-8"))
        except UnicodeDecodeError, ValueError:
            continue
        if not isinstance(definition, dict) or validator.errors(definition):
            continue
        if semantic_errors(definition) or canonical_json(definition) != data:
            continue
        origin = definition["origin"]
        search_id = origin.get("search_id")
        if origin["kind"] != "research_engine" or search_id not in targets:
            continue
        found[search_id].setdefault(origin["candidate_number"], []).append(
            (item.modified_ms, definition)
        )
    out: dict[str, list[dict[str, Any]]] = {}
    for search_id, by_number in found.items():
        chosen = []
        for number in sorted(by_number):
            written = sorted(by_number[number], key=lambda pair: pair[0])
            if len(written) > 1 and written[0][0] == written[1][0]:
                continue
            chosen.append(written[0][1])
        out[search_id] = chosen
    return out


# ---------------------------------------------------------------------------------------------
# La medición


type ViewLoader = Callable[
    [Mapping[str, Any], Mapping[str, Any], tuple[VerifiedDataset, ...], Callable[[], None]],
    Mapping[str, se.SeriesData],
]


class MeasurementApi(Protocol):
    def search(self, search_id: str) -> Mapping[str, Any]: ...

    def dataset_selection(self, query: Mapping[str, Any]) -> Mapping[str, Any]: ...


class Clock(Protocol):
    def now_ms(self) -> int: ...


@dataclass(frozen=True, slots=True)
class MeasurementContext:
    """Lo que necesita la medición: la API, `buoh-captura` y su caché, `buoh-investigacion`, el
    `view_loader` del ciclo, el reloj, cómo esperar los fallos pasajeros, lo que avisa de que el
    motor sigue y la memoria del proceso."""

    api: MeasurementApi
    capture: ObjectReader
    objects: ObjectCache
    bucket: MeasurementBucket
    view_loader: ViewLoader
    clock: Clock
    retrying: Retrying
    pulse: Callable[[], None]
    on_wait: Callable[[], None]
    engine_commit: str | None = None
    work_dir: Path | None = None
    memory: PeakMemory | None = None


def _verified(
    context: MeasurementContext, datasets: Sequence[Mapping[str, Any]]
) -> tuple[VerifiedDataset, ...]:
    refs = dataset_refs(datasets)
    verified, excluded = retry(
        lambda: fetch_datasets(context.capture, context.objects, refs), context.retrying
    )
    if excluded:
        raise MeasurementError("dataset_excluded")
    return verified


def _market_series(spec: Mapping[str, Any]) -> Mapping[str, Any]:
    return next(item for item in spec["series"] if item["role"] == "market")


def tick_spec(spec: Mapping[str, Any]) -> dict[str, Any]:
    """La especificación con la que el `view_loader` arma la serie de ticks del oro del período
    de una búsqueda en velas: su mercado en ticks, con el perfil de la versión en ticks, y solo la
    serie del mercado, con las secuencias de ticks. No se registra: la API no la ve."""
    market = spec["market"]
    profile = TICK_PROFILES[market["symbol"]]
    series = _market_series(spec)
    return {
        **spec,
        "market": {
            **market,
            "data": "ticks",
            "quality_profile_id": profile.id,
            "quality_profile_sha256": profile.sha256,
        },
        "series": [{**series, "sequences": tick_sequences(market["symbol"], series["sequences"])}],
    }


def tick_query(spec: Mapping[str, Any]) -> dict[str, Any]:
    """El `ResearchDatasetQuery` de la serie de ticks del oro del período de una búsqueda en
    velas (ADR-0033 §7, «Los datos»)."""
    market = spec["market"]
    series = _market_series(spec)
    return {
        "market": {"symbol": market["symbol"], "data": "ticks"},
        "period": dict(spec["period"]),
        "series": [
            {
                "symbol": series["symbol"],
                "sequences": tick_sequences(market["symbol"], series["sequences"]),
            }
        ],
    }


@dataclass(frozen=True, slots=True)
class _Loaded:
    spec: Mapping[str, Any]
    period: tuple[int, int]
    deriv: se.SeriesData
    ticks: se.SeriesData
    #: Las identidades de los dos conjuntos, para no armar dos veces las mismas velas.
    deriv_set: str
    ticks_set: str


def _load(context: MeasurementContext, search_id: str) -> _Loaded:
    search = retry(lambda: context.api.search(search_id), context.retrying)
    spec = search["spec"]
    market = spec["market"]
    if market["symbol"] not in TICK_PROFILES or market["data"] != "deriv_candles":
        raise MeasurementError("internal")
    deriv = context.view_loader(
        spec, search, _verified(context, search["datasets"]), context.on_wait
    )["market"]
    selection = retry(lambda: context.api.dataset_selection(tick_query(spec)), context.retrying)
    ticks = context.view_loader(
        tick_spec(spec), selection, _verified(context, selection["datasets"]), context.on_wait
    )["market"]
    period = (instant_ms(spec["period"]["from_utc"]), instant_ms(spec["period"]["to_utc"]))
    return _Loaded(
        spec, period, deriv, ticks, search["dataset_set_id"], selection["dataset_set_id"]
    )


def _template(definitions: Sequence[Mapping[str, Any]], timeframe: str) -> dict[str, Any]:
    """Una definición de la temporalidad `timeframe` para armar las velas: la primera de las
    finalistas, con esa temporalidad; las velas no dependen de sus reglas."""
    first = definitions[0]
    return {**first, "market": {**first["market"], "timeframe": timeframe}}


def _trade_figures(trades: se.TrainTrades) -> dict[str, int]:
    return {
        "entries": len(trades.entries),
        "net_cents": sum(cents for _instant, cents in trades.settlements),
        "trades": len(trades.settlements),
    }


def run_measurement(
    entries: Sequence[SearchEntry], context: MeasurementContext
) -> tuple[dict[str, Any], str]:
    """Mide §7 con las búsquedas de `entries`, de `measured_searches`, y escribe la medición en
    `permanente/mediciones/velas/`. Da el documento y su clave."""
    if not entries:
        raise ValueError("No hay búsquedas que medir.")
    started = context.clock.now_ms()
    definitions = finalist_definitions(
        context.bucket, [entry.search_id for entry in entries], context.retrying
    )
    latest = entries[-1]
    # Las velas no dependen de las reglas: cualquier finalista sirve de plantilla.
    templates = next((items for items in definitions.values() if items), None)
    if templates is None:
        raise MeasurementNotReadyError
    candles: dict[tuple[str, str, int, int], CandleSeries] = {}

    def series_of(
        loaded: _Loaded, data: Literal["deriv", "ticks"], template: Mapping[str, Any]
    ) -> CandleSeries:
        identity = loaded.deriv_set if data == "deriv" else loaded.ticks_set
        timeframe = template["market"]["timeframe"]
        key = (identity, timeframe, *loaded.period)
        found = candles.get(key)
        if found is None:
            source = loaded.deriv if data == "deriv" else loaded.ticks
            found = candle_series(template, source, loaded.period, pulse=context.pulse)
            candles[key] = found
        return found

    searches: list[dict[str, Any]] = []
    deriv_entries = matched = 0
    comparison: dict[str, Any] | None = None
    cost: dict[str, Any] | None = None
    for entry in entries:
        loaded = _load(context, entry.search_id)
        # Las velas de las búsquedas anteriores son de otro período, o ya están.
        candles = {key: value for key, value in candles.items() if key[2:] == loaded.period}
        if entry is latest:
            # El costo, con un recorrido nuevo de los ticks del período, aunque ya estén sus
            # velas: es lo que tardaría una confirmación en armarlas.
            memory = context.memory
            reset = memory is not None and memory.reset()
            resident = memory.resident_bytes() if memory is not None else None
            before = context.clock.now_ms()
            minute_template = tick_version(_template(templates, "1m"))
            minute = candle_series(
                minute_template, loaded.ticks, loaded.period, pulse=context.pulse
            )
            after = context.clock.now_ms()
            peak = memory.peak_bytes() if memory is not None and reset else None
            candles[(loaded.ticks_set, "1m", *loaded.period)] = minute
            cost = {
                "days": (loaded.period[1] - loaded.period[0]) // _DAY_MS,
                "duration_ms": after - before,
                "peak_rss_bytes": peak,
                "rss_start_bytes": resident,
                "ticks": minute.ticks,
            }
        spec_market = loaded.spec["market"]
        own = [
            item
            for item in definitions[entry.search_id]
            if all(item["market"][name] == spec_market[name] for name in spec_market)
        ]
        rows: list[dict[str, Any]] = []
        if own:
            versions = [tick_version(item) for item in own]
            work_dir = context.work_dir
            on_deriv = se.train_trades(loaded.spec, loaded.deriv, own, work_dir=work_dir)
            on_ticks = se.train_trades(loaded.spec, loaded.ticks, versions, work_dir=work_dir)
            for definition, version, theirs, ours in zip(
                own, versions, on_deriv, on_ticks, strict=True
            ):
                template = _template([definition], definition["market"]["timeframe"])
                found = matched_entries(
                    entry_starts(theirs.entries, series_of(loaded, "deriv", template)),
                    entry_starts(ours.entries, series_of(loaded, "ticks", tick_version(template))),
                    same_side=definition["side"] == version["side"],
                )
                deriv_entries += len(theirs.entries)
                matched += found
                rows.append(
                    {
                        "buoh": _trade_figures(ours),
                        "candidate_number": definition["origin"]["candidate_number"],
                        "contract_type": definition["contract"]["contract_type"],
                        "deriv": _trade_figures(theirs),
                        "matched_entries": found,
                        "timeframe": definition["market"]["timeframe"],
                    }
                )
        searches.append(
            {
                "finalists": entry.finalists,
                "measured": len(rows),
                "rows": rows,
                "search_id": entry.search_id,
            }
        )
        if entry is latest:
            comparison = {
                "period": dict(loaded.spec["period"]),
                "search_id": entry.search_id,
                "timeframes": [
                    compare_candles(
                        series_of(loaded, "deriv", _template(templates, timeframe)),
                        series_of(loaded, "ticks", tick_version(_template(templates, timeframe))),
                    )
                    for timeframe in TIMEFRAMES
                ],
            }
    assert comparison is not None and cost is not None
    document = {
        "candles": comparison,
        "cost": cost,
        "decisions": {
            "below_half": None if deriv_entries == 0 else matched * 2 < deriv_entries,
            "deriv_entries": deriv_entries,
            "matched_entries": matched,
            "searches": searches,
            "window": "train",
        },
        "duration_ms": context.clock.now_ms() - started,
        "engine_commit": context.engine_commit,
        "engine_version": ENGINE_VERSION,
        "format": FORMAT,
        "format_version": FORMAT_VERSION,
        "written_at_utc": utc_text(context.clock.now_ms()),
    }
    errors = measurement_errors(document)
    if errors:
        raise RuntimeError("La medición no es la de su forma: " + ", ".join(errors) + ".")
    data = canonical_json(document)
    key = MEASUREMENTS + hashlib.sha256(data).hexdigest()
    retry(lambda: context.bucket.put_if_absent(key, data), context.retrying)
    return document, key


# ---------------------------------------------------------------------------------------------
# La forma del documento


def _is_count(value: object) -> bool:
    return type(value) is int and value >= 0


def _keys(value: object, keys: set[str]) -> bool:
    return isinstance(value, dict) and set(value) == keys


_QUANTILE_KEYS: Final = {name for name, _level in QUANTILES}


def _quantiles_fit(value: object, kind: type) -> bool:
    """Los cuantiles de una cifra, o `None`: los milisegundos, enteros no negativos; las
    diferencias, en diezmilésimas con cuatro decimales."""
    if value is None:
        return True
    if not isinstance(value, dict) or set(value) != _QUANTILE_KEYS:
        return False
    if kind is int:
        return all(_is_count(item) for item in value.values())
    return all(isinstance(item, str) and _BPS.match(item) for item in value.values())


def _is_instant(value: object) -> bool:
    if not isinstance(value, str):
        return False
    try:
        instant_ms(value)
    except ValueError:
        return False
    return True


def _matches(pattern: re.Pattern[str], value: object) -> bool:
    return isinstance(value, str) and pattern.match(value) is not None


def _timeframe_errors(item: object) -> bool:
    """Si una temporalidad de las velas no tiene su forma."""
    expected = {"timeframe", "deriv", "buoh", "equal", "difference_bps", "decision_delay_ms"}
    if not _keys(item, expected):
        return True
    assert isinstance(item, dict)
    deriv, buoh, equal = item["deriv"], item["buoh"], item["equal"]
    delay, difference = item["decision_delay_ms"], item["difference_bps"]
    if not (
        _keys(deriv, {"candles", "paired"})
        and _keys(buoh, {"candles", "paired", "incomplete"})
        and _keys(equal, set(_FIELDS))
        and _keys(difference, set(_FIELDS))
        and _keys(delay, {"next_interval", "later", "quantiles"})
    ):
        return True
    counts = [*deriv.values(), *buoh.values(), *equal.values()]
    counts += [delay["next_interval"], delay["later"]]
    return (
        not all(_is_count(value) for value in counts)
        or deriv["paired"] != buoh["paired"]
        or deriv["paired"] > deriv["candles"]
        or buoh["paired"] > buoh["candles"]
        or buoh["incomplete"] > buoh["candles"]
        or any(value > deriv["paired"] for value in equal.values())
        or delay["next_interval"] + delay["later"] != buoh["candles"]
        or not all(_quantiles_fit(value, str) for value in difference.values())
        or not _quantiles_fit(delay["quantiles"], int)
    )


def _row_errors(row: object) -> bool:
    """Si una fila de las decisiones no tiene su forma."""
    expected = {
        "buoh",
        "candidate_number",
        "contract_type",
        "deriv",
        "matched_entries",
        "timeframe",
    }
    if not _keys(row, expected):
        return True
    assert isinstance(row, dict)
    for side in (row["deriv"], row["buoh"]):
        if not _keys(side, {"entries", "net_cents", "trades"}):
            return True
        if not (_is_count(side["entries"]) and _is_count(side["trades"])):
            return True
        if type(side["net_cents"]) is not int:
            return True
    return (
        not _is_count(row["candidate_number"])
        or not _is_count(row["matched_entries"])
        or row["matched_entries"] > row["deriv"]["entries"]
        or row["timeframe"] not in TIMEFRAMES
        or row["contract_type"] not in _CONTRACT_TYPES
    )


def measurement_errors(document: object) -> list[str]:
    """Lo que no cumple la forma de la medición, para quien la lee de `buoh-investigacion`, que es
    dato no confiable: sus campos y solo esos, sus recuentos enteros no negativos y coherentes, y
    que solo mide el entrenamiento. Con esa forma no lleva ningún precio: solo recuentos,
    diferencias en diezmilésimas, duraciones, memoria y resultados en centavos."""
    errors: list[str] = []
    expected = {
        "candles",
        "cost",
        "decisions",
        "duration_ms",
        "engine_commit",
        "engine_version",
        "format",
        "format_version",
        "written_at_utc",
    }
    if not _keys(document, expected):
        return ["La medición tiene sus campos, y solo esos."]
    assert isinstance(document, dict)
    if document["format"] != FORMAT or not (
        type(document["format_version"]) is int and document["format_version"] == FORMAT_VERSION
    ):
        errors.append("La medición es de su formato y su versión.")
    if not _is_count(document["duration_ms"]):
        errors.append("duration_ms es un recuento.")
    if not (
        (document["engine_commit"] is None or _matches(_COMMIT, document["engine_commit"]))
        and _matches(_VERSION, document["engine_version"])
        and _is_instant(document["written_at_utc"])
    ):
        errors.append("La versión, el commit y la hora de la medición tienen su forma.")
    decisions = document["decisions"]
    if not _keys(
        decisions, {"below_half", "deriv_entries", "matched_entries", "searches", "window"}
    ):
        errors.append("Las decisiones tienen sus campos, y solo esos.")
    elif decisions["window"] != "train":
        errors.append("Las decisiones son solo las del entrenamiento.")
    else:
        searches = decisions["searches"]
        listed = searches if isinstance(searches, list) else []
        rows: list[Any] = []
        shaped = isinstance(searches, list)
        for search in listed:
            if not _keys(search, {"finalists", "measured", "rows", "search_id"}) or not (
                isinstance(search["rows"], list)
                and _is_count(search["finalists"])
                and _is_count(search["measured"])
                and search["measured"] == len(search["rows"])
                and _matches(_SEARCH_ID, search["search_id"])
            ):
                shaped = False
                continue
            rows.extend(search["rows"])
        totals = (decisions["deriv_entries"], decisions["matched_entries"])
        if not shaped or any(_row_errors(row) for row in rows):
            errors.append("Cada búsqueda y cada fila de las decisiones tienen su forma.")
        elif (
            not all(_is_count(value) for value in totals)
            or (
                sum(row["deriv"]["entries"] for row in rows),
                sum(row["matched_entries"] for row in rows),
            )
            != totals
        ):
            errors.append("Las entradas son las de sus filas.")
        elif not (decisions["below_half"] is None or type(decisions["below_half"]) is bool) or (
            decisions["below_half"] != (None if totals[0] == 0 else totals[1] * 2 < totals[0])
        ):
            errors.append("below_half es menos de la mitad de las entradas.")
    candles = document["candles"]
    timeframes = (
        candles.get("timeframes") if _keys(candles, {"period", "search_id", "timeframes"}) else None
    )
    if (
        not isinstance(timeframes, list)
        or any(_timeframe_errors(item) for item in timeframes)
        or [item["timeframe"] for item in timeframes] != list(TIMEFRAMES)
    ):
        errors.append("Las velas son las de 1, 5 y 15 minutos, en orden y con su forma.")
    elif not (
        _matches(_SEARCH_ID, candles["search_id"])
        and _keys(candles["period"], {"from_utc", "to_utc"})
        and all(_is_instant(value) for value in candles["period"].values())
    ):
        errors.append("Las velas son de una búsqueda y de su período.")
    cost = document["cost"]
    if not _keys(
        cost, {"days", "duration_ms", "peak_rss_bytes", "rss_start_bytes", "ticks"}
    ) or not (
        all(_is_count(cost[name]) for name in ("days", "duration_ms", "ticks"))
        and all(
            cost[name] is None or _is_count(cost[name])
            for name in ("peak_rss_bytes", "rss_start_bytes")
        )
    ):
        errors.append("El costo tiene sus campos, y solo esos.")
    return errors
