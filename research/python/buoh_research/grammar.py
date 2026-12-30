"""Las candidatas de la búsqueda: la gramática de ADR-0022 que recorre una `ResearchSearchSpec`
(PR 4c de ADR-0023 §14).

Una candidata son sus elecciones (`Choices`), que se escriben como su genoma en la lista
(`ResearchCandidateRow.genome`), y de ellas sale su `StrategyDefinition`. Las elecciones se
ponen antes en su forma canónica (`canonical`), que cumple las reglas entre campos de ADR-0022 §9
(`semantic_errors`, el `semanticErrors` de `packages/contracts`): sin indicadores repetidos ni sin
usar, con los indicadores, las condiciones y los grupos en el orden de su JCS, y con dos
indicadores de la misma unidad, el de la izquierda antes en la lista. Así unas mismas reglas dan
siempre el mismo genoma, y una candidata repetida se reconoce por él.

La codificación es la de la versión 1.0.0 del motor, y la 1.1.0 (`ENGINE_VERSION`) no la cambia:

- cada número es su distancia al mínimo de su rango en la búsqueda: `n`, los centavos del stop
  loss y del take profit, la duración máxima y las señales;
- `k`, el tipo de contrato, el multiplicador y la duración del sube/baja, por su lugar en su lista;
- una constante, por su nivel: 21 niveles, del mínimo al máximo de su rango, a un 5 % del ancho
  del rango cada uno, que es el paso de sus vecinas (ADR-0025 §4);
- la antigüedad máxima de los datos, por su nivel: `AGE_LEVELS` niveles del mínimo al máximo,
  porque cambia los eventos y cada valor sería otro grupo del bucle compilado;
- las horas y los días de la entrada, como máscaras de bits, 0 sin ventana.

Desde la versión 1.1.0, un multiplicador con stop loss y take profit solo es una candidata si su
take profit es al menos la mitad de su stop loss (`canonical`; ADR-0023 §6, precisión del PR de la
búsqueda y la agenda): las demás no se sacan al azar, no salen de una mutación ni de un cruce, y
Optuna las da por fallidas.
"""

import itertools
import json
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from fractions import Fraction
from typing import Any, Final, Literal

import numpy as np

from buoh_research.contracts import canonical_json

#: La versión del motor, que va en la especificación de cada búsqueda (`versions.engine`). La 1.1.0
#: cambia cómo elige la búsqueda (ADR-0023 §6, precisión del PR de la búsqueda y la agenda).
ENGINE_VERSION: Final = "1.1.0"

# ---------------------------------------------------------------------------------------------
# La gramática de `StrategyDefinition` 1.0.0 (`packages/contracts/src/strategy-definition.ts`)

TIMEFRAMES: Final = ("tick", "5s", "15s", "1m", "5m", "15m", "60m")
CANDLE_TIMEFRAMES: Final = ("1m", "5m", "15m", "60m")
OPERATORS: Final = ("crosses_above", "crosses_below", "gt", "gte", "lt", "lte")
# Con dos indicadores, el de la izquierda va antes en la lista: se escribe con el contrario.
_MIRROR: Final = {
    "crosses_above": "crosses_below",
    "crosses_below": "crosses_above",
    "gt": "lt",
    "gte": "lte",
    "lt": "gt",
    "lte": "gte",
}
UNITS: Final[Mapping[str, str]] = {
    "atr": "price_move",
    "bollinger_pct": "unitless",
    "ema": "price",
    "highest": "price",
    "hour_utc": "hour",
    "lowest": "price",
    "price": "price",
    "return": "fraction",
    "rsi": "rsi",
    "sma": "price",
    "volatility": "fraction",
    "weekday_utc": "weekday",
    "zscore": "unitless",
}
_CONSTANT_RANGES: Final[Mapping[str, tuple[int, int]]] = {
    "hour_utc": (0, 23),
    "rsi": (0, 100),
    "weekday_utc": (0, 6),
}

type Duration = tuple[int, Literal["m", "s", "t"]]


@dataclass(frozen=True, slots=True)
class Market:
    candles: bool
    ticks: bool
    multipliers: tuple[int, ...]
    durations: tuple[Duration, ...]


_FOREX_DURATIONS: Final[tuple[Duration, ...]] = ((15, "m"), (60, "m"), (240, "m"))
_METAL_DURATIONS: Final[tuple[Duration, ...]] = ((5, "m"), *_FOREX_DURATIONS)
_FOREX_MULTIPLIERS: Final = (50, 100, 150, 250, 500)

MARKETS: Final[Mapping[str, Market]] = {
    "R_100": Market(
        False,
        True,
        (40, 100, 200, 300, 400),
        ((5, "t"), (15, "s"), (1, "m"), (5, "m"), *_FOREX_DURATIONS),
    ),
    "cryBTCUSD": Market(True, False, (50, 100, 150, 200, 300), ()),
    "cryETHUSD": Market(True, False, (50, 100, 150, 200), ()),
    "frxEURUSD": Market(True, False, _FOREX_MULTIPLIERS, _FOREX_DURATIONS),
    "frxGBPUSD": Market(True, False, _FOREX_MULTIPLIERS, _FOREX_DURATIONS),
    "frxUSDJPY": Market(True, False, _FOREX_MULTIPLIERS, _FOREX_DURATIONS),
    "frxXAGUSD": Market(True, False, _FOREX_MULTIPLIERS, _METAL_DURATIONS),
    "frxXAUUSD": Market(True, True, _FOREX_MULTIPLIERS, _METAL_DURATIONS),
}

# ---------------------------------------------------------------------------------------------
# Las reglas entre campos (ADR-0022 §9)

type Path = tuple[int | str, ...]


@dataclass(frozen=True, slots=True)
class DefinitionError:
    code: str
    path: Path


def _jcs(value: object) -> str:
    return canonical_json(value).decode("utf-8")


def _utf16(text: str) -> bytes:
    """Para comparar en unidades UTF-16, como el `<` de JavaScript."""
    return text.encode("utf-16-be", "surrogatepass")


def _compare_canonical(left: object, right: object) -> int:
    a, b = _utf16(_jcs(left)), _utf16(_jcs(right))
    return 0 if a == b else (-1 if a < b else 1)


def _compare_decimal_to_integer(value: str, integer: int) -> int:
    scaled = Fraction(value)
    return 0 if scaled == integer else (-1 if scaled < integer else 1)


def _condition_errors(
    definition: Mapping[str, Any], condition: Mapping[str, Any], path: Path, used: set[int]
) -> list[DefinitionError]:
    errors: list[DefinitionError] = []
    indicators: Sequence[Mapping[str, Any]] = definition["indicators"]
    left_index: int = condition["left"]
    left = indicators[left_index] if left_index < len(indicators) else None
    if left is None:
        errors.append(DefinitionError("indicator_reference_invalid", (*path, "left")))
    else:
        used.add(left_index)
    right = condition["right"]
    if right["kind"] == "indicator":
        index: int = right["index"]
        other = indicators[index] if index < len(indicators) else None
        if other is None:
            errors.append(DefinitionError("indicator_reference_invalid", (*path, "right", "index")))
        else:
            used.add(index)
            if left is not None and left_index >= index:
                errors.append(DefinitionError("not_canonical", path))
            if left is not None and UNITS[left["indicator"]] != UNITS[other["indicator"]]:
                errors.append(DefinitionError("unit_mismatch", (*path, "right")))
        return errors
    if left is None:
        return errors
    if UNITS[left["indicator"]] == "price":
        errors.append(DefinitionError("constant_not_allowed", (*path, "right")))
        return errors
    bounds = _CONSTANT_RANGES.get(left["indicator"])
    if bounds is not None and (
        _compare_decimal_to_integer(right["value"], bounds[0]) < 0
        or _compare_decimal_to_integer(right["value"], bounds[1]) > 0
    ):
        errors.append(DefinitionError("constant_out_of_range", (*path, "right", "value")))
    return errors


def _order_errors(values: Sequence[object], path: Path) -> list[DefinitionError]:
    return [
        DefinitionError("not_canonical", (*path, index))
        for index in range(1, len(values))
        if _compare_canonical(values[index - 1], values[index]) >= 0
    ]


def _duration_ms(duration: Mapping[str, Any]) -> int | None:
    unit = duration["duration_unit"]
    if unit == "t":
        return None
    return int(duration["duration"]) * (1000 if unit == "s" else 60_000)


def _path_key(error: DefinitionError) -> tuple[tuple[tuple[int, int | bytes], ...], int, str]:
    """El orden de `compareErrors`: los índices por su número antes que los nombres, los nombres
    en unidades UTF-16, una ruta antes que las que la continúan y después el código."""
    parts = tuple((0, part) if isinstance(part, int) else (1, _utf16(part)) for part in error.path)
    return parts, len(error.path), error.code


def semantic_errors(definition: Mapping[str, Any]) -> list[DefinitionError]:
    """Los errores de las reglas entre campos de una definición que ya cumple su JSON Schema, en
    el orden y sin las repeticiones de `validateStrategyDefinition`."""
    errors: list[DefinitionError] = []
    market = definition["market"]
    contract = definition["contract"]
    known = MARKETS[market["symbol"]]
    ticks = market["data"] == "ticks"
    if not (known.ticks if ticks else known.candles):
        errors.append(DefinitionError("symbol_not_supported", ("market", "symbol")))
    if not ticks and market["timeframe"] not in CANDLE_TIMEFRAMES:
        errors.append(DefinitionError("timeframe_not_supported", ("market", "timeframe")))

    indicators = definition["indicators"]
    for index in range(1, len(indicators)):
        order = _compare_canonical(indicators[index - 1], indicators[index])
        if order >= 0:
            code = "duplicate_indicator" if order == 0 else "not_canonical"
            errors.append(DefinitionError(code, ("indicators", index)))
    entry = definition["entry"]
    errors.extend(_order_errors(entry["groups"], ("entry", "groups")))
    for index, group in enumerate(entry["groups"]):
        errors.extend(_order_errors(group, ("entry", "groups", index)))
    exit_ = definition["exit"]
    if exit_ is not None:
        errors.extend(_order_errors(exit_["conditions"], ("exit", "conditions")))

    used: set[int] = set()
    for group_index, group in enumerate(entry["groups"]):
        for condition_index, condition in enumerate(group):
            errors.extend(
                _condition_errors(
                    definition, condition, ("entry", "groups", group_index, condition_index), used
                )
            )
    if exit_ is not None:
        for condition_index, condition in enumerate(exit_["conditions"]):
            errors.extend(
                _condition_errors(
                    definition, condition, ("exit", "conditions", condition_index), used
                )
            )
    errors.extend(
        DefinitionError("unused_indicator", ("indicators", index))
        for index in range(len(indicators))
        if index not in used
    )

    for field in ("hours_utc", "weekdays_utc"):
        values = entry[field]
        if values is not None and any(b <= a for a, b in itertools.pairwise(values)):
            errors.append(DefinitionError("window_invalid", ("entry", field)))

    up = contract["contract_type"] in ("MULTUP", "CALL")
    if up != (definition["side"] == "up"):
        errors.append(DefinitionError("side_contract_mismatch", ("contract", "contract_type")))

    if "multiplier" in contract:
        if contract["multiplier"] not in known.multipliers:
            errors.append(DefinitionError("multiplier_not_accepted", ("contract", "multiplier")))
        stop_loss = contract["stop_loss"]
        if stop_loss is not None and _compare_decimal_to_integer(stop_loss, 10) >= 0:
            errors.append(DefinitionError("limit_out_of_range", ("contract", "stop_loss")))
    else:
        duration = contract["duration"]
        if exit_ is not None:
            errors.append(DefinitionError("exit_not_allowed", ("exit",)))
        if not known.durations:
            errors.append(DefinitionError("contract_not_allowed", ("contract", "contract_type")))
        elif (duration["duration"], duration["duration_unit"]) not in known.durations:
            errors.append(DefinitionError("duration_not_quoted", ("contract", "duration")))
        milliseconds = _duration_ms(duration)
        expiry = definition["signals"]["signal_expiry_ms"]
        if expiry > duration["duration"] * 1000 if milliseconds is None else expiry >= milliseconds:
            errors.append(
                DefinitionError("signal_expiry_too_long", ("signals", "signal_expiry_ms"))
            )

    if _compare_decimal_to_integer(definition["position"]["max_drawdown_percent"], 50) > 0:
        errors.append(DefinitionError("limit_out_of_range", ("position", "max_drawdown_percent")))
    if definition["execution_mode"] == "shadow" and not ticks:
        errors.append(DefinitionError("shadow_requires_ticks", ("execution_mode",)))
    if (definition["execution_mode"] == "shadow") != (definition["promoted_from"] is not None):
        errors.append(DefinitionError("promotion_reference_invalid", ("promoted_from",)))

    unique = list({(error.code, json.dumps(error.path)): error for error in errors}.values())
    return sorted(unique, key=_path_key)


# ---------------------------------------------------------------------------------------------
# Las elecciones de una candidata


@dataclass(frozen=True, slots=True)
class Indicator:
    # El lugar del indicador en `grammar.indicators` de la especificación.
    kind: int
    # `n` menos el mínimo de su rango, o 0 sin `n`.
    n: int
    # El lugar de `k` en la lista de la especificación, o 0 sin `k`.
    k: int


@dataclass(frozen=True, slots=True)
class Condition:
    left: int
    # El lugar del operador en `grammar.operators`.
    operator: int
    # El indicador de la derecha, o `None` con una constante.
    right: int | None
    # El nivel de la constante, o 0 con un indicador.
    constant: int


type Group = tuple[Condition, ...]


@dataclass(frozen=True, slots=True)
class Choices:
    timeframe: int
    # El lugar del lado en `grammar.sides`.
    side: int
    # 0, un multiplicador; 1, un sube/baja.
    category: int
    # El lugar del multiplicador o de la duración en la lista de la especificación.
    option: int
    stop_loss: int
    take_profit: int
    max_duration: int
    signal_expiry: int
    min_gap: int
    max_entries: int
    data_age: int
    hours: int
    weekdays: int
    indicators: tuple[Indicator, ...]
    groups: tuple[Group, ...]
    exit: Group | None


@dataclass(frozen=True, slots=True)
class Site:
    """Un valor que puede cambiar: su campo de `Choices` o su lugar (el indicador, o el grupo y
    la condición, con la salida después de los grupos de la entrada) y cuántos valores tiene."""

    name: str
    first: int
    second: int
    count: int


def _condition_groups(choices: Choices) -> tuple[Group, ...]:
    """Los grupos de la entrada y, después, la salida, si la hay."""
    return choices.groups if choices.exit is None else (*choices.groups, choices.exit)


def _with_raw_value(choices: Choices, site: Site, value: int) -> Choices:
    match site.name:
        case "n" | "k":
            indicators = list(choices.indicators)
            field: dict[str, Any] = {site.name: value}
            indicators[site.first] = replace(indicators[site.first], **field)
            return replace(choices, indicators=tuple(indicators))
        case "operator" | "constant":
            groups = [list(group) for group in _condition_groups(choices)]
            changed: dict[str, Any] = {site.name: value}
            groups[site.first][site.second] = replace(groups[site.first][site.second], **changed)
            entry = tuple(tuple(group) for group in groups[: len(choices.groups)])
            exit_ = tuple(groups[-1]) if choices.exit is not None else None
            return replace(choices, groups=entry, exit=exit_)
        case _:
            other: dict[str, Any] = {site.name: value}
            return replace(choices, **other)


MULTIPLIER: Final = 0
CALLPUT: Final = 1
CONSTANT_LEVELS: Final = 21
AGE_LEVELS: Final = 4
_HOURS_FULL: Final = (1 << 24) - 1
_WEEKDAYS_FULL: Final = (1 << 7) - 1


def _decimal_text(value: Fraction) -> str | None:
    """Un decimal exacto en su escritura canónica, o `None` si no tiene una finita."""
    denominator = value.denominator
    twos = fives = 0
    while denominator % 2 == 0:
        denominator //= 2
        twos += 1
    while denominator % 5 == 0:
        denominator //= 5
        fives += 1
    if denominator != 1:
        return None
    places = max(twos, fives)
    units = value * 10**places
    assert units.denominator == 1
    digits = str(abs(units.numerator)).rjust(places + 1, "0")
    whole, fraction = (digits[:-places], digits[-places:].rstrip("0")) if places else (digits, "")
    text = f"{whole}.{fraction}" if fraction else whole
    return f"-{text}" if units.numerator < 0 else text


def _cents(amount: str) -> int:
    value = Fraction(amount) * 100
    if value.denominator != 1:
        raise ValueError("Un importe tiene como mucho dos decimales.")
    return value.numerator


@dataclass(frozen=True, slots=True)
class Role:
    """Lo que cambia de una serie a otra: su mercado y, en el control de R_100, el multiplicador o
    la duración más cercanos a los de la búsqueda (ADR-0023 §6)."""

    symbol: str
    data: Literal["ticks", "deriv_candles"]
    quality_profile_id: str
    quality_profile_sha256: str
    multipliers: tuple[int, ...]
    durations: tuple[Duration, ...]


def _nearest(values: Sequence[int], target: int) -> int:
    """El más cercano; con dos a la misma distancia, el menor."""
    return min(values, key=lambda value: (abs(value - target), value))


def _duration_scale(duration: Duration) -> tuple[bool, int]:
    count, unit = duration
    return unit == "t", count * {"t": 1, "s": 1000, "m": 60_000}[unit]


class Grammar:
    """La parte de la gramática que recorre una búsqueda, con sus listas y sus niveles."""

    def __init__(self, spec: Mapping[str, Any]) -> None:
        grammar = spec["grammar"]
        self.spec = spec
        self.timeframes: tuple[str, ...] = tuple(grammar["timeframes"])
        self.indicators: tuple[Mapping[str, Any], ...] = tuple(grammar["indicators"])
        self.max_indicators: int = grammar["max_indicators"]
        self.operators: tuple[str, ...] = tuple(grammar["operators"])
        self.max_groups: int = grammar["max_groups"]
        self.max_conditions: int = grammar["max_conditions_per_group"]
        self.sides: tuple[str, ...] = tuple(grammar["sides"])
        self.entry_hours: bool = grammar["entry_hours"]
        self.entry_weekdays: bool = grammar["entry_weekdays"]
        self.multiplier: Mapping[str, Any] | None = grammar["multiplier"]
        self.callput: Mapping[str, Any] | None = grammar["callput"]
        self.categories: tuple[int, ...] = tuple(
            category
            for category, present in ((MULTIPLIER, self.multiplier), (CALLPUT, self.callput))
            if present is not None
        )
        self.max_drawdown_percent: str = grammar["max_drawdown_percent"]
        self.signal_expiry = _range(grammar["signal_expiry_ms"])
        self.min_gap = _range(grammar["min_seconds_between_entries"])
        self.max_entries = _range(grammar["max_entries_per_day"])
        low, high = _range(grammar["max_data_age_ms"])
        self.data_ages: tuple[int, ...] = tuple(
            sorted({low + (high - low) * level // (AGE_LEVELS - 1) for level in range(AGE_LEVELS)})
        )
        self.constants: dict[str, tuple[str, ...]] = {}
        for item in grammar["constants"]:
            minimum, maximum = Fraction(item["min"]), Fraction(item["max"])
            levels = 1 if minimum == maximum else CONSTANT_LEVELS
            texts = []
            for level in range(levels):
                text = _decimal_text(minimum + (maximum - minimum) * level / (levels - 1 or 1))
                # Un nivel que no cabe en los 40 caracteres de una constante no se usa.
                if text is None or len(text) > 40:
                    raise ValueError("Un nivel de una constante no cabe en StrategyDefinition.")
                texts.append(text)
            self.constants[item["indicator"]] = tuple(texts)
        if self.multiplier is not None:
            self.multipliers: tuple[int, ...] = tuple(self.multiplier["multipliers"])
            self.stop_loss = _amount_range(self.multiplier["stop_loss"])
            self.take_profit = _amount_range(self.multiplier["take_profit"])
            if (
                self.stop_loss is not None
                and self.take_profit is not None
                and not _take_profit_fits(self.stop_loss[0], self.take_profit[1])
            ):
                raise ValueError(
                    "Ningún take profit de la gramática llega a la mitad de su stop loss más bajo."
                )
            self.max_duration = _range(self.multiplier["max_duration_ms"])
            self.exit_rules: bool = self.multiplier["exit_rules"]
        if self.callput is not None:
            self.durations: tuple[Duration, ...] = tuple(
                (item["duration"], item["duration_unit"]) for item in self.callput["durations"]
            )

    # -- Las series

    def role(
        self, role: str, symbol: str, quality_profile_id: str, quality_profile_sha256: str
    ) -> Role:
        market = self.spec["market"]
        multipliers = self.multipliers if self.multiplier is not None else ()
        durations = self.durations if self.callput is not None else ()
        if role == "r_100":
            known = MARKETS["R_100"]
            multipliers = tuple(_nearest(known.multipliers, value) for value in multipliers)
            durations = tuple(_nearest_duration(known.durations, value) for value in durations)
        return Role(
            symbol=symbol,
            data=market["data"],
            quality_profile_id=quality_profile_id,
            quality_profile_sha256=quality_profile_sha256,
            multipliers=multipliers,
            durations=durations,
        )

    # -- Lo que sale de cada elección

    def indicator(self, item: Indicator) -> dict[str, Any]:
        spec = self.indicators[item.kind]
        document: dict[str, Any] = {"indicator": spec["indicator"]}
        if spec["n"] is not None:
            document["n"] = spec["n"]["min"] + item.n
        if spec["k"] is not None:
            document["k"] = spec["k"][item.k]
        return document

    def unit(self, item: Indicator) -> str:
        return UNITS[self.indicators[item.kind]["indicator"]]

    def constant_levels(self, item: Indicator) -> tuple[str, ...]:
        """Los niveles de las constantes de un indicador; ninguno si no se compara con una."""
        name = self.indicators[item.kind]["indicator"]
        if UNITS[name] == "price":
            return ()
        return self.constants.get(name, ())

    def condition(self, item: Condition, indicators: Sequence[Indicator]) -> dict[str, Any]:
        right: dict[str, Any]
        if item.right is None:
            right = {
                "kind": "constant",
                "value": self.constant_levels(indicators[item.left])[item.constant],
            }
        else:
            right = {"kind": "indicator", "index": item.right}
        return {"left": item.left, "operator": self.operators[item.operator], "right": right}

    def option_limit(self, choices: Choices) -> int | None:
        """El tope de `signal_expiry_ms` de un sube/baja (ADR-0022 §9), o `None`."""
        if choices.category != CALLPUT:
            return None
        ticks, magnitude = _duration_scale(self.durations[choices.option])
        return magnitude * 1000 if ticks else magnitude - 1

    # -- La forma canónica

    def canonical(self, choices: Choices) -> Choices | None:
        """Las elecciones en su forma canónica, o `None` si no dan una definición válida."""
        if not 0 <= choices.timeframe < len(self.timeframes):
            return None
        if not 0 <= choices.side < len(self.sides) or choices.category not in self.categories:
            return None
        if self.spec["market"]["data"] == "deriv_candles" and (
            self.timeframes[choices.timeframe] not in CANDLE_TIMEFRAMES
        ):
            return None
        zero: dict[str, Any] = {}
        if choices.category == MULTIPLIER:
            if not 0 <= choices.option < len(self.multipliers):
                return None
            for name, bounds in (("stop_loss", self.stop_loss), ("take_profit", self.take_profit)):
                value = getattr(choices, name)
                if bounds is None:
                    zero[name] = 0
                elif not 0 <= value <= bounds[1] - bounds[0]:
                    return None
            if (
                self.stop_loss is not None
                and self.take_profit is not None
                and not _take_profit_fits(
                    self.stop_loss[0] + choices.stop_loss, self.take_profit[0] + choices.take_profit
                )
            ):
                return None
            if not 0 <= choices.max_duration <= self.max_duration[1] - self.max_duration[0]:
                return None
            if not self.exit_rules:
                zero["exit"] = None
        else:
            if not 0 <= choices.option < len(self.durations):
                return None
            zero.update(stop_loss=0, take_profit=0, max_duration=0, exit=None)
        choices = replace(choices, **zero)
        expiry_limit = self.option_limit(choices)
        expiry = self.signal_expiry[0] + choices.signal_expiry
        if not 0 <= choices.signal_expiry <= self.signal_expiry[1] - self.signal_expiry[0] or (
            expiry_limit is not None and expiry > expiry_limit
        ):
            return None
        if not 0 <= choices.min_gap <= self.min_gap[1] - self.min_gap[0]:
            return None
        if not 0 <= choices.max_entries <= self.max_entries[1] - self.max_entries[0]:
            return None
        if not 0 <= choices.data_age < len(self.data_ages):
            return None
        hours = choices.hours if self.entry_hours else 0
        weekdays = choices.weekdays if self.entry_weekdays else 0
        if not 0 <= hours <= _HOURS_FULL or not 0 <= weekdays <= _WEEKDAYS_FULL:
            return None
        hours = 0 if hours == _HOURS_FULL else hours
        weekdays = 0 if weekdays == _WEEKDAYS_FULL else weekdays

        indicators, groups, exit_ = self._canonical_rules(choices)
        if indicators is None or groups is None:
            return None
        return replace(
            choices,
            hours=hours,
            weekdays=weekdays,
            indicators=indicators,
            groups=groups,
            exit=exit_,
        )

    def _canonical_indicator(self, item: Indicator) -> Indicator | None:
        if not 0 <= item.kind < len(self.indicators):
            return None
        spec = self.indicators[item.kind]
        n = item.n if spec["n"] is not None else 0
        if spec["n"] is not None and not 0 <= n <= spec["n"]["max"] - spec["n"]["min"]:
            return None
        k = item.k if spec["k"] is not None else 0
        if spec["k"] is not None and not 0 <= k < len(spec["k"]):
            return None
        return Indicator(item.kind, n, k)

    def _canonical_rules(
        self, choices: Choices
    ) -> tuple[tuple[Indicator, ...] | None, tuple[Group, ...] | None, Group | None]:
        slots = [self._canonical_indicator(item) for item in choices.indicators]
        if any(item is None for item in slots):
            return None, None, None
        present = [item for item in slots if item is not None]
        conditions = [item for group in choices.groups for item in group]
        conditions += list(choices.exit or ())
        used: set[int] = set()
        for item in conditions:
            if not 0 <= item.left < len(present):
                return None, None, None
            used.add(item.left)
            if item.right is not None:
                if not 0 <= item.right < len(present):
                    return None, None, None
                used.add(item.right)
        # Sin repetidos ni sin usar, en el orden de su JCS.
        documents = {index: self.indicator(present[index]) for index in sorted(used)}
        unique: dict[str, int] = {}
        for index in sorted(used):
            unique.setdefault(_jcs(documents[index]), index)
        ordered = sorted(unique, key=_utf16)
        if not 1 <= len(ordered) <= self.max_indicators:
            return None, None, None
        place = {text: position for position, text in enumerate(ordered)}
        remap = {index: place[_jcs(documents[index])] for index in used}
        indicators = tuple(present[unique[text]] for text in ordered)

        def condition(item: Condition) -> Condition | None:
            if not 0 <= item.operator < len(self.operators):
                return None
            left = remap[item.left]
            if item.right is None:
                levels = self.constant_levels(indicators[left])
                if not 0 <= item.constant < len(levels):
                    return None
                return Condition(left, item.operator, None, item.constant)
            right = remap[item.right]
            if left == right or self.unit(indicators[left]) != self.unit(indicators[right]):
                return None
            if left < right:
                return Condition(left, item.operator, right, 0)
            mirrored = _MIRROR[self.operators[item.operator]]
            if mirrored not in self.operators:
                return None
            return Condition(right, self.operators.index(mirrored), left, 0)

        def group(items: Sequence[Condition]) -> Group | None:
            canonical = [condition(item) for item in items]
            if not canonical or any(item is None for item in canonical):
                return None
            by_text = {
                _jcs(self.condition(item, indicators)): item
                for item in canonical
                if item is not None
            }
            ordered_group = tuple(by_text[text] for text in sorted(by_text, key=_utf16))
            return ordered_group if len(ordered_group) <= self.max_conditions else None

        groups = [group(items) for items in choices.groups]
        if not groups or any(item is None for item in groups):
            return None, None, None
        by_group = {
            _jcs([self.condition(item, indicators) for item in grouped]): grouped
            for grouped in groups
            if grouped is not None
        }
        entry = tuple(by_group[text] for text in sorted(by_group, key=_utf16))
        if len(entry) > self.max_groups:
            return None, None, None
        exit_: Group | None = None
        if choices.exit is not None:
            exit_ = group(choices.exit)
            if exit_ is None:
                return None, None, None
        return indicators, entry, exit_

    # -- La definición

    def definition(
        self,
        choices: Choices,
        role: Role,
        *,
        search_id: str,
        candidate_number: int,
        responsible: str,
    ) -> dict[str, Any]:
        """La `StrategyDefinition` de unas elecciones canónicas en una serie."""
        side = self.sides[choices.side]
        contract: dict[str, Any]
        if choices.category == MULTIPLIER:
            contract = {
                "contract_type": "MULTUP" if side == "up" else "MULTDOWN",
                "max_duration_ms": self.max_duration[0] + choices.max_duration,
                "multiplier": role.multipliers[choices.option],
                "stop_loss": _amount_text(self.stop_loss, choices.stop_loss),
                "take_profit": _amount_text(self.take_profit, choices.take_profit),
            }
        else:
            count, unit = role.durations[choices.option]
            contract = {
                "contract_type": "CALL" if side == "up" else "PUT",
                "duration": {"duration": count, "duration_unit": unit},
            }
        indicators = choices.indicators
        definition = {
            "contract": contract,
            "data_policy": {"max_data_age_ms": self.data_ages[choices.data_age]},
            "description": (
                f"Candidata {candidate_number} de la búsqueda {search_id} del motor de "
                "investigación."
            ),
            "entry": {
                "groups": [
                    [self.condition(item, indicators) for item in group] for group in choices.groups
                ],
                "hours_utc": _bits(choices.hours, 24),
                "weekdays_utc": _bits(choices.weekdays, 7),
            },
            "execution_mode": "disabled",
            "exit": None
            if choices.exit is None
            else {"conditions": [self.condition(item, indicators) for item in choices.exit]},
            "indicator_library_version": "1.0.0",
            "indicators": [self.indicator(item) for item in indicators],
            "market": {
                "data": role.data,
                "quality_profile_id": role.quality_profile_id,
                "quality_profile_sha256": role.quality_profile_sha256,
                "source": "deriv_options",
                "symbol": role.symbol,
                "timeframe": self.timeframes[choices.timeframe],
            },
            "origin": {
                "candidate_number": candidate_number,
                "kind": "research_engine",
                "search_id": search_id,
            },
            "position": {
                "currency": "USD",
                "initial_capital": "1000",
                "max_drawdown_percent": self.max_drawdown_percent,
                "stake": "10",
            },
            "promoted_from": None,
            "responsible": responsible,
            "semantic_version": "1.0.0",
            "side": side,
            "signals": {
                "max_entries_per_day": self.max_entries[0] + choices.max_entries,
                "min_seconds_between_entries": self.min_gap[0] + choices.min_gap,
                "signal_expiry_ms": self.signal_expiry[0] + choices.signal_expiry,
            },
            "strategy_id": strategy_id(search_id, candidate_number),
            "strategy_schema_version": "1.0.0",
        }
        # La forma canónica las cumple: un error aquí es un fallo del motor, no de la candidata.
        errors = semantic_errors(definition)
        if errors:
            raise ValueError(
                "La candidata no cumple las reglas entre campos: "
                + ", ".join(f"{error.code} en {'/'.join(map(str, error.path))}" for error in errors)
                + "."
            )
        return definition

    def role_option(self, choices: Choices, role: Role) -> int:
        """El primer lugar con el mismo multiplicador o la misma duración en la serie: en el
        control de R_100, dos de la búsqueda pueden dar el mismo, y la candidata es la misma."""
        values: Sequence[object] = (
            role.multipliers if choices.category == MULTIPLIER else role.durations
        )
        return values.index(values[choices.option])

    # -- Los valores que cambian una mutación y el afinado

    def sites(self, choices: Choices, *, operators: bool) -> list[Site]:
        """Lo que puede cambiar de unas elecciones canónicas sin cambiar su estructura, con más
        de un valor: los parámetros (`n`, `k`, las constantes, el multiplicador o la duración,
        los importes, la duración máxima, las señales y la antigüedad máxima) y, con
        `operators`, los operadores, que cambian la estructura (ADR-0023 §6)."""
        out: list[Site] = []
        for index, item in enumerate(choices.indicators):
            spec = self.indicators[item.kind]
            if spec["n"] is not None:
                out.append(Site("n", index, 0, spec["n"]["max"] - spec["n"]["min"] + 1))
            if spec["k"] is not None:
                out.append(Site("k", index, 0, len(spec["k"])))
        for group_index, group in enumerate(_condition_groups(choices)):
            for index, condition in enumerate(group):
                if operators:
                    out.append(Site("operator", group_index, index, len(self.operators)))
                if condition.right is None:
                    levels = self.constant_levels(choices.indicators[condition.left])
                    out.append(Site("constant", group_index, index, len(levels)))
        if choices.category == MULTIPLIER:
            out.append(Site("option", 0, 0, len(self.multipliers)))
            for name in ("stop_loss", "take_profit"):
                bounds = getattr(self, name)
                if bounds is not None:
                    out.append(Site(name, 0, 0, bounds[1] - bounds[0] + 1))
            out.append(Site("max_duration", 0, 0, self.max_duration[1] - self.max_duration[0] + 1))
        else:
            out.append(Site("option", 0, 0, len(self.durations)))
        for name in ("signal_expiry", "min_gap", "max_entries"):
            bounds = getattr(self, name)
            out.append(Site(name, 0, 0, bounds[1] - bounds[0] + 1))
        out.append(Site("data_age", 0, 0, len(self.data_ages)))
        return [site for site in out if site.count > 1]

    def with_value(self, choices: Choices, site: Site, value: int) -> Choices | None:
        """Las elecciones con `value` en `site`, en su forma canónica, o `None` si no dan una
        definición válida."""
        return self.with_values(choices, ((site, value),))

    def with_values(self, choices: Choices, values: Sequence[tuple[Site, int]]) -> Choices | None:
        """Como `with_value` con varios valores, todos sobre los lugares de `choices`: la forma
        canónica, que puede reordenar los indicadores y las condiciones, va al final."""
        for site, value in values:
            choices = _with_raw_value(choices, site, value)
        return self.canonical(choices)

    # -- La estructura

    def structure(self, choices: Choices) -> str:
        """Lo que queda de unas elecciones canónicas sin sus valores numéricos (ADR-0025 §4): la
        temporalidad, el lado, el tipo de contrato, si hay ventana de horas o de días, y las
        condiciones por el nombre de sus indicadores, su operador y si comparan con una
        constante. Las de la misma estructura solo cambian sus valores numéricos."""

        def name(index: int) -> str:
            return str(self.indicators[choices.indicators[index].kind]["indicator"])

        def written(item: Condition) -> list[str]:
            operator = self.operators[item.operator]
            if item.right is None:
                return [name(item.left), operator, "constant"]
            # Qué lado va a la izquierda depende del JCS de los indicadores, que cambia con sus
            # parámetros: la estructura toma la escritura menor de las dos.
            return min(
                [name(item.left), operator, name(item.right)],
                [name(item.right), _MIRROR[operator], name(item.left)],
            )

        def conditions(group: Sequence[Condition]) -> list[list[str]]:
            return sorted(written(item) for item in group)

        return _jcs(
            {
                "category": choices.category,
                "entry": sorted(conditions(group) for group in choices.groups),
                "exit": None if choices.exit is None else conditions(choices.exit),
                "hours": choices.hours != 0,
                "side": choices.side,
                "timeframe": choices.timeframe,
                "weekdays": choices.weekdays != 0,
            }
        )


_N_LIMITS: Final[Mapping[str, tuple[int, int] | None]] = {
    "atr": (2, 100),
    "bollinger_pct": (2, 500),
    "ema": (2, 500),
    "highest": (2, 500),
    "hour_utc": None,
    "lowest": (2, 500),
    "price": None,
    "return": (1, 500),
    "rsi": (2, 100),
    "sma": (2, 500),
    "volatility": (2, 500),
    "weekday_utc": None,
    "zscore": (2, 500),
}
_BOLLINGER_K: Final = ("1", "1.5", "2", "2.5", "3")


def _sorted_unique(values: Sequence[Any]) -> bool:
    return all(a < b for a, b in itertools.pairwise(values))


def _ordered_subsequence(values: Sequence[Any], allowed: Sequence[Any]) -> bool:
    positions = [allowed.index(value) if value in allowed else -1 for value in values]
    return all(position >= 0 for position in positions) and _sorted_unique(positions)


def spec_rule_errors(spec: Mapping[str, Any]) -> list[str]:
    """Las reglas entre campos de `researchSearchSpecSchema` (`checkGrammar` y las de la serie, las
    ventanas, Optuna y la semilla), sobre una especificación que ya cumple su JSON Schema: las
    rutas de lo que no cumple, en el orden en que `packages/contracts/src/research.ts` las
    comprueba."""
    errors: list[str] = []
    grammar = spec["grammar"]
    market = spec["market"]
    place = MARKETS[market["symbol"]]
    candles = market["data"] == "deriv_candles"
    if not (place.candles if candles else place.ticks):
        errors.append("market/data")
    order = [TIMEFRAMES.index(item) for item in grammar["timeframes"]]
    if not _sorted_unique(order):
        errors.append("grammar/timeframes")
    if candles and any(item not in CANDLE_TIMEFRAMES for item in grammar["timeframes"]):
        errors.append("grammar/timeframes")
    if not _sorted_unique([item["indicator"] for item in grammar["indicators"]]):
        errors.append("grammar/indicators")
    for index, item in enumerate(grammar["indicators"]):
        limits = _N_LIMITS[item["indicator"]]
        n = item["n"]
        if (limits is None) != (n is None) or (
            limits is not None
            and n is not None
            and not (limits[0] <= n["min"] <= n["max"] <= limits[1])
        ):
            errors.append(f"grammar/indicators/{index}/n")
        k = item["k"]
        if (item["indicator"] == "bollinger_pct") != (k is not None) or (
            k is not None and not _ordered_subsequence(k, _BOLLINGER_K)
        ):
            errors.append(f"grammar/indicators/{index}/k")
    if not _sorted_unique(grammar["operators"]):
        errors.append("grammar/operators")
    searched = {item["indicator"] for item in grammar["indicators"]}
    if not _sorted_unique([item["indicator"] for item in grammar["constants"]]):
        errors.append("grammar/constants")
    for index, item in enumerate(grammar["constants"]):
        low, high = Fraction(item["min"]), Fraction(item["max"])
        bounds = _CONSTANT_RANGES.get(item["indicator"])
        if (
            low > high
            or item["indicator"] not in searched
            or UNITS[item["indicator"]] == "price"
            or (bounds is not None and (low < bounds[0] or high > bounds[1]))
        ):
            errors.append(f"grammar/constants/{index}")
    if not _sorted_unique(grammar["sides"]):
        errors.append("grammar/sides")
    multiplier, callput = grammar["multiplier"], grammar["callput"]
    if multiplier is None and callput is None:
        errors.append("grammar/multiplier")
    if multiplier is not None:
        if not _ordered_subsequence(multiplier["multipliers"], place.multipliers):
            errors.append("grammar/multiplier/multipliers")
        duration = multiplier["max_duration_ms"]
        if duration["min"] > duration["max"]:
            errors.append("grammar/multiplier/max_duration_ms")
        for name in ("stop_loss", "take_profit"):
            bounds_ = multiplier[name]
            if bounds_ is not None and Fraction(bounds_["min"]) > Fraction(bounds_["max"]):
                errors.append(f"grammar/multiplier/{name}")
        if multiplier["stop_loss"] is not None and Fraction(multiplier["stop_loss"]["max"]) >= 10:
            errors.append("grammar/multiplier/stop_loss")
    if callput is not None:
        durations = [(item["duration"], item["duration_unit"]) for item in callput["durations"]]
        if not _ordered_subsequence(durations, place.durations):
            errors.append("grammar/callput/durations")
    if Fraction(grammar["max_drawdown_percent"]) > 50:
        errors.append("grammar/max_drawdown_percent")
    for name in (
        "signal_expiry_ms",
        "min_seconds_between_entries",
        "max_entries_per_day",
        "max_data_age_ms",
    ):
        if grammar[name]["min"] > grammar[name]["max"]:
            errors.append(f"grammar/{name}")

    period, windows = spec["period"], spec["windows"]
    for path, interval in (
        ("period", period),
        ("windows/train", windows["train"]),
        ("windows/validation", windows["validation"]),
    ):
        if not interval["from_utc"] < interval["to_utc"]:
            errors.append(path)
    if (
        windows["train"]["from_utc"] < period["from_utc"]
        or windows["validation"]["from_utc"] < windows["train"]["to_utc"]
        or windows["validation"]["to_utc"] > period["to_utc"]
    ):
        errors.append("windows")
    with_r100 = market["data"] == "ticks" and market["symbol"] == "frxXAUUSD"
    expected = ["market", "shuffled", "r_100"] if with_r100 else ["market", "shuffled"]
    if [item["role"] for item in spec["series"]] != expected:
        errors.append("series")
    for index, item in enumerate(spec["series"]):
        if not _sorted_unique(item["sequences"]):
            errors.append(f"series/{index}/sequences")
        symbol = "R_100" if item["role"] == "r_100" else market["symbol"]
        if item["symbol"] != symbol:
            errors.append(f"series/{index}/symbol")
    if (
        len(spec["series"]) >= 2
        and spec["series"][1]["sequences"] != spec["series"][0]["sequences"]
    ):
        errors.append("series/1/sequences")
    optuna = spec["methods"]["optuna"]
    wanted = ["daily_sharpe"] if optuna["sampler"] == "tpe" else ["daily_sharpe", "max_drawdown"]
    if optuna["objectives"] != wanted:
        errors.append("methods/optuna/objectives")
    if int(spec["seed"]) >= 2**64:
        errors.append("seed")
    return errors


def strategy_id(search_id: str, candidate_number: int) -> str:
    """La familia de una candidata, de su búsqueda y de su número (ADR-0023 §6)."""
    return f"b{search_id.removeprefix('sha256:')[:16]}-{candidate_number}"


def _range(value: Mapping[str, int]) -> tuple[int, int]:
    low, high = int(value["min"]), int(value["max"])
    if low > high:
        raise ValueError("min no puede pasar de max.")
    return low, high


def _amount_range(value: Mapping[str, str] | None) -> tuple[int, int] | None:
    if value is None:
        return None
    low, high = _cents(value["min"]), _cents(value["max"])
    if low > high:
        raise ValueError("min no puede pasar de max.")
    return low, high


def _take_profit_fits(stop_loss_cents: int, take_profit_cents: int) -> bool:
    """Si un take profit llega a la mitad del stop loss, en centavos y sin redondeo (ADR-0023 §6,
    precisión del PR de la búsqueda y la agenda)."""
    return 2 * take_profit_cents >= stop_loss_cents


def _amount_text(bounds: tuple[int, int] | None, offset: int) -> str | None:
    if bounds is None:
        return None
    text = _decimal_text(Fraction(bounds[0] + offset, 100))
    assert text is not None
    return text


def _bits(mask: int, size: int) -> list[int] | None:
    return None if mask == 0 else [bit for bit in range(size) if mask >> bit & 1]


def _nearest_duration(known: Sequence[Duration], target: Duration) -> Duration:
    """La del mismo tipo (ticks o tiempo) más cercana; con dos a la misma distancia, la menor."""
    ticks, magnitude = _duration_scale(target)
    same = [item for item in known if _duration_scale(item)[0] == ticks]
    if not same:
        raise ValueError("R_100 no cotiza esa clase de duración.")
    return min(
        same,
        key=lambda item: (abs(_duration_scale(item)[1] - magnitude), _duration_scale(item)[1]),
    )


# ---------------------------------------------------------------------------------------------
# El genoma

_HEADER: Final = 13


def genome(choices: Choices) -> tuple[int, ...]:
    """Las elecciones como enteros no negativos, en el orden de `Choices` (ADR-0023 §6)."""

    def conditions(group: Sequence[Condition]) -> list[int]:
        out = [len(group)]
        for item in group:
            if item.right is None:
                out += [item.left, item.operator, 1, item.constant]
            else:
                out += [item.left, item.operator, 0, item.right]
        return out

    values = [
        choices.timeframe,
        choices.side,
        choices.category,
        choices.option,
        choices.stop_loss,
        choices.take_profit,
        choices.max_duration,
        choices.signal_expiry,
        choices.min_gap,
        choices.max_entries,
        choices.data_age,
        choices.hours,
        choices.weekdays,
        len(choices.indicators),
    ]
    for item in choices.indicators:
        values += [item.kind, item.n, item.k]
    values.append(len(choices.groups))
    for group in choices.groups:
        values += conditions(group)
    if choices.exit is None:
        values.append(0)
    else:
        values += [1, *conditions(choices.exit)]
    return tuple(values)


def from_genome(values: Sequence[int]) -> Choices:
    """Las elecciones de un genoma; un genoma mal formado es un error."""
    position = 0

    def take() -> int:
        nonlocal position
        if position >= len(values):
            raise ValueError("El genoma está cortado.")
        value = values[position]
        position += 1
        return value

    def conditions() -> Group:
        out = []
        for _ in range(take()):
            left, operator, kind, value = take(), take(), take(), take()
            if kind not in (0, 1):
                raise ValueError("El genoma no es de esta versión del motor.")
            out.append(
                Condition(left, operator, None, value)
                if kind
                else Condition(left, operator, value, 0)
            )
        return tuple(out)

    header = [take() for _ in range(_HEADER)]
    indicators = tuple(Indicator(take(), take(), take()) for _ in range(take()))
    groups = tuple(conditions() for _ in range(take()))
    has_exit = take()
    if has_exit not in (0, 1):
        raise ValueError("El genoma no es de esta versión del motor.")
    exit_ = conditions() if has_exit else None
    if position != len(values):
        raise ValueError("El genoma tiene de más.")
    return Choices(
        timeframe=header[0],
        side=header[1],
        category=header[2],
        option=header[3],
        stop_loss=header[4],
        take_profit=header[5],
        max_duration=header[6],
        signal_expiry=header[7],
        min_gap=header[8],
        max_entries=header[9],
        data_age=header[10],
        hours=header[11],
        weekdays=header[12],
        indicators=indicators,
        groups=groups,
        exit=exit_,
    )


# ---------------------------------------------------------------------------------------------
# El azar, la mutación y el cruce (ADR-0023 §6)

# Los intentos de una candidata al azar antes de dar la gramática por imposible, y los de una
# mutación antes de dejarla como estaba.
_ATTEMPTS: Final = 10_000
_MUTATION_ATTEMPTS: Final = 16


def _integer(rng: np.random.Generator, count: int) -> int:
    return int(rng.integers(0, count))


class Sampler:
    """Las candidatas al azar, las mutaciones y los cruces de una gramática, con un `Generator`."""

    def __init__(self, grammar: Grammar) -> None:
        self.grammar = grammar

    def _condition(
        self, rng: np.random.Generator, indicators: Sequence[Indicator]
    ) -> Condition | None:
        grammar = self.grammar
        left = _integer(rng, len(indicators))
        levels = grammar.constant_levels(indicators[left])
        unit = grammar.unit(indicators[left])
        others = [
            index
            for index, item in enumerate(indicators)
            if index != left and grammar.unit(item) == unit
        ]
        kinds = (["constant"] if levels else []) + (["indicator"] if others else [])
        if not kinds:
            return None
        operator = _integer(rng, len(grammar.operators))
        if kinds[_integer(rng, len(kinds))] == "constant":
            return Condition(left, operator, None, _integer(rng, len(levels)))
        return Condition(left, operator, others[_integer(rng, len(others))], 0)

    def _group(self, rng: np.random.Generator, indicators: Sequence[Indicator]) -> Group | None:
        out = []
        for _ in range(1 + _integer(rng, self.grammar.max_conditions)):
            item = self._condition(rng, indicators)
            if item is None:
                return None
            out.append(item)
        return tuple(out)

    def _indicator(self, rng: np.random.Generator) -> Indicator:
        grammar = self.grammar
        kind = _integer(rng, len(grammar.indicators))
        spec = grammar.indicators[kind]
        n = 0 if spec["n"] is None else _integer(rng, spec["n"]["max"] - spec["n"]["min"] + 1)
        k = 0 if spec["k"] is None else _integer(rng, len(spec["k"]))
        return Indicator(kind, n, k)

    def _draw(self, rng: np.random.Generator) -> Choices | None:
        grammar = self.grammar
        timeframe = _integer(rng, len(grammar.timeframes))
        side = _integer(rng, len(grammar.sides))
        category = grammar.categories[_integer(rng, len(grammar.categories))]
        stop_loss = take_profit = max_duration = 0
        exit_rules = False
        if category == MULTIPLIER:
            option = _integer(rng, len(grammar.multipliers))
            if grammar.stop_loss is not None:
                stop_loss = _integer(rng, grammar.stop_loss[1] - grammar.stop_loss[0] + 1)
            if grammar.take_profit is not None:
                take_profit = _integer(rng, grammar.take_profit[1] - grammar.take_profit[0] + 1)
            max_duration = _integer(rng, grammar.max_duration[1] - grammar.max_duration[0] + 1)
            exit_rules = grammar.exit_rules
            limit = None
        else:
            option = _integer(rng, len(grammar.durations))
            ticks, magnitude = _duration_scale(grammar.durations[option])
            limit = magnitude * 1000 if ticks else magnitude - 1
        low, high = grammar.signal_expiry
        if limit is not None:
            high = min(high, limit)
            if high < low:
                return None
        signal_expiry = _integer(rng, high - low + 1)
        min_gap = _integer(rng, grammar.min_gap[1] - grammar.min_gap[0] + 1)
        max_entries = _integer(rng, grammar.max_entries[1] - grammar.max_entries[0] + 1)
        data_age = _integer(rng, len(grammar.data_ages))
        hours = weekdays = 0
        if grammar.entry_hours and _integer(rng, 2):
            hours = 1 + _integer(rng, _HOURS_FULL - 1)
        if grammar.entry_weekdays and _integer(rng, 2):
            weekdays = 1 + _integer(rng, _WEEKDAYS_FULL - 1)
        indicators = tuple(
            self._indicator(rng) for _ in range(1 + _integer(rng, grammar.max_indicators))
        )
        groups = []
        for _ in range(1 + _integer(rng, grammar.max_groups)):
            group = self._group(rng, indicators)
            if group is None:
                return None
            groups.append(group)
        exit_: Group | None = None
        if exit_rules and _integer(rng, 2):
            exit_ = self._group(rng, indicators)
            if exit_ is None:
                return None
        return grammar.canonical(
            Choices(
                timeframe,
                side,
                category,
                option,
                stop_loss,
                take_profit,
                max_duration,
                signal_expiry,
                min_gap,
                max_entries,
                data_age,
                hours,
                weekdays,
                indicators,
                tuple(groups),
                exit_,
            )
        )

    def random(self, rng: np.random.Generator) -> Choices:
        """Una candidata al azar, uniforme en cada elección; las que no dan una definición válida
        se vuelven a sacar."""
        for _ in range(_ATTEMPTS):
            choices = self._draw(rng)
            if choices is not None:
                return choices
        raise ValueError("La gramática de la búsqueda no da candidatas válidas.")

    def mutate(self, choices: Choices, rng: np.random.Generator) -> Choices:
        """Un parámetro o un operador sacado otra vez al azar, uniforme entre los que pueden
        cambiar y entre sus valores; si no da una definición válida, se intenta otro, y tras
        `_MUTATION_ATTEMPTS` queda como estaba."""
        grammar = self.grammar
        sites = grammar.sites(choices, operators=True)
        if not sites:
            return choices
        for _ in range(_MUTATION_ATTEMPTS):
            site = sites[_integer(rng, len(sites))]
            mutated = grammar.with_value(choices, site, _integer(rng, site.count))
            if mutated is not None:
                return mutated
        return choices

    def crossover(self, first: Choices, second: Choices, rng: np.random.Generator) -> Choices:
        """Un grupo de condiciones de `second` en `first`: sustituye uno de los suyos o, si caben
        más, se añade, con los indicadores que usa. Si no da una definición válida, queda
        `first`."""
        grammar = self.grammar
        taken = second.groups[_integer(rng, len(second.groups))]
        offset = len(first.indicators)
        used = sorted(
            {item.left for item in taken} | {item.right for item in taken if item.right is not None}
        )
        remap = {index: offset + position for position, index in enumerate(used)}
        moved = tuple(
            replace(
                item,
                left=remap[item.left],
                right=None if item.right is None else remap[item.right],
            )
            for item in taken
        )
        indicators = (*first.indicators, *(second.indicators[index] for index in used))
        groups = list(first.groups)
        if len(groups) < grammar.max_groups and _integer(rng, 2):
            groups.append(moved)
        else:
            groups[_integer(rng, len(groups))] = moved
        crossed = grammar.canonical(replace(first, indicators=indicators, groups=tuple(groups)))
        return first if crossed is None else crossed
