"""Mide en local la búsqueda entera: cuántas candidatas prueba por hora y cuánta memoria usa (PR 4c
y PR 4d1 de ADR-0023 §14).

No es el criterio de ADR-0023 §11, que mide el PR 7 en el VPS con un año del oro y sus dos
controles: mide la búsqueda de `buoh_research.search` con días sintéticos de R_100, un tick cada
2 segundos, sin datos de Deriv, con sus tres etapas y su serie barajada. Cuenta las candidatas
evaluadas, sin las repetidas, de las dos series, y el tiempo desde que el bucle ya está compilado.

Con `caché`, la serie es la vista de un dataset en la caché del motor y los grupos quedan en
archivos (`work_dir`), como en el VPS; sin él, todo va en memoria, como en el PR 4c. La memoria es
la anónima, sin las páginas de los archivos abiertos, como la cuenta el criterio de §11: la mayor
suma de la del proceso y la de sus procesos hijos, leída cada 0,2 s mientras corre la búsqueda
medida. De cada proceso cuenta su parte de cada página que comparte con los otros después del
`fork` (`Pss_Anon` de `/proc/<pid>/smaps_rollup`), así que cada página cuenta una vez, como en el
cgroup del servicio. Lee solo `smaps_rollup` de esos procesos.

Desde `research/python`:
`uv run --no-sync python -m scripts.medir_busqueda [días] [candidatas al azar] [procesos] [caché]`.
"""

import json
import os
import sys
import tempfile
import threading
import time
from pathlib import Path

from buoh_research import search as se
from buoh_research.cache import SeriesCache
from scripts import datos_sinteticos as ds

RESPONSIBLE = "01934f3a-7b2c-7d4e-8f60-0a1b2c3d4e5f"


def _anon_kib(pid: int) -> int:
    try:
        for line in Path(f"/proc/{pid}/smaps_rollup").read_text(encoding="ascii").splitlines():
            if line.startswith("Pss_Anon:"):
                return int(line.split()[1])
    except OSError:
        return 0
    return 0


def _children(pid: int) -> list[int]:
    out: list[int] = []
    for task in Path(f"/proc/{pid}/task").iterdir():
        try:
            out.extend(int(child) for child in (task / "children").read_text().split())
        except OSError:
            continue
    return out


class _Peak:
    """La mayor memoria anónima del proceso y sus hijos, y el mayor tamaño de `folder`."""

    def __init__(self, folder: Path | None) -> None:
        self.folder = folder
        self.anon_kib = 0
        self.folder_bytes = 0
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True)

    def _run(self) -> None:
        pid = os.getpid()
        while not self._stop.wait(0.2):
            total = _anon_kib(pid) + sum(_anon_kib(child) for child in _children(pid))
            self.anon_kib = max(self.anon_kib, total)
            if self.folder is not None and self.folder.exists():
                size = sum(path.stat().st_size for path in self.folder.rglob("*") if path.is_file())
                self.folder_bytes = max(self.folder_bytes, size)

    def __enter__(self) -> _Peak:
        self._thread.start()
        return self

    def __exit__(self, *_exc: object) -> None:
        self._stop.set()
        self._thread.join()


def main() -> None:
    days = int(sys.argv[1]) if len(sys.argv) > 1 else 7
    random = int(sys.argv[2]) if len(sys.argv) > 2 else 400
    processes = int(sys.argv[3]) if len(sys.argv) > 3 else 1
    cached = len(sys.argv) > 4 and sys.argv[4] == "caché"
    train_days = max(2, days * 2 // 3)
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder)
        work_dir = root / "grupos" if cached else None
        began = time.perf_counter()
        if cached:
            market = ds.cached_series(
                SeriesCache(root / "caché"),
                "R_100",
                days,
                seed=20261202,
                step_ms=2000,
                pattern=True,
            )
        else:
            market = ds.series("R_100", days, seed=20261202, step_ms=2000, pattern=True)
        prepared = time.perf_counter() - began
        data = {"market": market}
        # Una búsqueda mínima antes, para que Numba ya haya compilado el bucle.
        se.run_search(
            ds.spec(days=days, train_days=train_days, random=2, generations=0, structures=0),
            data,
            responsible=RESPONSIBLE,
            work_dir=work_dir,
        )
        spec = ds.spec(
            days=days,
            train_days=train_days,
            random=random,
            generations=2,
            population=max(2, random // 8),
            structures=2,
            trials=max(1, random // 8),
            batch=8,
        )
        with _Peak(work_dir) as peak:
            began = time.perf_counter()
            result = se.run_search(
                spec, data, responsible=RESPONSIBLE, processes=processes, work_dir=work_dir
            )
            seconds = time.perf_counter() - began
        cache_bytes = sum(path.stat().st_size for path in root.rglob("*") if path.is_file())
    evaluated = sum(sum(series.evaluated().values()) for series in result.series)
    print(
        json.dumps(
            {
                "days": days,
                "train_days": train_days - 1,
                "ticks_per_day": 43_200,
                "processes": processes,
                "cpus": os.cpu_count(),
                "cached": cached,
                "prepare_seconds": round(prepared, 1),
                "cache_mib": round(cache_bytes / 2**20, 1),
                "evaluated": evaluated,
                "validation_measurements": sum(len(item.finalists) for item in result.series),
                "seconds": round(seconds, 1),
                "candidates_per_hour": round(evaluated * 3600 / seconds),
                "peak_anon_mib": round(peak.anon_kib / 1024, 1),
                "peak_work_dir_mib": round(peak.folder_bytes / 2**20, 1),
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
