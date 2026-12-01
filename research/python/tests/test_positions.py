"""Los importes de punto fijo y la posición con los vectores compartidos (ADR-0022 §11 y ADR-0023
§3).

Los resultados esperados los calculó, fuera de `packages/strategy-sdk` y de este motor, una
implementación de referencia en Python escrita desde la ADR, con fracciones exactas. Cada vector
se recorre dos veces: con los núcleos de binario64, que piden el punto fijo cerca de un umbral, y
solo con el punto fijo. Las dos tienen que dar lo mismo que la referencia.
"""

import dataclasses
from collections.abc import Callable, Iterator
from typing import Any

import pytest

from buoh_research import position_kernels as kernels
from buoh_research.amounts import (
    cents_to_fixed,
    fixed_product,
    fixed_quotient,
    fixed_to_cents,
    format_fixed,
    parse_fixed,
)
from buoh_research.position import (
    PositionCandle,
    PositionClose,
    PositionState,
    PositionStep,
    PositionTick,
    defer_tick_sales,
    drawdown_reached,
    initial_drawdown_state,
    liquidate_candle_position,
    liquidate_tick_position,
    open_candle_position,
    open_tick_position,
    position_mark_cents,
    request_tick_sale,
    sell_candle_position_at_close,
    step_candle_position,
    step_drawdown,
    step_tick_position,
)
from tests.vectors import check_manifest, read_json

DIRECTORY = "strategy-positions/v1"
POSITIONS: list[dict[str, Any]] = read_json(DIRECTORY, "positions.json")
AMOUNTS: dict[str, Any] = read_json(DIRECTORY, "amounts.json")

_FAST_KERNELS = (
    "tick_multiplier_step",
    "multiplier_cents",
    "candle_multiplier_step",
    "callput_settle",
)
_EXACT_KERNELS = tuple(f"exact_{name}" for name in _FAST_KERNELS)


def _tick(tick: dict[str, Any]) -> PositionTick:
    return PositionTick(
        price=tick["price"],
        source_time_ms=tick["source_time_ms"],
        from_recovery=tick["from_recovery"],
    )


def _close(close: PositionClose | None) -> dict[str, Any] | None:
    if close is None:
        return None
    vector: dict[str, Any] = {
        "cause": close.cause,
        "exit_price": close.exit_price,
        "exit_time_ms": close.exit_time_ms,
        "result_cents": close.result_cents,
    }
    if close.won is not None:
        vector["won"] = close.won
    return vector


def _run(vector: dict[str, Any]) -> dict[str, Any]:
    state: PositionState
    open_close: PositionClose | None = None
    if vector["data"] == "ticks":
        opened = open_tick_position(
            contract=vector["contract"],
            costs=vector["costs"],
            entry=_tick(vector["entry"]),
            latency_ms=vector["latency_ms"],
            purchase_ms=vector["purchase_ms"],
            stake=vector["stake"],
        )
        state = opened.state
        open_close = opened.close
    else:
        state = open_candle_position(
            contract=vector["contract"],
            costs=vector["costs"],
            entry_open=vector["entry"]["open"],
            entry_start_ms=vector["entry"]["start_ms"],
            stake=vector["stake"],
        )
    open_mark = position_mark_cents(state)
    steps = []
    for step in vector["steps"]:
        result: PositionStep
        if "tick" in step:
            result = step_tick_position(state, _tick(step["tick"]))
        elif "candle" in step:
            candle = step["candle"]
            result = step_candle_position(
                state,
                PositionCandle(
                    open=candle["open"],
                    high=candle["high"],
                    low=candle["low"],
                    close=candle["close"],
                    start_ms=candle["start_ms"],
                    end_ms=candle["end_ms"],
                ),
            )
        elif "sale" in step:
            sold = request_tick_sale(state, step["sale"]["deciding_source_time_ms"])
            result = PositionStep(close=None, state=sold)
        else:
            assert step == {"sell_at_close": True}
            result = sell_candle_position_at_close(state)
        state = result.state
        steps.append({"close": _close(result.close), "mark_cents": position_mark_cents(state)})
    return {"open_close": _close(open_close), "open_mark_cents": open_mark, "steps": steps}


def _undecided(*_args: object) -> tuple[int, ...]:
    return (kernels.UNDECIDED, 0, False)


@pytest.fixture
def only_fixed(monkeypatch: pytest.MonkeyPatch) -> None:
    """Ningún núcleo de binario64 decide: todo pasa al punto fijo."""
    monkeypatch.setattr(kernels, "tick_multiplier_step", lambda *a: _undecided(*a)[:2])
    monkeypatch.setattr(kernels, "callput_settle", lambda *a: _undecided(*a)[:2])
    monkeypatch.setattr(kernels, "multiplier_cents", lambda *_a: (False, 0))
    monkeypatch.setattr(kernels, "candle_multiplier_step", _undecided)


@pytest.fixture
def fixed_calls(monkeypatch: pytest.MonkeyPatch) -> Iterator[list[str]]:
    """Los gemelos de punto fijo que se llamaron, en orden."""
    calls: list[str] = []
    for name in _EXACT_KERNELS:
        exact = getattr(kernels, name)

        def counted(*args: object, _name: str = name, _exact: Any = exact) -> object:
            calls.append(_name)
            return _exact(*args)

        monkeypatch.setattr(kernels, name, counted)
    yield calls


def test_los_vectores_coinciden_con_su_manifiesto() -> None:
    manifest = check_manifest(DIRECTORY, ["amounts.json", "positions.json"])
    assert manifest["vector_id"] == "strategy-positions-v1"
    assert manifest["strategy_schema_version"] == "1.0.0"


def test_cubren_los_cuatro_tipos_y_cada_causa_con_ticks_y_con_velas() -> None:
    assert len({vector["name"] for vector in POSITIONS}) == len(POSITIONS)
    for data in ("ticks", "deriv_candles"):
        vectors = [vector for vector in POSITIONS if vector["data"] == data]
        assert {vector["contract"]["contract_type"] for vector in vectors} == {
            "MULTUP",
            "MULTDOWN",
            "CALL",
            "PUT",
        }
        closes = [
            close
            for vector in vectors
            for close in [vector["expected"]["open_close"]]
            + [step["close"] for step in vector["expected"]["steps"]]
            if close is not None
        ]
        assert {close["cause"] for close in closes} == {
            "exit_rule",
            "expiry",
            "max_duration",
            "stop_loss",
            "stop_out",
            "take_profit",
        }


_IDS = [vector["name"] for vector in POSITIONS]


@pytest.mark.parametrize("vector", POSITIONS, ids=_IDS)
def test_da_los_cierres_y_los_resultados_de_la_referencia(vector: dict[str, Any]) -> None:
    assert _run(vector) == vector["expected"]


@pytest.mark.parametrize("vector", POSITIONS, ids=_IDS)
@pytest.mark.usefixtures("only_fixed")
def test_solo_con_el_punto_fijo_da_lo_mismo(vector: dict[str, Any]) -> None:
    assert _run(vector) == vector["expected"]


# Los vectores en el borde de un umbral o de un medio centavo, o con un empate: el binario64 no
# los decide y pasa al punto fijo.
_AT_THE_EDGE = {
    "ticks/multup_stop_out_at_exact_stake": "exact_tick_multiplier_step",
    "ticks/multup_stop_loss_at_exact_amount": "exact_tick_multiplier_step",
    "ticks/multup_take_profit_at_exact_amount": "exact_tick_multiplier_step",
    "ticks/multup_quotient_rounding_reaches_take_profit": "exact_tick_multiplier_step",
    "ticks/multup_cents_half_even": "exact_tick_multiplier_step",
    "ticks/put_5_ticks_tie_loses": "exact_callput_settle",
    "ticks/put_1m_gap_exit_is_entry": "exact_callput_settle",
    "candles/put_5m_tie_loses_at_expiry": "exact_callput_settle",
}


@pytest.mark.parametrize("name", sorted(_AT_THE_EDGE))
def test_el_borde_lo_decide_el_punto_fijo(name: str, fixed_calls: list[str]) -> None:
    vector = next(vector for vector in POSITIONS if vector["name"] == name)
    assert _run(vector) == vector["expected"]
    assert _AT_THE_EDGE[name] in fixed_calls


def test_lejos_del_borde_decide_el_binario64(fixed_calls: list[str]) -> None:
    for vector in POSITIONS:
        if vector["name"] not in _AT_THE_EDGE:
            _run(vector)
    # Los demás vectores tienen sus resultados lejos de un umbral y de un medio centavo, y ningún
    # empate.
    assert fixed_calls == []


@pytest.mark.parametrize(
    "item",
    AMOUNTS["quotients"],
    ids=[f"{q['dividend']}/{q['divisor']}" for q in AMOUNTS["quotients"]],
)
def test_el_cociente_va_con_18_decimales_redondeado_al_par(item: dict[str, str]) -> None:
    quotient = fixed_quotient(parse_fixed(item["dividend"]), parse_fixed(item["divisor"]))
    assert format_fixed(quotient) == item["quotient"]


@pytest.mark.parametrize("item", AMOUNTS["cents"], ids=[c["value"] for c in AMOUNTS["cents"]])
def test_se_liquida_en_centavos_redondeados_al_par(item: dict[str, Any]) -> None:
    assert fixed_to_cents(parse_fixed(item["value"])) == item["cents"]


@pytest.mark.parametrize(
    "item", AMOUNTS["drawdowns"], ids=[d["name"] for d in AMOUNTS["drawdowns"]]
)
def test_la_caida_maxima(item: dict[str, Any]) -> None:
    state = initial_drawdown_state(item["start_equity_cents"])
    got = []
    for equity in item["equity_cents"]:
        step = step_drawdown(state, equity)
        state = step.state
        got.append(
            {
                "drawdown_cents": step.drawdown_cents,
                "reached": drawdown_reached(
                    step.drawdown_cents, item["max_drawdown_percent"], item["initial_capital"]
                ),
            }
        )
    assert got == item["expected"]


class TestLosImportes:
    def test_el_producto_es_exacto_y_rechaza_lo_que_no_cabe(self) -> None:
        product = fixed_product(parse_fixed("10"), parse_fixed("0.000000000000000123"))
        assert format_fixed(product) == "0.00000000000000123"
        assert format_fixed(fixed_product(parse_fixed("-1.5"), parse_fixed("2"))) == "-3"
        with pytest.raises(ValueError, match="decimales"):
            fixed_product(parse_fixed("0.1"), parse_fixed("0.000000000000000001"))
        with pytest.raises(ValueError, match="cero"):
            fixed_quotient(parse_fixed("1"), 0)

    @pytest.mark.parametrize(
        "text", ["0.0000000000000000001", "1e3", "01", "1.", ".5", "+1", " 1", "1\n", "\u0661"]
    )
    def test_solo_lee_decimales_canonicos_de_18_decimales_como_mucho(self, text: str) -> None:
        with pytest.raises(ValueError):
            parse_fixed(text)

    def test_escribe_el_decimal_canonico(self) -> None:
        assert format_fixed(parse_fixed("-0.50")) == "-0.5"
        assert format_fixed(parse_fixed("-0")) == "0"
        assert format_fixed(parse_fixed("1" + "0" * 30)) == "1" + "0" * 30

    def test_los_centavos_son_enteros_seguros(self) -> None:
        assert cents_to_fixed(-36) == parse_fixed("-0.36")
        for bad in (2**53, 0.5, True):
            with pytest.raises(ValueError):
                cents_to_fixed(bad)  # type: ignore[arg-type]
        with pytest.raises(ValueError, match="seguros"):
            fixed_to_cents(parse_fixed(str(2**53)) // 100)


def _multiplier(**overrides: object) -> dict[str, object]:
    return {
        "contract_type": "MULTUP",
        "max_duration_ms": 60_000,
        "multiplier": 100,
        "stop_loss": None,
        "take_profit": None,
        **overrides,
    }


def _callput(duration: int, unit: str) -> dict[str, object]:
    return {"contract_type": "CALL", "duration": {"duration": duration, "duration_unit": unit}}


def _open_ticks(contract: dict[str, object]) -> PositionState:
    costs = {"commission": "0.36"} if "multiplier" in contract else {"payout": "19.5"}
    return open_tick_position(
        contract=contract,
        costs=costs,
        entry=PositionTick("1000", 2000, False),
        latency_ms=1000,
        purchase_ms=1000,
        stake="10",
    ).state


def _step(state: PositionState, price: str, time_ms: int, recovery: bool = False) -> PositionStep:
    return step_tick_position(state, PositionTick(price, time_ms, recovery))


_CANDLE = PositionCandle(
    open="2650.1", high="2651", low="2650", close="2650.5", start_ms=60_000, end_ms=120_000
)


def _open_candles(contract: dict[str, object], **overrides: Any) -> PositionState:
    costs = {"commission": "0.2"} if "multiplier" in contract else {"payout": "18.2"}
    return open_candle_position(
        contract=contract,
        costs=costs,
        entry_open="2650.1",
        entry_start_ms=60_000,
        stake="10",
        **overrides,
    )


_TICK_BASE: Any = {
    "contract": _multiplier(),
    "costs": {"commission": "0.36"},
    "entry": PositionTick("1000", 2000, False),
    "latency_ms": 1000,
    "purchase_ms": 1000,
    "stake": "10",
}


class TestLaPosicionRechazaLoQueNoPuedePasar:
    @pytest.mark.parametrize(
        ("overrides", "match"),
        [
            ({"entry": PositionTick("1000", 2000, True)}, "recuperación"),
            ({"purchase_ms": 2001}, "compra"),
            ({"costs": {"payout": "19"}}, "comisión"),
            ({"costs": {"commission": "-0.1"}}, "negativo"),
            ({"entry": PositionTick("0", 2000, False)}, "mayor que cero"),
            ({"latency_ms": -1}, "milisegundos"),
            ({"stake": "10.5"}, "entero"),
            ({"stake": "0"}, "entero"),
            ({"contract": _callput(15, "s"), "costs": {"commission": "1"}}, "pago"),
            (
                {
                    "contract": _callput(15, "s"),
                    "costs": {"payout": "19"},
                    "entry": PositionTick("1000", 16_001, False),
                },
                "vencimiento",
            ),
        ],
    )
    def test_una_entrada_imposible(self, overrides: dict[str, Any], match: str) -> None:
        with pytest.raises(ValueError, match=match):
            open_tick_position(**{**_TICK_BASE, **overrides})

    def test_un_tick_anterior_un_paso_tras_el_cierre_y_una_venta_que_no_es_del_ultimo_tick(
        self,
    ) -> None:
        state = _open_ticks(_multiplier())
        with pytest.raises(ValueError, match="orden"):
            _step(state, "1000", 1999)
        with pytest.raises(ValueError, match="último tick"):
            request_tick_sale(state, 1999)
        selling = request_tick_sale(state, 2000)
        with pytest.raises(ValueError, match="ya está decidida"):
            request_tick_sale(selling, 2000)
        closed = _step(state, "900", 4000)
        assert closed.close is not None and closed.close.cause == "stop_out"
        with pytest.raises(ValueError, match="cerrada"):
            _step(closed.state, "1000", 6000)
        assert position_mark_cents(closed.state) is None
        with pytest.raises(ValueError):
            request_tick_sale(_open_ticks(_callput(5, "t")), 2000)
        with pytest.raises(ValueError, match="ticks"):
            step_candle_position(state, _CANDLE)

    def test_velas_que_no_son_de_1_minuto_desordenadas_o_incoherentes(self) -> None:
        state = _open_candles(_multiplier())
        for overrides, match in (
            ({"end_ms": 180_000}, "1 minuto"),
            ({"high": "2650.4"}, "máximo"),
            ({"open": "2650.2"}, "entrada"),
        ):
            candle = dataclasses.replace(_CANDLE, **overrides)
            with pytest.raises(ValueError, match=match):
                step_candle_position(state, candle)
        with pytest.raises(ValueError):
            sell_candle_position_at_close(state)
        following = step_candle_position(state, _CANDLE).state
        earlier = PositionCandle("2650.1", "2651", "2650", "2650.5", 59_000, 119_000)
        with pytest.raises(ValueError, match="orden"):
            step_candle_position(following, earlier)
        with pytest.raises(ValueError, match="velas"):
            _step(following, "2650", 130_000)
        with pytest.raises(ValueError, match="1 minuto"):
            _open_candles(_callput(15, "s"))

    def test_una_caida_negativa_o_unos_centavos_no_enteros(self) -> None:
        with pytest.raises(ValueError):
            drawdown_reached(-1, "50", "1000")
        with pytest.raises(ValueError):
            step_drawdown(initial_drawdown_state(), 0.5)  # type: ignore[arg-type]
        with pytest.raises(ValueError):
            initial_drawdown_state(float("nan"))  # type: ignore[arg-type]


def test_una_entrada_enorme_la_decide_el_punto_fijo() -> None:
    # La entrada da un infinito en binario64. En punto fijo, 10·1·(10^308 / (2·10^308) − 1) − 1 =
    # −6 USD en MULTUP, y 4 en MULTDOWN, sin cierre.
    for kind, cents in (("MULTUP", -600), ("MULTDOWN", 400)):
        opened = open_tick_position(
            contract=_multiplier(contract_type=kind, multiplier=1, max_duration_ms=3_600_000),
            costs={"commission": "1"},
            entry=PositionTick("2" + "0" * 308, 2000, False),
            latency_ms=1000,
            purchase_ms=1000,
            stake="10",
        )
        step = _step(opened.state, "1" + "0" * 308, 3000)
        assert step.close is None
        assert position_mark_cents(step.state) == cents


class TestLaLiquidacionYLaFaltaDelMotor:
    """Lo que los vectores de la posición no recorren y sí el evaluador (ADR-0024 §3 y precisión
    de ADR-0026 §5 en ADR-0022 §8), con los resultados calculados a mano desde la ADR."""

    def test_un_multiplicador_con_ticks_se_liquida_con_el_ultimo_tick(self) -> None:
        state = _step(_open_ticks(_multiplier(max_duration_ms=3_600_000)), "1002", 3000).state
        # 10·100·(1002 / 1000 − 1) − 0,36 = 1,64 USD.
        assert position_mark_cents(state) == 164
        step = liquidate_tick_position(state, 5000)
        assert step.close == PositionClose("window_close", "1002", 3000, 164)
        assert position_mark_cents(step.state) is None

    def test_un_sube_baja_de_tiempo_se_liquida_con_su_ultimo_tick_al_vencer(self) -> None:
        # Vence en la compra más 15 s: 16 000.
        state = _step(_open_ticks(_callput(15, "s")), "1001", 16_000).state
        assert liquidate_tick_position(state, 15_999).close == PositionClose(
            "window_close", "1001", 16_000, 950, True
        )
        assert liquidate_tick_position(state, 16_000).close == PositionClose(
            "expiry", "1001", 16_000, 950, True
        )

    def test_un_sube_baja_de_ticks_se_liquida_con_el_ultimo_tick(self) -> None:
        state = _step(_open_ticks(_callput(5, "t")), "1000", 3000).state
        # El empate pierde.
        assert liquidate_tick_position(state, 4000).close == PositionClose(
            "window_close", "1000", 3000, -1000, False
        )

    def test_las_velas_se_liquidan_con_el_cierre_de_la_ultima(self) -> None:
        state = step_candle_position(_open_candles(_multiplier()), _CANDLE).state
        # Con el mínimo, el extremo adverso: 10·100·(2650 / 2650,1 − 1) − 0,2 = −0,2377… USD.
        assert position_mark_cents(state) == -24
        # Con el cierre: 10·100·(2650,5 / 2650,1 − 1) − 0,2 = −0,0490… USD.
        assert liquidate_candle_position(state, 120_000).close == PositionClose(
            "window_close", "2650.5", 120_000, -5
        )
        callput = step_candle_position(_open_candles(_callput(5, "m")), _CANDLE).state
        assert liquidate_candle_position(callput, 360_000).close == PositionClose(
            "expiry", "2650.5", 120_000, 820, True
        )
        assert liquidate_candle_position(callput, 359_999).close == PositionClose(
            "window_close", "2650.5", 120_000, 820, True
        )
        with pytest.raises(ValueError, match="vela de entrada"):
            liquidate_candle_position(_open_candles(_multiplier()), 120_000)

    def test_la_falta_del_motor_retrasa_las_ventas_de_buoh_y_no_los_cierres_de_deriv(
        self,
    ) -> None:
        state = request_tick_sale(_open_ticks(_multiplier(max_duration_ms=3_600_000)), 2000)
        # La venta saldría en 3000; el motor vuelve en 5000 y paga su latencia: desde 6000.
        state = defer_tick_sales(state, 5000)
        state = defer_tick_sales(state, 4000)
        waiting = _step(state, "1001", 5999)
        assert waiting.close is None
        sold = _step(waiting.state, "1001", 6000)
        assert sold.close == PositionClose("exit_rule", "1001", 6000, 64)
        # Perder la apuesta, de Deriv, no espera.
        assert _step(state, "990", 3000).close == PositionClose("stop_out", "990", 3000, -1000)
        callput = _open_ticks(_callput(5, "t"))
        assert defer_tick_sales(callput, 5000) is callput


def test_los_nucleos_no_usan_fastmath() -> None:
    compiled: list[Callable[..., object]] = [
        value for value in vars(kernels).values() if hasattr(value, "targetoptions")
    ]
    assert len(compiled) >= 10
    for kernel in compiled:
        options = kernel.targetoptions  # type: ignore[attr-defined]
        assert options.get("fastmath", False) is False, kernel
        assert options.get("parallel", False) is False, kernel
