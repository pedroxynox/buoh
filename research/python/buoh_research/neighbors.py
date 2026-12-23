"""Las vecinas de una finalista (ADR-0025 §4; PR 6b de su §15).

Las vecinas son las definiciones que cambian un solo parámetro de la finalista, en la gramática de
su búsqueda:

- un `n`, un 20 % arriba o abajo, redondeado al entero más cercano, con los empates hacia arriba, y
  al menos en 1: con `n` de 1, abajo daría 0, y arriba, 2; con `n` de 2, 1 y 3;
- un valor de una lista, al anterior o al siguiente: la `k` de un indicador, el multiplicador o la
  duración de un sube/baja, en las listas de la búsqueda;
- una constante de una condición, un 5 % del ancho de su rango en la búsqueda arriba o abajo, que es
  un nivel de los 21 de la gramática (`grammar.CONSTANT_LEVELS`).

Un valor fuera de su rango o de su lista no da vecina, ni tampoco un cambio cuyas elecciones no dan
una definición válida en su forma canónica, como dos indicadores que quedan iguales, ni uno que da
la misma definición que la finalista o que otra vecina anterior, como dos multiplicadores de la
búsqueda que en el control de R_100 son el mismo. Van en el orden de los campos de la definición
(`StrategyDefinition`): los indicadores, cada uno con su `n` y después su `k`; las constantes de las
condiciones de la entrada, grupo a grupo, y después las de la salida; y el multiplicador o la
duración. En cada campo, el valor menor antes que el mayor. Son como mucho 24, las primeras.

Los importes, la duración máxima de un multiplicador, las señales, la antigüedad de los datos y las
horas o los días de la entrada no son parámetros de las vecinas: ADR-0025 §4 cuenta solo los `n`,
los valores de una lista y las constantes. Una vecina conserva la identidad de su finalista (su
`strategy_id`, su origen, su responsable y su descripción), así que su huella solo cambia por sus
reglas.
"""

from collections.abc import Iterator
from fractions import Fraction
from typing import Any, Final

from buoh_research import grammar as gr
from buoh_research.contracts import strategy_version_id

#: Las vecinas de una finalista, como mucho (`FREEZE_NEIGHBORS_MAX`).
MAX_NEIGHBORS: Final = 24
# Una búsqueda cualquiera: la identidad de una definición no cambia cuáles son iguales.
_ANY_SEARCH: Final = "sha256:" + "0" * 64


def _round_half_up(value: Fraction) -> int:
    return int((value + Fraction(1, 2)).__floor__())


def n_neighbors(n: int) -> tuple[int, int]:
    """Los dos `n` vecinos de `n`, abajo y arriba: un 20 %, redondeado con los empates hacia
    arriba, y al menos en 1."""
    down = min(n - 1, _round_half_up(Fraction(4, 5) * n))
    up = max(n + 1, _round_half_up(Fraction(6, 5) * n))
    return down, up


def _changes(grammar: gr.Grammar, choices: gr.Choices) -> Iterator[tuple[gr.Site, int]]:
    """Cada cambio de un solo valor, en el orden de los campos de la definición, con el valor
    menor antes que el mayor; los que salen de su rango, no."""
    for index, item in enumerate(choices.indicators):
        spec = grammar.indicators[item.kind]
        if spec["n"] is not None:
            low, high = spec["n"]["min"], spec["n"]["max"]
            for value in n_neighbors(low + item.n):
                if low <= value <= high:
                    yield gr.Site("n", index, 0, high - low + 1), value - low
        if spec["k"] is not None:
            for value in (item.k - 1, item.k + 1):
                if 0 <= value < len(spec["k"]):
                    yield gr.Site("k", index, 0, len(spec["k"])), value
    groups = choices.groups if choices.exit is None else (*choices.groups, choices.exit)
    for group_index, group in enumerate(groups):
        for index, condition in enumerate(group):
            if condition.right is not None:
                continue
            levels = grammar.constant_levels(choices.indicators[condition.left])
            for value in (condition.constant - 1, condition.constant + 1):
                if 0 <= value < len(levels):
                    yield gr.Site("constant", group_index, index, len(levels)), value
    options = grammar.multipliers if choices.category == gr.MULTIPLIER else grammar.durations
    for value in (choices.option - 1, choices.option + 1):
        if 0 <= value < len(options):
            yield gr.Site("option", 0, 0, len(options)), value


def neighbor_choices(
    grammar: gr.Grammar, choices: gr.Choices, role: gr.Role, *, responsible: str
) -> tuple[gr.Choices, ...]:
    """Las elecciones canónicas de las vecinas de una finalista en una serie, en su orden y como
    mucho `MAX_NEIGHBORS`. Su identidad no cambia sus decisiones, así que se miden como cualquier
    candidata de la búsqueda."""

    def version(item: gr.Choices) -> str:
        return strategy_version_id(
            grammar.definition(
                item, role, search_id=_ANY_SEARCH, candidate_number=0, responsible=responsible
            )
        )

    seen = {version(choices)}
    out: list[gr.Choices] = []
    for site, value in _changes(grammar, choices):
        if len(out) == MAX_NEIGHBORS:
            break
        changed = grammar.with_value(choices, site, value)
        if changed is None:
            continue
        found = version(changed)
        if found in seen:
            continue
        seen.add(found)
        out.append(changed)
    return tuple(out)


def neighbor_definitions(
    grammar: gr.Grammar,
    choices: gr.Choices,
    role: gr.Role,
    *,
    search_id: str,
    candidate_number: int,
    responsible: str,
) -> tuple[dict[str, Any], ...]:
    """Las definiciones de `neighbor_choices`, con la identidad de la finalista."""
    return tuple(
        grammar.definition(
            item,
            role,
            search_id=search_id,
            candidate_number=candidate_number,
            responsible=responsible,
        )
        for item in neighbor_choices(grammar, choices, role, responsible=responsible)
    )
