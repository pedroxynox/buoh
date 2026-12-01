"""La biblioteca de indicadores 1.0.0 con los vectores compartidos (ADR-0022 §11 y §12).

Los valores esperados los calculó, fuera de `packages/strategy-sdk` y de este motor, una
implementación de referencia en Python escrita desde la ADR. Cada valor se compara por sus 64 bits.
"""

import datetime
from typing import Any

import numpy as np
import pytest

from buoh_research import indicators, jit
from buoh_research.indicators import (
    INDICATOR_LIBRARY_VERSION,
    INDICATOR_NAMES,
    IndicatorSeries,
    binary64_bits,
    compute_indicator,
    decimal_to_binary64,
    indicator_key,
)
from tests.vectors import check_manifest, read_json

DIRECTORY = "strategy-indicators/v1"
SERIES: list[dict[str, Any]] = read_json(DIRECTORY, "series.json")
CASES: list[dict[str, Any]] = read_json(DIRECTORY, "indicators.json")


def _instant_ms(text: str) -> int:
    instant = datetime.datetime.fromisoformat(text.replace("Z", "+00:00"))
    epoch = datetime.datetime(1970, 1, 1, tzinfo=datetime.UTC)
    return (instant - epoch) // datetime.timedelta(milliseconds=1)


def _series(points: list[dict[str, str]]) -> IndicatorSeries:
    def prices(field: str) -> np.ndarray[Any, np.dtype[np.float64]]:
        return np.array([decimal_to_binary64(point[field]) for point in points], dtype=np.float64)

    return IndicatorSeries(
        close=prices("close"),
        high=prices("high"),
        low=prices("low"),
        instant_ms=np.array([_instant_ms(point["instant_utc"]) for point in points], np.int64),
    )


BY_NAME = {vector["name"]: _series(vector["points"]) for vector in SERIES}


def _bits(indicator: dict[str, Any], series: IndicatorSeries) -> list[str | None]:
    result = compute_indicator(indicator, series)
    return [
        binary64_bits(float(value)) if defined else None
        for value, defined in zip(result.values, result.defined, strict=True)
    ]


def _case(name: str) -> list[str | None]:
    return next(case["values"] for case in CASES if case["name"] == name)


def test_los_vectores_coinciden_con_su_manifiesto() -> None:
    manifest = check_manifest(DIRECTORY, ["indicators.json", "series.json"])
    assert manifest["vector_id"] == "strategy-indicators-v1"
    assert manifest["indicator_library_version"] == INDICATOR_LIBRARY_VERSION


def test_cubren_los_13_indicadores_con_un_valor_por_punto() -> None:
    assert {case["indicator"]["indicator"] for case in CASES} == INDICATOR_NAMES
    assert len(INDICATOR_NAMES) == 13
    assert len({case["name"] for case in CASES}) == len(CASES)
    for case in CASES:
        assert len(case["values"]) == BY_NAME[case["series"]].close.size, case["name"]


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_da_los_mismos_bits_en_cada_punto(case: dict[str, Any]) -> None:
    assert _bits(case["indicator"], BY_NAME[case["series"]]) == case["values"]


def test_fijan_los_casos_limite_de_la_adr() -> None:
    fifty = binary64_bits(50.0)
    hundred = binary64_bits(100.0)
    # Con el precio quieto, `zscore` y `bollinger_pct` quedan indefinidos y `rsi` da 50.
    assert _case("plano_y_rupturas/zscore_5")[4:25] == [None] * 21
    assert _case("plano_y_rupturas/bollinger_pct_5_k2")[4:25] == [None] * 21
    assert _case("plano_y_rupturas/rsi_5")[5:25] == [fifty] * 20
    # Solo subidas: `rsi` da 100.
    assert _case("subida/rsi_14")[14:] == [hundred] * 16


def test_las_funciones_compiladas_no_usan_fastmath() -> None:
    assert jit.FASTMATH is False
    assert jit.PARALLEL is False
    kernels = [value for value in vars(indicators).values() if hasattr(value, "targetoptions")]
    assert len(kernels) >= 12
    for kernel in kernels:
        assert kernel.targetoptions.get("fastmath", False) is False, kernel
        assert kernel.targetoptions.get("parallel", False) is False, kernel


def test_no_modifica_la_serie() -> None:
    series = BY_NAME["oro_velas_1m"]
    before = [array.copy() for array in (series.close, series.high, series.low, series.instant_ms)]
    for indicator in (
        {"indicator": "atr", "n": 14},
        {"indicator": "bollinger_pct", "n": 20, "k": "2"},
    ):
        compute_indicator(indicator, series)
    after = (series.close, series.high, series.low, series.instant_ms)
    for old, new in zip(before, after, strict=True):
        assert np.array_equal(old, new)


def test_el_nombre_lleva_sus_parametros() -> None:
    assert indicator_key({"indicator": "price"}) == "price"
    assert indicator_key({"indicator": "sma", "n": 20}) == "sma(20)"
    assert indicator_key({"indicator": "bollinger_pct", "n": 20, "k": "2.5"}) == (
        "bollinger_pct(20, 2.5)"
    )


class TestLasEntradas:
    def test_solo_acepta_decimales_canonicos(self) -> None:
        assert decimal_to_binary64("1000.25") == 1000.25
        assert decimal_to_binary64("0") == 0.0
        for text in (
            "01",
            "1.",
            ".5",
            "+1",
            "1e3",
            " 1",
            "1 ",
            "1\n",
            "\u0661",
            "NaN",
            "-0",
            "-0.0",
        ):
            with pytest.raises(ValueError):
                decimal_to_binary64(text)
        with pytest.raises(ValueError):
            decimal_to_binary64("1" + "0" * 400)

    def test_redondea_al_mas_cercano(self) -> None:
        assert binary64_bits(decimal_to_binary64("0.1")) == "3fb999999999999a"

    def test_rechaza_un_precio_no_finito_o_menos_cero(self) -> None:
        good = np.array([1.0, 2.0])
        instants = np.array([0, 1000], dtype=np.int64)
        for bad in (np.array([1.0, np.inf]), np.array([1.0, np.nan]), np.array([1.0, -0.0])):
            with pytest.raises(ValueError, match="precio"):
                IndicatorSeries(close=bad, high=good, low=good, instant_ms=instants)

    def test_rechaza_un_instante_que_no_es_un_entero_desde_1970(self) -> None:
        prices = np.array([1.0])
        for bad in (np.array([-1], np.int64), np.array([2**53], np.int64)):
            with pytest.raises(ValueError, match="instante"):
                IndicatorSeries(close=prices, high=prices, low=prices, instant_ms=bad)
        with pytest.raises(ValueError, match="instantes"):
            IndicatorSeries(
                close=prices,
                high=prices,
                low=prices,
                instant_ms=np.array([0.0]),
            )

    def test_rechaza_arrays_de_otra_longitud_o_tipo(self) -> None:
        instants = np.array([0], dtype=np.int64)
        with pytest.raises(ValueError, match="longitud"):
            IndicatorSeries(
                close=np.array([1.0]),
                high=np.array([1.0, 2.0]),
                low=np.array([1.0]),
                instant_ms=instants,
            )
        with pytest.raises(ValueError, match="longitud"):
            IndicatorSeries(
                close=np.array([1], dtype=np.int64),
                high=np.array([1.0]),
                low=np.array([1.0]),
                instant_ms=instants,
            )

    @pytest.mark.parametrize(
        "indicator",
        [
            {"indicator": "macd", "n": 12},
            {"indicator": "price", "n": 2},
            {"indicator": "sma"},
            {"indicator": "sma", "n": 1},
            {"indicator": "sma", "n": 501},
            {"indicator": "return", "n": 0},
            {"indicator": "rsi", "n": 101},
            {"indicator": "atr", "n": 1},
            {"indicator": "sma", "n": True},
            {"indicator": "sma", "n": 20.5},
            {"indicator": "sma", "n": 20, "k": "2"},
            {"indicator": "bollinger_pct", "n": 20},
            {"indicator": "bollinger_pct", "n": 20, "k": "4"},
            {"indicator": "bollinger_pct", "n": 20, "k": 2},
        ],
    )
    def test_rechaza_un_indicador_fuera_de_la_biblioteca(self, indicator: dict[str, Any]) -> None:
        with pytest.raises(ValueError):
            compute_indicator(indicator, BY_NAME["r100_ticks"])

    def test_rechaza_un_calculo_no_finito(self) -> None:
        # Un cierre de 0 hace infinito el rendimiento siguiente, como en TypeScript.
        prices = np.array([0.0, 1.0])
        series = IndicatorSeries(
            close=prices, high=prices, low=prices, instant_ms=np.array([0, 1], np.int64)
        )
        with pytest.raises(ValueError, match="no finito"):
            compute_indicator({"indicator": "return", "n": 1}, series)
        # Y un precio cerca del máximo desborda la suma de la media.
        big = np.array([1.7e308, 1.7e308])
        series = IndicatorSeries(
            close=big, high=big, low=big, instant_ms=np.array([0, 1], np.int64)
        )
        with pytest.raises(ValueError, match="no finito"):
            compute_indicator({"indicator": "sma", "n": 2}, series)

    def test_un_movimiento_no_finito_falla_aunque_no_llegue_a_la_media(self) -> None:
        # Como TypeScript, que guarda la semilla de Wilder en su estado y lo comprueba.
        prices = np.array([-1.7e308, 1.7e308])
        series = IndicatorSeries(
            close=prices, high=prices, low=prices, instant_ms=np.array([0, 1], np.int64)
        )
        for name in ("rsi", "atr"):
            with pytest.raises(ValueError, match="no finito"):
                compute_indicator({"indicator": name, "n": 5}, series)

    def test_una_media_de_wilder_no_finita_falla_aunque_el_rsi_de_100(self) -> None:
        # Dos subidas finitas cuya suma desborda: el `rsi` sería 100, pero su estado no es finito.
        prices = np.array([-1.7e308, 0.0, 1.7e308])
        series = IndicatorSeries(
            close=prices, high=prices, low=prices, instant_ms=np.array([0, 1, 2], np.int64)
        )
        with pytest.raises(ValueError, match="no finito"):
            compute_indicator({"indicator": "rsi", "n": 2}, series)

    def test_n_entero_escrito_con_decimales_es_el_mismo(self) -> None:
        series = BY_NAME["r100_ticks"]
        same = compute_indicator({"indicator": "sma", "n": 20.0}, series)
        expected = compute_indicator({"indicator": "sma", "n": 20}, series)
        assert np.array_equal(same.values, expected.values)
        assert np.array_equal(same.defined, expected.defined)

    def test_una_serie_mas_corta_que_n_queda_indefinida(self) -> None:
        prices = np.array([1.0, 2.0, 3.0])
        series = IndicatorSeries(
            close=prices, high=prices, low=prices, instant_ms=np.array([0, 1, 2], np.int64)
        )
        for name in ("sma", "ema", "rsi", "atr", "volatility", "highest", "zscore"):
            result = compute_indicator({"indicator": name, "n": 5}, series)
            assert not bool(result.defined.any()), name
        empty = np.array([], dtype=np.float64)
        series = IndicatorSeries(
            close=empty, high=empty, low=empty, instant_ms=np.array([], dtype=np.int64)
        )
        assert compute_indicator({"indicator": "ema", "n": 2}, series).values.size == 0
