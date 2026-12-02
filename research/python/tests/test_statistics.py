"""La métrica principal, los estadísticos suficientes y la PBO (ADR-0025 §2 a §4 y §14; PR 4c de
ADR-0023 §14)."""

import itertools
import math
from decimal import ROUND_HALF_EVEN, Decimal, localcontext
from fractions import Fraction

import numpy as np
import pytest

from buoh_research import evaluator as ev
from buoh_research import statistics as st

DAY = st.DAY_MS


def _reference_sharpe(cents: list[int]) -> float:
    """El Sharpe diario escrito de otra forma, con la misma aritmética de ADR-0025 §8."""
    returns = [value / 100_000 for value in cents]
    mean = math.fsum(returns) / len(returns)
    return mean / math.sqrt(
        math.fsum((value - mean) ** 2 for value in returns) / (len(returns) - 1)
    )


def test_el_sharpe_diario_es_la_media_entre_la_desviacion_muestral() -> None:
    cents = [120, -40, 300, 0, -75]
    value = st.daily_sharpe(cents)
    assert value is not None
    assert value == pytest.approx(_reference_sharpe(cents), rel=1e-15)
    # Con r_d = c / 100 000: media 61 / 100 000, y la desviación de los centavos entre 100 000.
    mean = Fraction(305, 5)
    variance = sum((Fraction(item) - mean) ** 2 for item in cents) / 4
    assert value == pytest.approx(float(mean) / math.sqrt(variance), rel=1e-15)


def test_sin_dos_dias_distintos_el_sharpe_no_esta_definido() -> None:
    assert st.daily_sharpe([]) is None
    assert st.daily_sharpe([500]) is None
    assert st.daily_sharpe([0, 0, 0]) is None
    assert st.daily_sharpe([7, 7]) is None
    assert st.micros(None) == 0


def test_las_millonesimas_son_el_binario64_exacto_redondeado_al_par() -> None:
    rng = np.random.default_rng(20261202)
    for value in [*rng.normal(0.0, 3.0, size=500).tolist(), 0.1234565, -2.0000005, 1e-7]:
        with localcontext() as context:
            context.prec = 1200
            expected = (Decimal(value) * 1_000_000).quantize(Decimal(1), rounding=ROUND_HALF_EVEN)
        assert st.micros(value) == int(expected)
    assert st.micros(0.1234565) == 123456  # el binario64 de 0,1234565 queda por debajo
    assert st.micros(-0.25) == -250000


def _schedule(
    day: int, intervals: tuple[tuple[int, int], ...], instant: int = 0
) -> ev.ScheduleEvent:
    return ev.ScheduleEvent(instant_ms=instant, date=ev._date_of(day), intervals=intervals)


def test_los_dias_son_los_de_la_ventana_con_horario() -> None:
    first = 20_458  # 2026-01-05
    events: list[ev.EvaluatorEvent] = [
        _schedule(first, ((first * DAY, (first + 1) * DAY),)),
        _schedule(first + 1, ()),  # cerrado
        _schedule(first + 2, ((first * DAY + 1, first * DAY + 2),)),
        # Un horario posterior del mismo día lo sustituye.
        _schedule(first + 2, (), instant=5),
        _schedule(first + 3, (((first + 3) * DAY, (first + 4) * DAY),)),
        ev.WindowCloseEvent(instant_ms=(first + 4) * DAY),
        _schedule(first + 4, (((first + 4) * DAY, (first + 5) * DAY),)),
    ]
    days = st.schedule_days(events, first * DAY, (first + 5) * DAY)
    assert days == frozenset({first, first + 3})
    # La ventana corta los días.
    assert st.schedule_days(events, (first + 1) * DAY, (first + 3) * DAY) == frozenset()


def test_cada_resultado_cuenta_en_su_dia_y_el_cierre_en_el_ultimo() -> None:
    days = {10, 11, 13}
    settlements = [(10 * DAY + 5, 300), (10 * DAY + 9, -100), (12 * DAY, 50), (14 * DAY, 25)]
    # El cierre de la ventana, a las 00:00 del día 14, cuenta el 13; el 12 no tiene horario, pero
    # tiene una liquidada y cuenta.
    assert st.daily_cents(settlements, days, 14 * DAY) == [200, 0, 50, 25]


def test_la_caida_es_la_del_resultado_acumulado() -> None:
    assert st.max_drawdown_cents([]) == 0
    assert st.max_drawdown_cents([(0, 100), (1, -30), (2, -50), (3, 200), (4, -60)]) == 80
    assert st.max_drawdown_cents([(0, -40), (1, -10)]) == 50


def test_los_estadisticos_suficientes_son_enteros_exactos() -> None:
    values = [2**52, -(2**52), 123_456_789, -1]
    stats = st.statistics_of(values)
    assert stats == st.Statistics(4, 123_456_788, 2 * 2**104 + 123_456_789**2 + 1)
    assert stats.document() == {
        "count": 4,
        "sum_micros": "123456788",
        "sum_squares_micros": str(2 * 2**104 + 123_456_789**2 + 1),
    }
    assert st.statistics_of([]).document() == {
        "count": 0,
        "sum_micros": "0",
        "sum_squares_micros": "0",
    }


def _naive_pbo(daily: list[list[int]]) -> int:
    """La PBO de ADR-0025 §4 sin vectorizar, con fracciones exactas para cada Sharpe."""
    strategies, days = len(daily), len(daily[0])
    size = days // 16
    blocks = [list(range(b * size, (b + 1) * size)) for b in range(15)]
    blocks.append(list(range(15 * size, days)))

    def sharpe(values: list[int]) -> Fraction | float:
        count, total = len(values), sum(values)
        spread = count * sum(value * value for value in values) - total * total
        if count < 2 or spread <= 0:
            return 0.0
        # El orden de los Sharpe sin raíces: el signo y el cuadrado con su signo.
        square = Fraction(total * total * (count - 1), count * spread)
        return square if total > 0 else -square

    overfit = 0
    combinations = list(itertools.combinations(range(16), 8))
    for chosen in combinations:
        inside = [day for block in chosen for day in blocks[block]]
        outside = [day for block in range(16) if block not in chosen for day in blocks[block]]
        scores_in = [sharpe([item[day] for day in inside]) for item in daily]
        best = max(range(strategies), key=lambda index: (scores_in[index], -index))
        scores_out = [sharpe([item[day] for day in outside]) for item in daily]
        rank = 1 + sum(
            1
            for index in range(strategies)
            if (scores_out[index], index) < (scores_out[best], best)
        )
        overfit += 2 * rank <= strategies + 1
    return round(Fraction(overfit * 1_000_000, len(combinations)))


def test_la_pbo_coincide_con_su_calculo_sin_vectorizar() -> None:
    rng = np.random.default_rng(20261203)
    for strategies, days in ((2, 16), (5, 37), (9, 64)):
        daily = rng.integers(-500, 501, size=(strategies, days)).tolist()
        assert st.pbo_micros(daily) == _naive_pbo(daily)


def test_la_pbo_de_resultados_conocidos() -> None:
    base = [((day * 7919) % 23) - 11 for day in range(32)]
    # Una que gana a la otra en cualquier tramo, con la misma varianza: nunca hay sobreajuste.
    assert st.pbo_micros([[value + 3 for value in base], base]) == 0
    assert st.pbo_micros([base, [value + 3 for value in base]]) == 0
    # Dos iguales: la mejor dentro es la de menor número, que fuera queda primera por el
    # desempate y en la mitad de abajo.
    assert st.pbo_micros([base, base]) == 1_000_000
    # Sin bastantes días o estrategias, no se calcula.
    assert st.pbo_micros([base[:15], base[:15]]) is None
    assert st.pbo_micros([base]) is None
    with pytest.raises(ValueError, match="mismos días"):
        st.pbo_micros([base, base[:20]])


def test_la_pbo_con_centavos_que_no_caben_en_int64() -> None:
    rng = np.random.default_rng(5)
    daily = (rng.integers(-500, 501, size=(3, 20)) * 10**9).tolist()
    assert st.pbo_micros(daily) == _naive_pbo(daily)


def test_fixed6() -> None:
    assert st.fixed6(312_500) == "0.312500"
    assert st.fixed6(1_000_000) == "1.000000"
    assert st.fixed6(0) == "0.000000"
    with pytest.raises(ValueError, match="0 a 1"):
        st.fixed6(1_000_001)
