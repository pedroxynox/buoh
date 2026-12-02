"""El estudio de un mercado (PR 4d3b de ADR-0023 §14; ADR-0023 §1, paso 2): sus patrones, con
series armadas para que cada uno tenga un valor que se sabe de antemano."""

import math
from collections.abc import Callable
from pathlib import Path
from typing import Any, Final

from buoh_research import evaluator as ev
from buoh_research import host as hs
from buoh_research import report as rp
from buoh_research import search as se
from buoh_research import study as sd
from buoh_research.contracts import load_validator
from buoh_research.journal import Journal, StudyEntry
from scripts import datos_sinteticos as ds

MINUTE: Final = 60_000
HOUR: Final = 3_600_000
DAY: Final = 86_400_000
# El lunes 2026-01-05 a las 00:00 UTC.
START: Final = ds.START
PROFILE: Final = ev.EvaluatorProfile("sintetico", "0" * 64)


def _series(
    symbol: str,
    minutes: int,
    step: Callable[[int], float],
    *,
    skip: Callable[[int], bool] = lambda _minute: False,
    candles: bool = False,
) -> se.SeriesData:
    """Un cierre por minuto desde `START`: el retorno del minuto `m` es `step(m)`."""
    items: list[hs.HostItem] = []
    price = 1000.0
    for minute in range(minutes):
        price *= 1 + step(minute)
        if skip(minute):
            continue
        start = START + minute * MINUTE
        place = ev.ObservationRef(symbol, 1, f"o{minute}")
        if candles:
            text = repr(price)
            value: hs.HostInput = hs.DerivCandleInput(
                symbol, False, start, text, text, text, text, place, PROFILE
            )
            items.append(hs.HostItem(value, start + MINUTE))
        else:
            # Dos ticks por minuto: cuenta el último.
            items.append(
                hs.HostItem(hs.HistoryTickInput(symbol, "1", start, place, PROFILE), start)
            )
            tick = hs.HistoryTickInput(symbol, repr(price), start + 30_000, place, PROFILE)
            items.append(hs.HostItem(tick, start + 30_000))
    return se.SeriesData(symbol, "sintetico", "0" * 64, None, tuple(items))


def _alternating(size: float) -> Callable[[int], float]:
    return lambda minute: size if minute % 2 == 0 else -size


def _by(patterns: tuple[sd.Pattern, ...], name: str) -> dict[Any, sd.Pattern]:
    return {
        (item.bucket if item.other_symbol is None else item.other_symbol): item
        for item in patterns
        if item.pattern == name
    }


def _close(micros: int, expected: float) -> bool:
    return abs(micros - expected * 1_000_000) <= abs(expected) * 1000


def test_la_autocorrelacion_de_unos_retornos_que_alternan() -> None:
    data = {"market": _series("R_100", 3 * 24 * 60, _alternating(0.001))}
    result = sd.study(data, (START, START + 3 * DAY), {})
    lags = _by(result.patterns, "autocorrelation")
    assert sorted(lags) == [1, 2, 3, 4, 5]
    for lag, item in lags.items():
        assert _close(item.value_micros, -1.0 if lag % 2 else 1.0)
        # Los pares: cada retorno con el de `lag` minutos antes; el primer minuto no tiene retorno.
        assert item.sample == 3 * 24 * 60 - 1 - lag
        assert (item.from_ms, item.to_ms) == (START, START + 3 * DAY)


def test_la_volatilidad_de_cada_hora_y_de_cada_dia_en_puntos_basicos() -> None:
    def step(minute: int) -> float:
        size = 0.002 if minute // 60 % 24 == 8 else 0.001
        return size if minute % 2 == 0 else -size

    result = sd.study({"market": _series("R_100", 2 * 24 * 60, step)}, (START, START + 2 * DAY), {})
    hours = _by(result.patterns, "hour_of_day")
    assert sorted(hours) == list(range(24))
    for hour, item in hours.items():
        assert _close(item.value_micros, 20.0 if hour == 8 else 10.0)
    assert hours[0].sample == 2 * 60 - 1
    assert hours[1].sample == 2 * 60
    days = _by(result.patterns, "day_of_week")
    # El 2026-01-05 es lunes (1) y el 06, martes (2).
    assert sorted(days) == [1, 2]
    assert days[1].sample == 24 * 60 - 1


def test_los_regimenes_de_una_volatilidad_que_se_agrupa() -> None:
    sizes = (0.001, 0.002, 0.004)

    def step(minute: int) -> float:
        # Ocho horas tranquilas, ocho medias y ocho agitadas, cada día.
        size = sizes[minute // 60 % 24 // 8]
        return size if minute % 2 == 0 else -size

    result = sd.study({"market": _series("R_100", 4 * 24 * 60, step)}, (START, START + 4 * DAY), {})
    regimes = _by(result.patterns, "volatility_regime")
    assert sorted(regimes) == [0, 1, 2]
    # De cada 8 horas seguidas de un régimen, 7 siguen en él; la última hora no tiene siguiente.
    assert (regimes[0].sample, regimes[1].sample, regimes[2].sample) == (32, 32, 31)
    assert regimes[0].value_micros == regimes[1].value_micros == 875_000
    assert regimes[2].value_micros == round(28 / 31 * 1_000_000)


def test_la_relacion_con_otro_mercado_por_sus_retornos_de_cada_hora() -> None:
    def step(minute: int) -> float:
        return 0.0005 * math.sin(minute / 7) + (0.001 if minute // 60 % 3 == 0 else -0.0004)

    window = (START, START + 3 * DAY)
    market = _series("R_100", 3 * 24 * 60, step)
    same = sd.study({"market": market}, window, {}).closes[0]
    inverse = sd.HourlyCloses(
        "frxXAUUSD",
        START + DAY,
        START + 4 * DAY,
        {hour: 1_000_000 / price for hour, price in same.closes.items()},
    )
    copied = sd.HourlyCloses("cryBTCUSD", *window, dict(same.closes))
    # La de su propio mercado no cuenta.
    result = sd.study(
        {"market": market}, window, {"R_100": same, "frxXAUUSD": inverse, "cryBTCUSD": copied}
    )
    cross = _by(result.patterns, "cross_market")
    assert sorted(cross) == ["cryBTCUSD", "frxXAUUSD"]
    assert _close(cross["cryBTCUSD"].value_micros, 1.0)
    assert cross["frxXAUUSD"].value_micros < -990_000
    # La ventana es la que comparten.
    assert (cross["frxXAUUSD"].from_ms, cross["frxXAUUSD"].to_ms) == (START + DAY, START + 3 * DAY)
    assert cross["frxXAUUSD"].bucket is None


def test_en_una_busqueda_del_oro_compara_con_la_serie_de_r_100_de_la_misma_busqueda() -> None:
    gold = _series("frxXAUUSD", 2 * 24 * 60, lambda minute: 0.001 * math.cos(minute / 5))
    r100 = _series("R_100", 2 * 24 * 60, lambda minute: 0.001 * math.cos(minute / 5))
    result = sd.study({"market": gold, "r_100": r100}, (START, START + 2 * DAY), {})
    assert sorted(_by(result.patterns, "cross_market")) == ["R_100"]
    assert {closes.symbol for closes in result.closes} == {"R_100", "frxXAUUSD"}
    assert {item.symbol for item in result.patterns} == {"frxXAUUSD"}


def test_solo_cuentan_los_minutos_seguidos_de_la_ventana_y_las_velas_por_su_cierre() -> None:
    every_other_hour = _series(
        "R_100", 24 * 60, _alternating(0.001), skip=lambda minute: minute // 60 % 2 == 1
    )
    result = sd.study({"market": every_other_hour}, (START, START + DAY), {})
    hours = _by(result.patterns, "hour_of_day")
    # Las horas impares no tienen cierres, y la primera de cada hora par no tiene retorno.
    assert sorted(hours) == list(range(0, 24, 2))
    assert hours[2].sample == 59
    candles = _series("R_100", 24 * 60, _alternating(0.001), candles=True)
    window = (START + 6 * HOUR, START + 12 * HOUR)
    result = sd.study({"market": candles}, window, {})
    assert sorted(_by(result.patterns, "hour_of_day")) == [6, 7, 8, 9, 10, 11]
    assert result.closes[0].from_ms == window[0]
    assert min(result.closes[0].closes) * HOUR == window[0]


def test_sin_muestra_suficiente_no_sale_ningun_patron() -> None:
    flat = _series("R_100", 30, lambda _minute: 0.0)
    result = sd.study({"market": flat}, (START, START + DAY), {})
    # Sin variación no hay correlación, y la desviación de cada hora es 0.
    assert _by(result.patterns, "autocorrelation") == {}
    assert _by(result.patterns, "hour_of_day")[0].value_micros == 0
    assert sd.study({"market": _series("R_100", 1, _alternating(0.1))}, (START, START + DAY), {})


def test_los_cierres_de_cada_hora_se_guardan_y_lo_que_no_se_lee_no_cuenta(tmp_path: Path) -> None:
    store = sd.ClosesStore(tmp_path)
    closes = sd.HourlyCloses("R_100", START, START + DAY, {10: 1.5, 11: 1.25})
    store.save(closes)
    assert store.load() == {"R_100": closes}
    (tmp_path / "estudio" / "frxXAUUSD.json").write_text("{", encoding="utf-8")
    (tmp_path / "estudio" / "otro.json").write_bytes(
        (tmp_path / "estudio" / "R_100.json").read_bytes()
    )
    assert store.load() == {"R_100": closes}


def test_los_patrones_van_en_el_informe_como_su_contrato() -> None:
    data = {"market": _series("R_100", 3 * 24 * 60, lambda minute: 0.001 * math.sin(minute))}
    window = (START, START + 3 * DAY)
    others = {
        "cryBTCUSD": sd.HourlyCloses(
            "cryBTCUSD", *window, {h: 1.0 + h % 5 for h in range(491_000, 491_100)}
        )
    }
    result = sd.study(data, window, others)
    assert result.patterns
    journal = Journal(START, START)
    journal.studies[(START, "R_100")] = StudyEntry(START, "R_100", START + HOUR, result.patterns)
    report = rp.weekly_report(journal, START, engine_version="1.0.0")
    assert load_validator("research-weekly-report").errors(report) == []
    assert rp.report_rule_errors(report) == []
    assert len(report["patterns"]) == len(result.patterns)
    assert sd.signed_fixed6(-1) == "-0.000001"
    assert sd.signed_fixed6(0) == "0.000000"
    assert sd.signed_fixed6(-12_345_678) == "-12.345678"
