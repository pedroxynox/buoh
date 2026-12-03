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


class CachedSeries:
    """Una serie para la búsqueda desde la caché (`buoh_research.search.SeriesSource`): la vista
    de sus datasets, en orden, unida por su instante con los registros de los lotes
    (`merge_host_inputs`), que son pocos y van en memoria. Cada recorrido vuelve a leer las partes,
    de una en una."""

    def __init__(
        self,
        cache: SeriesCache,
        views: Sequence[DatasetView],
        records: Sequence[Sequence[hs.HostInput]],
    ) -> None:
        self.cache = cache
        self.views = tuple(views)
        self.sources = tuple(tuple(source) for source in records)

    def _data(self) -> Iterator[hs.HostInput]:
        return itertools.chain.from_iterable(self.cache.view_inputs(view) for view in self.views)

    def __iter__(self) -> Iterator[hs.HostItem]:
        return hs.merge_host_inputs([self._data(), *self.sources])

    def records(self) -> Iterator[hs.HostInput]:
        """Los registros de los lotes, en el orden en que los une `__iter__`, para `prepare_host`,
        sin leer la vista."""
        return (item.input for item in hs.merge_host_inputs(self.sources))
