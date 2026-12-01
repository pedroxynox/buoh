"""Las reglas de ADR-0022 §4 en cada punto (`buoh_research.rules`).

Los vectores del evaluador las cubren con sus estrategias; aquí van los casos que ellos no separan:
una hora o un día de la semana fuera de la entrada, el instante que ya no representa un `Date` de
ECMAScript y una referencia a un indicador que la definición no tiene.
"""

from typing import Any

import numpy as np
import pytest

from buoh_research.indicators import IndicatorValues
from buoh_research.rules import MAX_DATE_MS, compute_rules

HOUR = 3_600_000
DAY = 86_400_000
# El 1970-01-05 fue lunes, el día 0 de la semana (ADR-0022 §3).
MONDAY = 4 * DAY


def _definition(
    hours: list[int] | None = None,
    weekdays: list[int] | None = None,
    right: dict[str, Any] | None = None,
) -> dict[str, Any]:
    reference = right or {"kind": "constant", "value": "0"}
    return {
        "entry": {
            "groups": [[{"left": 0, "operator": "gt", "right": reference}]],
            "hours_utc": hours,
            "weekdays_utc": weekdays,
        },
        "exit": None,
    }


def _positive(points: int) -> list[IndicatorValues]:
    return [
        IndicatorValues(
            values=np.ones(points, dtype=np.float64), defined=np.ones(points, dtype=np.bool_)
        )
    ]


def test_la_entrada_solo_en_sus_horas_y_sus_dias() -> None:
    instants = np.array(
        [MONDAY, MONDAY + HOUR, MONDAY + DAY + HOUR, MONDAY + 2 * DAY + HOUR], dtype=np.int64
    )
    rules = compute_rules(_definition(hours=[1], weekdays=[0, 2]), _positive(4), instants)
    assert rules.entry.tolist() == [False, True, False, True]
    assert rules.exit.tolist() == [False, False, False, False]
    rules = compute_rules(_definition(), _positive(4), instants)
    assert rules.entry.tolist() == [True, True, True, True]


@pytest.mark.parametrize(("hours", "weekdays"), [([0], None), (None, [5]), (None, None)])
def test_despues_del_ultimo_date_ninguna_ventana_se_cumple(
    hours: list[int] | None, weekdays: list[int] | None
) -> None:
    # En 8,64·10^15 ms son las 0 del sábado, el día 5. Después, `getUTCHours` da `NaN`, así que una
    # ventana no se cumple; sin
    # ventana, la entrada no lo mira.
    instants = np.array([MAX_DATE_MS, MAX_DATE_MS + 1], dtype=np.int64)
    rules = compute_rules(_definition(hours=hours, weekdays=weekdays), _positive(2), instants)
    expected = [True, True] if hours is None and weekdays is None else [True, False]
    assert rules.entry.tolist() == expected


def test_una_referencia_a_un_indicador_que_no_existe_no_se_cumple() -> None:
    instants = np.array([MONDAY], dtype=np.int64)
    definition = _definition(right={"kind": "indicator", "index": 1})
    assert compute_rules(definition, _positive(1), instants).entry.tolist() == [False]
