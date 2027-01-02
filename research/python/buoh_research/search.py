"""La búsqueda honesta (ADR-0023 §6; ADR-0025 §2 a §4; PR 4c de ADR-0023 §14).

Recorre la gramática de una `ResearchSearchSpec` en tres etapas, siempre en la ventana de
entrenamiento: al azar, evolutiva y el afinado con Optuna. Mide sus finalistas una vez en la
ventana de validación, y repite la misma búsqueda, con el mismo presupuesto y la misma selección,
sobre sus controles: la serie del mercado con sus retornos barajados y, en una
búsqueda sobre los ticks del oro, los ticks de R_100. Da las listas de cada serie, con la
métrica de cada candidata en millonésimas, sus estadísticos suficientes y la PBO, y lo que el
resumen necesita de ellas. No mira el reloj ni la red: la lectura de los datos de R2, el registro en
la API, los puntos de control, el tope de 48 horas y el resumen con sus horas son del servicio
(`buoh_research.service`). La búsqueda le avisa después de cada lote (`on_batch`) y sigue desde lo
que guardó un punto de control (`SearchRecord`).

Es determinista: el azar sale de la semilla registrada, con un `Generator` PCG64 por etapa y los
muestreadores de Optuna con su semilla; los lotes y las generaciones tienen el tamaño que fija la
especificación, y los resultados se reúnen por el número de cada candidata. Con uno o con varios
procesos, la lista sale igual. Los procesos se crean con `fork` después de compilar el bucle, así
heredan lo compilado por Numba y las series sin copiarlas, y con los objetos de este proceso
congelados para su recolector de basura (`_fork_pool`).

Las candidatas de un grupo del bucle compilado (`buoh_research.compiled_loop`) comparten sus
arrays. La memoria no guarda la serie ni los eventos de un grupo (PR 4d1 de ADR-0023 §14): la
serie se recorre de evento en evento cada vez que hace falta (`SeriesSource`, por ejemplo desde la
caché, `buoh_research.cache.CachedSeries`), y con `work_dir` los arrays de cada grupo quedan en
archivos que los procesos abren de solo lectura, sin copiarlos. Siguen creciendo con la serie lo
que depende de sus puntos, como los indicadores y las reglas de una candidata, y los precios de la
serie barajada. Con `work_dir`, cada grupo lo arma el proceso que lo pide primero, una vez por
búsqueda, serie y ventana, salvo si se borró por `work_bytes`, y lo comparten todos; el tope vale
también dentro de cada lote, que se mide grupo por grupo (`_Runner._run_stored`). Sin él, cada
proceso arma los suyos en memoria, para las pruebas y las series cortas.
"""

import dataclasses
import fcntl
import functools
import gc
import gzip
import hashlib
import itertools
import json
import multiprocessing
import os
import queue
import shutil
from array import array
from collections import OrderedDict
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from collections.abc import Set as AbstractSet
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path
from typing import Any, Final, Literal, Protocol

import numpy as np
import optuna
from numpy.typing import NDArray

from buoh_research import compiled_loop as loop
from buoh_research import decisions as dec
from buoh_research import evaluator as ev
from buoh_research import evidence as ef
from buoh_research import grammar as gr
from buoh_research import host as hs
from buoh_research import neighbors as nb
from buoh_research import statistics as st
from buoh_research.contracts import canonical_json, load_validator, strategy_version_id
from buoh_research.indicators import (
    IndicatorSeries,
    IndicatorValues,
    compute_indicator,
    indicator_key,
)
from buoh_research.rules import compute_rules
from buoh_research.view import instant_ms

optuna.logging.set_verbosity(optuna.logging.WARNING)

type Stage = Literal["random", "evolutionary", "optuna"]
#: La etapa de una serie en el estado del motor (`ResearchEngineStatus`): una de las tres, o la
#: validación, que mide sus finalistas y la PBO.
type StatusStage = Literal["random", "evolutionary", "optuna", "validation"]
type WindowName = Literal["train", "validation"]

# Las candidatas de cada lote de la etapa al azar: no cambian el resultado, solo cada cuánto se
# reparte el trabajo entre los procesos.
RANDOM_BATCH: Final = 4096
# Las estructuras distintas de la PBO (ADR-0025 §4).
PBO_STRUCTURES: Final = 50
# Las finalistas de una misma estructura (`Grammar.structure`) que mide como mucho cada serie en
# validación (ADR-0023 §6, precisión del PR de las finalistas por idea).
FINALISTS_PER_STRUCTURE: Final = 3
# Las operaciones por día UTC con horario de su ventana de entrenamiento que necesita una
# finalista, en la serie del mercado y en cada control (ADR-0023 §6, precisión del PR de la
# búsqueda y la agenda).
MIN_TRADES_PER_MARKET_DAY: Final = 2
# Las filas de cada parte de una lista (`RESEARCH_PART_ROWS`).
PART_ROWS: Final = 50_000
# Lo que dura una búsqueda como mucho (ADR-0023 §6), del principio de su resumen a su fin.
MAX_SEARCH_MS: Final = 48 * 3_600_000
# Los grupos que tiene abiertos cada proceso: sus arrays y sus indicadores.
GROUP_CACHE: Final = 8
# Los bytes de los indicadores ya calculados que guarda cada grupo abierto: uno más grande no se
# guarda.
INDICATOR_BYTES: Final = 64 * 1024 * 1024
# Los bytes de los grupos en `work_dir`, lo que ocupan en el disco sin los huecos de sus archivos
# (`compiled_loop._Sink`), por encima de los cuales se borran los menos usados, salvo
# los que todavía usa el lote en curso (`_evict`): al empezar cada lote de mediciones y cada vez
# que el lote termina con un grupo. Así `work_dir` ocupa como mucho este tope o, si ocupan más, los
# grupos que el lote todavía usa: los que ya estaban al empezarlo y le quedan por medir, y los que
# los procesos están armando o midiendo, más los que acaban de medir mientras el que reparte recoge
# sus resultados. Cada proceso cierra los grupos que se borraron antes de medir cada candidata
# (`_prune`), porque el disco no libera un archivo abierto; uno sin partes los retiene, como mucho
# `GROUP_CACHE`, hasta su candidata siguiente.
WORK_BYTES: Final = 32 * 1024**3
# Los eventos de los que una pasada guarda el lugar y el perfil para las decisiones de las
# finalistas de un grupo (`_finalist_group`): con más, la pasada siguiente sigue con las demás. Es
# `decisions.MAX_ROWS`, las filas de un resultado: una pasada guarda como mucho esos eventos, o los
# de una sola finalista si ella sola tiene más, como la pasada de una finalista antes del PR que
# las agrupa.
FINALIST_REFS: Final = dec.MAX_ROWS
_FINALIST_WINDOWS: Final[tuple[WindowName, WindowName]] = ("train", "validation")

# Las corrientes de azar de la semilla registrada (`SeedSequence.spawn_key`).
_STREAM_RANDOM: Final = 0
_STREAM_EVOLUTION: Final = 1
_STREAM_OPTUNA: Final = 2
_STREAM_SHUFFLE: Final = 3


_RECORDS: Final = (hs.SessionInput, hs.OfferInput, hs.QuoteInput, hs.RejectionInput)


class SeriesSource(Protocol):
    """Los registros de una serie, en el orden de `merge_host_inputs`, que se pueden recorrer más
    de una vez, cada vez desde el principio y con los mismos registros."""

    def __iter__(self) -> Iterator[hs.HostItem]: ...

    def records(self) -> Iterable[hs.HostInput]:
        """Los registros de los lotes (`session`, `offer`, `quote` y `rejection`), en su orden,
        para `prepare_host`."""
        ...


@dataclass(frozen=True, slots=True)
class ItemsSource:
    """Una serie que ya está en memoria."""

    items: tuple[hs.HostItem, ...]

    def __iter__(self) -> Iterator[hs.HostItem]:
        return iter(self.items)

    def blocks(self) -> Iterator[hs.HostItem | hs.TickBlock]:
        """Los de `__iter__`, con los ticks seguidos en tramos (`hs.group_ticks`)."""
        return hs.group_ticks(self.items)

    def records(self) -> Iterator[hs.HostInput]:
        return (item.input for item in self.items if isinstance(item.input, _RECORDS))


@dataclass(frozen=True, slots=True)
class SeriesData:
    """Los registros de una serie para el anfitrión, en el orden de `merge_host_inputs`, desde
    el principio de `period` hasta su fin, con el perfil de calidad que declaran sus candidatas:
    en memoria o en una fuente que se recorre de registro en registro. La serie barajada no se da:
    sale de la del mercado."""

    symbol: str
    quality_profile_id: str
    quality_profile_sha256: str
    history_profile: ev.EvaluatorProfile | None
    items: tuple[hs.HostItem, ...] | SeriesSource


@dataclass(frozen=True, slots=True)
class Measurement:
    """Lo que mide una candidata en una ventana: su métrica principal en millonésimas, sus
    operaciones, la caída de su resultado acumulado, en centavos, y los días UTC de la ventana con
    horario (`statistics.schedule_days`); en entrenamiento, también la huella de sus decisiones
    (`decisions.rows_fingerprint`), y en validación, `None`. Los días y la huella deciden si puede
    ser finalista (`_select`)."""

    metric_micros: int
    trade_count: int
    drawdown_cents: int
    market_days: int
    fingerprint: str | None


@dataclass(frozen=True, slots=True)
class CandidateRow:
    candidate_number: int
    stage: Stage
    genome: tuple[int, ...]
    duplicate_of: int | None
    train: Measurement | None
    validation: Measurement | None

    def document(self) -> dict[str, Any]:
        """La fila como `ResearchCandidateRow`."""

        def measured(value: Measurement | None) -> dict[str, int] | None:
            if value is None:
                return None
            return {"metric_micros": value.metric_micros, "trade_count": value.trade_count}

        return {
            "candidate_number": self.candidate_number,
            "duplicate_of": self.duplicate_of,
            "genome": list(self.genome),
            "stage": self.stage,
            "train": measured(self.train),
            "validation": measured(self.validation),
        }


@dataclass(frozen=True, slots=True)
class SeriesResult:
    role: str
    symbol: str
    rows: tuple[CandidateRow, ...]
    # Las finalistas medidas en validación, por su número.
    finalists: tuple[int, ...]

    def evaluated(self) -> dict[str, int]:
        counts = dict.fromkeys(("random", "evolutionary", "optuna"), 0)
        for row in self.rows:
            if row.duplicate_of is None:
                counts[row.stage] += 1
        return counts

    def duplicates(self) -> int:
        return sum(1 for row in self.rows if row.duplicate_of is not None)

    def statistics(self, window: WindowName) -> st.Statistics:
        return st.statistics_of(
            measured.metric_micros
            for row in self.rows
            if (measured := row.train if window == "train" else row.validation) is not None
        )


@dataclass(frozen=True, slots=True)
class SearchResult:
    search_id: str
    series: tuple[SeriesResult, ...]
    # Las finalistas de la serie del mercado, con su versión (`deriveStrategyVersionId`).
    finalists: tuple[tuple[int, str], ...]
    pbo_micros: int | None


# ---------------------------------------------------------------------------------------------
# Lo que ya midió una búsqueda, para seguirla desde un punto de control (PR 4d3 de ADR-0023 §14)


@dataclass(frozen=True, slots=True)
class RecordedSeries:
    """Lo medido en una serie: sus filas en orden, con su medición de entrenamiento y sin la de
    validación; las finalistas medidas en validación, o `None` si todavía no se midieron; y, en la
    serie del mercado, la PBO, si ya se calculó (`pbo_done`)."""

    role: str
    rows: tuple[CandidateRow, ...]
    validation: tuple[tuple[int, Measurement], ...] | None
    pbo_done: bool = False
    pbo_micros: int | None = None

    @property
    def complete(self) -> bool:
        """Si la serie terminó: ninguna de sus filas cambia ya."""
        return self.validation is not None and (self.role != "market" or self.pbo_done)


@dataclass(frozen=True, slots=True)
class SearchRecord:
    """Lo medido en las series ya empezadas de una búsqueda, en el orden de su especificación."""

    series: tuple[RecordedSeries, ...]


@dataclass(frozen=True, slots=True)
class SeriesMark:
    """Hasta dónde llegó una serie: sus filas, si midió sus finalistas y si calculó la PBO."""

    role: str
    rows: int
    validated: bool
    pbo_done: bool

    @property
    def complete(self) -> bool:
        return self.validated and (self.role != "market" or self.pbo_done)


type SearchMark = tuple[SeriesMark, ...]


class CheckpointMismatchError(Exception):
    """Lo que da la búsqueda al seguir no es lo que guardó su punto de control: es de otra
    especificación, de otros datos o de otra versión del motor."""


# ---------------------------------------------------------------------------------------------
# El contexto que heredan los procesos


@dataclass(frozen=True, slots=True)
class _Series:
    role: gr.Role
    history_profile: ev.EvaluatorProfile | None
    source: SeriesSource


@dataclass(frozen=True, slots=True)
class _Context:
    grammar: gr.Grammar
    search_id: str
    responsible: str
    period_from_ms: int
    windows: Mapping[str, tuple[int, int]]
    execution: ev.EvaluatorExecution
    series: Mapping[str, _Series]
    work_dir: Path | None
    work_bytes: int


@dataclass(slots=True)
class _Group:
    compiled: loop.CompiledSeries | None
    points: IndicatorSeries
    days: frozenset[int]
    indicators: OrderedDict[str, IndicatorValues]
    indicator_bytes: int = 0
    # El archivo de su `grupo.json` en `work_dir`, su inodo y su hora de escritura en
    # nanosegundos, o `None` si está en memoria (`_prune`).
    identity: tuple[int, int] | None = None


@dataclass(slots=True)
class _State:
    """El contexto de la búsqueda en curso, que los procesos heredan con `fork`."""

    context: _Context | None = None


_STATE: Final = _State()
# Lo que avisa, antes de medir cada candidata y las decisiones de cada finalista, de que la búsqueda
# sigue (la nota de cada minuto, `buoh_research.note`). Lo fija el ciclo, y lo heredan los procesos.
_PULSE: list[Callable[[], None]] = []


def set_pulse(pulse: Callable[[], None] | None) -> None:
    """Fija, o quita con `None`, lo que avisa de que la búsqueda sigue, en este proceso y en los
    que cree después. No cambia ninguna medición."""
    _PULSE.clear()
    if pulse is not None:
        _PULSE.append(pulse)


def _pulse() -> None:
    for pulse in _PULSE:
        pulse()


_GROUPS: OrderedDict[tuple[str, str, str], _Group] = OrderedDict()
# Los grupos de `work_dir`, del menos al más usado, en el proceso que reparte el trabajo.
_RECENT: OrderedDict[str, None] = OrderedDict()
# Los archivos de un grupo en `work_dir`, además de los de su serie (`SeriesBuilder`).
_GROUP_FILE: Final = "grupo.json"
_POINT_FILES: Final = (
    ("close.bin", np.float64),
    ("high.bin", np.float64),
    ("low.bin", np.float64),
    ("instant.bin", np.int64),
)


def _context() -> _Context:
    if _STATE.context is None:
        raise RuntimeError("La búsqueda no tiene contexto.")
    return _STATE.context


def _group_key(definition: Mapping[str, Any]) -> str:
    return gr._jcs(
        {
            "contract": loop.group_contract(definition["contract"]),
            "data_policy": definition["data_policy"],
            "market": definition["market"],
        }
    )


class _Points:
    """Los puntos de la serie de los indicadores hasta el cierre de la ventana, de evento en
    evento, en arrays compactos: 32 bytes por punto."""

    def __init__(self, definition: Mapping[str, Any]) -> None:
        self.definition = definition
        self.close = array("d")
        self.high = array("d")
        self.low = array("d")
        self.instants = array("q")

    def add(self, event: ev.EvaluatorEvent) -> None:
        point = ev._point_of(self.definition, event)
        if point is not None:
            self.close.append(point[0])
            self.high.append(point[1])
            self.low.append(point[2])
            self.instants.append(event.instant_ms)

    def add_ticks(self, events: hs.TickEvents) -> None:
        """Lo de `add` con cada evento de un tramo de ticks, de una vez: con `tick`, el precio de
        cada uno; con velas, el cierre, el máximo y el mínimo de cada vela que cierran."""
        if ev._TIMEFRAME_MS[self.definition["market"]["timeframe"]] == 0:
            columns = events.columns
            prices = columns.table.values[columns.codes].tobytes()
            self.close.frombytes(prices)
            self.high.frombytes(prices)
            self.low.frombytes(prices)
            self.instants.frombytes(events.instants.astype(np.int64).tobytes())
            return
        self.close.frombytes(events.closed_close.astype(np.float64).tobytes())
        self.high.frombytes(events.closed_high.astype(np.float64).tobytes())
        self.low.frombytes(events.closed_low.astype(np.float64).tobytes())
        self.instants.frombytes(events.instants[events.closed_at].astype(np.int64).tobytes())

    def columns(self) -> tuple[array[float], array[float], array[float], array[int]]:
        return self.close, self.high, self.low, self.instants


def _numpy(values: array[Any], dtype: type) -> np.ndarray:
    return np.array(values, dtype=dtype) if len(values) == 0 else np.frombuffer(values, dtype=dtype)


def _group_events(
    role: str, window: WindowName, definition: Mapping[str, Any]
) -> Iterator[ev.EvaluatorEvent]:
    """Los eventos de la ventana para el grupo de `definition`, del anfitrión, de uno en uno: la
    serie se recorre desde su principio hasta el cierre de la ventana."""
    context = _context()
    series = context.series[role]
    from_ms, to_ms = context.windows[window]
    prelude = hs.prepare_host(definition, series.source.records())
    config = hs.HostConfig(
        indicators_from_ms=context.period_from_ms,
        window_from_ms=from_ms,
        window_to_ms=to_ms,
        history_profile=series.history_profile,
    )
    items = itertools.takewhile(lambda item: item.instant_ms <= to_ms, series.source)
    return hs.host_events(definition, config, prelude, items, to_ms)


def source_blocks(source: SeriesSource) -> Iterator[hs.HostItem | hs.TickBlock]:
    """Los registros de `source`, con los ticks seguidos en tramos (`hs.merge_host_blocks`): los
    de su `blocks`, o, si no lo tiene, los de `hs.group_ticks` con los de uno en uno. Expandidos
    (`hs.block_items`), son los de `source`."""
    blocks = getattr(source, "blocks", None)
    if blocks is not None:
        found: Iterator[hs.HostItem | hs.TickBlock] = blocks()
        return found
    return hs.group_ticks(iter(source))


def _group_blocks(
    role: str, window: WindowName, definition: Mapping[str, Any]
) -> Iterator[tuple[ev.EvaluatorEvent, ...] | hs.TickEvents]:
    """Los eventos de `_group_events`, con los de los tramos de ticks en columnas
    (`hs.host_blocks`)."""
    context = _context()
    series = context.series[role]
    from_ms, to_ms = context.windows[window]
    prelude = hs.prepare_host(definition, series.source.records())
    config = hs.HostConfig(
        indicators_from_ms=context.period_from_ms,
        window_from_ms=from_ms,
        window_to_ms=to_ms,
        history_profile=series.history_profile,
    )
    items = hs.blocks_until(source_blocks(series.source), to_ms)
    return hs.host_blocks(definition, config, prelude, items, to_ms)


def _build_group(
    role: str, window: WindowName, definition: Mapping[str, Any], directory: Path | None
) -> _Group:
    """Arma el grupo sin guardar sus eventos: cada uno pasa a los arrays del bucle compilado
    (`SeriesBuilder`), a los puntos de los indicadores y, si es un horario, a los días con
    horario; los de un tramo de ticks que solo dan su `TickEvent`, de una vez (precisión del PR
    que arma cada grupo más barato de ADR-0023 §14). Con `directory`, deja todo en sus
    archivos."""
    context = _context()
    from_ms, to_ms = context.windows[window]
    builder = loop.SeriesBuilder(definition, context.execution, directory)
    points = _Points(definition)
    schedules: list[ev.ScheduleEvent] = []
    closed = False
    for output in _group_blocks(role, window, definition):
        if isinstance(output, hs.TickEvents):
            builder.add_ticks(output)
            if not closed:
                points.add_ticks(output)
            continue
        for event in output:
            builder.add(event)
            if closed:
                continue
            if isinstance(event, ev.WindowCloseEvent):
                closed = True
                continue
            if isinstance(event, ev.ScheduleEvent):
                schedules.append(event)
            points.add(event)
    compiled = builder.finish()
    close, high, low, instants = points.columns()
    series = IndicatorSeries(
        close=_numpy(close, np.float64),
        high=_numpy(high, np.float64),
        low=_numpy(low, np.float64),
        instant_ms=_numpy(instants, np.int64),
    )
    days = st.schedule_days(schedules, from_ms, to_ms)
    if directory is not None:
        columns: tuple[array[Any], ...] = points.columns()
        for (name, _dtype), values in zip(_POINT_FILES, columns, strict=True):
            (directory / name).write_bytes(values.tobytes())
        # Lo que ocupa en el disco, sin los huecos de sus archivos (`compiled_loop._Sink`).
        size = sum(path.stat().st_blocks * 512 for path in directory.iterdir())
        layout = {
            "bytes": size,
            "compiled": compiled is not None,
            "days": sorted(days),
            "points": len(instants),
        }
        (directory / _GROUP_FILE).write_text(json.dumps(layout), encoding="utf-8")
    return _Group(compiled=compiled, points=series, days=days, indicators=OrderedDict())


def _open_group(directory: Path, definition: Mapping[str, Any]) -> _Group:
    """Un grupo de `work_dir`, con sus arrays de solo lectura y sin copiarlos."""
    identity = _identity(directory / _GROUP_FILE)
    layout = json.loads((directory / _GROUP_FILE).read_text(encoding="utf-8"))
    count = int(layout["points"])
    close, high, low, instants = (
        loop._open_array(directory / name, dtype, (count,)) for name, dtype in _POINT_FILES
    )
    compiled = (
        loop.open_series(directory, definition, _context().execution)
        if layout["compiled"]
        else None
    )
    return _Group(
        compiled=compiled,
        points=IndicatorSeries(close=close, high=high, low=low, instant_ms=instants),
        days=frozenset(int(day) for day in layout["days"]),
        indicators=OrderedDict(),
        identity=identity,
    )


def _identity(path: Path) -> tuple[int, int]:
    """El archivo de `path`: su inodo, que el sistema de archivos puede volver a dar a otro después
    de borrarlo, y su hora de escritura en nanosegundos, que lo distingue de ese otro."""
    found = path.stat()
    return found.st_ino, found.st_mtime_ns


def _prune(context: _Context) -> None:
    """Cierra los grupos abiertos en este proceso que ya no están en `work_dir`, o que se borraron
    y se volvieron a armar, para que el disco libere sus archivos."""
    if context.work_dir is None:
        return
    for key in list(_GROUPS):
        try:
            identity: tuple[int, int] | None = _identity(
                context.work_dir / _store_name(key) / _GROUP_FILE
            )
        except FileNotFoundError:
            identity = None
        if identity is None or identity != _GROUPS[key].identity:
            del _GROUPS[key]


def _fresh_dir(work_dir: Path, digest: str) -> Path:
    """La carpeta de los grupos de la búsqueda `digest`, vacía, en un `work_dir` vacío: también se
    borra lo que dejó otra búsqueda que el motor cortó sin terminar, como una parada con `SIGKILL`.
    El motor corre una búsqueda o unas decisiones a la vez, y `work_dir` es solo suyo."""
    work_dir.mkdir(parents=True, exist_ok=True)
    for path in work_dir.iterdir():
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path, ignore_errors=True)
        else:
            path.unlink(missing_ok=True)
    groups_dir = work_dir / digest
    groups_dir.mkdir()
    return groups_dir


def _store_name(key: tuple[str, str, str]) -> str:
    return hashlib.sha256(gr._jcs(list(key)).encode("utf-8")).hexdigest()


def _stored_group(
    work_dir: Path, key: tuple[str, str, str], definition: Mapping[str, Any]
) -> _Group:
    """El grupo de `work_dir`, que arma el primer proceso que lo pide, con el candado de su
    nombre, mientras los demás esperan; después lo abren todos."""
    role, window, _key = key
    name = _store_name(key)
    directory = work_dir / name
    if not (directory / _GROUP_FILE).is_file():
        with (work_dir / f"{name}.candado").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if not (directory / _GROUP_FILE).is_file():
                partial = work_dir / f"{name}.{os.getpid()}.parcial"
                shutil.rmtree(partial, ignore_errors=True)
                partial.mkdir()
                try:
                    _build_group(role, window, definition, partial)  # type: ignore[arg-type]
                except BaseException:
                    shutil.rmtree(partial, ignore_errors=True)
                    raise
                partial.rename(directory)
    return _open_group(directory, definition)


def _group(role: str, window: WindowName, definition: Mapping[str, Any]) -> _Group:
    """Los arrays del grupo de `definition` en una serie y una ventana."""
    context = _context()
    key = (role, window, _group_key(definition))
    found = _GROUPS.get(key)
    if found is not None:
        _GROUPS.move_to_end(key)
        return found
    if context.work_dir is None:
        group = _build_group(role, window, definition, None)
    else:
        group = _stored_group(context.work_dir, key, definition)
    _GROUPS[key] = group
    while len(_GROUPS) > GROUP_CACHE:
        _GROUPS.popitem(last=False)
    return group


def _evict(context: _Context, needed: AbstractSet[str] = frozenset()) -> None:
    """Borra de `work_dir` los grupos menos usados hasta que quedan `work_bytes` o menos, sin
    borrar los de `needed`, que cuentan en el tope: son los que el lote en curso todavía usa, que
    si no volvería a armar, y ocuparían lo mismo. Solo lo llama el proceso que reparte el trabajo,
    al empezar un lote y cada vez que el lote termina con un grupo; ningún proceso usa entonces los
    que no están en `needed`, y los que se están armando, en su carpeta `.parcial`, no cuentan."""
    if context.work_dir is None:
        return
    sizes: dict[str, int] = {}
    for path in context.work_dir.iterdir():
        layout = path / _GROUP_FILE
        if path.suffix != ".parcial" and path.is_dir() and layout.is_file():
            sizes[path.name] = int(json.loads(layout.read_text(encoding="utf-8"))["bytes"])
    total = sum(sizes.values())
    order = [name for name in sizes if name not in _RECENT and name not in needed] + [
        name for name in _RECENT if name in sizes and name not in needed
    ]
    for name in order:
        if total <= context.work_bytes:
            break
        shutil.rmtree(context.work_dir / name)
        total -= sizes[name]
        _RECENT.pop(name, None)
    _prune(context)


def _indicator(group: _Group, item: Mapping[str, Any]) -> IndicatorValues:
    """El indicador sobre los puntos del grupo, guardado mientras quepa en `INDICATOR_BYTES`."""
    name = indicator_key(item)
    values = group.indicators.get(name)
    if values is not None:
        group.indicators.move_to_end(name)
        return values
    values = compute_indicator(item, group.points)
    size = values.values.nbytes + values.defined.nbytes
    if size > INDICATOR_BYTES:
        return values
    group.indicators[name] = values
    group.indicator_bytes += size
    while group.indicator_bytes > INDICATOR_BYTES:
        _name, oldest = group.indicators.popitem(last=False)
        group.indicator_bytes -= oldest.values.nbytes + oldest.defined.nbytes
    return values


def _settlements(
    role: str,
    window: WindowName,
    group: _Group,
    definition: Mapping[str, Any],
    execution: ev.EvaluatorExecution,
) -> list[tuple[int, int]]:
    """El instante y el resultado de cada posición liquidada, en orden."""
    return _decided(role, window, group, definition, execution, fingerprint=False)[0]


def _decided(
    role: str,
    window: WindowName,
    group: _Group,
    definition: Mapping[str, Any],
    execution: ev.EvaluatorExecution,
    *,
    fingerprint: bool,
) -> tuple[list[tuple[int, int]], str | None]:
    """Lo de `_settlements` y, con `fingerprint`, la huella de las decisiones de la candidata
    (`decisions.rows_fingerprint`), o `None` sin él."""
    rows = None
    if group.compiled is not None:
        indicators = [_indicator(group, item) for item in definition["indicators"]]
        rules = compute_rules(definition, indicators, group.points.instant_ms)
        rows = loop.run_candidate(group.compiled, definition, rules)
    if rows is not None:
        settled = rows[rows[:, loop.O_KIND] == loop.D_SETTLE]
        found = dec.rows_fingerprint(rows, definition) if fingerprint else None
        return list(
            zip(
                settled[:, loop.O_INSTANT].tolist(),
                settled[:, loop.O_RESULT].tolist(),
                strict=True,
            )
        ), found
    # Lo que el bucle no cubre lo decide la referencia, con el mismo resultado, con los eventos
    # del anfitrión otra vez, de uno en uno.
    out: list[tuple[int, int]] = []

    def decided() -> Iterator[ev.EvaluatorDecision]:
        steps = ev.evaluate_stream(
            definition, execution, lambda: _group_events(role, window, definition)
        )
        for step in steps:
            for decision in step.decisions:
                if decision.decision == "liquidar":
                    assert decision.result_cents is not None
                    out.append((decision.instant_ms, decision.result_cents))
                yield decision

    if fingerprint:
        found = dec.decisions_fingerprint(decided(), definition)
        return out, found
    for _decision in decided():
        pass
    return out, None


@dataclass(frozen=True, slots=True)
class _FinalistTask:
    """Las finalistas de un grupo en una ventana: el índice de cada una en las finalistas del
    resultado, su número y su genoma."""

    window: WindowName
    items: tuple[tuple[int, int, tuple[int, ...]], ...]


# El índice de la finalista, la ventana, las partes de sus decisiones y si las dio el bucle
# compilado.
type _FinalistAnswer = tuple[int, WindowName, tuple[dec.DecisionPart, ...] | None, bool]


def _finalist_rows(group: _Group, definition: Mapping[str, Any]) -> NDArray[np.int64] | None:
    """Las filas de `run_candidate` de una finalista, como en `_settlements`, o `None` si decide
    la referencia."""
    if group.compiled is None:
        return None
    indicators = [_indicator(group, item) for item in definition["indicators"]]
    rules = compute_rules(definition, indicators, group.points.instant_ms)
    return loop.run_candidate(group.compiled, definition, rules)


def _finalist_batch(
    window: WindowName,
    group: _Group,
    batch: Sequence[tuple[int, Mapping[str, Any]]],
    needed: set[int],
) -> list[_FinalistAnswer]:
    """Las decisiones de las finalistas de `batch`, que decide el bucle compilado, con el lugar y
    el perfil de sus filas de una sola pasada por los eventos del grupo (`decisions.event_refs`).
    Las candidatas de un grupo comparten sus arrays, así que comparten también sus eventos: los
    del anfitrión dependen solo de lo que define el grupo y de la apuesta, que `run_candidate`
    exige que sea la de la serie. Las filas se vuelven a calcular, que cuesta poco, para no guardar
    las de todas a la vez."""
    first = batch[0][1]

    def events() -> Iterator[ev.EvaluatorEvent]:
        return _group_events("market", window, first)

    refs = dec.event_refs(needed, events)
    out: list[_FinalistAnswer] = []
    for index, definition in batch:
        _pulse()
        rows = _finalist_rows(group, definition)
        if rows is None:
            raise RuntimeError("El bucle compilado dejó de cubrir una finalista.")
        try:
            parts: tuple[dec.DecisionPart, ...] | None = dec.compiled_parts(
                rows, definition, events, refs
            )
        except dec.ResultTooLargeError:
            parts = None
        out.append((index, window, parts, True))
    return out


def _finalist_group(task: _FinalistTask) -> list[_FinalistAnswer]:
    """Las decisiones de las finalistas de un grupo en una ventana, o `None` si pasan de los
    límites del resultado, y si las dio el bucle compilado. Deciden como en `_settlements`: el
    bucle compilado, si cubre la finalista, y si no, la referencia. El grupo se arma una vez, el
    lugar y el perfil de las filas de sus finalistas salen de una sola pasada por sus eventos,
    mientras sus índices no pasan de `FINALIST_REFS`, y al terminar el grupo se borra, porque
    ninguna otra tarea lo usa."""
    context = _context()
    role = context.series["market"].role
    definitions = [
        (
            index,
            context.grammar.definition(
                gr.from_genome(genome),
                role,
                search_id=context.search_id,
                candidate_number=number,
                responsible=context.responsible,
            ),
        )
        for index, number, genome in task.items
    ]
    window = task.window
    key = ("market", window, _group_key(definitions[0][1]))
    out: list[_FinalistAnswer] = []
    try:
        _pulse()
        group = _group("market", window, definitions[0][1])
        batch: list[tuple[int, Mapping[str, Any]]] = []
        needed: set[int] = set()
        for index, definition in definitions:
            _pulse()
            rows = _finalist_rows(group, definition)
            if rows is None:
                steps = ev.evaluate_stream(
                    definition,
                    context.execution,
                    functools.partial(_group_events, "market", window, definition),
                )
                decisions = (decision for step in steps for decision in step.decisions)
                try:
                    parts = dec.decision_parts(definition["position"]["stake"], decisions)
                except dec.ResultTooLargeError:
                    parts = None
                out.append((index, window, parts, False))
                continue
            more = dec.needed_events(rows)
            del rows
            if batch and len(needed) + len(more - needed) > FINALIST_REFS:
                out.extend(_finalist_batch(window, group, batch, needed))
                batch, needed = [], set()
            batch.append((index, definition))
            needed |= more
        if batch:
            out.extend(_finalist_batch(window, group, batch, needed))
    finally:
        _GROUPS.pop(key, None)
        if context.work_dir is not None:
            shutil.rmtree(context.work_dir / _store_name(key), ignore_errors=True)
    return out


@dataclass(frozen=True, slots=True)
class _Task:
    role: str
    window: WindowName
    number: int
    genome: tuple[int, ...]
    # Con los centavos de cada día, para la PBO.
    daily: bool
    # Con el instante y el resultado de cada liquidada y los días con horario, para los filtros de
    # los controles (`control_filters`).
    settlements: bool = False


type _Settled = tuple[tuple[tuple[int, int], ...], tuple[int, ...]]
type _Answer = tuple[int, Measurement, tuple[tuple[int, int], ...] | None, _Settled | None]


def _measure(task: _Task) -> _Answer:
    _pulse()
    context = _context()
    _prune(context)
    choices = gr.from_genome(task.genome)
    definition = context.grammar.definition(
        choices,
        context.series[task.role].role,
        search_id=context.search_id,
        candidate_number=task.number,
        responsible=context.responsible,
    )
    group = _group(task.role, task.window, definition)
    settlements, fingerprint = _decided(
        task.role,
        task.window,
        group,
        definition,
        context.execution,
        fingerprint=task.window == "train",
    )
    to_ms = context.windows[task.window][1]
    days = st.daily_cents(settlements, group.days, to_ms)
    measurement = Measurement(
        metric_micros=st.micros(st.daily_sharpe(days)),
        trade_count=len(settlements),
        drawdown_cents=st.max_drawdown_cents(settlements),
        market_days=len(group.days),
        fingerprint=fingerprint,
    )
    daily = None
    if task.daily:
        totals = dict.fromkeys(group.days, 0)
        for instant, cents in settlements:
            day = min(instant, to_ms - 1) // st.DAY_MS
            totals[day] = totals.get(day, 0) + cents
        daily = tuple(sorted(totals.items()))
    settled = None
    if task.settlements:
        settled = (tuple(settlements), tuple(sorted(group.days)))
    return task.number, measurement, daily, settled


def _measure_chunk(tasks: Sequence[_Task]) -> list[_Answer]:
    return [_measure(task) for task in tasks]


def _put(
    finished: queue.SimpleQueue[tuple[int, list[_Answer] | BaseException]],
    number: int,
    outcome: list[_Answer] | BaseException,
) -> None:
    """Lo que devuelve, o el error que lanza, la parte `number`, para el proceso que reparte."""
    finished.put((number, outcome))


def _fork_pool(processes: int) -> Any:
    """Los procesos de la búsqueda, creados con `fork` mientras los objetos de este proceso están
    congelados para el recolector de basura (`gc.freeze`). Cada proceso los hereda congelados, y su
    recolector no los recorre: si los recorriera, escribiría en cada uno y copiaría su página, que
    dejaría de ser compartida. Los ciclos que este proceso todavía no había recogido quedan así en
    cada uno, compartidos y sin sus finalizadores. Aquí se descongelan en cuanto están creados, así
    que este proceso sigue recogiendo los suyos, y uno que el `Pool` vuelve a crear porque murió
    otro nace sin congelar. No cambia lo que mide ningún proceso (ADR-0023 §14, precisión del PR que
    hace caber otra vez las pruebas en `buoh-motor-probar`)."""
    gc.freeze()
    try:
        return multiprocessing.get_context("fork").Pool(processes)
    finally:
        gc.unfreeze()


class _Runner:
    """Reparte las mediciones entre los procesos y las reúne por el número de cada candidata."""

    def __init__(self, processes: int) -> None:
        if not isinstance(processes, int) or processes < 1:
            raise ValueError("processes es un entero positivo.")
        self.processes = processes
        self.pool: Any = None

    def start(self, warm: _Task) -> None:
        # Compila el bucle aquí, antes de crear los procesos, para que lo hereden.
        _measure(warm)
        if self.processes > 1:
            self.pool = _fork_pool(self.processes)

    def close(self) -> None:
        if self.pool is not None:
            self.pool.terminate()
            self.pool.join()
            self.pool = None

    def run(self, tasks: Sequence[_Task]) -> dict[int, _Answer]:
        if not tasks:
            return {}
        context = _context()
        if self.pool is None and context.work_dir is None:
            return {answer[0]: answer for answer in _measure_chunk(tasks)}
        by_group: dict[tuple[str, str, str], list[_Task]] = {}
        for task in tasks:
            choices = gr.from_genome(task.genome)
            definition = context.grammar.definition(
                choices,
                context.series[task.role].role,
                search_id=context.search_id,
                candidate_number=0,
                responsible=context.responsible,
            )
            key: tuple[str, str, str] = (task.role, task.window, _group_key(definition))
            by_group.setdefault(key, []).append(task)
        if context.work_dir is None:
            answers: dict[int, _Answer] = {}
            size = max(1, -(-len(tasks) // (self.processes * 2)))
            chunks = [
                items[start : start + size]
                for _key, items in sorted(by_group.items())
                for start in range(0, len(items), size)
            ]
            for chunk in self.pool.imap_unordered(_measure_chunk, chunks):
                for answer in chunk:
                    answers[answer[0]] = answer
            return answers
        return self._run_stored(context, context.work_dir, by_group)

    def _run_stored(
        self,
        context: _Context,
        work_dir: Path,
        by_group: Mapping[tuple[str, str, str], Sequence[_Task]],
    ) -> dict[int, _Answer]:
        """Las mediciones de un lote con los grupos en `work_dir`, grupo por grupo, con el tope
        (`_evict`) al empezar y cada vez que el lote termina con un grupo. Los grupos que el lote
        todavía usa no se borran: al empezar, todos los del lote, y después, los que tienen partes
        sin terminar. Así, por encima del tope, dentro del lote `work_dir` solo guarda los grupos
        que el lote todavía usa y los que acaba de medir mientras se recogen sus resultados."""
        size = (
            max(1, -(-sum(len(items) for items in by_group.values()) // (self.processes * 2)))
            if self.pool is not None
            else None
        )
        chunks: list[tuple[str, Sequence[_Task]]] = []
        for key, items in sorted(by_group.items()):
            step = len(items) if size is None else size
            chunks.extend(
                (_store_name(key), items[start : start + step])
                for start in range(0, len(items), step)
            )
        left: dict[str, int] = {}
        for name, _items in chunks:
            left[name] = left.get(name, 0) + 1
        # El tope se aplica al empezar el lote, cuando ya se sabe qué grupos usa: los que siguen en
        # `work_dir` no se borran para volver a armarlos.
        _evict(context, set(left))
        answers: dict[int, _Answer] = {}

        def done(name: str, chunk: Iterable[_Answer]) -> None:
            for answer in chunk:
                answers[answer[0]] = answer
            left[name] -= 1
            if left[name] == 0:
                del left[name]
                _RECENT.pop(name, None)
                _RECENT[name] = None
                # En cuanto el lote deja de usarlo, cuenta en el tope.
                _evict(context, set(left))

        if self.pool is None:
            for name, items in chunks:
                done(name, _measure_chunk(items))
            return answers
        finished: queue.SimpleQueue[tuple[int, list[_Answer] | BaseException]] = queue.SimpleQueue()
        for number, (_name, items) in enumerate(chunks):
            self.pool.apply_async(
                _measure_chunk,
                (items,),
                callback=functools.partial(_put, finished, number),
                error_callback=functools.partial(_put, finished, number),
            )
        names = [name for name, _items in chunks]
        for _count in range(len(chunks)):
            self._collect(finished, names, done)
        return answers

    @staticmethod
    def _collect(
        finished: queue.SimpleQueue[tuple[int, list[_Answer] | BaseException]],
        names: Sequence[str],
        done: Callable[[str, Iterable[_Answer]], None],
    ) -> None:
        number, outcome = finished.get()
        if isinstance(outcome, BaseException):
            raise outcome
        done(names[number], outcome)


# ---------------------------------------------------------------------------------------------
# La serie barajada (ADR-0023 §6)


def _units(price: str, scale: int) -> int:
    value = Fraction(price) * 10**scale
    if value.denominator != 1:
        raise ValueError("Un precio tiene más decimales que la escala.")
    return int(value.numerator)


def _price(units: int, scale: int) -> str:
    """El precio de `units` en la menor unidad, en su escritura canónica, como `_decimal_text`,
    sin fracciones: la serie barajada lo escribe en cada recorrido, tick a tick."""
    if units <= 0:
        raise ValueError("La serie barajada da un precio que no es positivo.")
    if not scale:
        return str(units)
    digits = str(units).rjust(scale + 1, "0")
    fraction = digits[-scale:].rstrip("0")
    return f"{digits[:-scale]}.{fraction}" if fraction else digits[:-scale]


class _Ints:
    """Enteros en un array compacto de 8 bytes cada uno, o en una lista si alguno no cabe."""

    def __init__(self) -> None:
        self.values: array[int] | list[int] = array("q")

    def append(self, value: int) -> None:
        try:
            self.values.append(value)
        except OverflowError:
            self.values = [*self.values, value]

    def __len__(self) -> int:
        return len(self.values)

    def __getitem__(self, index: int) -> int:
        return self.values[index]

    def __iter__(self) -> Iterator[int]:
        return iter(self.values)


def _order(rng: np.random.Generator, count: int) -> Iterator[int]:
    """La permutación de `count` lugares, de bloque en bloque, sin una lista de enteros entera."""
    permutation = rng.permutation(count)
    for start in range(0, count, 65_536):
        yield from permutation[start : start + 65_536].tolist()


def _rebuilt(first: int, ratios: Sequence[float], order: Iterable[int]) -> _Ints:
    """Los precios desde `first`, en la menor unidad, con los retornos en el orden de `order`: el
    producto de los cocientes, de izquierda a derecha en binario64, por el primer precio, al
    entero más cercano (al par). Solo usa productos y redondeos de IEEE 754, que dan los mismos
    bits en cualquier máquina; un retorno es un cociente positivo, así que ningún precio deja de
    ser positivo salvo que redondee a 0."""
    out = _Ints()
    product = 1.0
    for position in order:
        product *= ratios[position]
        out.append(round(first * product))
    return out


def _is_tick(record: hs.HostInput, symbol: str) -> bool:
    return isinstance(record, hs.ViewTickInput | hs.HistoryTickInput) and record.symbol == symbol


def _is_candle(record: hs.HostInput, symbol: str) -> bool:
    return isinstance(record, hs.DerivCandleInput) and record.symbol == symbol


def _candle_values(record: hs.DerivCandleInput) -> tuple[str, str, str, str]:
    return record.open, record.high, record.low, record.close


class ShuffledSource:
    """La serie con sus retornos barajados: conserva su distribución y destruye su orden (ADR-0023
    §6). En los ticks, el retorno de cada tick es el cociente de su precio con el anterior; en las
    velas de Deriv, cada vela es el cociente de su apertura con el cierre anterior y los de su
    máximo, su mínimo y su cierre con su apertura. El primer precio no cambia, y los demás se
    rehacen desde él (`_rebuilt`), en la menor unidad de los precios de la serie. Lo demás, como
    los instantes, los horarios y las cotizaciones, queda igual.

    No copia la serie (PR 4d1 de ADR-0023 §14): al crearla, la recorre dos veces, para la menor
    unidad y para los precios, y guarda solo los precios nuevos, 8 bytes por tick y 32 por vela; al
    recorrerla, cambia el precio de cada tick y de cada vela de su fuente."""

    def __init__(self, source: SeriesSource, symbol: str, rng: np.random.Generator) -> None:
        self.source = source
        self.symbol = symbol
        tick_scale = 0
        candle_scale = 0
        for item in source:
            record = item.input
            if _is_tick(record, symbol):
                assert isinstance(record, hs.ViewTickInput | hs.HistoryTickInput)
                tick_scale = max(tick_scale, len(record.price.partition(".")[2]))
            elif _is_candle(record, symbol):
                assert isinstance(record, hs.DerivCandleInput)
                for value in _candle_values(record):
                    candle_scale = max(candle_scale, len(value.partition(".")[2]))
        units = _Ints()
        bars = [_Ints() for _ in range(4)]
        for item in source:
            record = item.input
            if _is_tick(record, symbol):
                assert isinstance(record, hs.ViewTickInput | hs.HistoryTickInput)
                units.append(_units(record.price, tick_scale))
            elif _is_candle(record, symbol):
                assert isinstance(record, hs.DerivCandleInput)
                for column, value in zip(bars, _candle_values(record), strict=True):
                    column.append(_units(value, candle_scale))
        self.tick_scale = tick_scale
        self.candle_scale = candle_scale
        self.tick_prices = _Ints()
        if len(units):
            first = units[0]
            ratios = array("d", (b / a for a, b in itertools.pairwise(units)))
            del units
            self.tick_prices = _rebuilt(first, ratios, _order(rng, len(ratios)))
            del ratios
        else:
            del units
        self.candle_prices = [_Ints() for _ in range(4)]
        if len(bars[0]):
            opens, highs, lows, closes = bars
            gaps, high_ratios, low_ratios, bodies = (array("d") for _ in range(4))
            for index in range(1, len(opens)):
                gaps.append(opens[index] / closes[index - 1])
                high_ratios.append(highs[index] / opens[index])
                low_ratios.append(lows[index] / opens[index])
                bodies.append(closes[index] / opens[index])
            # Como `_rebuilt`: la apertura es el producto de los cocientes hasta su salto, y el
            # cierre, hasta su cuerpo; el máximo y el mínimo, la apertura por los suyos, sin quedar
            # por dentro de la apertura y el cierre al redondear.
            first = closes[0]
            product = 1.0
            out_open, out_high, out_low, out_close = self.candle_prices
            for position in _order(rng, len(opens) - 1):
                product *= gaps[position]
                opening_value = first * product
                opening = round(opening_value)
                product *= bodies[position]
                close = round(first * product)
                out_open.append(opening)
                out_high.append(max(round(opening_value * high_ratios[position]), opening, close))
                out_low.append(min(round(opening_value * low_ratios[position]), opening, close))
                out_close.append(close)
        del bars
        # Un precio que no es positivo para la búsqueda antes de empezar.
        for prices in (self.tick_prices, *self.candle_prices):
            if len(prices) and min(prices) <= 0:
                raise ValueError("La serie barajada da un precio que no es positivo.")

    def __iter__(self) -> Iterator[hs.HostItem]:
        tick = 0
        candle = 0
        for item in self.source:
            out, tick, candle = self._shuffled(item, tick, candle)
            yield out

    def _shuffled(self, item: hs.HostItem, tick: int, candle: int) -> tuple[hs.HostItem, int, int]:
        """El registro `item` de la fuente con sus precios barajados, si es el tick número `tick`
        o la vela número `candle` de la serie, y los números del siguiente."""
        symbol = self.symbol
        out = item
        record = item.input
        if _is_tick(record, symbol):
            assert isinstance(record, hs.ViewTickInput | hs.HistoryTickInput)
            if tick:
                price = _price(self.tick_prices[tick - 1], self.tick_scale)
                out = dataclasses.replace(item, input=dataclasses.replace(record, price=price))
            tick += 1
        elif _is_candle(record, symbol):
            assert isinstance(record, hs.DerivCandleInput)
            if candle:
                opening, high, low, close = (
                    _price(prices[candle - 1], self.candle_scale) for prices in self.candle_prices
                )
                out = dataclasses.replace(
                    item,
                    input=dataclasses.replace(
                        record, open=opening, high=high, low=low, close=close
                    ),
                )
            candle += 1
        return out, tick, candle

    def blocks(self) -> Iterator[hs.HostItem | hs.TickBlock]:
        """Los de `__iter__`, con los ticks seguidos en tramos: los de la fuente
        (`source_blocks`), con los precios de la serie barajada, sin un objeto por tick."""
        tick = 0
        candle = 0
        for value in source_blocks(self.source):
            if not isinstance(value, hs.TickBlock):
                out, tick, candle = self._shuffled(value, tick, candle)
                yield out
                continue
            columns = value.columns
            if columns.symbol != self.symbol:
                yield value
                continue
            table, codes = self._tick_prices(columns, tick)
            tick += len(columns)
            yield hs.TickBlock(columns.with_prices(table, codes), value.instants)

    def _tick_prices(
        self, columns: hs.TickColumns, first: int
    ) -> tuple[hs.PriceTable, NDArray[np.intp]]:
        """Los precios barajados de los ticks de `columns`, que empiezan en el número `first` de
        la serie, como los de `_shuffled`: el primero de la serie conserva el suyo."""
        start = max(first, 1)
        stop = first + len(columns)
        values = self.tick_prices.values
        if isinstance(values, array):
            units = np.frombuffer(values, dtype=np.int64)[start - 1 : stop - 1]
            unique, found = np.unique(units, return_inverse=True)
            texts = [_price(int(item), self.tick_scale) for item in unique.tolist()]
            codes = found.reshape(-1).astype(np.intp)
        else:
            table, codes = hs.price_table(
                [_price(values[number - 1], self.tick_scale) for number in range(start, stop)]
            )
            texts = list(table.texts)
        if first == 0:
            texts.append(columns.table.texts[int(columns.codes[0])])
            codes = np.concatenate(([len(texts) - 1], codes)).astype(np.intp)
        return hs.PriceTable(texts), codes

    def records(self) -> Iterable[hs.HostInput]:
        return self.source.records()


def shuffled_items(
    items: Sequence[hs.HostItem], symbol: str, rng: np.random.Generator
) -> tuple[hs.HostItem, ...]:
    """La serie de `ShuffledSource` con una serie en memoria, en memoria."""
    return tuple(ShuffledSource(ItemsSource(tuple(items)), symbol, rng))


# ---------------------------------------------------------------------------------------------
# La búsqueda de una serie


def _generator(seed: int, *key: int) -> np.random.Generator:
    return np.random.Generator(np.random.PCG64(np.random.SeedSequence(seed, spawn_key=key)))


def _fraction_micros(text: str) -> int:
    value = Fraction(text) * 1_000_000
    assert value.denominator == 1
    return value.numerator


def _eligible(measurement: Measurement) -> bool:
    """Si puede ser finalista: al menos `MIN_TRADES_PER_MARKET_DAY` operaciones por cada día UTC
    de su ventana con horario."""
    return measurement.trade_count >= MIN_TRADES_PER_MARKET_DAY * measurement.market_days


def _rank(measurement: Measurement, number: int) -> tuple[int, int, int]:
    """El orden de la selección: primero las que pueden ser finalistas (`_eligible`), y en cada
    parte, mayor métrica y, con un empate, menor número. Es el de la evolución, el de las bases de
    Optuna y el de las estructuras de la PBO, además del de las finalistas (ADR-0023 §6, precisión
    del PR de la búsqueda y la agenda)."""
    return (0 if _eligible(measurement) else 1), -measurement.metric_micros, number


def _select(
    ranked: Iterable[int],
    measured: Callable[[int], Measurement],
    structure: Callable[[int], str],
    count: int,
) -> list[int]:
    """Las finalistas: las primeras `count` de `ranked`, que va en el orden de la selección. Una
    que no tiene sus operaciones por día de mercado (`_eligible`) no puede serlo; una de una
    estructura que ya tiene sus `FINALISTS_PER_STRUCTURE` se salta; y una con la huella de las
    decisiones en entrenamiento de una finalista anterior, también. En cada caso, la siguiente
    ocupa su lugar, y con pocas salen menos de `count`. Solo pide la medición y la estructura de
    las que recorre, y la estructura, de las que pueden ser finalistas."""
    chosen: list[int] = []
    taken: dict[str, int] = {}
    seen: set[str] = set()
    for number in ranked:
        if len(chosen) >= count:
            break
        measurement = measured(number)
        if not _eligible(measurement):
            continue
        key = structure(number)
        if taken.get(key, 0) >= FINALISTS_PER_STRUCTURE:
            continue
        if measurement.fingerprint is not None:
            if measurement.fingerprint in seen:
                continue
            seen.add(measurement.fingerprint)
        taken[key] = taken.get(key, 0) + 1
        chosen.append(number)
    return chosen


class _SeriesSearch:
    def __init__(
        self,
        spec: Mapping[str, Any],
        role: str,
        runner: _Runner,
        seed: int,
        *,
        recorded: RecordedSeries | None = None,
        on_batch: Callable[[], None] | None = None,
        on_stage: Callable[[str, str], None] | None = None,
    ) -> None:
        self.spec = spec
        self.role = role
        self.runner = runner
        self.seed = seed
        self.grammar = _context().grammar
        self.sampler = gr.Sampler(self.grammar)
        self.stages: list[Stage] = []
        self.genomes: list[tuple[int, ...]] = []
        self.duplicate_of: list[int | None] = []
        self.train: list[Measurement | None] = []
        self.validation: dict[int, Measurement] = {}
        self.validated = False
        self.pbo_done = False
        self.pbo_micros: int | None = None
        self.by_genome: dict[tuple[int, ...], int] = {}
        self.series_role = _context().series[role].role
        self.recorded = recorded
        self.on_batch = on_batch
        self.on_stage = on_stage
        # Para el estado del motor: la etapa en curso, las candidatas evaluadas, sin las repetidas,
        # y las que midió en este proceso, sin las que tomó de un punto de control.
        self.stage: StatusStage = "random"
        self.evaluated = 0
        self.measured = 0

    def _batch_done(self) -> None:
        if self.on_batch is not None:
            self.on_batch()

    def _start(self, stage: StatusStage) -> None:
        self.stage = stage
        if self.on_stage is not None:
            self.on_stage(self.role, stage)

    def mark(self) -> SeriesMark:
        return SeriesMark(self.role, len(self.genomes), self.validated, self.pbo_done)

    def rows(self, start: int, stop: int) -> tuple[CandidateRow, ...]:
        """Las filas de `start` a `stop`, sin su validación."""
        return tuple(
            CandidateRow(
                candidate_number=number,
                stage=self.stages[number],
                genome=self.genomes[number],
                duplicate_of=self.duplicate_of[number],
                train=self.train[number],
                validation=None,
            )
            for number in range(max(0, start), stop)
        )

    def record(self, mark: SeriesMark) -> RecordedSeries:
        """Lo medido hasta `mark`, que es una marca anterior de esta serie."""
        rows = self.rows(0, mark.rows)
        validation = (
            tuple(sorted(self.validation.items())) if mark.validated and self.validated else None
        )
        pbo_done = mark.pbo_done and self.pbo_done
        return RecordedSeries(
            self.role,
            rows,
            validation,
            pbo_done=pbo_done,
            pbo_micros=self.pbo_micros if pbo_done else None,
        )

    # -- Las candidatas

    def _replayed(self, number: int, stage: Stage, genome: tuple[int, ...]) -> CandidateRow | None:
        """La fila `number` del punto de control, si la tiene, después de comprobar que es la que
        acaba de dar la búsqueda."""
        if self.recorded is None or number >= len(self.recorded.rows):
            return None
        row = self.recorded.rows[number]
        if (
            row.candidate_number != number
            or row.stage != stage
            or row.genome != genome
            or row.duplicate_of != self.duplicate_of[number]
            or (row.train is None) != (row.duplicate_of is not None)
        ):
            raise CheckpointMismatchError(
                "Una fila del punto de control no es la que da la búsqueda."
            )
        return row

    def _add(self, candidates: Sequence[gr.Choices], stage: Stage) -> list[int]:
        """Las añade a la lista, mide en entrenamiento las nuevas y da el número de cada una o,
        si repite una anterior, el de esa. Con un punto de control, las que ya midió no se miden
        otra vez: sale su medición guardada."""
        numbers: list[int] = []
        tasks: list[_Task] = []
        for choices in candidates:
            genome = gr.genome(choices)
            # Una repetida es la que da la misma definición en esta serie: su genoma con el primer
            # lugar de su multiplicador o su duración en la serie.
            key = gr.genome(
                dataclasses.replace(
                    choices, option=self.grammar.role_option(choices, self.series_role)
                )
            )
            number = len(self.genomes)
            self.stages.append(stage)
            self.genomes.append(genome)
            self.train.append(None)
            earlier = self.by_genome.get(key)
            self.duplicate_of.append(earlier)
            replayed = self._replayed(number, stage, genome)
            if earlier is None:
                self.by_genome[key] = number
                self.evaluated += 1
                if replayed is not None:
                    self.train[number] = replayed.train
                else:
                    tasks.append(_Task(self.role, "train", number, genome, daily=False))
                numbers.append(number)
            else:
                numbers.append(earlier)
        for number, measurement, _daily, _settled in self.runner.run(tasks).values():
            self.train[number] = measurement
        self.measured += len(tasks)
        self._batch_done()
        return numbers

    def _measured(self, number: int) -> Measurement:
        measurement = self.train[number]
        assert measurement is not None
        return measurement

    def _best(self, numbers: Iterable[int], count: int) -> list[int]:
        distinct = sorted(set(numbers), key=lambda number: _rank(self._measured(number), number))
        return distinct[:count]

    def _evaluated(self) -> list[int]:
        return [number for number, earlier in enumerate(self.duplicate_of) if earlier is None]

    # -- Las tres etapas

    def random(self) -> None:
        self._start("random")
        total = self.spec["methods"]["random"]["candidates"]
        rng = _generator(self.seed, _STREAM_RANDOM)
        for start in range(0, total, RANDOM_BATCH):
            count = min(RANDOM_BATCH, total - start)
            self._add([self.sampler.random(rng) for _ in range(count)], "random")

    def evolutionary(self) -> None:
        self._start("evolutionary")
        method = self.spec["methods"]["evolutionary"]
        population = self._best(self._evaluated(), method["population"])
        crossover = _fraction_micros(method["crossover_rate"])
        mutation = _fraction_micros(method["mutation_rate"])
        rng = _generator(self.seed, _STREAM_EVOLUTION)

        def tournament() -> int:
            drawn = rng.integers(0, len(population), size=method["tournament_size"])
            return min(
                (population[int(index)] for index in drawn),
                key=lambda number: _rank(self._measured(number), number),
            )

        for _generation in range(method["generations"]):
            children = []
            for _ in range(method["population"]):
                child = gr.from_genome(self.genomes[tournament()])
                if int(rng.integers(0, 1_000_000)) < crossover:
                    other = gr.from_genome(self.genomes[tournament()])
                    child = self.sampler.crossover(child, other, rng)
                if int(rng.integers(0, 1_000_000)) < mutation:
                    child = self.sampler.mutate(child, rng)
                children.append(child)
            numbers = self._add(children, "evolutionary")
            population = self._best([*population, *numbers], method["population"])

    def optuna_stage(self) -> None:
        self._start("optuna")
        method = self.spec["methods"]["optuna"]
        if method["structures"] == 0:
            return
        best: dict[str, int] = {}
        for number in self._evaluated():
            key = self.grammar.structure(gr.from_genome(self.genomes[number]))
            current = best.get(key)
            if current is None or _rank(self._measured(number), number) < _rank(
                self._measured(current), current
            ):
                best[key] = number
        bases = self._best(best.values(), method["structures"])
        multi = method["sampler"] == "nsga2"
        for rank, base_number in enumerate(bases):
            base = gr.from_genome(self.genomes[base_number])
            sites = self.grammar.sites(base, operators=False)
            distributions: dict[str, optuna.distributions.BaseDistribution] = {
                f"p{index}": optuna.distributions.IntDistribution(0, site.count - 1)
                for index, site in enumerate(sites)
            }
            seed = int(
                np.random.SeedSequence(self.seed, spawn_key=(_STREAM_OPTUNA, rank)).generate_state(
                    1, dtype=np.uint32
                )[0]
            )
            sampler: optuna.samplers.BaseSampler = (
                optuna.samplers.NSGAIISampler(
                    seed=seed, population_size=max(2, method["batch_size"])
                )
                if multi
                else optuna.samplers.TPESampler(seed=seed)
            )
            study = optuna.create_study(
                storage=optuna.storages.InMemoryStorage(),
                sampler=sampler,
                study_name=f"estructura-{rank}",
                directions=["maximize", "minimize"] if multi else ["maximize"],
            )
            asked = 0
            while asked < method["trials_per_structure"]:
                count = min(method["batch_size"], method["trials_per_structure"] - asked)
                asked += count
                trials = [study.ask(distributions) for _ in range(count)]
                candidates: list[gr.Choices | None] = []
                for trial in trials:
                    candidates.append(
                        self.grammar.with_values(
                            base,
                            [(site, trial.params[f"p{index}"]) for index, site in enumerate(sites)],
                        )
                    )
                valid = [choices for choices in candidates if choices is not None]
                numbers = iter(self._add(valid, "optuna"))
                for trial, choices in zip(trials, candidates, strict=True):
                    if choices is None:
                        study.tell(trial, state=optuna.trial.TrialState.FAIL)
                        continue
                    measured = self._measured(next(numbers))
                    values = [measured.metric_micros / 1_000_000]
                    if multi:
                        values.append(float(measured.drawdown_cents))
                    study.tell(trial, values)

    # -- La validación

    def _structure(self, number: int) -> str:
        return self.grammar.structure(gr.from_genome(self.genomes[number]))

    def measure_finalists(self, count: int) -> list[int]:
        """Mide en validación las `count` mejores en entrenamiento que pueden ser finalistas, con
        como mucho `FINALISTS_PER_STRUCTURE` de cada estructura y sin dos con las mismas
        decisiones en entrenamiento (`_select`), y da sus números en orden."""
        self._start("validation")
        ranked = sorted(self._evaluated(), key=lambda number: _rank(self._measured(number), number))
        finalists = sorted(_select(ranked, self._measured, self._structure, count))
        if self.recorded is not None and len(self.recorded.rows) > len(self.genomes):
            raise CheckpointMismatchError("El punto de control tiene más filas que la búsqueda.")
        if self.recorded is not None and self.recorded.validation is not None:
            if [number for number, _ in self.recorded.validation] != finalists:
                raise CheckpointMismatchError(
                    "Las finalistas del punto de control no son las que da la búsqueda."
                )
            self.validation = dict(self.recorded.validation)
        else:
            tasks = [
                _Task(self.role, "validation", number, self.genomes[number], daily=False)
                for number in finalists
            ]
            for number, measurement, _daily, _settled in self.runner.run(tasks).values():
                self.validation[number] = measurement
            self.measured += len(tasks)
        self.validated = True
        self._batch_done()
        return finalists

    def pbo(self) -> int | None:
        if self.recorded is not None and self.recorded.pbo_done:
            self.pbo_micros = self.recorded.pbo_micros
        else:
            self.pbo_micros = self._pbo()
        self.pbo_done = True
        self._batch_done()
        return self.pbo_micros

    def _pbo(self) -> int | None:
        best: dict[str, int] = {}
        for number in self._evaluated():
            key = self.grammar.structure(gr.from_genome(self.genomes[number]))
            current = best.get(key)
            if current is None or _rank(self._measured(number), number) < _rank(
                self._measured(current), current
            ):
                best[key] = number
        chosen = sorted(self._best(best.values(), PBO_STRUCTURES))
        tasks = [
            _Task(self.role, "train", number, self.genomes[number], daily=True) for number in chosen
        ]
        answers = self.runner.run(tasks)
        series = [dict(answers[number][2] or ()) for number in chosen]
        days = sorted(set().union(*series)) if series else []
        return st.pbo_micros([[item.get(day, 0) for day in days] for item in series])

    def result(self, symbol: str, finalists: Sequence[int]) -> SeriesResult:
        rows = tuple(
            CandidateRow(
                candidate_number=number,
                stage=self.stages[number],
                genome=self.genomes[number],
                duplicate_of=self.duplicate_of[number],
                train=self.train[number],
                validation=self.validation.get(number),
            )
            for number in range(len(self.genomes))
        )
        return SeriesResult(self.role, symbol, rows, tuple(finalists))


# ---------------------------------------------------------------------------------------------
# La búsqueda entera


def _check_spec(spec: Mapping[str, Any], data: Mapping[str, SeriesData]) -> None:
    errors = load_validator("research-search-spec").errors(spec)
    if errors:
        raise ValueError(
            "La especificación no es válida: "
            + ", ".join("/".join(str(part) for part in error.path) for error in errors)
            + "."
        )
    rules = gr.spec_rule_errors(spec)
    if rules:
        raise ValueError(
            "La especificación no cumple sus reglas entre campos: " + ", ".join(rules) + "."
        )
    if spec["versions"]["engine"] != gr.ENGINE_VERSION:
        raise ValueError(
            f"La búsqueda es de otra versión del motor; esta es la {gr.ENGINE_VERSION}."
        )
    roles = [item["role"] for item in spec["series"]]
    if roles not in (["market", "shuffled"], ["market", "shuffled", "r_100"]):
        raise ValueError("Las series son la del mercado y después sus controles, en orden.")
    expected = {"market", "r_100"} & set(roles)
    if set(data) != expected:
        raise ValueError("Los datos son los de la serie del mercado y, si la hay, la de R_100.")
    for role in expected:
        symbol = "R_100" if role == "r_100" else spec["market"]["symbol"]
        if data[role].symbol != symbol:
            raise ValueError("Los datos de una serie son los de su símbolo.")
    if data["market"].quality_profile_id != spec["market"]["quality_profile_id"] or (
        data["market"].quality_profile_sha256 != spec["market"]["quality_profile_sha256"]
    ):
        raise ValueError("Los datos del mercado declaran el perfil de la especificación.")


class SearchProgress:
    """Lo que ve `on_batch` de `run_search` entre dos lotes: hasta dónde llegó cada serie ya
    empezada (`mark`) y lo que midió (`record` y `rows`). Una marca vale después de que la búsqueda
    siga o se corte: lo medido no cambia, solo crece."""

    def __init__(self) -> None:
        self._searches: list[_SeriesSearch] = []

    def mark(self) -> SearchMark:
        return tuple(search.mark() for search in self._searches)

    def _checked(self, mark: SearchMark) -> None:
        if len(mark) > len(self._searches) or any(
            item.role != search.role or item.rows > len(search.genomes)
            for item, search in zip(mark, self._searches, strict=False)
        ):
            raise ValueError("La marca no es de esta búsqueda.")

    def rows(self, mark: SearchMark, index: int, start: int, stop: int) -> tuple[CandidateRow, ...]:
        """Las filas de la serie `index` de `start` a `stop`, sin pasar de su marca ni llevar su
        validación."""
        self._checked(mark)
        return self._searches[index].rows(start, min(stop, mark[index].rows))

    def measured(self, mark: SearchMark, index: int) -> RecordedSeries:
        """Lo que midió la serie `index` hasta su marca, además de sus filas, que no lleva: sus
        finalistas en validación y su PBO."""
        self._checked(mark)
        search, item = self._searches[index], mark[index]
        pbo_done = item.pbo_done and search.pbo_done
        return RecordedSeries(
            search.role,
            (),
            tuple(sorted(search.validation.items()))
            if item.validated and search.validated
            else None,
            pbo_done=pbo_done,
            pbo_micros=search.pbo_micros if pbo_done else None,
        )

    def status(self) -> tuple[str, StatusStage, int, int] | None:
        """Para el estado del motor: el papel y la etapa de la serie en curso, las candidatas
        evaluadas de todas las series, sin las repetidas, y las que midió la búsqueda en este
        proceso, sin las que tomó de un punto de control. `None` antes del primer lote."""
        if not self._searches:
            return None
        current = self._searches[-1]
        return (
            current.role,
            current.stage,
            sum(search.evaluated for search in self._searches),
            sum(search.measured for search in self._searches),
        )

    def evaluated_by_role(self) -> dict[str, int]:
        """Para la nota del motor: las candidatas evaluadas de cada serie empezada, sin las
        repetidas."""
        return {search.role: search.evaluated for search in self._searches}

    def record(self, mark: SearchMark) -> SearchRecord:
        """Lo medido hasta `mark`."""
        self._checked(mark)
        return SearchRecord(
            tuple(search.record(item) for item, search in zip(mark, self._searches, strict=False))
        )


def _new_context(
    spec: Mapping[str, Any],
    grammar: gr.Grammar,
    *,
    responsible: str,
    series: Mapping[str, _Series],
    groups_dir: Path | None,
    work_bytes: int,
    execution: ev.EvaluatorExecution | None = None,
) -> _Context:
    """El contexto de una búsqueda: sus ventanas, sus supuestos y sus series. Sin `execution`, los
    de la búsqueda: su latencia y `cost_scale` 1."""
    windows = spec["windows"]
    return _Context(
        grammar=grammar,
        search_id="sha256:" + hashlib.sha256(canonical_json(spec)).hexdigest(),
        responsible=responsible,
        period_from_ms=instant_ms(spec["period"]["from_utc"]),
        windows={
            name: (instant_ms(windows[name]["from_utc"]), instant_ms(windows[name]["to_utc"]))
            for name in ("train", "validation")
        },
        execution=execution
        or ev.EvaluatorExecution(latency_ms=spec["execution"]["latency_ms"], cost_scale="1"),
        series=series,
        work_dir=groups_dir,
        work_bytes=work_bytes,
    )


def _search_series(
    spec: Mapping[str, Any], data: Mapping[str, SeriesData], grammar: gr.Grammar
) -> dict[str, _Series]:
    """Las series de la búsqueda, por su papel: la del mercado, la barajada con la semilla
    registrada y, en una búsqueda del oro en ticks, la de R_100."""
    sources = {
        role: entry.items if not isinstance(entry.items, tuple) else ItemsSource(entry.items)
        for role, entry in data.items()
    }
    market = data["market"]
    seed = int(spec["seed"])
    shuffled = ShuffledSource(sources["market"], market.symbol, _generator(seed, _STREAM_SHUFFLE))
    series: dict[str, _Series] = {}
    for item in spec["series"]:
        role = item["role"]
        name = "r_100" if role == "r_100" else "market"
        source = data[name]
        series[role] = _Series(
            role=grammar.role(
                role, source.symbol, source.quality_profile_id, source.quality_profile_sha256
            ),
            history_profile=source.history_profile,
            source=shuffled if role == "shuffled" else sources[name],
        )
    return series


def run_search(
    spec: Mapping[str, Any],
    data: Mapping[str, SeriesData],
    *,
    responsible: str,
    processes: int = 1,
    work_dir: Path | None = None,
    work_bytes: int = WORK_BYTES,
    recorded: SearchRecord | None = None,
    on_batch: Callable[[SearchProgress], None] | None = None,
    on_stage: Callable[[str, str], None] | None = None,
) -> SearchResult:
    """La búsqueda de `spec` sobre sus datos (`market` y, en una búsqueda sobre los ticks del
    oro, `r_100`), con la serie barajada como control, en `processes` procesos.

    `responsible` es la cuenta de la credencial del motor, el responsable de sus candidatas
    (ADR-0023 §6). Con `work_dir`, los arrays de los grupos quedan en archivos, en una carpeta con
    el SHA-256 de la especificación que se borra al terminar, con `work_bytes` como mucho, salvo
    los grupos que el lote en curso todavía usa (`WORK_BYTES`); sin él, en la memoria de cada
    proceso. Da lo mismo de las dos formas. `work_dir` se vacía también al empezar
    (`_fresh_dir`): no se reutiliza lo que dejó una búsqueda que se cortó.

    Con `recorded`, lo que guardó un punto de control, la búsqueda sigue desde él (PR 4d3 de
    ADR-0023 §14): vuelve a recorrer sus etapas desde el principio, con el mismo azar, y de cada
    candidata ya medida toma su medición guardada, sin medirla otra vez. Así los muestreadores, el
    de cada etapa y los estudios de Optuna, vuelven al estado en que estaban, y la lista sale
    igual, byte a byte, que sin cortarse (ADR-0023 §6). Una fila guardada que no es la que da la
    búsqueda es `CheckpointMismatchError`. `on_batch` se llama después de cada lote de mediciones,
    de las finalistas y de la PBO, también con las guardadas; una excepción suya corta la búsqueda
    y sale de aquí, y lo medido hasta su marca anterior sigue en el `SearchProgress` que
    recibió. `on_stage` recibe el papel de la serie y la etapa al empezar cada etapa y la
    validación de cada serie, también al volver a recorrerlas desde un punto de control."""
    _check_spec(spec, data)
    if recorded is not None:
        roles = [item["role"] for item in spec["series"]]
        if [item.role for item in recorded.series] != roles[: len(recorded.series)]:
            raise CheckpointMismatchError("El punto de control no tiene las series de la búsqueda.")
    if not isinstance(work_bytes, int) or work_bytes < 0:
        raise ValueError("work_bytes es un entero no negativo.")
    runner = _Runner(processes)
    grammar = gr.Grammar(spec)
    seed = int(spec["seed"])
    digest = hashlib.sha256(canonical_json(spec)).hexdigest()
    search_id = "sha256:" + digest
    series = _search_series(spec, data, grammar)
    groups_dir = None
    if work_dir is not None:
        groups_dir = _fresh_dir(work_dir, digest)
    _STATE.context = _new_context(
        spec,
        grammar,
        responsible=responsible,
        series=series,
        groups_dir=groups_dir,
        work_bytes=work_bytes,
    )
    _GROUPS.clear()
    _RECENT.clear()
    progress = SearchProgress()
    try:
        warm = gr.Sampler(grammar).random(_generator(seed, _STREAM_RANDOM))
        runner.start(_Task("market", "train", 0, gr.genome(warm), daily=False))
        results: list[SeriesResult] = []
        pbo: int | None = None
        for index, item in enumerate(spec["series"]):
            search = _SeriesSearch(
                spec,
                item["role"],
                runner,
                seed,
                recorded=(
                    recorded.series[index]
                    if recorded is not None and index < len(recorded.series)
                    else None
                ),
                on_batch=None if on_batch is None else lambda: on_batch(progress),
                on_stage=on_stage,
            )
            progress._searches.append(search)
            search.random()
            search.evolutionary()
            search.optuna_stage()
            finalists = search.measure_finalists(item["validation_finalists"])
            if item["role"] == "market":
                pbo = search.pbo()
            results.append(search.result(item["symbol"], finalists))
    finally:
        runner.close()
        _STATE.context = None
        _GROUPS.clear()
        _RECENT.clear()
        if groups_dir is not None:
            shutil.rmtree(groups_dir, ignore_errors=True)
    return SearchResult(
        search_id,
        tuple(results),
        _finalist_versions(spec, grammar, results[0], responsible),
        pbo,
    )


def _market_role(spec: Mapping[str, Any], grammar: gr.Grammar) -> gr.Role:
    market = spec["market"]
    return grammar.role(
        "market", market["symbol"], market["quality_profile_id"], market["quality_profile_sha256"]
    )


def _finalist_versions(
    spec: Mapping[str, Any], grammar: gr.Grammar, market: SeriesResult, responsible: str
) -> tuple[tuple[int, str], ...]:
    """Las finalistas del mercado, con la versión de su definición (`deriveStrategyVersionId`)."""
    search_id = "sha256:" + hashlib.sha256(canonical_json(spec)).hexdigest()
    role = _market_role(spec, grammar)
    versions = []
    for number in market.finalists:
        definition = grammar.definition(
            gr.from_genome(market.rows[number].genome),
            role,
            search_id=search_id,
            candidate_number=number,
            responsible=responsible,
        )
        versions.append((number, strategy_version_id(definition)))
    return tuple(versions)


def result_from_record(
    spec: Mapping[str, Any], record: SearchRecord, *, responsible: str
) -> SearchResult:
    """El resultado de una búsqueda cortada, con lo que midió hasta su marca (`record`): las filas
    de cada serie ya empezada, con la validación de sus finalistas si llegó a medirla, y las series
    que no empezó, vacías. La PBO, si llegó a calcularla. Es lo que resume una búsqueda que llegó a
    su tope de 48 horas (ADR-0023 §6)."""
    grammar = gr.Grammar(spec)
    roles = [item["role"] for item in spec["series"]]
    if [item.role for item in record.series] != roles[: len(record.series)]:
        raise ValueError("Lo medido no tiene las series de la búsqueda.")
    search_id = "sha256:" + hashlib.sha256(canonical_json(spec)).hexdigest()
    results: list[SeriesResult] = []
    pbo: int | None = None
    for index, item in enumerate(spec["series"]):
        if index >= len(record.series):
            results.append(SeriesResult(item["role"], item["symbol"], (), ()))
            continue
        recorded = record.series[index]
        validation = dict(recorded.validation or ())
        rows = tuple(
            dataclasses.replace(row, validation=validation.get(row.candidate_number))
            for row in recorded.rows
        )
        if any(row.candidate_number != number for number, row in enumerate(rows)) or any(
            number >= len(rows) for number in validation
        ):
            raise ValueError("Lo medido de una serie no está en orden.")
        results.append(SeriesResult(item["role"], item["symbol"], rows, tuple(sorted(validation))))
        if item["role"] == "market" and recorded.pbo_done:
            pbo = recorded.pbo_micros
    return SearchResult(
        search_id, tuple(results), _finalist_versions(spec, grammar, results[0], responsible), pbo
    )


# ---------------------------------------------------------------------------------------------
# Las decisiones de cada finalista (PR 5c de ADR-0024 §12)


@dataclass(frozen=True, slots=True)
class FinalistDecisions:
    """Las decisiones de una finalista del mercado en una ventana, como `BacktestDecision`, para
    la paridad con su repetición en `apps/backtest` (ADR-0024 §9)."""

    candidate_number: int
    strategy_version_id: str
    window: WindowName
    # Las partes de sus decisiones, o `None` si el resultado pasa de sus límites: entonces
    # `apps/backtest` falla con `result_too_large`, y la paridad es `not_compared`.
    parts: tuple[dec.DecisionPart, ...] | None
    # Si las dio el bucle compilado, como la medición de la búsqueda; si no, la referencia.
    compiled: bool

    @property
    def logical_sha256(self) -> str | None:
        """El hash lógico de sus decisiones (`decisions.decisions_logical_sha256`)."""
        return None if self.parts is None else dec.decisions_logical_sha256(self.parts)


def finalist_decisions(
    spec: Mapping[str, Any],
    data: Mapping[str, SeriesData],
    result: SearchResult,
    *,
    responsible: str,
    processes: int = 1,
    work_dir: Path | None = None,
    work_bytes: int = WORK_BYTES,
) -> tuple[FinalistDecisions, ...]:
    """Las decisiones de cada finalista del mercado de `result`, en su orden, en el entrenamiento
    y en la validación, con los datos, la ventana y los supuestos con que la midió la búsqueda:
    sin variantes, con `cost_scale` 1 y la latencia de `spec`, y con el mismo evaluador, el bucle
    compilado o la referencia (`_settlements`). Vale también para el resultado de una búsqueda
    cortada (`result_from_record`). `data` son los datos de `run_search`, con los de R_100 en una
    búsqueda del oro, aunque solo usa los del mercado. No corre a la vez que una búsqueda.

    Las finalistas van por grupo y ventana (`_finalist_group`), en `processes` procesos, como en
    `run_search`: cada grupo se arma una vez, y una sola pasada por sus eventos da el lugar y el
    perfil de las decisiones de todas sus finalistas. Con uno o con varios procesos, las decisiones
    salen iguales. `work_dir` es el de `run_search`, y se vacía entero al empezar (`_fresh_dir`); la
    carpeta de los grupos se borra al terminar, y cada grupo se borra cuando terminan sus
    finalistas, así que guarda como mucho uno por proceso. `work_bytes` se comprueba como en
    `run_search`, y no hace falta."""
    _check_spec(spec, data)
    if _STATE.context is not None:
        raise RuntimeError("Hay una búsqueda en curso.")
    if not isinstance(processes, int) or isinstance(processes, bool) or processes < 1:
        raise ValueError("processes es un entero positivo.")
    if not isinstance(work_bytes, int) or work_bytes < 0:
        raise ValueError("work_bytes es un entero no negativo.")
    grammar = gr.Grammar(spec)
    digest = hashlib.sha256(canonical_json(spec)).hexdigest()
    if result.search_id != "sha256:" + digest:
        raise ValueError("El resultado no es de esta búsqueda.")
    if not result.series or result.series[0].role != "market":
        raise ValueError("El resultado no tiene la serie del mercado.")
    if result.finalists != _finalist_versions(spec, grammar, result.series[0], responsible):
        raise ValueError("Las finalistas del resultado no son las de su serie del mercado.")
    market = data["market"]
    series = {
        "market": _Series(
            role=_market_role(spec, grammar),
            history_profile=market.history_profile,
            source=market.items
            if not isinstance(market.items, tuple)
            else ItemsSource(market.items),
        )
    }
    groups_dir = None
    if work_dir is not None:
        groups_dir = _fresh_dir(work_dir, digest)
    context = _new_context(
        spec,
        grammar,
        responsible=responsible,
        series=series,
        groups_dir=groups_dir,
        work_bytes=work_bytes,
    )
    _STATE.context = context
    _GROUPS.clear()
    _RECENT.clear()
    # Una tarea por grupo y ventana, en el orden en que aparecen.
    tasks: dict[tuple[WindowName, str], list[tuple[int, int, tuple[int, ...]]]] = {}
    for index, (number, _version) in enumerate(result.finalists):
        genome = result.series[0].rows[number].genome
        definition = grammar.definition(
            gr.from_genome(genome),
            series["market"].role,
            search_id=result.search_id,
            candidate_number=number,
            responsible=responsible,
        )
        for window in _FINALIST_WINDOWS:
            tasks.setdefault((window, _group_key(definition)), []).append((index, number, genome))
    work = [_FinalistTask(window, tuple(items)) for (window, _key), items in tasks.items()]
    answers: dict[tuple[int, WindowName], tuple[tuple[dec.DecisionPart, ...] | None, bool]] = {}
    pool: Any = None
    try:
        if work:
            # La primera tarea, aquí, para que los procesos hereden el bucle ya compilado.
            found: Iterable[list[_FinalistAnswer]] = [_finalist_group(work[0])]
            rest = work[1:]
            if rest and processes > 1:
                pool = _fork_pool(min(processes, len(rest)))
                found = itertools.chain(found, pool.imap_unordered(_finalist_group, rest))
            else:
                found = itertools.chain(found, map(_finalist_group, rest))
            for answers_of_task in found:
                for index, window, parts, compiled in answers_of_task:
                    answers[index, window] = (parts, compiled)
    finally:
        if pool is not None:
            pool.terminate()
            pool.join()
        _STATE.context = None
        _GROUPS.clear()
        _RECENT.clear()
        if groups_dir is not None:
            shutil.rmtree(groups_dir, ignore_errors=True)
    return tuple(
        FinalistDecisions(number, version, window, *answers[index, window])
        for index, (number, version) in enumerate(result.finalists)
        for window in _FINALIST_WINDOWS
    )


def finalist_definitions(
    spec: Mapping[str, Any], result: SearchResult, *, responsible: str
) -> tuple[Mapping[str, Any], ...]:
    """La `StrategyDefinition` de cada finalista del mercado de `result`, en su orden: la que
    repite `apps/backtest` (PR 5d de ADR-0024 §12)."""
    grammar = gr.Grammar(spec)
    if result.search_id != "sha256:" + hashlib.sha256(canonical_json(spec)).hexdigest():
        raise ValueError("El resultado no es de esta búsqueda.")
    if not result.series or result.series[0].role != "market":
        raise ValueError("El resultado no tiene la serie del mercado.")
    market = result.series[0]
    role = _market_role(spec, grammar)
    definitions = []
    for number, version in result.finalists:
        definition = grammar.definition(
            gr.from_genome(market.rows[number].genome),
            role,
            search_id=result.search_id,
            candidate_number=number,
            responsible=responsible,
        )
        if strategy_version_id(definition) != version:
            raise ValueError("Las finalistas del resultado no son las de su serie del mercado.")
        definitions.append(definition)
    return tuple(definitions)


def finalist_definition(
    spec: Mapping[str, Any], candidate_number: int, genome: Sequence[int], *, responsible: str
) -> dict[str, Any]:
    """La `StrategyDefinition` de la candidata `candidate_number` de la serie del mercado de la
    búsqueda `spec`, con su genoma, como la arma la búsqueda: la de una fila de su lista, con la que
    la confirmación en ticks vuelve a armar las finalistas de una búsqueda ya resumida (ADR-0033 §1;
    PR 4a de su §9)."""
    grammar = gr.Grammar(spec)
    return dict(
        grammar.definition(
            gr.from_genome(tuple(genome)),
            _market_role(spec, grammar),
            search_id="sha256:" + hashlib.sha256(canonical_json(spec)).hexdigest(),
            candidate_number=candidate_number,
            responsible=responsible,
        )
    )


# ---------------------------------------------------------------------------------------------
# Las entradas en entrenamiento, para la medición de ADR-0033 §7 (PR 1b de su §9)


@dataclass(frozen=True, slots=True)
class TrainTrades:
    """Lo que decide una definición en la ventana de entrenamiento: el instante de cada `entrar`
    y el instante y el resultado de cada posición liquidada, en orden, y si lo dio el bucle
    compilado."""

    entries: tuple[int, ...]
    settlements: tuple[tuple[int, int], ...]
    compiled: bool


def train_trades(
    spec: Mapping[str, Any],
    data: SeriesData,
    definitions: Sequence[Mapping[str, Any]],
    *,
    work_dir: Path | None = None,
    work_bytes: int = WORK_BYTES,
) -> tuple[TrainTrades, ...]:
    """Las entradas y las liquidadas de cada definición de `definitions`, en su orden, en la
    ventana de entrenamiento de `spec`, con su período y su latencia y `cost_scale` 1, como mide la
    búsqueda (`_decided`): el bucle compilado, si cubre la definición, y si no, la referencia.
    `data` es la serie de su mercado, en velas de Deriv o en ticks, con el perfil que declaran las
    definiciones, que no tienen que salir de la gramática de `spec`: la medición de ADR-0033 §7
    mide las finalistas de una búsqueda en velas y su versión en ticks (`tick_version`).

    Solo mide el entrenamiento, sin ninguna forma de pedir la validación: la medición no mira las
    decisiones en validación hasta que se registra la confirmación (ADR-0033 §3 y §7). Las
    definiciones de un mismo grupo comparten sus arrays, que se arman una vez, en este proceso.
    `work_dir` es el de `run_search`, y se vacía entero al empezar (`_fresh_dir`); la carpeta de
    los grupos se borra al terminar. No corre a la vez que una búsqueda."""
    errors = load_validator("research-search-spec").errors(spec)
    if errors or gr.spec_rule_errors(spec):
        raise ValueError("La especificación no es válida.")
    if _STATE.context is not None:
        raise RuntimeError("Hay una búsqueda en curso.")
    if not isinstance(work_bytes, int) or work_bytes < 0:
        raise ValueError("work_bytes es un entero no negativo.")
    for definition in definitions:
        market = definition["market"]
        if (
            market["symbol"] != data.symbol
            or market["quality_profile_id"] != data.quality_profile_id
            or market["quality_profile_sha256"] != data.quality_profile_sha256
        ):
            raise ValueError("Las definiciones son del símbolo y del perfil de su serie.")
    grammar = gr.Grammar(spec)
    digest = hashlib.sha256(canonical_json(spec)).hexdigest()
    series = {
        "market": _Series(
            role=_market_role(spec, grammar),
            history_profile=data.history_profile,
            source=data.items if not isinstance(data.items, tuple) else ItemsSource(data.items),
        )
    }
    groups_dir = None if work_dir is None else _fresh_dir(work_dir, digest)
    context = _new_context(
        spec,
        grammar,
        responsible="",
        series=series,
        groups_dir=groups_dir,
        work_bytes=work_bytes,
    )
    _STATE.context = context
    _GROUPS.clear()
    _RECENT.clear()
    window: WindowName = "train"
    # Por grupo, para armar cada uno una vez; las respuestas, en el orden de `definitions`.
    order = sorted(range(len(definitions)), key=lambda index: _group_key(definitions[index]))
    found: dict[int, TrainTrades] = {}
    previous: tuple[str, str, str] | None = None
    try:
        for index in order:
            definition = definitions[index]
            _pulse()
            key = ("market", window, _group_key(definition))
            if previous is not None and key != previous:
                # Ninguna definición que falta es de ese grupo: se borra, como en
                # `_finalist_group`.
                _GROUPS.pop(previous, None)
                if groups_dir is not None:
                    shutil.rmtree(groups_dir / _store_name(previous), ignore_errors=True)
            previous = key
            group = _group("market", window, definition)
            rows = _finalist_rows(group, definition)
            if rows is not None:
                entries = rows[rows[:, loop.O_KIND] == loop.D_ENTER][:, loop.O_INSTANT]
                settled = rows[rows[:, loop.O_KIND] == loop.D_SETTLE]
                found[index] = TrainTrades(
                    entries=tuple(entries.tolist()),
                    settlements=tuple(
                        zip(
                            settled[:, loop.O_INSTANT].tolist(),
                            settled[:, loop.O_RESULT].tolist(),
                            strict=True,
                        )
                    ),
                    compiled=True,
                )
                continue
            entered: list[int] = []
            liquidated: list[tuple[int, int]] = []
            steps = ev.evaluate_stream(
                definition,
                context.execution,
                functools.partial(_group_events, "market", window, definition),
            )
            for step in steps:
                for decision in step.decisions:
                    if decision.decision == "entrar":
                        entered.append(decision.instant_ms)
                    elif decision.decision == "liquidar":
                        assert decision.result_cents is not None
                        liquidated.append((decision.instant_ms, decision.result_cents))
            found[index] = TrainTrades(tuple(entered), tuple(liquidated), compiled=False)
    finally:
        _STATE.context = None
        _GROUPS.clear()
        _RECENT.clear()
        if groups_dir is not None:
            shutil.rmtree(groups_dir, ignore_errors=True)
    return tuple(found[index] for index in range(len(definitions)))


def measure_definitions(
    spec: Mapping[str, Any],
    data: SeriesData,
    definitions: Sequence[Mapping[str, Any]],
    window: WindowName,
    *,
    work_dir: Path | None = None,
    work_bytes: int = WORK_BYTES,
    stop: Callable[[], bool] | None = None,
    on_measured: Callable[[int, Measurement], None] | None = None,
) -> tuple[Measurement | None, ...]:
    """Lo que mide cada definición de `definitions`, en su orden, en la ventana `window` de `spec`,
    como la mide la búsqueda (`_measure`): su métrica principal, sus operaciones, su caída, los
    días con horario de la ventana y, en entrenamiento, la huella de sus decisiones. Con el bucle
    compilado, si cubre la definición, y si no, la referencia, con el período, la latencia y
    `cost_scale` 1 de `spec`. Es lo que mide la confirmación en ticks de ADR-0033 §4 con la versión
    en ticks de cada finalista (`tick_version`), sobre la serie de ticks del oro: `data` es esa
    serie, con el perfil que declaran las definiciones, que no tienen que salir de la gramática de
    `spec`.

    Las definiciones de un mismo grupo comparten sus arrays, que se arman una vez, en este proceso,
    y cada grupo se borra al terminar sus definiciones, así que guarda como mucho uno. `stop`, si se
    da, se pregunta antes y después de medir cada definición: en cuanto da `True`, esa y las que
    faltan quedan en `None`, como las de una confirmación que llega a su tope. `on_measured`, si se
    da, recibe el índice y la medición de cada una en cuanto cuenta. `work_dir` es el de
    `run_search`, y se vacía entero al empezar (`_fresh_dir`); la carpeta de los grupos se borra al
    terminar. No corre a la vez que una búsqueda."""
    if window not in _FINALIST_WINDOWS:
        raise ValueError("La ventana es train o validation.")
    errors = load_validator("research-search-spec").errors(spec)
    if errors or gr.spec_rule_errors(spec):
        raise ValueError("La especificación no es válida.")
    if _STATE.context is not None:
        raise RuntimeError("Hay una búsqueda en curso.")
    if not isinstance(work_bytes, int) or work_bytes < 0:
        raise ValueError("work_bytes es un entero no negativo.")
    for definition in definitions:
        market = definition["market"]
        if (
            market["symbol"] != data.symbol
            or market["quality_profile_id"] != data.quality_profile_id
            or market["quality_profile_sha256"] != data.quality_profile_sha256
        ):
            raise ValueError("Las definiciones son del símbolo y del perfil de su serie.")
    grammar = gr.Grammar(spec)
    digest = hashlib.sha256(canonical_json(spec)).hexdigest()
    series = {
        "market": _Series(
            role=_market_role(spec, grammar),
            history_profile=data.history_profile,
            source=data.items if not isinstance(data.items, tuple) else ItemsSource(data.items),
        )
    }
    groups_dir = None if work_dir is None else _fresh_dir(work_dir, digest)
    context = _new_context(
        spec,
        grammar,
        responsible="",
        series=series,
        groups_dir=groups_dir,
        work_bytes=work_bytes,
    )
    _STATE.context = context
    _GROUPS.clear()
    _RECENT.clear()
    to_ms = context.windows[window][1]
    order = sorted(range(len(definitions)), key=lambda index: _group_key(definitions[index]))
    found: dict[int, Measurement] = {}
    previous: tuple[str, str, str] | None = None
    try:
        for index in order:
            definition = definitions[index]
            _pulse()
            if stop is not None and stop():
                break
            key = ("market", window, _group_key(definition))
            if previous is not None and key != previous:
                # Ninguna definición que falta es de ese grupo: se borra, como en `train_trades`.
                _GROUPS.pop(previous, None)
                if groups_dir is not None:
                    shutil.rmtree(groups_dir / _store_name(previous), ignore_errors=True)
            previous = key
            group = _group("market", window, definition)
            settlements, fingerprint = _decided(
                "market",
                window,
                group,
                definition,
                context.execution,
                fingerprint=window == "train",
            )
            if stop is not None and stop():
                # Terminó después del tope: no cuenta.
                break
            days = st.daily_cents(settlements, group.days, to_ms)
            found[index] = Measurement(
                metric_micros=st.micros(st.daily_sharpe(days)),
                trade_count=len(settlements),
                drawdown_cents=st.max_drawdown_cents(settlements),
                market_days=len(group.days),
                fingerprint=fingerprint,
            )
            if on_measured is not None:
                on_measured(index, found[index])
    finally:
        _STATE.context = None
        _GROUPS.clear()
        _RECENT.clear()
        if groups_dir is not None:
            shutil.rmtree(groups_dir, ignore_errors=True)
    return tuple(found.get(index) for index in range(len(definitions)))


# ---------------------------------------------------------------------------------------------
# Los filtros de los controles (ADR-0025 §4; PR 6b de su §15)


@dataclass(frozen=True, slots=True)
class ControlFilters:
    """Los filtros de ADR-0025 §4 de las finalistas de un control, en el orden de su número, con
    el evaluador de Python sobre la serie del control y la familia de su control."""

    role: str
    candidates: tuple[ef.CandidateFilters, ...]

    @property
    def approved(self) -> bool:
        """Si alguna finalista los pasa todos: el control aprueba."""
        return any(not item.failed for item in self.candidates)

    def counts(self) -> list[dict[str, Any]]:
        """Cuántas finalistas pasa cada filtro, en el orden de `RESEARCH_FILTERS`, como en el
        resumen."""
        return [
            {
                "filter": name,
                "passed": sum(1 for item in self.candidates if name not in item.failed),
            }
            for name in ef.FILTERS
        ]


def control_filters(
    spec: Mapping[str, Any],
    data: Mapping[str, SeriesData],
    result: SearchResult,
    families: Mapping[str, ef.Family],
    *,
    responsible: str,
    processes: int = 1,
    work_dir: Path | None = None,
    work_bytes: int = WORK_BYTES,
) -> tuple[ControlFilters, ...]:
    """Los filtros de las finalistas de cada control de `families`, en el orden de la
    especificación (ADR-0025 §4, «Controles negativos»): la serie barajada no es un dataset, así
    que `apps/backtest` no la recorre, y los calcula Python, con su evaluador, que da las mismas
    decisiones (ADR-0023 §3), en la ventana de validación de su serie. Cada finalista se mide con
    la ejecución de la búsqueda, con `cost_scale` 1,5 y con 2000 ms (la validación misma si la
    búsqueda ya tiene 2000 ms), y sus vecinas (`neighbors`), con la de la búsqueda. Cada ejecución
    es una pasada aparte, con sus grupos, en `processes` procesos, como en `run_search`, y
    `work_dir` se vacía al empezar cada una. `data` son los datos de `run_search`. No corre a la
    vez que una búsqueda."""
    _check_spec(spec, data)
    if _STATE.context is not None:
        raise RuntimeError("Hay una búsqueda en curso.")
    if not isinstance(processes, int) or isinstance(processes, bool) or processes < 1:
        raise ValueError("processes es un entero positivo.")
    grammar = gr.Grammar(spec)
    digest = hashlib.sha256(canonical_json(spec)).hexdigest()
    if result.search_id != "sha256:" + digest:
        raise ValueError("El resultado no es de esta búsqueda.")
    roles = [item["role"] for item in spec["series"]]
    if (
        any(role not in roles[1:] for role in families)
        or [item.role for item in result.series] != roles[: len(result.series)]
    ):
        raise ValueError("Los filtros son de los controles de la búsqueda.")
    series = _search_series(spec, data, grammar)
    latency = int(spec["execution"]["latency_ms"])
    base = ev.EvaluatorExecution(latency_ms=latency, cost_scale="1")
    passes: list[tuple[str, ev.EvaluatorExecution]] = [
        ("validation", base),
        ("cost_scale_1.5", ev.EvaluatorExecution(latency_ms=latency, cost_scale="1.5")),
    ]
    if latency != 2000:
        passes.append(("latency_2000", ev.EvaluatorExecution(latency_ms=2000, cost_scale="1")))
    # Lo que mide cada pasada: por su clave, el papel, el genoma y si da sus liquidadas.
    planned: dict[str, list[tuple[int, str, tuple[int, ...]]]] = {name: [] for name, _ in passes}
    finalists: dict[str, list[tuple[int, list[int]]]] = {}
    key = 0
    for index, role in enumerate(roles):
        if role not in families or index >= len(result.series):
            continue
        rows = result.series[index].rows
        found: list[tuple[int, list[int]]] = []
        for number in result.series[index].finalists:
            choices = gr.from_genome(rows[number].genome)
            own = key
            for name, _execution in passes:
                planned[name].append((own, role, rows[number].genome))
            key += 1
            neighbors = []
            for neighbor in nb.neighbor_choices(
                grammar, choices, series[role].role, responsible=responsible
            ):
                planned["validation"].append((key, role, gr.genome(neighbor)))
                neighbors.append(key)
                key += 1
            found.append((own, neighbors))
        finalists[role] = found
    measured: dict[str, dict[int, _Settled]] = {}
    for name, execution in passes:
        measured[name] = _settled_pass(
            spec,
            grammar,
            series,
            execution,
            planned[name],
            responsible,
            processes,
            work_dir,
            work_bytes,
            digest,
        )
    from_ms, to_ms = (
        instant_ms(spec["windows"]["validation"][edge]) for edge in ("from_utc", "to_utc")
    )

    def net(settled: _Settled) -> int:
        return sum(cents for _instant, cents in settled[0])

    out: list[ControlFilters] = []
    for role in roles:
        if role not in finalists:
            continue
        candidates = []
        for own, neighbors in finalists[role]:
            settled = measured["validation"][own]
            validation = ef.daily_results(settled[0], settled[1], from_ms, to_ms)
            latency_net = net(measured["latency_2000"][own]) if latency != 2000 else net(settled)
            candidates.append(
                ef.candidate_filters(
                    validation,
                    families[role],
                    (net(measured["cost_scale_1.5"][own]), latency_net),
                    [net(measured["validation"][item]) for item in neighbors],
                )
            )
        out.append(ControlFilters(role, tuple(candidates)))
    return tuple(out)


def _settled_pass(  # noqa: PLR0917 - una función privada de `control_filters`.
    spec: Mapping[str, Any],
    grammar: gr.Grammar,
    series: Mapping[str, _Series],
    execution: ev.EvaluatorExecution,
    planned: Sequence[tuple[int, str, tuple[int, ...]]],
    responsible: str,
    processes: int,
    work_dir: Path | None,
    work_bytes: int,
    digest: str,
) -> dict[int, _Settled]:
    """Una pasada de `control_filters` con su ejecución: las liquidadas y los días con horario
    de cada medición en la ventana de validación, por su clave."""
    if not planned:
        return {}
    groups_dir = None if work_dir is None else _fresh_dir(work_dir, digest)
    _STATE.context = _new_context(
        spec,
        grammar,
        responsible=responsible,
        series=series,
        groups_dir=groups_dir,
        work_bytes=work_bytes,
        execution=execution,
    )
    _GROUPS.clear()
    _RECENT.clear()
    runner = _Runner(processes)
    tasks = [
        _Task(role, "validation", key, genome, daily=False, settlements=True)
        for key, role, genome in planned
    ]
    try:
        runner.start(tasks[0])
        answers = runner.run(tasks)
    finally:
        runner.close()
        _STATE.context = None
        _GROUPS.clear()
        _RECENT.clear()
        if groups_dir is not None:
            shutil.rmtree(groups_dir, ignore_errors=True)
    out: dict[int, _Settled] = {}
    for key, _measurement, _daily, settled in answers.values():
        assert settled is not None
        out[key] = settled
    return out


# ---------------------------------------------------------------------------------------------
# Las listas y el resumen (ADR-0023 §6 y §7)


@dataclass(frozen=True, slots=True)
class CandidateList:
    """El manifiesto de una lista (`ResearchCandidateList`), con su SHA-256, que es su nombre, y
    sus partes en gzip, en orden."""

    manifest: Mapping[str, Any]
    manifest_sha256: str
    parts: tuple[bytes, ...]


def candidate_list(search_id: str, series: SeriesResult) -> CandidateList:
    """Las partes de NDJSON en gzip de una lista, de 50 000 filas salvo la última, cada fila en
    JCS en su línea, y su manifiesto. El gzip no lleva fecha (`mtime=0`)."""
    validator = load_validator("research-candidate-row")
    parts: list[bytes] = []
    described: list[dict[str, Any]] = []
    for index, start in enumerate(range(0, len(series.rows), PART_ROWS)):
        rows = series.rows[start : start + PART_ROWS]
        lines = []
        for row in rows:
            document = row.document()
            errors = validator.errors(document)
            if errors:
                raise ValueError("Una fila no es un ResearchCandidateRow.")
            lines.append(canonical_json(document) + b"\n")
        logical = b"".join(lines)
        data = gzip.compress(logical, compresslevel=9, mtime=0)
        parts.append(data)
        described.append(
            {
                "logical_bytes": len(logical),
                "logical_sha256": hashlib.sha256(logical).hexdigest(),
                "object_bytes": len(data),
                "object_sha256": hashlib.sha256(data).hexdigest(),
                "part_index": index,
                "row_count": len(rows),
            }
        )
    manifest = {
        "parts": described,
        "role": series.role,
        "row_count": len(series.rows),
        "schema_version": "1.0.0",
        "search_id": search_id,
        "symbol": series.symbol,
    }
    errors = load_validator("research-candidate-list").errors(manifest)
    if errors:
        raise ValueError("El manifiesto no es un ResearchCandidateList.")
    return CandidateList(
        manifest, hashlib.sha256(canonical_json(manifest)).hexdigest(), tuple(parts)
    )


def summary_document(
    result: SearchResult,
    lists: Sequence[CandidateList],
    *,
    location: Literal["permanente", "temporal"],
    started_at_utc: str,
    finished_at_utc: str,
    environment: Mapping[str, Any],
    outcome: Literal["completed", "interrupted"] = "completed",
    controls: Sequence[ControlFilters] = (),
) -> dict[str, Any]:
    """El `ResearchSearchSummary` de una búsqueda terminada, con sus listas ya escritas en
    `location`: `completed` si recorrió todas sus series, e `interrupted` si llegó a su tope de 48
    horas. Las horas van en orden y a 48 horas como mucho, como comprueba el contrato. Cada control
    de `controls` lleva cuántas de sus finalistas pasan cada filtro y si aprobó alguna (ADR-0025
    §4); los demás, `filters` vacía y `not_computed`. La serie del mercado lleva `filters` vacía:
    sus filtros salen de la repetición en `apps/backtest`, después del resumen (ADR-0025 §1)."""
    if len(lists) != len(result.series):
        raise ValueError("Hay una lista por serie.")
    if outcome not in {"completed", "interrupted"}:
        raise ValueError("El resultado de una búsqueda es completed o interrupted.")
    elapsed = instant_ms(finished_at_utc) - instant_ms(started_at_utc)
    if elapsed < 0 or elapsed > MAX_SEARCH_MS:
        raise ValueError("Una búsqueda termina después de empezar y dura 48 horas como mucho.")
    computed = {item.role: item for item in controls}
    if "market" in computed or len(computed) != len(controls):
        raise ValueError("Los filtros son de los controles, uno por control.")
    series: list[dict[str, Any]] = []
    for item, listed in zip(result.series, lists, strict=True):
        if listed.manifest["role"] != item.role or listed.manifest["row_count"] != len(item.rows):
            raise ValueError("La lista no es la de su serie.")
        control = computed.get(item.role)
        if control is not None and len(control.candidates) != len(item.finalists):
            raise ValueError("Los filtros de un control son los de sus finalistas.")
        series.append(
            {
                "control": None
                if item.role == "market"
                else "not_computed"
                if control is None
                else "approved"
                if control.approved
                else "not_approved",
                "duplicates": item.duplicates(),
                "evaluated": item.evaluated(),
                "filters": [] if control is None else control.counts(),
                "list": {
                    "location": location,
                    "manifest_sha256": listed.manifest_sha256,
                    "row_count": len(item.rows),
                },
                "role": item.role,
                "statistics": {
                    "train": item.statistics("train").document(),
                    "validation": item.statistics("validation").document(),
                },
                "symbol": item.symbol,
                "validation_measurements": len(item.finalists),
            }
        )
    document = {
        "environment": dict(environment),
        "finalists": [
            {"candidate_number": number, "strategy_version_id": version}
            for number, version in result.finalists
        ],
        "finished_at_utc": finished_at_utc,
        "outcome": outcome,
        "pbo": None if result.pbo_micros is None else st.fixed6(result.pbo_micros),
        "schema_version": "1.0.0",
        "search_id": result.search_id,
        "series": series,
        "started_at_utc": started_at_utc,
    }
    errors = load_validator("research-search-summary").errors(document)
    if errors:
        raise ValueError(
            "El resumen no es un ResearchSearchSummary: "
            + ", ".join("/".join(str(part) for part in error.path) for error in errors)
            + "."
        )
    return document
