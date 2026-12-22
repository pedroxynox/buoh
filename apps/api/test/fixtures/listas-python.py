"""Genera `listas-python.json`: las listas de una búsqueda escritas por `research/python`, con sus
estadísticos suficientes calculados en Python (ADR-0025 §3 y §14).

`test/statistics.test.ts` las vuelve a sumar con la API, en TypeScript, y exige las mismas
millonésimas. Las métricas llegan a ±2^53 − 1, así que sus cuadrados y sus sumas pasan de lo que
cabe exacto en un binario64. Sin red, reloj ni azar: el archivo sale igual cada vez.

Desde `research/python`, con su entorno (`uv sync --frozen`):

    PYTHONPATH=. uv run --frozen python ../../apps/api/test/fixtures/listas-python.py \
      > ../../apps/api/test/fixtures/listas-python.json
"""

import base64
import json
import sys

from buoh_research.search import CandidateRow, Measurement, SeriesResult, candidate_list

SEARCH_ID = "sha256:" + "4" * 64
LARGEST = 2**53 - 1
STAGES = ("random", "evolutionary", "optuna")


def metric(number: int, salt: int) -> int:
    """Una métrica fija, entre −(2^53 − 1) y 2^53 − 1, con los extremos al principio."""
    if number < 4:
        return (LARGEST, -LARGEST, 0, -1)[number]
    return ((number * 2_654_435_761 + salt * 40_503) % (2 * LARGEST + 1)) - LARGEST


def rows(salt: int, count: int) -> tuple[CandidateRow, ...]:
    result = []
    for number in range(count):
        if number % 17 == 5:
            result.append(CandidateRow(number, "random", (number % 7, 1), number - 1, None, None))
            continue
        train = Measurement(metric(number, salt), number % 90, 100 + number)
        validation = (
            Measurement(metric(number + 1000, salt), number % 40, 50 + number)
            if number % 9 == 0
            else None
        )
        result.append(
            CandidateRow(
                number, STAGES[number % 3], (number % 11, number % 5, 3), None, train, validation
            )
        )
    return tuple(result)


def main() -> None:
    series = [
        SeriesResult("market", "frxXAUUSD", rows(1, 240), ()),
        SeriesResult("shuffled", "frxXAUUSD", rows(2, 180), ()),
        SeriesResult("r_100", "R_100", rows(3, 120), ()),
    ]
    document = {"search_id": SEARCH_ID, "series": []}
    for item in series:
        written = candidate_list(SEARCH_ID, item)
        document["series"].append(
            {
                "role": item.role,
                "symbol": item.symbol,
                "manifest_sha256": written.manifest_sha256,
                "manifest": written.manifest,
                "parts": [base64.b64encode(part).decode("ascii") for part in written.parts],
                "statistics": {
                    "train": item.statistics("train").document(),
                    "validation": item.statistics("validation").document(),
                },
            }
        )
    json.dump(document, sys.stdout, indent=2, sort_keys=True)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
