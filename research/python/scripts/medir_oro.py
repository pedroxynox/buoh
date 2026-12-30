"""Mide en local una búsqueda del oro en ticks de la agenda, a escala (PROJECT_STATUS.md, paso 7,
«Las búsquedas del motor, antes que los PR 7 y 8 de ADR-0026»; la descripción del PR #296, «El
estudio»).

La búsqueda es la de una entrada de la agenda, con su gramática, sus series, sus finalistas y la
semilla con la que corre en producción, con menos días y menos candidatas. Las series son
sintéticas, como las de producción: el oro, con un tick cada 900 ms con el mercado abierto (unos
4000 por hora) y su horario (de lunes a jueves, de 00:00 a 21:00 y de 22:00 a 24:00; los viernes,
hasta las 20:55; cerrado el fin de semana), y R_100, su control, con un tick cada 2 segundos todo
el día. Como en producción, la serie empieza con la historia descargada (`lotes_historia_*`) y
sigue con la captura en vivo, desde el mismo punto de su periodo que en producción, y llega desde
la caché del motor, con los grupos en archivos (`work_dir`).

El tope de `work_dir` va a la escala de los eventos de un grupo: el de producción (`WORK_BYTES`)
por los eventos de un grupo de entrenamiento en local y entre los de producción, con los ticks por
día de calendario de `PRODUCTION_TICKS_PER_DAY` y los días de arranque y de entrenamiento de la
entrada. Así caben los mismos grupos que en producción.

Las fases las mide con las envolturas de `scripts.medir_tiempos`, que no cambian nada de la
búsqueda; además cuenta los grupos que se arman, lo que ocupa cada uno en el disco (los bloques
del sistema de archivos, que no cuentan los huecos de un archivo) y lo más que llegan a ocupar en
`work_dir`, y la memoria anónima de la búsqueda, como `scripts.medir_busqueda`. Con `--solo-mercado`
para al empezar la serie barajada: mide la serie del mercado, con sus tres etapas, su validación y
su PBO.

Desde `research/python`, con la carpeta temporal (`TMPDIR`) en un disco con espacio:
`uv run --no-sync python -m scripts.medir_oro <entrada> [opciones]`; `--help` las da.
"""

import argparse
import contextlib
import hashlib
import itertools
import json
import os
import sys
import tempfile
import time
from collections.abc import Iterator, Mapping, Sequence
from pathlib import Path
from typing import Any, Final

import numpy as np

from buoh_research import agenda as ag
from buoh_research import evaluator as ev
from buoh_research import grammar as gr
from buoh_research import host as hs
from buoh_research import search as se
from buoh_research.cache import BatchDataset, CachedSeries, DatasetView, SeriesCache
from buoh_research.search import SeriesData
from buoh_research.view import instant_ms
from scripts import datos_sinteticos as ds
from scripts import medir_busqueda as mb
from scripts import medir_tiempos as mt

RESPONSIBLE: Final = "01934f3a-7b2c-7d4e-8f60-0a1b2c3d4e5f"
GOLD: Final = "frxXAUUSD"
HOUR: Final = ds.HOUR
MINUTE: Final = 60_000
#: Las horas de mercado de cada día de la semana (0, el lunes), en ms desde las 00:00 UTC: las del
#: oro, como `MARKET_HOURS` de la agenda sin festivos ni cierres tempranos, y las de R_100.
HOURS: Final[Mapping[str, Mapping[int, tuple[tuple[int, int], ...]]]] = {
    GOLD: {
        **{day: ((0, 21 * HOUR), (22 * HOUR, 24 * HOUR)) for day in range(4)},
        4: ((0, 20 * HOUR + 55 * MINUTE),),
        5: (),
        6: (),
    },
    "R_100": {day: ((0, 24 * HOUR),) for day in range(7)},
}
#: Cada cuánto llega un tick con el mercado abierto.
STEP_MS: Final = {GOLD: 900, "R_100": 2000}
#: Cuánto se mueve cada tick como mucho, en centavos, y el precio del principio.
NOISE: Final = {GOLD: 20, "R_100": ds.R100_NOISE}
START_PRICE: Final = {GOLD: 400_000, "R_100": 1_000_000}
#: Los ticks de producción por día de calendario (ADR-0023 §14, precisión de la búsqueda del oro).
PRODUCTION_TICKS_PER_DAY: Final = {GOLD: 56_500, "R_100": 43_200}
#: La parte del periodo de las búsquedas del oro en ticks que cubre la historia descargada: del
#: 2026-06-24 a su final, el 2026-11-25 hacia las 05:10 UTC, unos 154 de sus 187 días.
HISTORY_DAYS_OF: Final = (154, 187)
#: Las filas de cada parte de la historia y de la vista, como las de `apps/backtest`.
PART_ROWS: Final = 50_000
HISTORY_PROFILE_SHA: Final = "fedcba9876543210" * 4
HISTORY_SEQUENCE: Final = {GOLD: "lotes_historia_frxxauusd", "R_100": "lotes_historia_r_100"}


def _profile(symbol: str) -> ev.EvaluatorProfile:
    return ev.EvaluatorProfile(id=f"sintetico-{symbol.lower()}", sha256=ds.PROFILE_SHA)


def _history_profile(symbol: str) -> ev.EvaluatorProfile:
    return ev.EvaluatorProfile(
        id=f"sintetico-historia-{symbol.lower()}", sha256=HISTORY_PROFILE_SHA
    )


def market_ticks(symbol: str, days: int) -> int:
    """Los ticks de `days` días desde `ds.START`, el lunes 2026-01-05."""
    step = STEP_MS[symbol]
    total = 0
    for day in range(days):
        for start, end in HOURS[symbol][day % 7]:
            total += -(-(end - start) // step)
    return total


def _instants(symbol: str, days: range) -> Iterator[int]:
    step = STEP_MS[symbol]
    for day in days:
        base = ds.START + day * ds.DAY
        for start, end in HOURS[symbol][day % 7]:
            yield from range(base + start, base + end, step)


def _prices(symbol: str, seed: int) -> Iterator[str]:
    """Un paseo al azar con su semilla, de bloque en bloque."""
    rng = np.random.default_rng(seed)
    price = START_PRICE[symbol]
    noise = NOISE[symbol]
    while True:
        for move in rng.integers(-noise, noise + 1, size=65_536).tolist():
            price = max(1000, price + move)
            whole, fraction = divmod(price, 100)
            yield f"{whole}.{fraction:02d}".rstrip("0").rstrip(".")


def _records(symbol: str, days: int) -> list[hs.HostInput]:
    """Los registros de los lotes de cada día: su horario, su oferta y las cotizaciones de cada
    multiplicador y cada duración del mercado (`grammar.MARKETS`)."""
    known = gr.MARKETS[symbol]
    offers: tuple[dict[str, Any], ...] = (
        {"contract_category": "multiplier", "contract_type": "MULTUP"},
        {"contract_category": "multiplier", "contract_type": "MULTDOWN"},
        *(
            {
                "contract_category": "callput",
                "contract_type": kind,
                "min_contract_duration": low,
                "max_contract_duration": high,
            }
            for kind in ("CALL", "PUT")
            for low, high in (
                ({"duration": 1, "duration_unit": "t"}, {"duration": 10, "duration_unit": "t"}),
                ({"duration": 15, "duration_unit": "s"}, {"duration": 1, "duration_unit": "d"}),
            )
        ),
    )
    quotes = itertools.count(ds.QUOTES_FROM)
    records: list[hs.HostInput] = []
    for day in range(days):
        start = ds.START + day * ds.DAY
        date = ev._date_of(start // ds.DAY)
        intervals = tuple((start + low, start + high) for low, high in HOURS[symbol][day % 7])
        records.append(hs.SessionInput(symbol, start, date, intervals))
        records.append(hs.OfferInput(symbol, start, offers))
        for kind in ("MULTUP", "MULTDOWN"):
            for multiplier in known.multipliers:
                records.append(
                    hs.QuoteInput(
                        symbol=symbol,
                        received_at_ms=start,
                        place=ev.ObservationRef(
                            "lotes_cotizaciones", 1, ds.observation(next(quotes))
                        ),
                        contract=hs.MultiplierQuoted(kind, str(multiplier)),
                        stake="10",
                        amount="0.36",
                    )
                )
        for kind in ("CALL", "PUT"):
            for count, unit in known.durations:
                records.append(
                    hs.QuoteInput(
                        symbol=symbol,
                        received_at_ms=start,
                        place=ev.ObservationRef(
                            "lotes_cotizaciones", 1, ds.observation(next(quotes))
                        ),
                        contract=hs.CallPutQuoted(kind, count, unit),  # type: ignore[arg-type]
                        stake="10",
                        amount="19.5",
                    )
                )
    return records


def _digest(*parts: object) -> str:
    return hashlib.sha256(json.dumps(parts).encode("utf-8")).hexdigest()


def cached_series(
    cache: SeriesCache, symbol: str, days: int, history_days: int, seed: int
) -> SeriesData:
    """`days` días de `symbol` desde `ds.START` en `cache`: los `history_days` primeros, como la
    historia descargada, y los demás, como la vista de la captura en vivo, con su salud al
    principio. Escribe sus partes de una en una, sin tener la serie entera en memoria."""
    profile, history_profile = _profile(symbol), _history_profile(symbol)
    prices = _prices(symbol, seed)
    numbers = itertools.count()
    # `zip` deja de pedir a `prices` y a `numbers` cuando se acaban los instantes: la vista sigue
    # con los precios y los números siguientes.
    history = list(zip(_instants(symbol, range(history_days)), prices, numbers, strict=False))
    parts: list[str] = []
    for start in range(0, len(history), PART_ROWS):
        chunk = history[start : start + PART_ROWS]
        inputs = [
            hs.HistoryTickInput(
                symbol=symbol,
                price=price,
                source_time_ms=instant,
                place=ev.ObservationRef(HISTORY_SEQUENCE[symbol], 1, ds.observation(number)),
                profile=history_profile,
            )
            for instant, price, number in chunk
        ]
        object_sha256 = _digest("historia", symbol, seed, start)
        cache.add_batch_part(
            object_sha256, inputs, logical_sha256=_digest("lógico", symbol, seed, start)
        )
        parts.append(object_sha256)
    del history

    def live() -> Iterator[hs.HostInput]:
        first = ds.START + history_days * ds.DAY
        yield hs.HealthInput(first, ev.EvaluatorHealth("healthy", (), False, None))
        for instant, price, number in zip(
            _instants(symbol, range(history_days, days)), prices, numbers, strict=False
        ):
            yield hs.ViewTickInput(
                instant_ms=instant + 40,
                symbol=symbol,
                price=price,
                source_time_ms=instant,
                origin="stream",
                place=ev.ObservationRef(symbol, 1, ds.observation(number)),
                after_unrecorded=False,
                profile=profile,
            )

    refs = []
    for content, ref in ds.view_parts(ds.view_events(live()), PART_ROWS):
        cache.add_view_part(content, ref)
        refs.append(ref)
    views = [DatasetView(sequence=symbol, log_number=1, profile=profile, parts=tuple(refs))]
    history_sets = [
        BatchDataset(
            sequence=HISTORY_SEQUENCE[symbol],
            log_number=1,
            profile=history_profile,
            parts=tuple(parts),
        )
    ]
    return SeriesData(
        symbol=symbol,
        quality_profile_id=profile.id,
        quality_profile_sha256=ds.PROFILE_SHA,
        history_profile=history_profile,
        items=CachedSeries(cache, views, [_records(symbol, days)], history=history_sets),
    )


def scaled_spec(
    name: str,
    *,
    warmup: int,
    train: int,
    validation: int,
    random: int,
    generations: int,
    structures: int,
) -> dict[str, Any]:
    """La búsqueda de la entrada `name` con esos días y esas candidatas, desde `ds.START`, con la
    semilla con la que corre en producción y el perfil de las series sintéticas. La población de
    la evolución y los intentos de cada estructura de Optuna son los de la entrada."""
    entry = next(item for item in ag.load_agenda().entries if item.name == name)
    end = entry.end_ms if entry.end_ms is not None else ag._PROBE_END_MS
    production = ag._spec(entry, end - entry.total_days * ds.DAY, end)
    document = dict(entry.document)
    document["days"] = {"warmup": warmup, "train": train, "validation": validation}
    symbol = document["market"]["symbol"]
    document["market"] = {
        **document["market"],
        "quality_profile_id": _profile(symbol).id,
        "quality_profile_sha256": ds.PROFILE_SHA,
    }
    methods = document["methods"]
    document["methods"] = {
        "random": {"candidates": random},
        "evolutionary": {**methods["evolutionary"], "generations": generations},
        "optuna": {**methods["optuna"], "structures": structures},
    }
    document.pop("end_utc", None)
    days = warmup + train + validation
    spec = ag._spec(ag.AgendaEntry(name, document), ds.START, ds.START + days * ds.DAY)
    spec["seed"] = production["seed"]
    return spec


def scaled_work_bytes(spec: Mapping[str, Any], name: str) -> int:
    """`WORK_BYTES` a la escala de los eventos de un grupo de entrenamiento de la serie del
    mercado, en local y en producción."""
    entry = next(item for item in ag.load_agenda().entries if item.name == name)
    symbol = spec["market"]["symbol"]
    local_days = (instant_ms(spec["windows"]["validation"]["from_utc"]) - ds.START) // ds.DAY
    production_days = entry.document["days"]["warmup"] + entry.document["days"]["train"]
    local = market_ticks(symbol, local_days)
    production = PRODUCTION_TICKS_PER_DAY[symbol] * production_days
    return int(se.WORK_BYTES * local // production)


def _allocated(path: Path) -> int:
    """Los bytes que ocupa en el disco un archivo, sin sus huecos."""
    return path.stat().st_blocks * 512


class _Disk(mb._Peak):
    """La memoria anónima, como `medir_busqueda`, y lo más que ocupan los grupos en `work_dir`:
    su tamaño y sus bloques en el disco."""

    def __init__(self, folder: Path) -> None:
        super().__init__(None)
        self.groups = folder
        self.apparent = 0
        self.allocated = 0

    def _run(self) -> None:
        pid = os.getpid()
        while not self._stop.wait(0.2):
            total = mb._anon_kib(pid) + sum(mb._anon_kib(child) for child in mb._children(pid))
            self.anon_kib = max(self.anon_kib, total)
            apparent = allocated = 0
            try:
                for path in self.groups.rglob("*"):
                    if path.is_file():
                        found = path.stat()
                        apparent += found.st_size
                        allocated += found.st_blocks * 512
            except OSError:
                continue
            self.apparent = max(self.apparent, apparent)
            self.allocated = max(self.allocated, allocated)


class _OnlyMarketError(Exception):
    """Para la búsqueda al empezar la serie barajada."""


#: Lo que ocupa cada grupo armado en este proceso, por su papel y su ventana: su tamaño y sus
#: bloques en el disco. Cada proceso lo deja en su archivo de `folder`, que el que reparte suma.
SIZES: dict[str, list[tuple[int, int]]] = {}
#: El proceso de `SIZES`: en un proceso creado con `fork`, lo heredado es del que reparte.
_OWNER: list[int] = [os.getpid()]


def _install_sizes(folder: Path) -> None:
    build = se._build_group
    _OWNER[0] = os.getpid()

    def measured(role: str, window: Any, definition: Any, directory: Any) -> Any:
        if _OWNER[0] != os.getpid():
            SIZES.clear()
            _OWNER[0] = os.getpid()
        group = build(role, window, definition, directory)
        if directory is not None:
            files = [path for path in directory.iterdir() if path.is_file()]
            SIZES.setdefault(f"{role}_{window}", []).append(
                (sum(path.stat().st_size for path in files), sum(map(_allocated, files)))
            )
            path = folder / f"{os.getpid()}.json"
            path.write_text(json.dumps(SIZES), encoding="utf-8")
        return group

    se._build_group = measured


def _sizes(folder: Path) -> dict[str, list[tuple[int, int]]]:
    total: dict[str, list[tuple[int, int]]] = {}
    for path in folder.glob("*.json"):
        for name, values in json.loads(path.read_text(encoding="utf-8")).items():
            total.setdefault(name, []).extend((int(a), int(b)) for a, b in values)
    return total


def _arguments(argv: Sequence[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog="python -m scripts.medir_oro")
    parser.add_argument("entrada", help="el nombre de la entrada de la agenda")
    parser.add_argument("--arranque", type=int, default=1, help="días de arranque")
    parser.add_argument("--entrenamiento", type=int, default=6, help="días de entrenamiento")
    parser.add_argument("--validacion", type=int, default=7, help="días de validación")
    parser.add_argument("--azar", type=int, default=4096, help="candidatas al azar")
    parser.add_argument("--generaciones", type=int, default=0, help="generaciones de la evolución")
    parser.add_argument("--estructuras", type=int, default=0, help="estructuras de Optuna")
    parser.add_argument("--procesos", type=int, default=4)
    parser.add_argument("--tope", type=int, default=None, help="tope de work_dir en bytes")
    parser.add_argument(
        "--solo-mercado", action="store_true", help="para al empezar la serie barajada"
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> None:
    args = _arguments(sys.argv[1:] if argv is None else argv)
    spec = scaled_spec(
        args.entrada,
        warmup=args.arranque,
        train=args.entrenamiento,
        validation=args.validacion,
        random=args.azar,
        generations=args.generaciones,
        structures=args.estructuras,
    )
    work_bytes = args.tope if args.tope is not None else scaled_work_bytes(spec, args.entrada)
    days = args.arranque + args.entrenamiento + args.validacion
    history_days = days * HISTORY_DAYS_OF[0] // HISTORY_DAYS_OF[1]
    symbol = spec["market"]["symbol"]
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder)
        clocks = root / "relojes"
        clocks.mkdir()
        began = time.perf_counter()
        cache = SeriesCache(root / "caché")
        data = {"market": cached_series(cache, symbol, days, history_days, seed=20261227)}
        if any(item["role"] == "r_100" for item in spec["series"]):
            data["r_100"] = cached_series(cache, "R_100", days, history_days, seed=20261228)
        prepared = time.perf_counter() - began
        # Una búsqueda mínima antes, para que Numba ya haya compilado el bucle.
        warm = scaled_spec(
            args.entrada,
            warmup=args.arranque,
            train=args.entrenamiento,
            validation=args.validacion,
            random=2,
            generations=0,
            structures=0,
        )
        warm["series"] = [{**item, "validation_finalists": 1} for item in warm["series"]]
        with contextlib.suppress(_OnlyMarketError):
            se.run_search(
                warm,
                data,
                responsible=RESPONSIBLE,
                work_dir=root / "grupos",
                on_stage=lambda role, _stage: _stop(role, True),
            )
        mt._install(clocks, os.getpid())
        sizes_dir = root / "tamaños"
        sizes_dir.mkdir()
        _install_sizes(sizes_dir)
        mt.CLOCK.reset()
        mt.BUILT.clear()
        SIZES.clear()
        evaluated: dict[str, int] = {}

        def on_batch(progress: se.SearchProgress) -> None:
            evaluated.update(progress.evaluated_by_role())
            print(
                f"lote a los {time.perf_counter() - began:.0f} s: {mt.CLOCK.counts}",
                file=sys.stderr,
                flush=True,
            )

        disk = _Disk(root / "grupos")
        with disk:
            began = time.perf_counter()
            with contextlib.suppress(_OnlyMarketError):
                se.run_search(
                    spec,
                    data,
                    responsible=RESPONSIBLE,
                    processes=args.procesos,
                    work_dir=root / "grupos",
                    work_bytes=work_bytes,
                    on_batch=on_batch,
                    on_stage=lambda role, _stage: _stop(role, args.solo_mercado),
                )
            seconds = time.perf_counter() - began
        mt.CLOCK.seconds = seconds
        total: dict[str, Any] = {
            "own": {},
            "calls": {},
            "counts": {},
            "seconds": 0.0,
            "built": set(),
        }
        mt._add(total, mt.CLOCK.document())
        for path in clocks.glob("*.json"):
            mt._add(total, json.loads(path.read_text(encoding="utf-8")))
        built_sizes = _sizes(sizes_dir)
    own = total["own"]
    phases = {**own, "resto": total["seconds"] - sum(own.values())}
    waiting = phases.pop("repartir_y_esperar", 0.0) if args.procesos > 1 else 0.0
    process_seconds = sum(phases.values())
    distinct: dict[str, int] = {}
    for key in total["built"]:
        role, window, _group = key.split("|", 2)
        name = f"grupos_distintos_{role}_{window}"
        distinct[name] = distinct.get(name, 0) + 1
    candidates = sum(evaluated.values())
    print(
        json.dumps(
            {
                "entry": args.entrada,
                "seed": spec["seed"],
                "days": {
                    "warmup": args.arranque,
                    "train": args.entrenamiento,
                    "validation": args.validacion,
                    "history": history_days,
                },
                "market_train_group_ticks": market_ticks(
                    symbol, args.arranque + args.entrenamiento
                ),
                "random": args.azar,
                "generations": args.generaciones,
                "structures": args.estructuras,
                "only_market": args.solo_mercado,
                "processes": args.procesos,
                "cpus": os.cpu_count(),
                "work_bytes": work_bytes,
                "prepare_seconds": round(prepared, 1),
                "evaluated": evaluated,
                "seconds": round(seconds, 1),
                "candidates_per_hour": round(candidates * 3600 / seconds),
                "process_seconds": round(process_seconds, 1),
                "waiting_seconds": round(waiting, 1),
                "peak_anon_mib": round(disk.anon_kib / 1024, 1),
                "peak_work_dir_bytes": disk.apparent,
                "peak_work_dir_allocated_bytes": disk.allocated,
                "group_bytes": {
                    name: {
                        "groups": len(values),
                        "max_bytes": max(size for size, _ in values),
                        "max_allocated_bytes": max(used for _, used in values),
                    }
                    for name, values in sorted(built_sizes.items())
                },
                "phases": {
                    name: {
                        "seconds": round(value, 1),
                        "percent": round(100 * value / process_seconds, 1),
                        "calls": total["calls"].get(name),
                    }
                    for name, value in sorted(phases.items(), key=lambda item: -item[1])
                },
                "counts": dict(sorted({**total["counts"], **distinct}.items())),
            },
            indent=2,
        )
    )


def _stop(role: str, only_market: bool) -> None:
    if only_market and role != "market":
        raise _OnlyMarketError


if __name__ == "__main__":
    main()
