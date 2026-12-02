"""Mide en local cuántas candidatas prueba por hora la búsqueda entera (PR 4c de ADR-0023 §14).

No es el criterio de ADR-0023 §11, que mide el PR 7 en el VPS con un año del oro y sus dos
controles: mide la búsqueda de `buoh_research.search` con días sintéticos de R_100, un tick cada
2 segundos, sin datos de Deriv, con sus tres etapas y su serie barajada. Cuenta las candidatas
evaluadas, sin las repetidas, de las dos series, y el tiempo desde que el bucle ya está compilado.

Desde `research/python`:
`uv run --no-sync python -m scripts.medir_busqueda [días] [candidatas al azar] [procesos]`.
"""

import json
import os
import sys
import time

from buoh_research import search as se
from scripts import datos_sinteticos as ds

RESPONSIBLE = "01934f3a-7b2c-7d4e-8f60-0a1b2c3d4e5f"


def main() -> None:
    days = int(sys.argv[1]) if len(sys.argv) > 1 else 7
    random = int(sys.argv[2]) if len(sys.argv) > 2 else 400
    processes = int(sys.argv[3]) if len(sys.argv) > 3 else 1
    train_days = max(2, days * 2 // 3)
    data = {"market": ds.series("R_100", days, seed=20261202, step_ms=2000, pattern=True)}
    # Una búsqueda mínima antes, para que Numba ya haya compilado el bucle.
    se.run_search(
        ds.spec(days=days, train_days=train_days, random=2, generations=0, structures=0),
        data,
        responsible=RESPONSIBLE,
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
    began = time.perf_counter()
    result = se.run_search(spec, data, responsible=RESPONSIBLE, processes=processes)
    seconds = time.perf_counter() - began
    evaluated = sum(sum(series.evaluated().values()) for series in result.series)
    print(
        json.dumps(
            {
                "days": days,
                "train_days": train_days - 1,
                "ticks_per_day": 43_200,
                "processes": processes,
                "cpus": os.cpu_count(),
                "evaluated": evaluated,
                "validation_measurements": sum(len(item.finalists) for item in result.series),
                "seconds": round(seconds, 1),
                "candidates_per_hour": round(evaluated * 3600 / seconds),
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
