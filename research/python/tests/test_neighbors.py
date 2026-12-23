"""Las vecinas de una finalista (ADR-0025 §4; PR 6b de su §15). Lo esperado se escribió a mano
desde ADR-0025 §4: un `n`, un 20 % arriba o abajo, redondeado con los empates hacia arriba y al
menos en 1; un valor de una lista, al anterior o al siguiente; una constante, un 5 % del ancho de su
rango; nada fuera de su rango; como mucho 24, en el orden de los campos de la definición."""

import copy
from dataclasses import replace
from typing import Any, Final

import pytest

from buoh_research import grammar as gr
from buoh_research import neighbors as nb
from buoh_research.contracts import load_validator, strategy_version_id
from scripts import datos_sinteticos as ds

SEARCH_ID: Final = "sha256:" + "ab" * 32
RESPONSIBLE: Final = "01934f3a-7b2c-7d4e-8f60-0a1b2c3d4e5f"


def _spec(symbol: str = "R_100") -> dict[str, Any]:
    spec = copy.deepcopy(ds.spec(days=8, train_days=5, symbol=symbol))
    grammar = spec["grammar"]
    grammar["indicators"] = [
        {
            "indicator": "bollinger_pct",
            "k": ["1", "1.5", "2", "2.5", "3"],
            "n": {"max": 30, "min": 10},
        },
        {"indicator": "hour_utc", "k": None, "n": None},
        {"indicator": "return", "k": None, "n": {"max": 60, "min": 1}},
        {"indicator": "sma", "k": None, "n": {"max": 60, "min": 2}},
    ]
    grammar["constants"] = [
        {"indicator": "bollinger_pct", "max": "1", "min": "0"},
        {"indicator": "hour_utc", "max": "12", "min": "12"},
        {"indicator": "return", "max": "0.002", "min": "-0.002"},
    ]
    grammar["multiplier"]["multipliers"] = (
        [50, 100, 150, 250, 500] if symbol == "frxXAUUSD" else [40, 100, 200]
    )
    return spec


SPEC: Final = _spec()
GRAMMAR: Final = gr.Grammar(SPEC)
ROLE: Final = GRAMMAR.role("market", "R_100", "perfil", "1" * 64)
# Los lugares de los indicadores en la gramática.
BOLLINGER, HOUR, RETURN, SMA = 0, 1, 2, 3
GT: Final = 2


def _choices(
    indicators: tuple[gr.Indicator, ...], groups: tuple[gr.Group, ...], option: int = 1
) -> gr.Choices:
    choices = GRAMMAR.canonical(
        gr.Choices(
            timeframe=0,
            side=1,
            category=gr.MULTIPLIER,
            option=option,
            stop_loss=100,
            take_profit=0,
            max_duration=0,
            signal_expiry=0,
            min_gap=0,
            max_entries=4,
            data_age=0,
            hours=0,
            weekdays=0,
            indicators=indicators,
            groups=groups,
            exit=None,
        )
    )
    assert choices is not None
    return choices


def _neighbors(choices: gr.Choices, role: gr.Role = ROLE) -> tuple[dict[str, Any], ...]:
    return nb.neighbor_definitions(
        GRAMMAR, choices, role, search_id=SEARCH_ID, candidate_number=7, responsible=RESPONSIBLE
    )


def _base(choices: gr.Choices, role: gr.Role = ROLE) -> dict[str, Any]:
    return GRAMMAR.definition(
        choices, role, search_id=SEARCH_ID, candidate_number=7, responsible=RESPONSIBLE
    )


def _changes(base: dict[str, Any], other: dict[str, Any]) -> dict[str, Any]:
    """Lo que cambia una vecina de su finalista, por su ruta."""
    out: dict[str, Any] = {}

    def walk(left: Any, right: Any, path: str) -> None:
        if isinstance(left, dict) and isinstance(right, dict) and left.keys() == right.keys():
            for key in left:
                walk(left[key], right[key], f"{path}/{key}")
        elif isinstance(left, list) and isinstance(right, list) and len(left) == len(right):
            for index, (a, b) in enumerate(zip(left, right, strict=True)):
                walk(a, b, f"{path}/{index}")
        elif left != right:
            out[path] = right

    walk(base, other, "")
    return out


@pytest.mark.parametrize(
    ("n", "expected"),
    [(1, (0, 2)), (2, (1, 3)), (3, (2, 4)), (5, (4, 6)), (12, (10, 14)), (100, (80, 120))],
)
def test_los_n_vecinos(n: int, expected: tuple[int, int]) -> None:
    assert nb.n_neighbors(n) == expected


def test_un_n_de_1_una_constante_y_el_multiplicador() -> None:
    """`return(1) gt 0` con el multiplicador 100: `n` de 1 solo da 2, porque 0 sale de su rango; la
    constante, el nivel de abajo y el de arriba, a 0,0002; y el multiplicador, 40 y 200."""
    choices = _choices((gr.Indicator(RETURN, 0, 0),), ((gr.Condition(0, GT, None, 10),),))
    base = _base(choices)
    assert base["indicators"] == [{"indicator": "return", "n": 1}]
    found = _neighbors(choices)
    assert [_changes(base, item) for item in found] == [
        {"/indicators/0/n": 2},
        {"/entry/groups/0/0/right/value": "-0.0002"},
        {"/entry/groups/0/0/right/value": "0.0002"},
        {"/contract/multiplier": 40},
        {"/contract/multiplier": 200},
    ]
    validator = load_validator("strategy-definition")
    for item in found:
        assert validator.errors(item) == []
        assert gr.semantic_errors(item) == []
        # Con la identidad de su finalista.
        assert item["strategy_id"] == base["strategy_id"]
        assert item["origin"] == base["origin"]
    assert len({strategy_version_id(item) for item in found}) == len(found)


def test_un_n_de_2_y_los_extremos_de_las_listas() -> None:
    """`return(2)` da 1 y 3; la `k` primera de `bollinger_pct` solo da la siguiente; la constante
    en su nivel más alto solo da la de abajo; y el último multiplicador, el anterior."""
    choices = _choices(
        (gr.Indicator(BOLLINGER, 10, 0), gr.Indicator(RETURN, 1, 0)),
        ((gr.Condition(0, GT, None, 20), gr.Condition(1, GT, None, 10)),),
        option=2,
    )
    base = _base(choices)
    assert base["indicators"] == [
        {"indicator": "bollinger_pct", "k": "1", "n": 20},
        {"indicator": "return", "n": 2},
    ]
    assert [_changes(base, item) for item in _neighbors(choices)] == [
        {"/indicators/0/n": 16},
        {"/indicators/0/n": 24},
        {"/indicators/0/k": "1.5"},
        {"/indicators/1/n": 1},
        {"/indicators/1/n": 3},
        {"/entry/groups/0/0/right/value": "0.95"},
        {"/entry/groups/0/1/right/value": "-0.0002"},
        {"/entry/groups/0/1/right/value": "0.0002"},
        {"/contract/multiplier": 100},
    ]


def test_sin_ninguna_vecina() -> None:
    """La hora no tiene `n`, su constante tiene un solo nivel y la búsqueda un solo multiplicador:
    ninguna vecina."""
    spec = _spec()
    spec["grammar"]["multiplier"]["multipliers"] = [100]
    grammar = gr.Grammar(spec)
    choices = grammar.canonical(
        replace(
            _choices((gr.Indicator(HOUR, 0, 0),), ((gr.Condition(0, GT, None, 0),),), option=0),
        )
    )
    assert choices is not None
    role = grammar.role("market", "R_100", "perfil", "1" * 64)
    assert nb.neighbor_choices(grammar, choices, role, responsible=RESPONSIBLE) == ()


def test_un_cambio_que_no_da_una_definicion_valida_no_es_vecina() -> None:
    """`sma(10) lt sma(12)`: subir 10 o bajar 12 da dos medias iguales, que no valen. Bajar 10 a 8
    reordena los indicadores por su JCS, y la condición se escribe al derecho."""
    choices = _choices(
        (gr.Indicator(SMA, 8, 0), gr.Indicator(SMA, 10, 0)),
        ((gr.Condition(0, 3, 1, 0),),),
    )
    base = _base(choices)
    assert base["indicators"] == [{"indicator": "sma", "n": 10}, {"indicator": "sma", "n": 12}]
    assert base["entry"]["groups"] == [
        [{"left": 0, "operator": "lt", "right": {"index": 1, "kind": "indicator"}}]
    ]

    def rules(item: dict[str, Any]) -> tuple[Any, ...]:
        return (
            [indicator["n"] for indicator in item["indicators"]],
            item["entry"]["groups"][0][0]["operator"],
            item["contract"]["multiplier"],
        )

    assert [rules(item) for item in _neighbors(choices)] == [
        ([12, 8], "gt", 100),
        ([10, 14], "lt", 100),
        ([10, 12], "lt", 40),
        ([10, 12], "lt", 200),
    ]


def test_en_el_control_de_r_100_dos_multiplicadores_iguales_son_la_misma_definicion() -> None:
    """En una búsqueda del oro, 100 y 150 son el 100 de R_100: subir del 100 no da vecina."""
    spec = _spec("frxXAUUSD")
    grammar = gr.Grammar(spec)
    role = grammar.role("r_100", "R_100", "perfil", "1" * 64)
    assert role.multipliers == (40, 100, 100, 200, 400)
    choices = grammar.canonical(
        _choices((gr.Indicator(RETURN, 0, 0),), ((gr.Condition(0, GT, None, 10),),), option=1)
    )
    assert choices is not None
    found = nb.neighbor_definitions(
        grammar, choices, role, search_id=SEARCH_ID, candidate_number=7, responsible=RESPONSIBLE
    )
    base = grammar.definition(
        choices, role, search_id=SEARCH_ID, candidate_number=7, responsible=RESPONSIBLE
    )
    assert [_changes(base, item) for item in found][-1:] == [{"/contract/multiplier": 40}]


def test_como_mucho_24_las_primeras(monkeypatch: pytest.MonkeyPatch) -> None:
    choices = _choices((gr.Indicator(RETURN, 0, 0),), ((gr.Condition(0, GT, None, 10),),))
    every = _neighbors(choices)
    monkeypatch.setattr(nb, "MAX_NEIGHBORS", 2)
    assert _neighbors(choices) == every[:2]
    assert nb.MAX_NEIGHBORS == 2


def test_el_tope_es_el_del_contrato() -> None:
    assert nb.MAX_NEIGHBORS == 24
