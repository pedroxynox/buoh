"""La versión en ticks de una finalista de una búsqueda del oro en velas (ADR-0033 §2; PR 1b de su
§9).

`tick_version` es la conversión de §2, una función pura: la misma definición con dos cambios en
`market`, `data` de `deriv_candles` a `ticks` y el perfil de calidad de la secuencia en vivo del
oro, el que declaran las búsquedas del oro en ticks (`TICK_PROFILES`). Todo lo demás queda igual,
también el origen, que sigue siendo la búsqueda en velas con el número de la finalista. La fijan
los vectores compartidos de `test-vectors/research-tick-version/v1`, que comprueba también la
conversión en TypeScript de `packages/contracts`, desde el PR 3a.

`tick_sequences` da las secuencias de la serie de ticks del oro que corresponde a una serie en
velas: las mismas de los lotes, con los ticks en vivo y su historia en lugar de las velas y su
historia. Las velas de Deriv y las de buoh no se mezclan en ninguna serie (ADR-0021 §4).

No lee el reloj, la red, el azar ni ningún archivo salvo el JSON Schema de `packages/contracts`.
"""

import copy
from collections.abc import Mapping, Sequence
from typing import Any, Final

from buoh_research import evaluator as ev
from buoh_research.contracts import load_validator
from buoh_research.grammar import semantic_errors

#: El perfil de la secuencia en vivo de cada mercado que se confirma en ticks: el que declaran las
#: búsquedas del oro en ticks de la agenda (`agenda.json`). Solo el oro: los otros seis mercados no
#: tienen ticks, y R_100 no tiene velas de Deriv (ADR-0033 §1).
TICK_PROFILES: Final[Mapping[str, ev.EvaluatorProfile]] = {
    "frxXAUUSD": ev.EvaluatorProfile(
        id="deriv_options-publication-v1-frxXAUUSD",
        sha256="d55f170d962775132e3f4f66ec242fc4767f4c5ea1f450cde96ec9916f5e9a9d",
    ),
}
#: Las secuencias de las velas de Deriv del oro y su historia, y las de sus ticks en vivo y su
#: historia, que las sustituyen.
CANDLE_SEQUENCES: Final = frozenset({"lotes_historia_velas", "lotes_velas"})
TICK_SEQUENCES: Final[Mapping[str, tuple[str, ...]]] = {
    "frxXAUUSD": ("frxXAUUSD", "lotes_historia_frxxauusd"),
}


class TickVersionError(ValueError):
    """La definición no tiene versión en ticks: no es válida, o no es del oro sobre velas de
    Deriv."""


def tick_version(definition: Mapping[str, Any]) -> dict[str, Any]:
    """La versión en ticks de `definition` (ADR-0033 §2). Una definición que no cumple su JSON
    Schema o sus reglas entre campos, o que no es de un mercado de `TICK_PROFILES` sobre
    `deriv_candles`, es `TickVersionError`. No cambia `definition`."""
    if load_validator("strategy-definition").errors(definition) or semantic_errors(definition):
        raise TickVersionError("La definición no es una StrategyDefinition válida.")
    market = definition["market"]
    profile = TICK_PROFILES.get(market["symbol"])
    if market["data"] != "deriv_candles" or profile is None:
        raise TickVersionError("La definición no es del oro sobre velas de Deriv.")
    version = copy.deepcopy(dict(definition))
    version["market"] = {
        **market,
        "data": "ticks",
        "quality_profile_id": profile.id,
        "quality_profile_sha256": profile.sha256,
    }
    # La conversión da una definición válida: un error aquí es un fallo del motor.
    if load_validator("strategy-definition").errors(version) or semantic_errors(version):
        raise RuntimeError("La versión en ticks no es una StrategyDefinition válida.")
    return version


def tick_sequences(symbol: str, sequences: Sequence[str]) -> list[str]:
    """Las secuencias de la serie de ticks de `symbol` que corresponde a una serie en velas con
    `sequences`: sin las de las velas, con las de los ticks, en orden y sin repetir, como pide
    `ResearchDatasetQuery`. Una serie sin las velas de Deriv no tiene versión en ticks."""
    ticks = TICK_SEQUENCES.get(symbol)
    if ticks is None or not CANDLE_SEQUENCES & set(sequences):
        raise TickVersionError("La serie no es de las velas de Deriv del oro.")
    if set(ticks) & set(sequences):
        raise TickVersionError("La serie mezcla las velas de Deriv con los ticks.")
    return sorted({*(name for name in sequences if name not in CANDLE_SEQUENCES), *ticks})
