"""La cota del error de binario64 y el margen de ADR-0023 §3, con entradas al azar con semilla.

Comprueban, con el error real medido contra el punto fijo en fracciones exactas, que la cota de
cada núcleo lo cubre, que no pasa de la cifra del docstring de `position_kernels`, y que cada
respuesta que el binario64 decide es la de su gemelo de punto fijo, también junto a los umbrales y
a los medios centavos.
"""

import math
import random
from fractions import Fraction

import pytest

from buoh_research import position_kernels as kernels
from buoh_research.amounts import fixed_to_cents, parse_fixed

SEED = 20261201
CASES = 20_000

# Precios con las cifras de los mercados de buoh: R_100, el oro, el USD/JPY, el EUR/USD y Bitcoin.
_PRICE_SHAPES = ((1000, 2), (2650, 3), (150, 3), (1, 5), (90_000, 2))
_MULTIPLIERS = (1, 40, 50, 100, 150, 200, 250, 300, 400, 500, 10_000)


def _decimal(value: Fraction, decimals: int) -> str:
    scaled = round(value * 10**decimals)
    whole, fraction = divmod(abs(scaled), 10**decimals)
    text = f"{whole}.{fraction:0{decimals}d}".rstrip("0").rstrip(".") if decimals else str(whole)
    return f"-{text}" if scaled < 0 else text


def _exact(fixed: int) -> Fraction:
    return Fraction(fixed, 10**18)


def _case(rng: random.Random, multiplier: int | None = None) -> dict[str, object]:
    base, decimals = rng.choice(_PRICE_SHAPES)
    entry = Fraction(base) * Fraction(rng.randint(500_000, 1_500_000), 1_000_000)
    # Hasta el doble del precio de entrada, y hasta casi cero.
    move = Fraction(rng.randint(-999_999, 1_000_000), 1_000_000) * rng.choice(
        (Fraction(1), Fraction(1, 100), Fraction(1, 10_000))
    )
    return {
        "up": rng.random() < 0.5,
        "stake": rng.choice((10, 10, 10, 1, 7, 100)),
        "multiplier": multiplier if multiplier is not None else rng.choice(_MULTIPLIERS),
        "commission": _decimal(
            Fraction(rng.randint(0, 1000), 100) * rng.choice((Fraction(1), Fraction(3, 2))), 4
        ),
        "entry": _decimal(entry, decimals),
        "price": _decimal(entry * (1 + move), decimals),
    }


def _fast_args(case: dict[str, object]) -> tuple[bool, float, float, float, float, float]:
    return (
        bool(case["up"]),
        float(str(case["stake"])),
        float(str(case["multiplier"])),
        float(str(case["commission"])),
        float(str(case["entry"])),
        float(str(case["price"])),
    )


def _exact_args(case: dict[str, object]) -> tuple[bool, int, int, int, int, int]:
    return (
        bool(case["up"]),
        parse_fixed(str(case["stake"])),
        int(str(case["multiplier"])),
        parse_fixed(str(case["commission"])),
        parse_fixed(str(case["entry"])),
        parse_fixed(str(case["price"])),
    )


def _error(case: dict[str, object]) -> tuple[float, float]:
    """El error real del resultado en binario64 y su cota."""
    pnl, bound = kernels.multiplier_pnl(*_fast_args(case))
    exact = _exact(kernels.exact_multiplier_pnl(*_exact_args(case)))
    return float(abs(Fraction(pnl) - exact)), bound


def test_la_cota_cubre_el_error_real() -> None:
    rng = random.Random(SEED)
    worst = 0.0
    for _ in range(CASES):
        error, bound = _error(_case(rng))
        assert error <= bound
        worst = max(worst, error / bound)
    # La cota no es tan holgada que no sirva: el peor error real llega a una parte apreciable.
    assert worst > 0.01


@pytest.mark.parametrize(("multiplier", "ceiling"), [(10_000, 1.8e-10), (500, 9e-12)])
def test_la_cota_queda_lejos_del_margen(multiplier: int, ceiling: float) -> None:
    rng = random.Random(SEED)
    worst = 0.0
    for _ in range(CASES):
        case = {**_case(rng, multiplier), "stake": 10}
        _, bound = kernels.multiplier_pnl(*_fast_args(case))
        worst = max(worst, bound)
    # La cifra del docstring de `position_kernels`, con la apuesta de 10 USD.
    assert worst <= ceiling < kernels.MARGIN_USD / 1000


def _near(rng: random.Random, threshold: Fraction, case: dict[str, object]) -> dict[str, object]:
    """El caso con el precio que deja el resultado justo en `threshold`, movido unas cifras."""
    stake = Fraction(str(case["stake"]))
    multiplier = int(str(case["multiplier"]))
    commission = Fraction(str(case["commission"]))
    entry = Fraction(str(case["entry"]))
    ratio = 1 + (threshold + commission) / (stake * multiplier) * (1 if case["up"] else -1)
    decimals = rng.choice((2, 3, 5, 8, 12))
    price = entry * ratio + Fraction(rng.randint(-3, 3), 10**decimals)
    return {**case, "price": _decimal(price, decimals)}


def test_cada_cierre_que_decide_el_binario64_es_el_del_punto_fijo() -> None:
    rng = random.Random(SEED)
    decided = undecided = 0
    for _ in range(CASES):
        case = _case(rng)
        stake = Fraction(str(case["stake"]))
        stop_loss = _decimal(stake * Fraction(rng.randint(1, 99), 100), 2)
        take_profit = _decimal(Fraction(rng.randint(10, 5000), 100), 2)
        target = rng.choice((-stake, -Fraction(stop_loss), Fraction(take_profit)))
        if rng.random() < 0.7:
            case = _near(rng, target, case)
        if Fraction(str(case["price"])) <= 0:
            continue
        sale = rng.choice((kernels.OPEN, kernels.MAX_DURATION, kernels.EXIT_RULE))
        with_sl = rng.random() < 0.7
        with_tp = rng.random() < 0.7
        up, s, m, c, e, x = _fast_args(case)
        fast = kernels.tick_multiplier_step(
            up,
            s,
            m,
            c,
            float(stop_loss) if with_sl else math.nan,
            float(take_profit) if with_tp else math.nan,
            e,
            x,
            sale,
        )
        up_, s_, m_, c_, e_, x_ = _exact_args(case)
        exact = kernels.exact_tick_multiplier_step(
            up_,
            s_,
            m_,
            c_,
            parse_fixed(stop_loss) if with_sl else None,
            parse_fixed(take_profit) if with_tp else None,
            e_,
            x_,
            sale,
        )
        if fast[0] == kernels.UNDECIDED:
            undecided += 1
        else:
            decided += 1
            assert fast == exact, case
    # Con los precios junto al umbral, algunos quedan dentro del margen; casi todos, fuera.
    assert 0 < undecided < decided


def test_cada_vela_que_decide_el_binario64_es_la_del_punto_fijo() -> None:
    rng = random.Random(SEED)
    undecided = 0
    for _ in range(CASES // 4):
        case = _case(rng)
        stake = Fraction(str(case["stake"]))
        stop_loss = _decimal(stake * Fraction(rng.randint(1, 99), 100), 2)
        take_profit = _decimal(Fraction(rng.randint(10, 5000), 100), 2)
        prices = sorted(
            Fraction(str(_near(rng, target, case)["price"]))
            for target in rng.sample(
                [-stake, -Fraction(stop_loss), Fraction(take_profit), Fraction(0)], 3
            )
        )
        if prices[0] <= 0:
            continue
        low, open_, high = (_decimal(price, 12) for price in prices)
        if rng.random() < 0.5:
            open_ = rng.choice((low, high))
        from_deadline = rng.random() < 0.2
        values = (float(open_), float(high), float(low))
        up, s, m, c, e, _ = _fast_args(case)
        fast = kernels.candle_multiplier_step(
            up, s, m, c, float(stop_loss), float(take_profit), e, *values, from_deadline
        )
        up_, s_, m_, c_, e_, _ = _exact_args(case)
        exact = kernels.exact_candle_multiplier_step(
            up_,
            s_,
            m_,
            c_,
            parse_fixed(stop_loss),
            parse_fixed(take_profit),
            e_,
            parse_fixed(open_),
            parse_fixed(high),
            parse_fixed(low),
            from_deadline,
        )
        if fast[0] == kernels.UNDECIDED:
            undecided += 1
        else:
            assert fast == exact, (case, open_, high, low, stop_loss, take_profit)
    assert undecided > 0


class TestElMargen:
    def test_un_umbral_a_menos_del_margen_no_se_decide(self) -> None:
        for offset, expected in ((0.0, 0), (0.9e-6, 0), (-0.9e-6, 0), (1.1e-6, 1), (-1.1e-6, -1)):
            assert kernels.compare(5.0 + offset, 0.0, 5.0) == expected

    def test_un_error_que_pasa_de_la_mitad_del_margen_no_se_decide(self) -> None:
        assert kernels.compare(6.0, 0.4e-6, 5.0) == 1
        assert kernels.compare(6.0, 0.6e-6, 5.0) == 0
        assert kernels.compare(6.0, math.nan, 5.0) == 0
        assert kernels.compare(math.inf, 0.0, 5.0) == 0

    @pytest.mark.parametrize(
        "value",
        ["0.005", "-0.005", "0.015", "1.2345", "-0.355", "19.51", "0.0049999", "0.0050011", "7"],
    )
    def test_los_centavos_que_decide_el_binario64_son_los_del_punto_fijo(self, value: str) -> None:
        decided, cents = kernels.to_cents(float(value), 0.0)
        exact = fixed_to_cents(parse_fixed(value))
        distance = abs(Fraction(value) * 100 - math.floor(Fraction(value) * 100) - Fraction(1, 2))
        assert decided == (distance >= Fraction(1, 10_000))
        if decided:
            assert cents == exact

    def test_un_valor_enorme_no_se_decide_porque_su_error_pasa_del_margen(self) -> None:
        assert kernels.to_cents(2.0**51, 0.0) == (False, 0)
        assert kernels.to_cents(math.nan, 0.0) == (False, 0)

    def test_un_precio_que_no_es_un_binario64_normal_no_se_decide(self) -> None:
        tiny = 1e-310
        assert kernels.multiplier_pnl(True, 10.0, 100.0, 0.36, tiny, tiny)[1] == math.inf
        assert not kernels.multiplier_pnl(True, 10.0, 100.0, 0.36, 1000.0, math.inf)[1] < 1.0
        step = kernels.tick_multiplier_step(
            True, 10.0, 100.0, 0.36, math.nan, math.nan, 1000.0, math.inf, kernels.OPEN
        )
        assert step[0] == kernels.UNDECIDED

    def test_una_entrada_que_da_un_infinito_la_decide_el_punto_fijo(self) -> None:
        # Un decimal desde unos 1,8·10^308 da un infinito en binario64; con un precio finito, el
        # resultado y su cota saldrían finitos sin la guarda.
        entry, price = float("2" + "0" * 308), 1e308
        assert entry == math.inf
        assert kernels.multiplier_pnl(True, 10.0, 1.0, 1.0, entry, price)[1] == math.inf
        for up in (True, False):
            step = kernels.tick_multiplier_step(
                up, 10.0, 1.0, 1.0, math.nan, math.nan, entry, price, kernels.OPEN
            )
            assert step[0] == kernels.UNDECIDED

    def test_dos_decimales_con_el_mismo_binario64_los_decide_el_punto_fijo(self) -> None:
        entry, exit_ = "1", "1.00000000000000001"
        assert float(entry) == float(exit_)
        assert kernels.callput_settle(True, 10.0, 19.5, float(entry), float(exit_))[0] == (
            kernels.UNDECIDED
        )
        assert kernels.exact_callput_settle(
            True, parse_fixed("10"), parse_fixed("19.5"), parse_fixed(entry), parse_fixed(exit_)
        ) == (kernels.WON, 950)
        assert kernels.callput_settle(False, 10.0, 19.5, 1000.0, 999.99) == (kernels.WON, 950)
        assert kernels.callput_settle(True, 10.0, 19.5, 1000.0, 999.99) == (kernels.LOST, -1000)
