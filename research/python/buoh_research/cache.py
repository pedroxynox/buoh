"""La caché de las series del motor en el disco del VPS (ADR-0023 §3 y §4; PR 4d1 de ADR-0023
§14).

Cada parte de la vista de un dataset (`buoh_research.view`) se comprueba entera una sola vez, al
entrar en la caché, y queda en arrays de NumPy por el SHA-256 de su gzip: comprobar cada línea
con su JSON Schema cuesta unos 128 µs, unos 5,5 s por día de R_100, más que el anfitrión, y cada
grupo de la búsqueda recorre la serie. Después, la serie se lee de parte en parte, sin tenerla
entera en memoria: una parte son como mucho 50 000 eventos.

La caché se puede borrar cuando sea: se vuelve a armar desde las partes. La escribe solo el
motor, con su usuario; `buoh-backtest` solo la lee, con el grupo que comparten las dos unidades
(ADR-0023 §8; ADR-0024 §9). Por eso las partes no se vuelven a comprobar al leerlas.
Las partes de la vista las pide el encargo de la vista (`buoh_research.view_jobs`, PR 5a de
ADR-0023 §14), que las guarda aquí con sus bytes y su referencia.

Desde el PR 5b, guarda también, en `lotes-1/`, las partes de los datasets de los lotes que son
muchas filas (los ticks de la historia, las velas y las cotizaciones), por el SHA-256 de su objeto,
después de comprobarlas enteras (`buoh_research.batch`). Una serie (`CachedSeries`) une la
historia, la vista y las velas, los horarios y los contratos, que son pocos y van en memoria, y las
cotizaciones, como las tres fuentes de `apps/backtest`.
"""

import itertools
import json
import os
import re
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Final

import numpy as np

from buoh_research import evaluator as ev
from buoh_research import host as hs
from buoh_research.view import read_view_part, view_inputs

# La versión del formato de los arrays de una parte: otra versión es otra carpeta.
VIEW_FORMAT: Final = "vista-1"
# La de las partes de los lotes.
BATCH_FORMAT: Final = "lotes-1"

_SHA256: Final = re.compile(r"[0-9a-f]{64}", re.ASCII)
_KIND_TICK: Final = 0
_KIND_HEALTH: Final = 1
# El perfil con que se convierte una parte: cada dataset pone el suyo al leerla.
_ANY_PROFILE: Final = ev.EvaluatorProfile(id="caché", sha256="0" * 64)


@dataclass(frozen=True, slots=True)
class ViewPartRef:
    """Una parte de la vista, por los SHA-256 de su gzip y de su NDJSON y sus filas."""

    object_sha256: str
    logical_sha256: str
    row_count: int


@dataclass(frozen=True, slots=True)
class DatasetView:
    """La vista de un dataset: su lugar (la secuencia y el log) y el perfil de su manifiesto, con
    sus partes en orden. Los del final de un log van con los del último dataset del log."""

    sequence: str
    log_number: int
    profile: ev.EvaluatorProfile
    parts: tuple[ViewPartRef, ...]


@dataclass(frozen=True, slots=True)
class BatchDataset:
    """Un dataset de los lotes de la serie: su lugar, el perfil de su manifiesto y sus partes en la
    caché, por el SHA-256 de su objeto, con lo que va entre sus registros: los tramos sin ticks de
    la historia o los rechazos de las cotizaciones, por su instante."""

    sequence: str
    log_number: int
    profile: ev.EvaluatorProfile
    parts: tuple[str, ...]
    between: tuple[hs.UnrecordedInput | hs.RejectionInput, ...] = ()
    # Las velas de `lotes_historia_velas`.
    history: bool = False


type BatchInput = hs.HistoryTickInput | hs.DerivCandleInput | hs.QuoteInput

_BATCH_TICK: Final = 0
_BATCH_CANDLE: Final = 1
_BATCH_QUOTE: Final = 2


class SeriesCache:
    """Las partes de la vista ya comprobadas, en `root`."""

    def __init__(self, root: Path) -> None:
        self.root = root

    def _path(self, ref: ViewPartRef) -> Path:
        if _SHA256.fullmatch(ref.object_sha256) is None:
            raise ValueError("El SHA-256 de la parte son 64 cifras hexadecimales.")
        return self.root / VIEW_FORMAT / f"{ref.object_sha256}.npz"

    def has_view_part(self, ref: ViewPartRef) -> bool:
        return self._path(ref).is_file()

    def add_view_part(self, data: bytes, ref: ViewPartRef) -> None:
        """Comprueba la parte entera (`read_view_part`) y guarda sus arrays. Si no es la que dice
        su referencia, da `ViewPartError` y no guarda nada."""
        path = self._path(ref)
        events = read_view_part(
            data,
            object_sha256=ref.object_sha256,
            logical_sha256=ref.logical_sha256,
            row_count=ref.row_count,
        )
        arrays = _columns(view_inputs(events, sequence="caché", log_number=1, profile=_ANY_PROFILE))
        path.parent.mkdir(parents=True, exist_ok=True)
        partial = path.with_name(f"{path.name}.{os.getpid()}.parcial")
        with partial.open("wb") as file:
            np.savez(file, allow_pickle=False, **arrays)
        partial.replace(path)

    def view_inputs(self, view: DatasetView) -> Iterator[hs.HostInput]:
        """Los eventos de la vista de un dataset, como `view_inputs` con sus partes, de parte en
        parte. Una parte que falta en la caché da `FileNotFoundError`."""
        for ref in view.parts:
            with np.load(self._path(ref), allow_pickle=False) as stored:
                arrays = {name: stored[name] for name in stored.files}
            yield from _inputs(arrays, view)

    def view_columns(self, view: DatasetView) -> Iterator[hs.HostInput | hs.TickColumns]:
        """Los de `view_inputs`, con los ticks seguidos de cada parte en columnas
        (`hs.TickColumns`), sin un objeto por tick."""
        for ref in view.parts:
            with np.load(self._path(ref), allow_pickle=False) as stored:
                arrays = {name: stored[name] for name in stored.files}
            yield from _view_columns(arrays, view)

    # -- Las partes de los lotes

    def _batch_path(self, object_sha256: str) -> Path:
        if _SHA256.fullmatch(object_sha256) is None:
            raise ValueError("El SHA-256 de la parte son 64 cifras hexadecimales.")
        return self.root / BATCH_FORMAT / f"{object_sha256}.npz"

    def batch_part_meta(self, object_sha256: str) -> tuple[str, int] | None:
        """El SHA-256 del contenido lógico y el número de registros de una parte de los lotes en la
        caché, o `None` si no está."""
        try:
            with np.load(self._batch_path(object_sha256), allow_pickle=False) as stored:
                return stored["logical"].item().decode("ascii"), len(stored["symbol"])
        except OSError, KeyError, ValueError, AttributeError, UnicodeDecodeError:
            return None

    def add_batch_part(
        self, object_sha256: str, inputs: Sequence[BatchInput], *, logical_sha256: str
    ) -> None:
        """Guarda los arrays de una parte de los lotes ya comprobada, con las entradas de sus
        registros, todas de una clase: ticks de la historia, velas o cotizaciones, y el SHA-256 de
        su contenido lógico. Su lugar y su perfil los pone cada dataset al leerla."""
        if _SHA256.fullmatch(logical_sha256) is None:
            raise ValueError("El SHA-256 lógico de la parte son 64 cifras hexadecimales.")
        path = self._batch_path(object_sha256)
        arrays = _batch_columns(inputs)
        arrays["logical"] = np.array(logical_sha256.encode("ascii"), dtype=np.bytes_)
        path.parent.mkdir(parents=True, exist_ok=True)
        partial = path.with_name(f"{path.name}.{os.getpid()}.parcial")
        with partial.open("wb") as file:
            np.savez(file, allow_pickle=False, **arrays)
        partial.replace(path)

    def batch_inputs(self, dataset: BatchDataset) -> Iterator[BatchInput]:
        """Las entradas de las partes de un dataset de los lotes, de parte en parte, con su lugar
        y su perfil. Una parte que falta en la caché da `FileNotFoundError`."""
        for object_sha256 in dataset.parts:
            with np.load(self._batch_path(object_sha256), allow_pickle=False) as stored:
                arrays = {name: stored[name] for name in stored.files}
            yield from _batch_inputs(arrays, dataset)

    def batch_series(self, dataset: BatchDataset) -> Iterator[hs.HostInput]:
        """Las de `batch_inputs`, con lo que va entre ellas: un tramo sin ticks llega en su último
        segundo, antes del tick que lo sigue, y un rechazo, antes de la cotización recibida después
        que él; con la misma recepción, la cotización va antes (precisión del PR 4c de ADR-0024
        §12). Lo que queda va al final."""
        between = dataset.between
        index = 0
        for item in self.batch_inputs(dataset):
            instant = hs.host_input_instant(item)
            while index < len(between) and hs.host_input_instant(between[index]) < instant:
                yield between[index]
                index += 1
            yield item
        yield from between[index:]

    def batch_columns(self, dataset: BatchDataset) -> Iterator[hs.HostInput | hs.TickColumns]:
        """Los de `batch_series`, con los ticks de la historia de cada parte en columnas
        (`hs.TickColumns`), sin un objeto por tick: lo que va entre ellos los corta."""
        between = dataset.between
        index = 0
        for object_sha256 in dataset.parts:
            with np.load(self._batch_path(object_sha256), allow_pickle=False) as stored:
                arrays = {name: stored[name] for name in stored.files}
            if int(arrays["kind"]) != _BATCH_TICK:
                for item in _batch_inputs(arrays, dataset):
                    instant = hs.host_input_instant(item)
                    while index < len(between) and hs.host_input_instant(between[index]) < instant:
                        yield between[index]
                        index += 1
                    yield item
                continue
            sources = arrays["source"]
            table, codes = hs.price_table_of_bytes(arrays["price"])
            total = len(sources)
            start = 0
            while start < total:
                # Hasta el primer tick después del siguiente de `between`, que va antes que él.
                stop = total
                if index < len(between):
                    later = np.flatnonzero(sources[start:] > hs.host_input_instant(between[index]))
                    if later.size:
                        stop = start + int(later[0])
                yield from _tick_runs(
                    arrays,
                    range(start, stop),
                    raw=sources[start:stop],
                    codes=codes[start:stop],
                    table=table,
                    history=True,
                    sequence=dataset.sequence,
                    log_number=dataset.log_number,
                    profile=dataset.profile,
                )
                if stop < total:
                    yield between[index]
                    index += 1
                start = stop
        yield from between[index:]


def _columns(inputs: Iterable[hs.HostInput]) -> dict[str, np.ndarray]:
    kinds: list[int] = []
    instants: list[int] = []
    symbols: list[str] = []
    prices: list[str] = []
    sources: list[int] = []
    origins: list[int] = []
    observations: list[str] = []
    after: list[bool] = []
    health: list[str] = []
    for item in inputs:
        if isinstance(item, hs.HealthInput):
            instants.append(item.instant_ms)
            kinds.append(_KIND_HEALTH)
            report = item.health
            health.append(
                json.dumps(
                    [
                        report.service_health,
                        list(report.open_condition_types),
                        report.pending_continuity,
                    ],
                    ensure_ascii=False,
                )
            )
            continue
        assert isinstance(item, hs.ViewTickInput)
        instants.append(item.instant_ms)
        kinds.append(_KIND_TICK)
        symbols.append(item.symbol)
        prices.append(item.price)
        sources.append(item.source_time_ms)
        origins.append(1 if item.origin == "history_recovery" else 0)
        observations.append(item.place.observation_id)
        after.append(item.after_unrecorded)
    return {
        "kind": np.array(kinds, dtype=np.uint8),
        "instant": np.array(instants, dtype=np.int64),
        "symbol": _text(symbols),
        "price": _text(prices),
        "source": np.array(sources, dtype=np.int64),
        "origin": np.array(origins, dtype=np.uint8),
        "observation": _text(observations),
        "after": np.array(after, dtype=np.bool_),
        "health": _text(health),
    }


def _text(values: Sequence[str]) -> np.ndarray:
    """Textos en UTF-8, de ancho fijo, sin `pickle`."""
    return np.array([value.encode("utf-8") for value in values], dtype=np.bytes_)


def _inputs(arrays: dict[str, np.ndarray], view: DatasetView) -> Iterator[hs.HostInput]:
    ticks = zip(
        arrays["symbol"].tolist(),
        arrays["price"].tolist(),
        arrays["source"].tolist(),
        arrays["origin"].tolist(),
        arrays["observation"].tolist(),
        arrays["after"].tolist(),
        strict=True,
    )
    health = iter(arrays["health"].tolist())
    for kind, instant in zip(arrays["kind"].tolist(), arrays["instant"].tolist(), strict=True):
        if kind == _KIND_HEALTH:
            service, types, pending = json.loads(next(health).decode("utf-8"))
            yield hs.HealthInput(
                instant_ms=instant,
                health=ev.EvaluatorHealth(
                    service_health=service,
                    open_condition_types=tuple(types),
                    pending_continuity=pending,
                    failure=None,
                ),
            )
            continue
        symbol, price, source, origin, observation, after = next(ticks)
        yield hs.ViewTickInput(
            instant_ms=instant,
            symbol=symbol.decode("utf-8"),
            price=price.decode("utf-8"),
            source_time_ms=source,
            origin="history_recovery" if origin == 1 else "stream",
            place=ev.ObservationRef(
                sequence=view.sequence,
                log_number=view.log_number,
                observation_id=observation.decode("utf-8"),
            ),
            after_unrecorded=after,
            profile=view.profile,
        )


def _tick_runs(
    arrays: dict[str, np.ndarray],
    ticks: range,
    *,
    raw: np.ndarray,
    codes: np.ndarray,
    table: hs.PriceTable,
    history: bool,
    sequence: str,
    log_number: int,
    profile: ev.EvaluatorProfile,
) -> Iterator[hs.TickColumns]:
    """Los ticks `ticks` de una parte, en columnas, en tramos de un mismo símbolo; `raw` y `codes`
    son sus instantes y los lugares de sus precios en `table`."""
    start, stop = ticks.start, ticks.stop
    if stop <= start:
        return
    symbols = arrays["symbol"][start:stop]
    edges = [0, *(np.flatnonzero(symbols[1:] != symbols[:-1]) + 1).tolist(), stop - start]
    for first, last in itertools.pairwise(edges):
        rows = slice(start + first, start + last)
        yield hs.TickColumns(
            history=history,
            symbol=symbols[first].decode("utf-8"),
            raw=raw[first:last],
            sources=arrays["source"][rows],
            codes=codes[first:last],
            table=table,
            observations=arrays["observation"][rows],
            sequence=sequence,
            log_number=log_number,
            profile=profile,
            origins=None if history else arrays["origin"][rows],
            after=None if history else arrays["after"][rows],
        )


def _view_columns(
    arrays: dict[str, np.ndarray], view: DatasetView
) -> Iterator[hs.HostInput | hs.TickColumns]:
    """Lo de `_inputs`, con los ticks seguidos en columnas."""
    kinds, instants = arrays["kind"], arrays["instant"]
    health = iter(arrays["health"].tolist())
    table, codes = hs.price_table_of_bytes(arrays["price"])
    rows = len(kinds)
    row = 0
    tick = 0
    for at in [*np.flatnonzero(kinds == _KIND_HEALTH).tolist(), rows]:
        count = at - row
        yield from _tick_runs(
            arrays,
            range(tick, tick + count),
            raw=instants[row:at],
            codes=codes[tick : tick + count],
            table=table,
            history=False,
            sequence=view.sequence,
            log_number=view.log_number,
            profile=view.profile,
        )
        tick += count
        if at < rows:
            service, types, pending = json.loads(next(health).decode("utf-8"))
            yield hs.HealthInput(
                instant_ms=int(instants[at]),
                health=ev.EvaluatorHealth(
                    service_health=service,
                    open_condition_types=tuple(types),
                    pending_continuity=pending,
                    failure=None,
                ),
            )
        row = at + 1


def _batch_columns(inputs: Sequence[BatchInput]) -> dict[str, np.ndarray]:
    kinds = {type(item) for item in inputs}
    if len(kinds) > 1:
        raise ValueError("Las entradas de una parte son de una clase.")
    symbols = _text([item.symbol for item in inputs])
    observations = _text([item.place.observation_id for item in inputs])
    if not inputs or isinstance(inputs[0], hs.HistoryTickInput):
        ticks = [item for item in inputs if isinstance(item, hs.HistoryTickInput)]
        return {
            "kind": np.array(_BATCH_TICK, dtype=np.uint8),
            "symbol": symbols,
            "observation": observations,
            "price": _text([item.price for item in ticks]),
            "source": np.array([item.source_time_ms for item in ticks], dtype=np.int64),
        }
    if isinstance(inputs[0], hs.DerivCandleInput):
        candles = [item for item in inputs if isinstance(item, hs.DerivCandleInput)]
        return {
            "kind": np.array(_BATCH_CANDLE, dtype=np.uint8),
            "symbol": symbols,
            "observation": observations,
            "start": np.array([item.start_ms for item in candles], dtype=np.int64),
            "open": _text([item.open for item in candles]),
            "high": _text([item.high for item in candles]),
            "low": _text([item.low for item in candles]),
            "close": _text([item.close for item in candles]),
        }
    quotes = [item for item in inputs if isinstance(item, hs.QuoteInput)]
    contracts = [item.contract for item in quotes]
    return {
        "kind": np.array(_BATCH_QUOTE, dtype=np.uint8),
        "symbol": symbols,
        "observation": observations,
        "received": np.array([item.received_at_ms for item in quotes], dtype=np.int64),
        "stake": _text([item.stake for item in quotes]),
        "amount": _text([item.amount for item in quotes]),
        "contract_type": _text([item.contract_type for item in contracts]),
        "multiplier": _text(
            [item.multiplier if isinstance(item, hs.MultiplierQuoted) else "" for item in contracts]
        ),
        "duration": np.array(
            [item.duration if isinstance(item, hs.CallPutQuoted) else 0 for item in contracts],
            dtype=np.int64,
        ),
        "unit": _text(
            [item.duration_unit if isinstance(item, hs.CallPutQuoted) else "" for item in contracts]
        ),
    }


def _batch_inputs(arrays: dict[str, np.ndarray], dataset: BatchDataset) -> Iterator[BatchInput]:
    kind = int(arrays["kind"])

    def text(name: str) -> list[str]:
        return [value.decode("utf-8") for value in arrays[name].tolist()]

    symbols, observations = text("symbol"), text("observation")
    places = (
        ev.ObservationRef(
            sequence=dataset.sequence, log_number=dataset.log_number, observation_id=observation
        )
        for observation in observations
    )
    profile = dataset.profile
    if kind == _BATCH_TICK:
        for symbol, place, price, source in zip(
            symbols, places, text("price"), arrays["source"].tolist(), strict=True
        ):
            yield hs.HistoryTickInput(
                symbol=symbol, price=price, source_time_ms=source, place=place, profile=profile
            )
        return
    if kind == _BATCH_CANDLE:
        for symbol, place, start, opening, high, low, close in zip(
            symbols,
            places,
            arrays["start"].tolist(),
            text("open"),
            text("high"),
            text("low"),
            text("close"),
            strict=True,
        ):
            yield hs.DerivCandleInput(
                symbol=symbol,
                history=dataset.history,
                start_ms=start,
                open=opening,
                high=high,
                low=low,
                close=close,
                place=place,
                profile=profile,
            )
        return
    for symbol, place, received, stake, amount, contract_type, multiplier, duration, unit in zip(
        symbols,
        places,
        arrays["received"].tolist(),
        text("stake"),
        text("amount"),
        text("contract_type"),
        text("multiplier"),
        arrays["duration"].tolist(),
        text("unit"),
        strict=True,
    ):
        contract: hs.MultiplierQuoted | hs.CallPutQuoted = (
            hs.MultiplierQuoted(contract_type, multiplier)
            if multiplier
            else hs.CallPutQuoted(contract_type, duration, unit)
        )
        yield hs.QuoteInput(
            symbol=symbol,
            received_at_ms=received,
            place=place,
            contract=contract,
            stake=stake,
            amount=amount,
        )


class CachedSeries:
    """Una serie para la búsqueda desde la caché (`buoh_research.search.SeriesSource`), con las
    tres fuentes de `apps/backtest` (ADR-0024 §4), unidas por su instante (`merge_host_inputs`):

    - los datos: la historia de ticks (`history`), con sus tramos sin datos, y después la vista de
      cada dataset de la captura (`views`), en orden; o las velas (`candles`), las de la historia y
      después las de `lotes_velas`;
    - los registros de los lotes que son pocos y van en memoria (`records`): los horarios y los
      contratos;
    - las cotizaciones de `lotes_cotizaciones` (`quotes`), con sus rechazos.

    Cada recorrido vuelve a leer las partes, de una en una."""

    def __init__(
        self,
        cache: SeriesCache,
        views: Sequence[DatasetView],
        records: Sequence[Sequence[hs.HostInput]],
        *,
        history: Sequence[BatchDataset] = (),
        candles: Sequence[BatchDataset] = (),
        quotes: Sequence[BatchDataset] = (),
    ) -> None:
        self.cache = cache
        self.views = tuple(views)
        self.sources = tuple(tuple(source) for source in records)
        self.history = tuple(history)
        self.candles = tuple(candles)
        self.quotes = tuple(quotes)

    def _data(self) -> Iterator[hs.HostInput]:
        return itertools.chain(
            itertools.chain.from_iterable(self.cache.batch_series(item) for item in self.history),
            itertools.chain.from_iterable(self.cache.view_inputs(view) for view in self.views),
            itertools.chain.from_iterable(self.cache.batch_series(item) for item in self.candles),
        )

    def _quotes(self) -> list[Iterable[hs.HostInput]]:
        if not self.quotes:
            return []
        return [
            itertools.chain.from_iterable(self.cache.batch_series(item) for item in self.quotes)
        ]

    def __iter__(self) -> Iterator[hs.HostItem]:
        return hs.merge_host_inputs([self._data(), *self.sources, *self._quotes()])

    def _data_columns(self) -> Iterator[hs.HostInput | hs.TickColumns]:
        return itertools.chain(
            itertools.chain.from_iterable(self.cache.batch_columns(item) for item in self.history),
            itertools.chain.from_iterable(self.cache.view_columns(view) for view in self.views),
            itertools.chain.from_iterable(self.cache.batch_series(item) for item in self.candles),
        )

    def blocks(self) -> Iterator[hs.HostItem | hs.TickBlock]:
        """Los de `__iter__`, con los ticks seguidos en tramos (`hs.merge_host_blocks`), sin un
        objeto por tick: de cada parte, sus columnas."""
        return hs.merge_host_blocks(self._data_columns(), [*self.sources, *self._quotes()])

    def records(self) -> Iterator[hs.HostInput]:
        """Los registros de los lotes, en el orden en que los une `__iter__`, para `prepare_host`,
        sin leer los datos."""
        return (item.input for item in hs.merge_host_inputs([*self.sources, *self._quotes()]))
