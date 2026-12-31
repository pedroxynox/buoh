"""Mide en local dónde va el tiempo de la búsqueda (paso 2 de «Siguiente tarea autorizada» de
`PROJECT_STATUS.md`; evidencia de F2.6b, «Pendiente»).

La búsqueda es la de la entrada de final fijo, la que corrió en producción: su gramática, sus
métodos, su latencia, sus series y sus finalistas, con menos días y menos candidatas al azar,
sin las etapas evolutiva y de Optuna. La serie es sintética, como en `medir_busqueda`, pero como
la de producción: R_100 con un tick cada 2 segundos, con su volatilidad (`R100_NOISE`), sin
patrón, desde la caché del motor y con los grupos en archivos (`work_dir`), como en el VPS. El
tope de `work_dir` al empezar cada lote es, por omisión, el de producción (`WORK_BYTES`) a la
escala de los días de la serie: con menos días cada grupo ocupa menos, y así caben los mismos
grupos que en producción, con sus `PRODUCTION_DAYS` días. Cada grupo ocupa en el disco unos 80
bytes por evento, y unos 105 con `tick`, sin los huecos de sus archivos (precisión del PR que hace
caber los grupos en la carpeta de trabajo de ADR-0023 §14), así que la carpeta temporal (`TMPDIR`)
tiene que estar en un disco con espacio, no en un `tmpfs` pequeño.

Cada función que mide envuelve la de `buoh_research` sin cambiarla, y cuenta su tiempo propio:
el de sus llamadas menos el de las otras funciones medidas que llama. Con varios procesos, suma
el de cada uno, así que las fases suman más que el tiempo de la búsqueda. «resto» es lo que
queda del tiempo de cada proceso fuera de las fases medidas: los muestreadores y las listas. El
reparto del trabajo es «repartir_y_esperar»: con varios procesos, casi todo es lo que el que
reparte espera a los demás, con algo de trabajo suyo (agrupar las tareas, pasarlas a los otros
procesos y reunir sus respuestas), y va aparte, sin contar en el porcentaje. Envolver cada
evento al armar un grupo le suma algo de tiempo, así que esa fase sale algo más lenta que sin
medir. Todo cuenta desde que el bucle ya está compilado.

Desde `research/python`:
`uv run --no-sync python -m scripts.medir_tiempos [días de entrenamiento] [días de validación]
[candidatas al azar] [procesos] [tope de work_dir en bytes] [aviso]`.

Con `aviso` en 1, la búsqueda avisa antes de medir cada candidata, como en el VPS desde el PR 1b de
ADR-0027 §9 (`buoh_research.note.Beacon`, en la carpeta temporal), para medir lo que la nota de
cada minuto le quita a la búsqueda.
"""

import functools
import json
import os
import sys
import tempfile
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

from buoh_research import agenda as ag
from buoh_research import compiled_loop as loop
from buoh_research import grammar as gr
from buoh_research import note as nt
from buoh_research import search as se
from buoh_research import statistics as st
from buoh_research.cache import SeriesCache
from scripts import datos_sinteticos as ds

RESPONSIBLE = "01934f3a-7b2c-7d4e-8f60-0a1b2c3d4e5f"
#: La entrada de la agenda de la primera búsqueda en producción. Salió de la agenda después de
#: correr (ADR-0023 §14, precisión de la búsqueda con final fijo), y era `BASE_ENTRY` con otro
#: nombre y con `END_UTC`: así se rehace, con la misma semilla que en las mediciones anteriores.
ENTRY = "r100-ticks-multiplicadores-hasta-2026-06-15"
BASE_ENTRY = "r100-ticks-multiplicadores"
#: Las entradas que salieron de la agenda y que rehacen los scripts y las pruebas, como estaban en
#: `agenda.json` al salir: `BASE_ENTRY` y la del oro en ticks de `sha256:01587b8d…`, que salieron
#: con el PR de la búsqueda y la agenda (ADR-0023 §14, precisión de ese PR).
PAST_ENTRIES = Path(__file__).with_name("entradas_anteriores.json")


def past_entry(name: str) -> ag.AgendaEntry:
    """Una entrada que salió de la agenda, como estaba en ella."""
    document = json.loads(PAST_ENTRIES.read_text(encoding="utf-8"))[name]
    return ag.AgendaEntry(name, document)


END_UTC = "2026-06-15T00:00:00.000Z"
WARMUP_DAYS = 2
#: Los días de la serie de la primera búsqueda en producción: del 2026-02-13 al 2026-06-15.
PRODUCTION_DAYS = 122
PROFILE_ID = "sintetico-r_100"


class _Clock:
    """El tiempo propio y las llamadas de cada fase en este proceso."""

    def __init__(self) -> None:
        self.own: dict[str, float] = {}
        self.calls: dict[str, int] = {}
        self.counts: dict[str, int] = {}
        self.stack: list[float] = []
        self.pid = os.getpid()
        # El tiempo del proceso: en el que reparte el trabajo, toda la búsqueda; en cada hijo, la
        # suma de sus tandas, sin lo que espera entre ellas.
        self.seconds = 0.0

    def reset(self) -> None:
        self.__init__()  # type: ignore[misc]

    def document(self) -> dict[str, Any]:
        return {
            "own": self.own,
            "calls": self.calls,
            "counts": self.counts,
            "seconds": self.seconds,
            "built": sorted(BUILT),
        }


CLOCK = _Clock()
#: Los grupos armados en este proceso, y lo que ocupa en el disco cada uno de `market` en
#: entrenamiento, sin los huecos de sus archivos. `GROUP_BYTES` solo se lee en el proceso que
#: reparte el trabajo: con varios procesos, es lo que ocupa el grupo que arma antes de crear los
#: otros procesos, con casi los mismos eventos que los demás de su ventana.
BUILT: set[str] = set()
GROUP_BYTES: list[int] = []


def _timed[**P, R](phase: str, function: Callable[P, R]) -> Callable[P, R]:
    @functools.wraps(function)
    def wrapper(*args: P.args, **kwargs: P.kwargs) -> R:
        CLOCK.stack.append(0.0)
        began = time.perf_counter()
        try:
            return function(*args, **kwargs)
        finally:
            elapsed = time.perf_counter() - began
            inner = CLOCK.stack.pop()
            CLOCK.own[phase] = CLOCK.own.get(phase, 0.0) + elapsed - inner
            CLOCK.calls[phase] = CLOCK.calls.get(phase, 0) + 1
            if CLOCK.stack:
                CLOCK.stack[-1] += elapsed

    return wrapper


def _count(name: str) -> None:
    CLOCK.counts[name] = CLOCK.counts.get(name, 0) + 1


def _install(folder: Path, parent: int) -> None:
    """Envuelve las funciones medidas. Los procesos de la búsqueda las heredan con `fork`."""
    run_candidate = loop.run_candidate

    def counted_run(*args: Any, **kwargs: Any) -> Any:
        rows = run_candidate(*args, **kwargs)
        if rows is None:
            _count("bucle_devuelve_a_la_referencia")
        return rows

    loop.run_candidate = _timed("bucle_compilado", counted_run)
    build = se._build_group

    def counted_build(role: str, window: Any, definition: Any, directory: Any) -> Any:
        _count(f"grupos_armados_{role}_{window}")
        BUILT.add(f"{role}|{window}|{se._group_key(definition)}")
        group = build(role, window, definition, directory)
        if directory is not None and role == "market" and window == "train":
            size = sum(path.stat().st_blocks * 512 for path in directory.iterdir())
            GROUP_BYTES.append(size)
        return group

    se._build_group = _timed("armar_grupos", counted_build)
    se._open_group = _timed("abrir_grupos", se._open_group)
    # Dentro de armar un grupo, lo que pasa cada evento a los arrays del bucle y a los puntos de
    # los indicadores, de uno en uno y, desde el PR que arma cada grupo más barato, por tramos de
    # ticks; el tiempo propio de «armar_grupos» es el resto: el anfitrión y la lectura de la serie.
    loop.SeriesBuilder.add = _timed(  # type: ignore[method-assign]
        "armar_arrays_del_bucle", loop.SeriesBuilder.add
    )
    loop.SeriesBuilder.add_ticks = _timed(  # type: ignore[method-assign]
        "armar_arrays_del_bucle", loop.SeriesBuilder.add_ticks
    )
    se._Points.add = _timed("armar_puntos", se._Points.add)  # type: ignore[method-assign]
    se._Points.add_ticks = _timed("armar_puntos", se._Points.add_ticks)  # type: ignore[method-assign]
    se.compute_indicator = _timed("indicadores", se.compute_indicator)  # type: ignore[attr-defined]
    se.compute_rules = _timed("reglas", se.compute_rules)  # type: ignore[attr-defined]
    settlements = se._settlements

    def counted_settlements(
        role: str, window: Any, group: Any, definition: Any, execution: Any
    ) -> Any:
        if group.compiled is None:
            _count("grupo_sin_bucle")
        return settlements(role, window, group, definition, execution)

    # Su tiempo propio es el de la referencia, el evaluador de Python, cuando el bucle compilado
    # no cubre la candidata: con el bucle, solo reúne sus filas.
    se._settlements = _timed("liquidar_y_referencia", counted_settlements)
    se._measure = _timed("medir_lo_demas", se._measure)
    se._evict = _timed("recortar_work_dir", se._evict)
    gr.Grammar.definition = _timed("definicion", gr.Grammar.definition)  # type: ignore[method-assign]
    for name in ("daily_cents", "daily_sharpe", "max_drawdown_cents", "pbo_micros"):
        if hasattr(st, name):
            setattr(st, name, _timed("estadisticos", getattr(st, name)))
    se.ShuffledSource.__init__ = _timed(  # type: ignore[method-assign]
        "barajar", se.ShuffledSource.__init__
    )
    chunk = se._measure_chunk

    @functools.wraps(chunk)
    def flushed(tasks: Any) -> Any:
        if os.getpid() == parent:
            return chunk(tasks)
        if CLOCK.pid != os.getpid():
            # Lo heredado con `fork` es del proceso que reparte el trabajo.
            CLOCK.reset()
        began = time.perf_counter()
        answers = chunk(tasks)
        CLOCK.seconds += time.perf_counter() - began
        path = folder / f"{os.getpid()}.json"
        path.write_text(json.dumps(CLOCK.document()), encoding="utf-8")
        return answers

    se._measure_chunk = flushed
    # Su tiempo propio, con varios procesos, es casi todo esperar a los hijos.
    se._Runner.run = _timed("repartir_y_esperar", se._Runner.run)  # type: ignore[method-assign]


#: La historia de los horarios que faltan (precisión del PR de los horarios que faltan de
#: ADR-0021 §9), que la entrada de la agenda lleva desde entonces.
SCHEDULE_HISTORY = "lotes_historia_horarios"
#: La antigüedad máxima de los datos que probaba la entrada, de 5 a 60 segundos, hasta que el PR
#: del presupuesto de la agenda la fijó en 60 segundos (ADR-0023 §14, precisión de ese PR).
DATA_AGE_MS = {"min": 5000, "max": 60000}


def _spec(train: int, validation: int, random: int) -> dict[str, Any]:
    base = past_entry(BASE_ENTRY)
    document = {**base.document, "name": ENTRY, "end_utc": END_UTC}
    document["days"] = {"warmup": WARMUP_DAYS, "train": train, "validation": validation}
    # Con la antigüedad que probaba al salir de la agenda: así la semilla y la gramática siguen
    # siendo las de las mediciones anteriores.
    document["grammar"] = {**document["grammar"], "max_data_age_ms": DATA_AGE_MS}
    # Sin la historia de los horarios, que sus datos sintéticos no tienen y que la entrada no
    # llevaba al salir de la agenda: así la semilla sigue siendo la de las mediciones anteriores.
    document["series"] = [
        {**item, "sequences": [name for name in item["sequences"] if name != SCHEDULE_HISTORY]}
        for item in document["series"]
    ]
    document["market"] = {
        **document["market"],
        "quality_profile_id": PROFILE_ID,
        "quality_profile_sha256": ds.PROFILE_SHA,
    }
    methods = document["methods"]
    document["methods"] = {
        "random": {"candidates": random},
        "evolutionary": {**methods["evolutionary"], "generations": 0},
        "optuna": {**methods["optuna"], "structures": 0},
    }
    days = WARMUP_DAYS + train + validation
    return ag._spec(ag.AgendaEntry(ENTRY, document), ds.START, ds.START + days * ds.DAY)


def _add(total: dict[str, Any], part: dict[str, Any]) -> None:
    for key in ("own", "calls", "counts"):
        for name, value in part[key].items():
            total[key][name] = total[key].get(name, 0) + value
    total["seconds"] += part["seconds"]
    total["built"].update(part["built"])


def main() -> None:
    train = int(sys.argv[1]) if len(sys.argv) > 1 else 9
    validation = int(sys.argv[2]) if len(sys.argv) > 2 else 3
    random = int(sys.argv[3]) if len(sys.argv) > 3 else 2000
    processes = int(sys.argv[4]) if len(sys.argv) > 4 else 1
    days = WARMUP_DAYS + train + validation
    work_bytes = int(sys.argv[5]) if len(sys.argv) > 5 else se.WORK_BYTES * days // PRODUCTION_DAYS
    notice = len(sys.argv) > 6 and sys.argv[6] == "1"
    spec = _spec(train, validation, random)
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder)
        clocks = root / "relojes"
        clocks.mkdir()
        began = time.perf_counter()
        market = ds.cached_series(
            SeriesCache(root / "caché"),
            "R_100",
            days,
            seed=20261208,
            step_ms=2000,
            noise=ds.R100_NOISE,
            profile_id=PROFILE_ID,
        )
        prepared = time.perf_counter() - began
        data = {"market": market}
        # Una búsqueda mínima antes, para que Numba ya haya compilado el bucle.
        warm = _spec(train, validation, 2)
        warm["series"] = [{**item, "validation_finalists": 1} for item in warm["series"]]
        se.run_search(warm, data, responsible=RESPONSIBLE, work_dir=root / "grupos")
        if notice:
            beacon = nt.Beacon(root / "notas", lambda: time.time_ns() // 1_000_000)
            se.set_pulse(lambda: beacon.beat(nt.LONG_MS))
        _install(clocks, os.getpid())
        CLOCK.reset()
        BUILT.clear()
        GROUP_BYTES.clear()
        began = time.perf_counter()
        result = se.run_search(
            spec,
            data,
            responsible=RESPONSIBLE,
            processes=processes,
            work_dir=root / "grupos",
            work_bytes=work_bytes,
            on_batch=lambda _progress: print(
                f"lote a los {time.perf_counter() - began:.0f} s: {CLOCK.counts}",
                file=sys.stderr,
                flush=True,
            ),
        )
        seconds = time.perf_counter() - began
        CLOCK.seconds = seconds
        total: dict[str, Any] = {
            "own": {},
            "calls": {},
            "counts": {},
            "seconds": 0.0,
            "built": set(),
        }
        _add(total, CLOCK.document())
        for path in clocks.glob("*.json"):
            _add(total, json.loads(path.read_text(encoding="utf-8")))
    own = total["own"]
    rest = total["seconds"] - sum(own.values())
    phases = {**own, "resto": rest}
    # Lo que espera el proceso que reparte el trabajo no es trabajo: no cuenta en el porcentaje.
    waiting = phases.pop("repartir_y_esperar", 0.0) if processes > 1 else 0.0
    process_seconds = sum(phases.values())
    distinct: dict[str, int] = {}
    for key in total["built"]:
        role, window, _group = key.split("|", 2)
        name = f"grupos_distintos_{role}_{window}"
        distinct[name] = distinct.get(name, 0) + 1
    evaluated = sum(sum(series.evaluated().values()) for series in result.series)
    print(
        json.dumps(
            {
                "entry": ENTRY,
                "days": {"warmup": WARMUP_DAYS, "train": train, "validation": validation},
                "ticks": days * ds.DAY // 2000,
                "random": random,
                "processes": processes,
                "notice": notice,
                "cpus": os.cpu_count(),
                "work_bytes": work_bytes,
                "market_train_group_bytes": max(GROUP_BYTES, default=None),
                "prepare_seconds": round(prepared, 1),
                "evaluated": evaluated,
                "seconds": round(seconds, 1),
                "candidates_per_hour": round(evaluated * 3600 / seconds),
                "process_seconds": round(process_seconds, 1),
                "waiting_seconds": round(waiting, 1),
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


if __name__ == "__main__":
    main()
