"""Las reglas de ADR-0022 §4, compiladas con Numba (ADR-0023 §3).

Como los indicadores (`buoh_research.indicators`), se calculan de una vez sobre la serie entera:
en cada punto, si se cumple la regla de entrada y si se cumple la de salida, con los valores de
los indicadores después de ese punto y los del punto anterior. Así las reutiliza cada evento del
evaluador que decide con ese punto, y la búsqueda (PR 4 de ADR-0023) las reutiliza entre las
candidatas que comparten sus condiciones.

Una condición compara en binario64, como `packages/strategy-sdk/src/evaluator.ts`: un indicador
sin definir, o una referencia a un indicador que la definición no tiene, no la cumple; un cruce
necesita también los dos valores del punto anterior, y en el primer punto no se cumple.
"""

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Final

import numpy as np
from numpy.typing import NDArray

from buoh_research.indicators import IndicatorValues, decimal_to_binary64
from buoh_research.jit import compiled

_OPERATORS: Final[Mapping[str, int]] = {
    "gt": 0,
    "gte": 1,
    "lt": 2,
    "lte": 3,
    "crosses_above": 4,
    "crosses_below": 5,
}

_HOUR_MS: Final = 3_600_000
_DAY_MS: Final = 86_400_000
# El último instante que representa un `Date` de ECMAScript: después, `getUTCHours` da `NaN`, y la
# ventana de horas o de días de la semana no se cumple.
MAX_DATE_MS: Final = 8_640_000_000_000_000
# Una referencia a un valor constante, en lugar de a un indicador.
_CONSTANT: Final = -1


@dataclass(frozen=True, slots=True)
class _Conditions:
    """Las condiciones de unos grupos, en arrays: el grupo `g` va de `start[g]` a `start[g + 1]`."""

    left: NDArray[np.int64]
    operator: NDArray[np.int64]
    right: NDArray[np.int64]
    constant: NDArray[np.float64]
    start: NDArray[np.int64]


def _index(value: object, name: str) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or value < 0:
        raise ValueError(f"{name} es el índice de un indicador.")
    return value


def _conditions(groups: Sequence[Sequence[Mapping[str, object]]]) -> _Conditions:
    left: list[int] = []
    operator: list[int] = []
    right: list[int] = []
    constant: list[float] = []
    start = [0]
    for group in groups:
        for condition in group:
            name = condition.get("operator")
            if not isinstance(name, str) or name not in _OPERATORS:
                raise ValueError("El operador de la condición no existe.")
            left.append(_index(condition.get("left"), "La izquierda"))
            operator.append(_OPERATORS[name])
            reference = condition.get("right")
            if not isinstance(reference, Mapping):
                raise ValueError("La derecha de la condición es un indicador o una constante.")
            if reference.get("kind") == "indicator":
                right.append(_index(reference.get("index"), "La derecha"))
                constant.append(0.0)
            elif reference.get("kind") == "constant":
                value = reference.get("value")
                if not isinstance(value, str):
                    raise ValueError("La constante es un decimal canónico.")
                right.append(_CONSTANT)
                constant.append(decimal_to_binary64(value))
            else:
                raise ValueError("La derecha de la condición es un indicador o una constante.")
        start.append(len(left))
    return _Conditions(
        left=np.array(left, dtype=np.int64),
        operator=np.array(operator, dtype=np.int64),
        right=np.array(right, dtype=np.int64),
        constant=np.array(constant, dtype=np.float64),
        start=np.array(start, dtype=np.int64),
    )


@compiled
def _side(
    values: NDArray[np.float64],
    defined: NDArray[np.bool_],
    right: int,
    constant: float,
    point: int,
) -> tuple[bool, float]:
    """El valor de la derecha en un punto: si está definido, y cuál es."""
    if right == _CONSTANT:
        return True, constant
    if right >= values.shape[0] or not defined[right, point]:
        return False, 0.0
    return True, float(values[right, point])


@compiled
def _holds(
    values: NDArray[np.float64],
    defined: NDArray[np.bool_],
    left: int,
    operator: int,
    right: int,
    constant: float,
    point: int,
) -> bool:
    if left >= values.shape[0] or not defined[left, point]:
        return False
    now_defined, now = _side(values, defined, right, constant, point)
    if not now_defined:
        return False
    value = float(values[left, point])
    if operator == 0:
        return value > now
    if operator == 1:
        return value >= now
    if operator == 2:
        return value < now
    if operator == 3:
        return value <= now
    if point == 0 or not defined[left, point - 1]:
        return False
    before_defined, before_right = _side(values, defined, right, constant, point - 1)
    if not before_defined:
        return False
    before = float(values[left, point - 1])
    if operator == 4:
        return before <= before_right and value > now
    return before >= before_right and value < now


@compiled
def _groups_hold(
    values: NDArray[np.float64],
    defined: NDArray[np.bool_],
    left: NDArray[np.int64],
    operator: NDArray[np.int64],
    right: NDArray[np.int64],
    constant: NDArray[np.float64],
    start: NDArray[np.int64],
    points: int,
) -> NDArray[np.bool_]:
    """En cada punto, si se cumple algún grupo: todas sus condiciones, en su orden."""
    out = np.zeros(points, dtype=np.bool_)
    for point in range(points):
        for group in range(start.size - 1):
            holds = True
            for item in range(start[group], start[group + 1]):
                if not _holds(
                    values,
                    defined,
                    left[item],
                    operator[item],
                    right[item],
                    constant[item],
                    point,
                ):
                    holds = False
                    break
            if holds:
                out[point] = True
                break
    return out


@compiled
def _calendar_mask(
    instant_ms: NDArray[np.int64],
    hours: NDArray[np.bool_],
    use_hours: bool,
    weekdays: NDArray[np.bool_],
    use_weekdays: bool,
) -> NDArray[np.bool_]:
    """En cada punto, si su instante está en las horas y en los días de la semana de la entrada.

    0 es el lunes (ADR-0022 §3): el 1970-01-01 fue jueves, el día 3.
    """
    out = np.ones(instant_ms.size, dtype=np.bool_)
    for point in range(instant_ms.size):
        instant = instant_ms[point]
        if (use_hours or use_weekdays) and instant > MAX_DATE_MS:
            out[point] = False
            continue
        outside_hours = use_hours and not hours[(instant // _HOUR_MS) % 24]
        outside_days = use_weekdays and not weekdays[(instant // _DAY_MS + 3) % 7]
        if outside_hours or outside_days:
            out[point] = False
    return out


def _mask(allowed: object, size: int, name: str) -> tuple[NDArray[np.bool_], bool]:
    mask = np.zeros(size, dtype=np.bool_)
    if allowed is None:
        return mask, False
    if not isinstance(allowed, Sequence):
        raise ValueError(f"{name} es una lista o null.")
    for value in allowed:
        if not isinstance(value, int) or isinstance(value, bool) or not 0 <= value < size:
            raise ValueError(f"{name} está fuera de su rango.")
        mask[value] = True
    return mask, True


@dataclass(frozen=True, slots=True)
class RuleSeries:
    """En cada punto de la serie, si se cumple la entrada y si se cumple la salida."""

    entry: NDArray[np.bool_]
    exit: NDArray[np.bool_]


def _matrix(
    indicators: Sequence[IndicatorValues], points: int
) -> tuple[NDArray[np.float64], NDArray[np.bool_]]:
    values = np.zeros((len(indicators), points), dtype=np.float64)
    defined = np.zeros((len(indicators), points), dtype=np.bool_)
    for index, series in enumerate(indicators):
        if series.values.shape != (points,) or series.defined.shape != (points,):
            raise ValueError("Cada indicador tiene un valor por punto de la serie.")
        values[index] = series.values
        defined[index] = series.defined
    return values, defined


def compute_rules(
    definition: Mapping[str, object],
    indicators: Sequence[IndicatorValues],
    instant_ms: NDArray[np.int64],
) -> RuleSeries:
    """La entrada y la salida de una definición ya validada, en cada punto de la serie.

    `indicators` son los de la definición, en su orden, sobre la serie cuyos instantes son
    `instant_ms`. Sin salida (`exit` null), la salida no se cumple nunca.
    """
    points = int(instant_ms.size)
    values, defined = _matrix(indicators, points)
    entry = definition.get("entry")
    if not isinstance(entry, Mapping):
        raise ValueError("La definición no tiene entrada.")
    groups = entry.get("groups")
    if not isinstance(groups, Sequence):
        raise ValueError("La entrada tiene sus grupos de condiciones.")
    found = _conditions(groups)
    holds = _groups_hold(
        values,
        defined,
        found.left,
        found.operator,
        found.right,
        found.constant,
        found.start,
        points,
    )
    hours, use_hours = _mask(entry.get("hours_utc"), 24, "hours_utc")
    weekdays, use_weekdays = _mask(entry.get("weekdays_utc"), 7, "weekdays_utc")
    calendar = _calendar_mask(instant_ms, hours, use_hours, weekdays, use_weekdays)
    exit_rule = definition.get("exit")
    if exit_rule is None:
        exits = np.zeros(points, dtype=np.bool_)
    else:
        if not isinstance(exit_rule, Mapping) or not isinstance(
            exit_rule.get("conditions"), Sequence
        ):
            raise ValueError("La salida tiene sus condiciones.")
        conditions = exit_rule["conditions"]
        found = _conditions([conditions])
        exits = _groups_hold(
            values,
            defined,
            found.left,
            found.operator,
            found.right,
            found.constant,
            found.start,
            points,
        )
    return RuleSeries(entry=holds & calendar, exit=exits)
