"""Las candidatas de la búsqueda cumplen `StrategyDefinition` y sus reglas entre campos (PR 4c de
ADR-0023 §14; ADR-0023 §13)."""

import json
from dataclasses import replace
from typing import Any, Final

import numpy as np
import pytest

from buoh_research import grammar as gr
from buoh_research.contracts import load_validator
from scripts import datos_sinteticos as ds
from tests.vectors import REPO_ROOT, read_json

INVALID: Final[list[dict[str, Any]]] = read_json("strategy-definition/v1", "invalid.json")
VALID: Final[list[dict[str, Any]]] = read_json("strategy-definition/v1", "valid.json")
FIXTURE: Final = json.loads(
    (REPO_ROOT / "packages/contracts/test/fixtures/research-contracts.json").read_text("utf-8")
)
SEARCH_ID: Final = "sha256:" + "ab" * 32
RESPONSIBLE: Final = "01934f3a-7b2c-7d4e-8f60-0a1b2c3d4e5f"
VALIDATOR: Final = load_validator("strategy-definition")


def _definition(grammar: gr.Grammar, choices: gr.Choices, role: gr.Role) -> dict[str, Any]:
    return grammar.definition(
        choices, role, search_id=SEARCH_ID, candidate_number=7, responsible=RESPONSIBLE
    )


@pytest.mark.parametrize("case", INVALID, ids=[case["name"] for case in INVALID])
def test_las_reglas_entre_campos_dan_los_errores_de_los_vectores(case: dict[str, Any]) -> None:
    """Con la forma correcta, los errores son los de `validateStrategyDefinition`, en su orden;
    sin ella, el JSON Schema ya la rechaza (`test_contracts.py`)."""
    if not VALIDATOR.is_valid(case["input"]):
        return
    errors = [
        {"code": error.code, "path": list(error.path)}
        for error in gr.semantic_errors(case["input"])
    ]
    assert errors == case["errors"]


def test_las_reglas_entre_campos_aceptan_los_vectores_validos() -> None:
    for case in VALID:
        assert gr.semantic_errors(case["definition"]) == [], case["name"]


@pytest.mark.parametrize(
    "spec",
    [FIXTURE["spec"], ds.spec(days=8, train_days=5)],
    ids=["oro-de-los-contratos", "sintetica"],
)
def test_miles_de_candidatas_al_azar_cumplen_su_esquema_y_sus_reglas(spec: dict[str, Any]) -> None:
    grammar = gr.Grammar(spec)
    sampler = gr.Sampler(grammar)
    market = spec["market"]
    roles = [grammar.role("market", market["symbol"], "perfil", "1" * 64)]
    if market["symbol"] == "frxXAUUSD":
        roles.append(grammar.role("r_100", "R_100", "perfil-r100", "2" * 64))
    rng = np.random.default_rng(20261202)
    genomes = set()
    for _ in range(1500):
        for choices in (
            candidate := sampler.random(rng),
            sampler.mutate(candidate, rng),
            sampler.crossover(candidate, sampler.random(rng), rng),
        ):
            assert grammar.canonical(choices) == choices
            genome = gr.genome(choices)
            assert all(0 <= value <= 2_147_483_647 for value in genome)
            assert 1 <= len(genome) <= 256
            assert gr.from_genome(genome) == choices
            genomes.add(genome)
            for role in roles:
                definition = _definition(grammar, choices, role)
                assert VALIDATOR.errors(definition) == []
                assert gr.semantic_errors(definition) == []
    # Casi todas distintas: la gramática se recorre, no se repite.
    assert len(genomes) > 3000


SPEC: Final = ds.spec(days=8, train_days=5)
GRAMMAR: Final = gr.Grammar(SPEC)
ROLE: Final = GRAMMAR.role("market", "R_100", "perfil", "1" * 64)
# En la especificación sintética: 0 `hour_utc`, 1 `return` (n de 1 a 30) y 2 `sma` (n de 2 a 60);
# los operadores son `crosses_above`, `crosses_below`, `gt` y `lt`.
BASE: Final = gr.Choices(
    timeframe=0,
    side=1,
    category=gr.MULTIPLIER,
    option=0,
    stop_loss=100,
    take_profit=0,
    max_duration=0,
    signal_expiry=0,
    min_gap=0,
    max_entries=4,
    data_age=0,
    hours=0,
    weekdays=0,
    indicators=(gr.Indicator(2, 18, 0), gr.Indicator(2, 3, 0), gr.Indicator(1, 0, 0)),
    groups=((gr.Condition(1, 2, 0, 0),),),
    exit=None,
)


def test_la_forma_canonica_ordena_los_indicadores_y_escribe_la_condicion_al_derecho() -> None:
    """`sma(5) gt sma(20)`, con `sma(20)` antes por su JCS, pasa a `sma(20) lt sma(5)`, y el
    indicador que nadie usa se va."""
    canonical = GRAMMAR.canonical(BASE)
    assert canonical is not None
    definition = _definition(GRAMMAR, canonical, ROLE)
    assert definition["indicators"] == [
        {"indicator": "sma", "n": 20},
        {"indicator": "sma", "n": 5},
    ]
    assert definition["entry"]["groups"] == [
        [{"left": 0, "operator": "lt", "right": {"index": 1, "kind": "indicator"}}]
    ]
    # El mismo indicador dos veces es uno solo: una condición consigo mismo no vale.
    twice = replace(BASE, indicators=(gr.Indicator(2, 3, 0), gr.Indicator(2, 3, 0)))
    assert GRAMMAR.canonical(twice) is None
    # Una condición repetida en un grupo, o un grupo repetido, se queda una vez.
    group = (gr.Condition(1, 2, 0, 0), gr.Condition(1, 2, 0, 0))
    repeated = GRAMMAR.canonical(replace(BASE, groups=(group, group)))
    assert repeated is not None
    assert repeated.groups == canonical.groups


def test_lo_que_no_da_una_definicion_valida_no_es_una_candidata() -> None:
    # Un precio no se compara con una constante, ni la unidad de un retorno con la de un precio.
    assert GRAMMAR.canonical(replace(BASE, groups=((gr.Condition(0, 2, None, 0),),))) is None
    assert GRAMMAR.canonical(replace(BASE, groups=((gr.Condition(2, 2, 0, 0),),))) is None
    # Sin `lte` en la gramática, `gte` no se puede escribir al derecho.
    spec = ds.spec(days=8, train_days=5)
    spec["grammar"]["operators"] = ["gte"]
    grammar = gr.Grammar(spec)
    reversed_ = replace(BASE, groups=((gr.Condition(1, 0, 0, 0),),))
    assert grammar.canonical(reversed_) is None
    assert grammar.canonical(replace(reversed_, groups=((gr.Condition(0, 0, 1, 0),),))) is not None
    # Fuera de su rango.
    assert GRAMMAR.canonical(replace(BASE, stop_loss=801)) is None
    assert GRAMMAR.canonical(replace(BASE, indicators=(gr.Indicator(2, 59, 0),) * 2)) is None


def test_el_genoma_mal_formado_es_un_error() -> None:
    genome = gr.genome(GRAMMAR.canonical(BASE) or BASE)
    with pytest.raises(ValueError, match="cortado"):
        gr.from_genome(genome[:-1])
    with pytest.raises(ValueError, match="de más"):
        gr.from_genome((*genome, 0))


def test_el_control_de_r_100_usa_el_multiplicador_y_la_duracion_mas_cercanos() -> None:
    grammar = gr.Grammar(FIXTURE["spec"])
    role = grammar.role("r_100", "R_100", "perfil", "1" * 64)
    # Del oro (50, 100 y 500) a R_100 (40, 100, 200, 300 y 400); las duraciones, las mismas.
    assert role.multipliers == (40, 100, 400)
    assert role.durations == ((5, "m"), (60, "m"))
    assert gr._nearest((40, 100, 200, 300, 400), 150) == 100
    assert gr._nearest((40, 100, 200, 300, 400), 250) == 200


def test_la_estructura_no_cambia_con_los_valores_numericos() -> None:
    canonical = GRAMMAR.canonical(BASE)
    assert canonical is not None
    other_n = GRAMMAR.canonical(
        replace(BASE, indicators=(gr.Indicator(2, 40, 0), gr.Indicator(2, 1, 0)), stop_loss=3)
    )
    assert other_n is not None
    assert GRAMMAR.structure(other_n) == GRAMMAR.structure(canonical)
    other_operator = GRAMMAR.canonical(replace(BASE, groups=((gr.Condition(0, 0, 1, 0),),)))
    assert other_operator is not None
    assert GRAMMAR.structure(other_operator) != GRAMMAR.structure(canonical)


def test_la_identidad_de_la_candidata_sale_de_su_busqueda_y_su_numero() -> None:
    canonical = GRAMMAR.canonical(BASE)
    assert canonical is not None
    definition = _definition(GRAMMAR, canonical, ROLE)
    assert definition["strategy_id"] == "b" + "ab" * 8 + "-7"
    assert definition["origin"] == {
        "candidate_number": 7,
        "kind": "research_engine",
        "search_id": SEARCH_ID,
    }
    assert definition["responsible"] == RESPONSIBLE
    assert definition["execution_mode"] == "disabled"
    assert definition["promoted_from"] is None


# -- El take profit, al menos la mitad del stop loss (ADR-0023 §6, precisión del PR de la búsqueda y
# la agenda)


def _with_take_profit(
    low: str = "1", high: str = "20", *, stop_low: str = "1", stop_high: str = "9"
) -> dict[str, Any]:
    spec = ds.spec(days=8, train_days=5)
    spec["grammar"]["multiplier"] = {
        **spec["grammar"]["multiplier"],
        "stop_loss": {"min": stop_low, "max": stop_high},
        "take_profit": {"min": low, "max": high},
    }
    return spec


def test_un_take_profit_por_debajo_de_la_mitad_del_stop_loss_no_es_una_candidata() -> None:
    """Desde la versión 1.1.0 del motor, con un stop loss de 9 USD el take profit más bajo es de
    4,50 USD, y con uno de 2 USD, de 1 USD; sin take profit en la gramática, cualquier stop loss
    vale."""
    assert gr.ENGINE_VERSION == "1.1.0"
    grammar = gr.Grammar(_with_take_profit())
    role = grammar.role("market", "R_100", "perfil", "1" * 64)
    # Los importes van en centavos desde el mínimo de su rango: 9 USD son 800, y 4,50 USD, 350.
    nine = grammar.canonical(replace(BASE, stop_loss=800, take_profit=350))
    assert nine is not None
    contract = _definition(grammar, nine, role)["contract"]
    assert (contract["stop_loss"], contract["take_profit"]) == ("9", "4.5")
    assert grammar.canonical(replace(BASE, stop_loss=800, take_profit=349)) is None
    assert grammar.canonical(replace(BASE, stop_loss=100, take_profit=0)) is not None
    assert grammar.canonical(replace(BASE, stop_loss=101, take_profit=0)) is None
    assert GRAMMAR.canonical(replace(BASE, stop_loss=800)) is not None


def test_al_azar_al_mutar_y_al_cruzar_el_take_profit_llega_a_la_mitad_del_stop_loss() -> None:
    grammar = gr.Grammar(_with_take_profit())
    sampler = gr.Sampler(grammar)
    rng = np.random.default_rng(20261230)
    ratios = []
    for _ in range(1500):
        for choices in (
            candidate := sampler.random(rng),
            sampler.mutate(candidate, rng),
            sampler.crossover(candidate, sampler.random(rng), rng),
        ):
            stop_loss, take_profit = 100 + choices.stop_loss, 100 + choices.take_profit
            assert 2 * take_profit >= stop_loss
            ratios.append(take_profit / stop_loss)
    # Se acercan a la frontera, y el resto del rango sigue: un take profit de 20 USD con uno de 1.
    assert min(ratios) < 0.55
    assert max(ratios) > 15


def test_una_gramatica_sin_take_profit_que_llegue_a_la_mitad_del_stop_loss_no_vale() -> None:
    with pytest.raises(ValueError, match="mitad"):
        gr.Grammar(_with_take_profit("1", "4.49", stop_low="9", stop_high="9"))
    assert gr.Grammar(_with_take_profit("1", "4.5", stop_low="9", stop_high="9")).take_profit
