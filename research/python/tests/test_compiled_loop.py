"""El bucle compilado con los vectores de `test-vectors/strategy-evaluator/v1` y contra el
evaluador del PR 2c, su referencia (PR 4a de ADR-0023 §14)."""

import copy
import dataclasses
from collections.abc import Sequence
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Final, Literal

import numpy as np
import pytest

from buoh_research import compiled_loop as loop
from buoh_research import evaluator as ev
from buoh_research import position_kernels as kernels
from buoh_research.amounts import parse_fixed
from tests.test_evaluator import (
    CANDLES,
    CASES,
    EXECUTION,
    FIRST,
    PROFILES,
    execution_of,
    project,
    reopen_events,
    to_event,
)


def _compiled(vector: dict[str, Any]) -> loop.CompiledEvaluation:
    definition = vector["definition"]
    events = [to_event(definition, raw) for raw in vector["events"]]
    return loop.evaluate(definition, execution_of(vector), events)


@pytest.mark.parametrize("vector", CASES, ids=[vector["name"] for vector in CASES])
def test_vector(vector: dict[str, Any]) -> None:
    definition = vector["definition"]
    result = _compiled(vector)
    assert len(result.decisions) == len(vector["events"])
    for index, (raw, decisions) in enumerate(zip(vector["events"], result.decisions, strict=True)):
        assert {"event": index, "decisions": [project(definition, d) for d in decisions]} == {
            "event": index,
            "decisions": raw["expected"],
        }


@pytest.mark.parametrize("vector", CASES, ids=[vector["name"] for vector in CASES])
def test_igual_que_la_referencia(vector: dict[str, Any]) -> None:
    definition = vector["definition"]
    events = [to_event(definition, raw) for raw in vector["events"]]
    reference = ev.evaluate(definition, execution_of(vector), events)
    result = loop.evaluate(definition, execution_of(vector), events)
    assert result.decisions == tuple(step.decisions for step in reference)


def test_el_bucle_compilado_decide_todos_los_vectores() -> None:
    assert [vector["name"] for vector in CASES if not _compiled(vector).compiled] == []


def test_cerca_de_un_umbral_repite_el_evento_con_el_punto_fijo(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Un sube/baja con el mismo precio de salida y de entrada no se decide en binario64 y lo
    deciden los decimales (precisión del PR 2b): el bucle pide esa respuesta, repite el evento
    con ella y sigue compilado."""
    asked: list[int] = []
    exact = loop._exact_answer

    def counted(*args: Any) -> tuple[int, int, int] | None:
        answer = exact(*args)
        asked.append(0 if answer is None else answer[0])
        return answer

    monkeypatch.setattr(loop, "_exact_answer", counted)
    vector = next(vector for vector in CASES if vector["name"] == "put_ticks_tie")
    assert _compiled(vector).compiled
    assert asked == [0]  # una sola respuesta: perdió (`LOST`)


# ---------------------------------------------------------------------------------------------
# Series y candidatas al azar, con su semilla, contra la referencia

DAY: Final = 86_400_000
START: Final = 1_767_571_200_000  # 2026-01-05, un lunes
TICK_TEMPLATE: Final = next(c for c in CASES if c["definition"]["market"]["data"] == "ticks")
CANDLE_TEMPLATE: Final = next(
    c for c in CASES if c["definition"]["market"]["data"] == "deriv_candles"
)
OPERATORS: Final = ("gt", "gte", "lt", "lte", "crosses_above", "crosses_below")
HEALTH_STATES: Final[tuple[Literal["degraded", "recovering", "healthy"], ...]] = (
    "degraded",
    "recovering",
    "healthy",
)


def _choice[T](rng: np.random.Generator, items: Sequence[T]) -> T:
    return items[int(rng.integers(len(items)))]


def _definition(rng: np.random.Generator, candles: bool) -> dict[str, Any]:
    template = CANDLE_TEMPLATE if candles else TICK_TEMPLATE
    definition: dict[str, Any] = copy.deepcopy(template["definition"])
    market = definition["market"]
    market["timeframe"] = _choice(rng, ("1m", "5m") if candles else ("tick", "tick", "5s", "1m"))
    if rng.random() < 0.6:
        definition["contract"] = {
            "contract_type": _choice(rng, ("MULTUP", "MULTDOWN")),
            "max_duration_ms": int(rng.integers(1000, 300_000)),
            "multiplier": _choice(rng, (1, 10, 100, 400, 1000)),
            "stop_loss": _choice(rng, (None, None, "0.5", "1.2", "3", "5")),
            "take_profit": _choice(rng, (None, None, "0.05", "0.5", "2")),
        }
    else:
        unit = _choice(rng, ("m", "m", "s") if candles else ("t", "s", "m"))
        definition["contract"] = {
            "contract_type": _choice(rng, ("CALL", "PUT")),
            "duration": {"duration": int(rng.integers(1, 8)), "duration_unit": unit},
        }
    definition["data_policy"] = {"max_data_age_ms": int(rng.integers(1000, 10_000))}
    definition["signals"] = {
        "signal_expiry_ms": int(rng.integers(1000, 10_000)),
        "min_seconds_between_entries": int(rng.integers(0, 30)),
        "max_entries_per_day": int(rng.integers(1, 12)),
    }
    definition["position"]["max_drawdown_percent"] = _choice(rng, ("50", "5", "1", "0.5"))
    definition["indicators"] = [{"indicator": "return", "n": 1}]

    def condition() -> dict[str, Any]:
        value = _choice(rng, ("0", "0.0001", "-0.0001", "0.0005"))
        return {
            "left": 0,
            "operator": _choice(rng, OPERATORS),
            "right": {"kind": "constant", "value": value},
        }

    definition["entry"] = {
        "groups": [[condition()] for _ in range(int(rng.integers(1, 3)))],
        "hours_utc": None,
        "weekdays_utc": None,
    }
    definition["exit"] = None if rng.random() < 0.3 else {"conditions": [condition()]}
    return definition


def _schedule(rng: np.random.Generator, day: int, instant: int) -> ev.ScheduleEvent | None:
    start = START + day * DAY
    shape = rng.random()
    if shape < 0.1:
        return None
    if shape < 0.55:
        intervals: tuple[tuple[int, int], ...] = ((start, start + DAY),)
    else:
        gap = start + int(rng.integers(0, 3_600_000))
        intervals = ((start, gap), (gap + int(rng.integers(60_000, 900_000)), start + DAY))
        intervals = tuple((a, b) for a, b in intervals if a < b)
    return ev.ScheduleEvent(
        instant_ms=instant, date=ev._date_of(START // DAY + day), intervals=intervals
    )


def _health(rng: np.random.Generator, instant: int) -> ev.HealthEvent:
    roll = rng.random()
    if roll < 0.5:
        health = ev.EvaluatorHealth("healthy", (), False, None)
    elif roll < 0.97:
        conditions = tuple(
            cause for cause in ("connection_lost", "event_gap_unresolved") if rng.random() < 0.3
        )
        state = _choice(rng, HEALTH_STATES)
        health = ev.EvaluatorHealth(state, conditions, bool(rng.random() < 0.3), None)
    else:
        health = ev.EvaluatorHealth("failed", (), False, "log_not_derivable")
    return ev.HealthEvent(instant_ms=instant, health=health)


def _quote(rng: np.random.Generator, definition: dict[str, Any], instant: int) -> ev.QuoteEvent:
    multiplier = "multiplier" in definition["contract"]
    amount = _choice(rng, ("0.36", "0.1", "1.25", "0") if multiplier else ("19.5", "18.73", "12"))
    return ev.QuoteEvent(
        instant_ms=instant,
        quote=ev.EvaluatorQuote(
            amount=amount,
            basis=_choice(rng, ("quote", "first_quote_backwards")),
            ref=ev.QuoteRef("lotes_cotizaciones", 1, f"q{instant}", instant),
        ),
    )


def _profile(rng: np.random.Generator, definition: dict[str, Any]) -> ev.DataProfile:
    if rng.random() < 0.995:
        market = definition["market"]
        return ev.DataProfile(market["quality_profile_id"], market["quality_profile_sha256"], False)
    return _choice(rng, tuple(PROFILES.values()))


def _ticks(
    rng: np.random.Generator, definition: dict[str, Any], grid: bool
) -> list[tuple[int, int, Any]]:
    """Los ticks, con sus velas de buoh si la temporalidad las pide: (instante, orden, evento).
    Con `grid`, las horas van en segundos enteros, para caer en los bordes de cada plazo."""
    interval = ev._TIMEFRAME_MS[definition["market"]["timeframe"]]
    out: list[tuple[int, int, Any]] = []
    source = START + int(rng.integers(0, 600_000))
    instant = source
    price = 100_000
    candle: list[int] | None = None
    for index in range(int(rng.integers(60, 260))):
        gap = int(rng.integers(200, 3000))
        if rng.random() < 0.05:
            gap = int(rng.integers(10_000, 400_000))
        if grid:
            gap = max(1000, gap // 1000 * 1000)
        source += gap
        price = max(1, price + int(rng.integers(-40, 41)))
        instant = max(instant, source + (0 if grid else int(rng.integers(0, 600))))
        if rng.random() < 0.03:
            instant += int(rng.integers(1, 20)) * 1000
        closed = None
        if interval > 0:
            start = source // interval * interval
            if candle is not None and candle[0] < start:
                closed = ev.EvaluatorCandle(
                    start_ms=candle[0],
                    end_ms=candle[0] + interval,
                    open=_decimal(candle[1]),
                    high=_decimal(candle[2]),
                    low=_decimal(candle[3]),
                    close=_decimal(candle[4]),
                    incomplete=bool(rng.random() < 0.1),
                )
                candle = None
            if candle is None:
                candle = [start, price, price, price, price]
            else:
                candle[2], candle[3], candle[4] = (
                    max(candle[2], price),
                    min(candle[3], price),
                    price,
                )
        tick = ev.EvaluatorTick(
            price=_decimal(price),
            source_time_ms=source,
            origin=_choice(rng, ("stream",) * 12 + ("history_recovery", "history_download")),
            place=ev.ObservationRef(definition["market"]["symbol"], 1, f"t{index}"),
            after_unrecorded=bool(rng.random() < 0.08),
        )
        event = ev.TickEvent(
            instant_ms=instant, tick=tick, profile=_profile(rng, definition), closed_candle=closed
        )
        out.append((instant, 1, event))
    return out


def _deriv_candles(
    rng: np.random.Generator, definition: dict[str, Any]
) -> list[tuple[int, int, Any]]:
    """Las velas de 1 minuto de Deriv, con huecos, y los agregados que cierran."""
    interval = ev._TIMEFRAME_MS[definition["market"]["timeframe"]]
    out: list[tuple[int, int, Any]] = []
    minute = START // 60_000 + int(rng.integers(0, 30))
    price = 100_000
    aggregate: list[int] | None = None
    missing = False
    for index in range(int(rng.integers(40, 200))):
        start = minute * 60_000
        end = start + 60_000
        minute += 1
        if rng.random() < 0.08:
            missing = True
            present = False
        else:
            present = True
        candle = None
        if present:
            open_ = max(1, price + int(rng.integers(-30, 31)))
            close = max(1, open_ + int(rng.integers(-60, 61)))
            high = max(open_, close) + int(rng.integers(0, 40))
            low = max(1, min(open_, close) - int(rng.integers(0, 40)))
            price = close
            candle = ev.EvaluatorDerivCandle(
                start_ms=start,
                end_ms=end,
                open=_decimal(open_),
                high=_decimal(high),
                low=_decimal(low),
                close=_decimal(close),
                place=ev.ObservationRef("lotes_velas", 1, f"c{index}"),
                after_unrecorded=missing,
            )
            missing = False
            if interval > 60_000:
                if aggregate is None or aggregate[0] != start // interval * interval:
                    aggregate = [start // interval * interval, open_, high, low, close]
                else:
                    aggregate[2] = max(aggregate[2], high)
                    aggregate[3] = min(aggregate[3], low)
                    aggregate[4] = close
        closed = None
        if interval > 60_000 and end % interval == 0 and aggregate is not None:
            if aggregate[0] == end - interval:
                closed = ev.EvaluatorCandle(
                    start_ms=aggregate[0],
                    end_ms=end,
                    open=_decimal(aggregate[1]),
                    high=_decimal(aggregate[2]),
                    low=_decimal(aggregate[3]),
                    close=_decimal(aggregate[4]),
                    incomplete=bool(rng.random() < 0.2),
                )
            aggregate = None
        if candle is None and closed is None:
            continue
        if interval == 60_000 and candle is None:
            continue
        event = ev.DerivCandleEvent(
            instant_ms=end, candle=candle, profile=_profile(rng, definition), closed_candle=closed
        )
        out.append((end, 1, event))
    return out


def _decimal(units: int) -> str:
    text = f"{units / 100:.2f}".rstrip("0").rstrip(".")
    return text


def _series(
    rng: np.random.Generator, definition: dict[str, Any], grid: bool = False
) -> list[ev.EvaluatorEvent]:
    candles = definition["market"]["data"] == "deriv_candles"
    data = _deriv_candles(rng, definition) if candles else _ticks(rng, definition, grid)
    first, last = data[0][0], data[-1][0]
    items: list[tuple[int, int, Any]] = [*data]
    begin = START - 1
    for day in range(-1, 3):
        schedule = _schedule(rng, day, begin)
        if schedule is not None:
            items.append((begin, 0, schedule))
    items.append((begin, 0, ev.OfferEvent(instant_ms=begin, offered=True, basis="offer")))
    items.append((begin, 0, _quote(rng, definition, begin)))
    if not candles:
        items.append((begin, 0, _health(rng, begin)))
    span = max(1, last - first)
    for _ in range(int(rng.integers(0, 6))):
        instant = first + int(rng.integers(0, span))
        roll = rng.random()
        if roll < 0.25:
            items.append((instant, 0, _quote(rng, definition, instant)))
        elif roll < 0.35:
            basis = _choice(rng, ("offer", "first_offer_backwards"))
            offered = bool(rng.random() < 0.7)
            items.append((instant, 0, ev.OfferEvent(instant, offered, basis)))  # type: ignore[arg-type]
        elif roll < 0.45:
            schedule = _schedule(rng, int((instant - START) // DAY), instant)
            if schedule is not None:
                items.append((instant, 0, schedule))
        elif roll < 0.6:
            items.append((instant, 0, ev.TimeEvent(instant_ms=instant)))
        elif not candles:
            kind = rng.random()
            if kind < 0.5:
                items.append((instant, 0, _health(rng, instant)))
            elif kind < 0.65:
                until = instant + int(rng.integers(0, 30)) * 1000
                items.append((instant, 0, ev.EngineUnavailableEvent(instant, until)))
            elif kind < 0.8:
                items.append((instant, 0, ev.PauseEvent(instant, "owner_pause")))
            elif kind < 0.9:
                items.append((instant, 0, ev.ResumeEvent(instant_ms=instant)))
            else:
                items.append((instant, 0, ev.IntegrityEvent(instant, "integrity_incident")))
    open_at = first + int(rng.integers(0, max(1, span // 3)))
    window_to: int | None = last + int(rng.integers(1, 5000))
    if not candles and rng.random() < 0.15:
        window_to = None
    items.append((open_at, 0, ev.WindowOpenEvent(instant_ms=open_at, window_to_ms=window_to)))
    if window_to is not None:
        items.append((window_to, -1, ev.WindowCloseEvent(instant_ms=window_to)))
    items.sort(key=lambda item: (item[0], item[1]))
    return [event for _, _, event in items]


SEEDS: Final = range(400)


def test_al_azar_igual_que_la_referencia(monkeypatch: pytest.MonkeyPatch) -> None:
    """Las series al azar dan las mismas decisiones, y los mismos errores, que la referencia, y
    piden en punto fijo respuestas de los cuatro núcleos."""
    kernels: set[int] = set()
    exact = loop._exact_answer

    def counted(*args: Any) -> tuple[int, int, int] | None:
        kernels.add(int(args[2][loop._S_REQUEST + loop.R_KERNEL]))
        return exact(*args)

    monkeypatch.setattr(loop, "_exact_answer", counted)
    compiled = 0
    for seed in SEEDS:
        rng = np.random.default_rng(seed)
        definition = _definition(rng, candles=seed % 4 == 3)
        grid = seed % 3 == 1
        latency = int(rng.integers(0, 2000))
        execution = ev.EvaluatorExecution(
            latency_ms=latency // 1000 * 1000 if grid else latency,
            cost_scale=_choice(rng, ("1", "1.5", "2")),
        )
        events = _series(rng, definition, grid)
        # Lo que la referencia rechaza, el bucle lo rechaza igual, con el mismo error.
        try:
            reference: object = tuple(
                step.decisions for step in ev.evaluate(definition, execution, events)
            )
        except ValueError as error:
            reference = str(error)
        try:
            result = loop.evaluate(definition, execution, events)
        except ValueError as error:
            assert (seed, str(error)) == (seed, reference)
            continue
        assert (seed, result.decisions) == (seed, reference)
        compiled += result.compiled
    # Casi todas las decide el bucle compilado; las demás, la referencia, que da su error.
    assert compiled >= 0.9 * len(SEEDS)
    assert kernels == {
        loop.KERNEL_TICK,
        loop.KERNEL_CANDLE,
        loop.KERNEL_CENTS,
        loop.KERNEL_CALL_PUT,
    }


def test_con_pocas_filas_las_dobla(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(loop, "_FIRST_ROWS", loop._ROW_MARGIN + 1)
    for vector in CASES:
        definition = vector["definition"]
        events = [to_event(definition, raw) for raw in vector["events"]]
        reference = ev.evaluate(definition, execution_of(vector), events)
        result = loop.evaluate(definition, execution_of(vector), events)
        assert result.compiled
        assert result.decisions == tuple(step.decisions for step in reference)


def test_un_evento_que_la_referencia_rechaza_da_su_error() -> None:
    definition = FIRST["definition"]
    events = [to_event(definition, raw) for raw in FIRST["events"]]
    tick = next(index for index, event in enumerate(events) if isinstance(event, ev.TickEvent))
    later = next(event for event in events[tick + 1 :] if isinstance(event, ev.TickEvent))
    assert isinstance(later, ev.TickEvent)
    # Un tick con una hora de la fuente anterior a la del último usado.
    early = dataclasses.replace(later, tick=dataclasses.replace(later.tick, source_time_ms=0))
    changed = [*events]
    changed[events.index(later)] = early
    assert loop.compile_series(definition, EXECUTION, changed) is None
    with pytest.raises(ValueError, match="orden de su hora de la fuente"):
        ev.evaluate(definition, EXECUTION, changed)
    with pytest.raises(ValueError, match="orden de su hora de la fuente"):
        loop.evaluate(definition, EXECUTION, changed)


def test_la_candidata_y_las_reglas_son_de_la_serie() -> None:
    definition = FIRST["definition"]
    events = [to_event(definition, raw) for raw in FIRST["events"]]
    series = loop.compile_series(definition, EXECUTION, events)
    assert series is not None
    rules = ev._rules(definition, events)
    other = {**definition, "data_policy": {"max_data_age_ms": 6000}}
    with pytest.raises(ValueError, match="no es del grupo"):
        loop.run_candidate(series, other, rules)
    contract = definition["contract"]
    assert "multiplier" in contract
    other = {**definition, "contract": {**contract, "multiplier": contract["multiplier"] + 1}}
    with pytest.raises(ValueError, match="no es del grupo"):
        loop.run_candidate(series, other, rules)
    other = {**definition, "contract": {**contract, "max_duration_ms": 1000, "stop_loss": "1"}}
    assert loop.run_candidate(series, other, rules) is not None
    short = ev._rules(definition, events[: len(events) // 2])
    with pytest.raises(ValueError, match="no son de la serie"):
        loop.run_candidate(series, definition, short)


def test_una_salud_degradada_con_el_mercado_abierto_igual_que_la_referencia() -> None:
    events = reopen_events()
    reference = ev.evaluate(FIRST["definition"], EXECUTION, events)
    result = loop.evaluate(FIRST["definition"], EXECUTION, events)
    assert result.compiled
    assert result.decisions == tuple(step.decisions for step in reference)


def test_un_stop_loss_exacto_lo_decide_el_punto_fijo(monkeypatch: pytest.MonkeyPatch) -> None:
    """Sin comisión, de 1000 a 995 el multiplicador de 100 pierde 5 USD exactos, su stop loss:
    el binario64 no lo decide, y el punto fijo cierra con −500 centavos."""
    asked: list[tuple[int, int, int] | None] = []
    exact = loop._exact_answer

    def counted(*args: Any) -> tuple[int, int, int] | None:
        answer = exact(*args)
        asked.append(answer)
        return answer

    monkeypatch.setattr(loop, "_exact_answer", counted)
    definition = copy.deepcopy(FIRST["definition"])
    definition["contract"] = {
        "contract_type": "MULTUP",
        "max_duration_ms": 600_000,
        "multiplier": 100,
        "stop_loss": "5",
        "take_profit": None,
    }
    definition["exit"] = None
    market = definition["market"]
    profile = ev.DataProfile(market["quality_profile_id"], market["quality_profile_sha256"], False)
    ref = ev.QuoteRef("lotes_cotizaciones", 1, "q", START)

    def tick(second: int, price: str) -> ev.TickEvent:
        place = ev.ObservationRef("R_100", 1, f"t{second}")
        source = START + second * 1000
        return ev.TickEvent(
            source, ev.EvaluatorTick(price, source, "stream", place, False), profile, None
        )

    events: list[ev.EvaluatorEvent] = [
        ev.ScheduleEvent(START, ev._date_of(START // DAY), ((START, START + DAY),)),
        ev.OfferEvent(START, True, "offer"),
        ev.QuoteEvent(START, ev.EvaluatorQuote("0", "quote", ref)),
        ev.HealthEvent(START, ev.EvaluatorHealth("healthy", (), False, None)),
        ev.WindowOpenEvent(START, START + 60_000),
        tick(1, "999"),
        tick(2, "1000"),
        tick(3, "1000"),
        tick(4, "995"),
        ev.WindowCloseEvent(START + 60_000),
    ]
    reference = ev.evaluate(definition, EXECUTION, events)
    result = loop.evaluate(definition, EXECUTION, events)
    assert result.compiled
    assert result.decisions == tuple(step.decisions for step in reference)
    settled = [item for item in result.decisions[8] if item.decision == "liquidar"]
    assert [(item.cause, item.result_cents) for item in settled] == [("stop_loss", -500)]
    assert asked == [(kernels.STOP_LOSS, -500, 0)]


@pytest.mark.parametrize("vector", CASES, ids=[vector["name"] for vector in CASES])
def test_los_vectores_con_otros_supuestos_igual_que_la_referencia(vector: dict[str, Any]) -> None:
    """Cada vector con otras latencias y otros costos, contra la referencia: los plazos que
    mueve la latencia y los umbrales que mueve el costo."""
    definition = vector["definition"]
    events = [to_event(definition, raw) for raw in vector["events"]]
    for latency in (0, 500, 1000, 2500, 5000):
        for scale in ("1", "1.5", "2"):
            execution = ev.EvaluatorExecution(latency_ms=latency, cost_scale=scale)
            try:
                reference: object = tuple(
                    step.decisions for step in ev.evaluate(definition, execution, events)
                )
            except ValueError as error:
                reference = str(error)
            try:
                result: object = loop.evaluate(definition, execution, events).decisions
            except ValueError as error:
                result = str(error)
            assert (latency, scale, result) == (latency, scale, reference)


def _ticks_case(
    contract: dict[str, Any], data_age_ms: int = 5000
) -> tuple[dict[str, Any], Any, list[ev.EvaluatorEvent]]:
    """Una definición de ticks del primer vector con otro contrato, un constructor de ticks y los
    eventos del principio: la oferta, una cotización sin comisión y la salud."""
    definition = copy.deepcopy(FIRST["definition"])
    definition["contract"] = contract
    definition["data_policy"] = {"max_data_age_ms": data_age_ms}
    market = definition["market"]
    profile = ev.DataProfile(market["quality_profile_id"], market["quality_profile_sha256"], False)

    def tick(
        source: int, price: str, instant: int | None = None, after: bool = False
    ) -> ev.TickEvent:
        place = ev.ObservationRef("R_100", 1, f"t{source}")
        return ev.TickEvent(
            source if instant is None else instant,
            ev.EvaluatorTick(price, source, "stream", place, after),
            profile,
            None,
        )

    amount = "0" if "multiplier" in contract else "19"
    ref = ev.QuoteRef("lotes_cotizaciones", 1, "q", START - DAY)
    start: list[ev.EvaluatorEvent] = [
        ev.OfferEvent(START - DAY, True, "offer"),
        ev.QuoteEvent(START - DAY, ev.EvaluatorQuote(amount, "quote", ref)),
        ev.HealthEvent(START - DAY, ev.EvaluatorHealth("healthy", (), False, None)),
    ]
    return definition, tick, start


def _same(definition: dict[str, Any], events: list[ev.EvaluatorEvent]) -> loop.CompiledEvaluation:
    reference = ev.evaluate(definition, EXECUTION, events)
    result = loop.evaluate(definition, EXECUTION, events)
    assert result.compiled
    assert result.decisions == tuple(step.decisions for step in reference)
    return result


def _open_day(day_ms: int) -> ev.ScheduleEvent:
    return ev.ScheduleEvent(START - DAY, ev._date_of(day_ms // DAY), ((day_ms, day_ms + DAY),))


def test_la_vuelta_del_motor_mas_la_latencia_retrasa_la_venta() -> None:
    """Tras la falta del motor, una venta por reglas espera a su vuelta más la latencia
    (precisión de ADR-0026 §5 en ADR-0022 §8)."""
    definition, tick, events = _ticks_case(
        {
            "contract_type": "MULTUP",
            "max_duration_ms": 600_000,
            "multiplier": 100,
            "stop_loss": None,
            "take_profit": None,
        }
    )
    t = START + 1000
    events = [
        _open_day(START),
        *events,
        ev.WindowOpenEvent(START, START + 60_000),
        tick(t, "999"),
        tick(t + 1000, "1000"),  # entra
        tick(t + 2000, "1000"),  # abre
        tick(t + 3000, "999.5"),  # decide salir: la venta, desde t + 4000
        ev.EngineUnavailableEvent(t + 3100, t + 3500),  # la venta, desde t + 4500
        tick(t + 4000, "999.6"),
        tick(t + 5000, "999.7"),
        ev.WindowCloseEvent(START + 60_000),
    ]
    result = _same(definition, events)
    sold = [
        (item.instant_ms - t, item.cause)
        for step in result.decisions
        for item in step
        if item.decision == "liquidar"
    ]
    assert sold == [(5000, "exit_rule")]


def test_un_tick_a_la_hora_del_vencimiento_no_deja_estimado_el_sube_baja() -> None:
    """Un intervalo sin datos que empieza en el vencimiento no lo contiene: el sube/baja sale con
    ese tick y no es estimado (ADR-0024 §5)."""
    definition, tick, events = _ticks_case(
        {"contract_type": "CALL", "duration": {"duration": 5, "duration_unit": "s"}}
    )
    t = START + 1000
    events = [
        _open_day(START),
        *events,
        ev.WindowOpenEvent(START, START + 60_000),
        tick(t, "999"),
        tick(t + 1000, "1000"),  # entra: la compra en t + 2000 y el vencimiento en t + 7000
        tick(t + 2000, "1000"),  # abre
        tick(t + 7000, "1001"),  # a la hora del vencimiento
        tick(t + 30_000, "1002", after=True),
        ev.WindowCloseEvent(START + 60_000),
    ]
    result = _same(definition, events)
    positions = [
        item.position
        for step in result.decisions
        for item in step
        if item.decision == "liquidar" and item.position is not None
    ]
    assert [(p.exit_price, p.won, p.estimated) for p in positions] == [("1001", True, False)]


def test_la_compra_de_un_tick_retenido_usa_el_horario_del_dia_anterior() -> None:
    """El horario del día anterior sigue guardado: la compra de un tick retenido de antes de
    medianoche cae con el mercado cerrado de ese día."""
    definition, tick, events = _ticks_case(
        {
            "contract_type": "MULTUP",
            "max_duration_ms": 600_000,
            "multiplier": 100,
            "stop_loss": None,
            "take_profit": None,
        },
        data_age_ms=60_000,
    )
    yesterday = START - DAY
    events = [
        ev.ScheduleEvent(yesterday, ev._date_of(yesterday // DAY), ((yesterday, START - 60_000),)),
        _open_day(START),
        *events,
        ev.WindowOpenEvent(START - 600_000, START + 60_000),
        tick(START - 600_000, "999"),
        tick(START - 30_000, "1000", instant=START + 10_000),
        ev.WindowCloseEvent(START + 60_000),
    ]
    result = _same(definition, events)
    assert [(item.decision, item.cause) for item in result.decisions[-2]] == [
        ("omitir", "market_closed")
    ]


def test_el_bucle_no_usa_fastmath() -> None:
    compiled = [value for value in vars(loop).values() if hasattr(value, "targetoptions")]
    assert len(compiled) >= 20
    for function in compiled:
        options = function.targetoptions
        assert options.get("fastmath", False) is False, function
        assert options.get("parallel", False) is False, function


def test_una_hora_de_la_fuente_despues_del_dia_10_8_la_decide_la_referencia() -> None:
    """Con una posición abierta, un intervalo sin datos hasta después del último día de `Date`
    hace fallar a la referencia al buscar su horario: el bucle no compila esa serie y da el mismo
    error (precisión del PR 2c en ADR-0023 §14)."""
    definition, tick, events = _ticks_case(
        {"contract_type": "CALL", "duration": {"duration": 5, "duration_unit": "t"}}
    )
    source = 99_999_000 * DAY
    far = 100_000_001 * DAY
    t = START + 1000
    events = [
        _open_day(START),
        *events,
        ev.WindowOpenEvent(START, START + 60_000),
        tick(source, "999", instant=t),
        tick(source + 1000, "1000", instant=t + 1000),
        tick(source + 2000, "1000", instant=t + 2000),
        tick(far, "1001", instant=t + 3000),
        tick(far + 5000, "1002", instant=t + 4000, after=True),
        ev.WindowCloseEvent(START + 60_000),
    ]
    assert loop.compile_series(definition, EXECUTION, events) is None
    with pytest.raises(ValueError, match="no cabe en una fecha"):
        ev.evaluate(definition, EXECUTION, events)
    with pytest.raises(ValueError, match="no cabe en una fecha"):
        loop.evaluate(definition, EXECUTION, events)


def test_un_perfil_equivalente_es_el_que_la_referencia_da_por_verdadero() -> None:
    definition, tick, events = _ticks_case(
        {
            "contract_type": "MULTUP",
            "max_duration_ms": 600_000,
            "multiplier": 100,
            "stop_loss": None,
            "take_profit": None,
        }
    )
    equivalent: Any = 1
    other = ev.DataProfile("deriv_options-history-v1-R_100", "ab" * 32, equivalent)
    t = START + 1000
    first = tick(t, "999")
    odd = ev.TickEvent(
        t + 1000, ev.EvaluatorTick("1000", t + 1000, "stream", first.tick.place, False), other, None
    )
    events = [
        _open_day(START),
        *events,
        ev.WindowOpenEvent(START, START + 60_000),
        first,
        odd,
        tick(t + 2000, "1000"),
        ev.WindowCloseEvent(START + 60_000),
    ]
    reference = ev.evaluate(definition, EXECUTION, events)
    result = loop.evaluate(definition, EXECUTION, events)
    # `equivalent` no es un `bool`: decide la referencia, que lo da por verdadero y entra.
    assert not result.compiled
    assert result.decisions == tuple(step.decisions for step in reference)
    assert [item.decision for item in result.decisions[-3]] == ["entrar"]


def test_un_evento_cuyo_kind_no_es_el_de_su_clase_no_se_compila() -> None:
    """La referencia filtra los eventos de velas por su `kind` y los trata por su clase: un tick
    que dice ser un paso del tiempo no se compila, y decide la referencia."""
    definition = CANDLES["definition"]
    events = [to_event(definition, raw) for raw in CANDLES["events"]]
    odd = ev.TickEvent(
        events[-1].instant_ms,
        ev.EvaluatorTick("1000", 0, "stream", ev.ObservationRef("R_100", 1, "x"), False),
        PROFILES["equivalent"],
        None,
        kind="time",  # type: ignore[arg-type]
    )
    changed = [*events[:-1], odd, events[-1]]
    assert loop.compile_series(definition, EXECUTION, changed) is None
    try:
        reference: object = tuple(
            step.decisions for step in ev.evaluate(definition, EXECUTION, changed)
        )
    except ValueError as error:
        reference = str(error)
    try:
        result: object = loop.evaluate(definition, EXECUTION, changed)
    except ValueError as error:
        result = str(error)
    else:
        assert isinstance(result, loop.CompiledEvaluation)
        assert not result.compiled
        result = result.decisions
    assert result == reference


def test_un_instante_del_anno_10000_lo_decide_la_referencia() -> None:
    """Desde el año 10000, la referencia deja de podar los horarios, que compara como texto: el
    bucle no compila esa serie, y las decisiones son las de la referencia."""
    definition, tick, events = _ticks_case(
        {
            "contract_type": "MULTUP",
            "max_duration_ms": 600_000,
            "multiplier": 100,
            "stop_loss": None,
            "take_profit": None,
        }
    )
    schedule = ev.ScheduleEvent(
        START - DAY,
        ev._date_of(START // DAY),
        ((START, START + 5000), (START + 60_000, START + DAY)),
    )

    def series(far: int) -> list[ev.EvaluatorEvent]:
        t = START + 1000
        return [
            schedule,
            *events,
            ev.WindowOpenEvent(START, None),
            tick(t, "999"),
            tick(t + 1000, "1000"),
            tick(START + 3000, "1000", instant=far),
            tick(START + 5000, "1001", instant=far + 1000),
            tick(START + 50_000, "1002", instant=far + 2000, after=True),
            ev.WindowCloseEvent(far + 3000),
        ]

    last = (loop._MAX_INSTANT_DAY + 1) * DAY - 5000
    assert loop.compile_series(definition, EXECUTION, series(last)) is not None
    far = 3_000_000 * DAY
    assert loop.compile_series(definition, EXECUTION, series(far)) is None
    for instant in (last, far):
        reference = ev.evaluate(definition, EXECUTION, series(instant))
        result = loop.evaluate(definition, EXECUTION, series(instant))
        assert result.decisions == tuple(step.decisions for step in reference)


def test_un_evento_que_no_es_de_su_tipo_da_el_error_de_la_referencia() -> None:
    """Un evento fuera de su tipo no se compila, y la referencia da su primer error: aquí, una
    entrada sin cotización antes de una salud sin sus condiciones."""
    definition, tick, events = _ticks_case(
        {
            "contract_type": "MULTUP",
            "max_duration_ms": 600_000,
            "multiplier": 100,
            "stop_loss": None,
            "take_profit": None,
        }
    )
    without_quote = [event for event in events if not isinstance(event, ev.QuoteEvent)]
    t = START + 1000
    conditions: Any = None
    odd = ev.HealthEvent(t + 2000, ev.EvaluatorHealth("healthy", conditions, False, None))
    changed = [
        _open_day(START),
        *without_quote,
        ev.WindowOpenEvent(START, START + 60_000),
        tick(t, "999"),
        tick(t + 1000, "1000"),
        odd,
        ev.WindowCloseEvent(START + 60_000),
    ]
    assert loop.compile_series(definition, EXECUTION, changed) is None
    with pytest.raises(ValueError, match="Falta la cotización"):
        ev.evaluate(definition, EXECUTION, changed)
    with pytest.raises(ValueError, match="Falta la cotización"):
        loop.evaluate(definition, EXECUTION, changed)


def _odd(event: ev.EvaluatorEvent) -> list[ev.EvaluatorEvent]:
    """El evento con un campo fuera de su tipo, de las formas que la referencia trata distinto:
    un lugar o una cotización a los que les falta un campo, un perfil sin su huella, un entero
    como `float` y una tupla como un iterador de un solo uso."""
    odd: list[Any] = []
    missing: Any = None
    if isinstance(event, ev.TickEvent):
        tick = event.tick
        odd.append(dataclasses.replace(event, tick=dataclasses.replace(tick, place=missing)))
        profile: Any = SimpleNamespace(id=event.profile.id, equivalent=event.profile.equivalent)
        odd.append(dataclasses.replace(event, profile=profile))
        source: Any = float(tick.source_time_ms)
        odd.append(
            dataclasses.replace(event, tick=dataclasses.replace(tick, source_time_ms=source))
        )
    elif isinstance(event, ev.DerivCandleEvent) and event.candle is not None:
        candle = event.candle
        odd.append(dataclasses.replace(event, candle=dataclasses.replace(candle, place=missing)))
        end: Any = float(candle.end_ms)
        odd.append(dataclasses.replace(event, candle=dataclasses.replace(candle, end_ms=end)))
    elif isinstance(event, ev.QuoteEvent):
        quote: Any = SimpleNamespace(amount=event.quote.amount)
        odd.append(dataclasses.replace(event, quote=quote))
    elif isinstance(event, ev.ScheduleEvent):
        intervals: Any = iter(event.intervals)
        odd.append(dataclasses.replace(event, intervals=intervals))
    elif isinstance(event, ev.HealthEvent) and event.health.open_condition_types:
        conditions: Any = iter(event.health.open_condition_types)
        health = dataclasses.replace(event.health, open_condition_types=conditions)
        odd.append(dataclasses.replace(event, health=health))
    return odd


def _with(events: list[ev.EvaluatorEvent], index: int, variant: int) -> list[ev.EvaluatorEvent]:
    return [*events[:index], _odd(events[index])[variant], *events[index + 1 :]]


def _outcome(
    definition: dict[str, Any],
    execution: ev.EvaluatorExecution,
    events: list[ev.EvaluatorEvent],
    compiled: bool,
) -> object:
    """Las decisiones de cada evento, o el tipo y el mensaje del error."""
    try:
        if compiled:
            return loop.evaluate(definition, execution, events).decisions
        return tuple(step.decisions for step in ev.evaluate(definition, execution, events))
    except (AttributeError, TypeError, ValueError) as error:
        return (type(error).__name__, str(error))


def test_un_campo_fuera_de_su_tipo_da_lo_mismo_que_la_referencia() -> None:
    """Con un campo de un evento fuera de su tipo, la serie no se compila y decide la referencia,
    en cada evento de cada vector y en una ventana de shadow sin cierre."""
    shadow = copy.deepcopy(FIRST)
    shadow["name"] = "shadow"
    shadow["events"] = [
        {**raw, "window_to_ms": None} if raw["kind"] == "window_open" else raw
        for raw in shadow["events"]
        if raw["kind"] != "window_close"
    ]
    for vector in [*CASES, shadow]:
        definition = vector["definition"]
        execution = execution_of(vector)
        events = [to_event(definition, raw) for raw in vector["events"]]
        for index, event in enumerate(events):
            for variant in range(len(_odd(event))):
                # Un iterador se gasta: cada uso recibe el suyo.
                assert (
                    loop.compile_series(definition, execution, _with(events, index, variant))
                    is None
                )
                key = (vector["name"], index, variant)
                compiled = _outcome(definition, execution, _with(events, index, variant), True)
                reference = _outcome(definition, execution, _with(events, index, variant), False)
                assert (*key, compiled) == (*key, reference)


def _integer_paths(value: object, path: tuple[Any, ...] = ()) -> list[tuple[Any, ...]]:
    if isinstance(value, dict):
        return [
            found for key, item in value.items() for found in _integer_paths(item, (*path, key))
        ]
    if isinstance(value, list):
        return [
            found
            for index, item in enumerate(value)
            for found in _integer_paths(item, (*path, index))
        ]
    return [path] if type(value) is int else []


def test_un_entero_de_la_definicion_como_float_lo_decide_la_referencia() -> None:
    """El JSON Schema acepta como `integer` un `float` sin decimales, que la referencia usa con su
    tipo: con uno, decide la referencia, en cada entero de la definición de cada vector."""
    for vector in CASES:
        definition = vector["definition"]
        execution = execution_of(vector)
        events = [to_event(definition, raw) for raw in vector["events"]]
        for path in _integer_paths(definition):
            changed = copy.deepcopy(definition)
            target = changed
            for key in path[:-1]:
                target = target[key]
            target[path[-1]] = float(target[path[-1]])
            key = (vector["name"], path)
            compiled = _outcome(changed, execution, events, True)
            reference = _outcome(changed, execution, events, False)
            assert (*key, compiled) == (*key, reference)
            assert (*key, repr(compiled)) == (*key, repr(reference))


class _Iterable:
    """Unos eventos que se recorren, sin `len` ni índices."""

    def __init__(self, events: list[ev.EvaluatorEvent]) -> None:
        self.events = events

    def __iter__(self) -> Any:
        return iter(self.events)


class _Sized(_Iterable):
    def __len__(self) -> int:
        return len(self.events)


def test_unos_eventos_que_no_son_una_lista_los_recorre_la_referencia() -> None:
    definition = FIRST["definition"]
    events = [to_event(definition, raw) for raw in FIRST["events"]]
    variants: list[Any] = [_Iterable(events), _Sized(events)]
    for odd in variants:
        assert loop.compile_series(definition, EXECUTION, odd) is None
        reference = ev.evaluate(definition, EXECUTION, odd)
        result = loop.evaluate(definition, EXECUTION, odd)
        assert not result.compiled
        assert result.decisions == tuple(step.decisions for step in reference)
    # Un generador se gasta al recorrerlo: la referencia calcula con él las reglas y no le queda
    # ningún evento.
    generator: Any = (event for event in events)
    assert loop.evaluate(definition, EXECUTION, generator).decisions == ()


def test_las_candidatas_de_un_grupo_comparten_su_serie() -> None:
    """Como en la búsqueda: una serie y varias candidatas del grupo, cada una con sus reglas, con
    las decisiones de la referencia."""
    compiled = 0
    for seed in range(40):
        rng = np.random.default_rng(10_000 + seed)
        base = _definition(rng, candles=seed % 4 == 3)
        execution = ev.EvaluatorExecution(latency_ms=int(rng.integers(0, 2000)), cost_scale="1")
        events = _series(rng, base)
        series = loop.compile_series(base, execution, events)
        assert series is not None
        for _ in range(4):
            other = _definition(rng, candles=seed % 4 == 3)
            contract = base["contract"]
            if "multiplier" in contract and "multiplier" in other["contract"]:
                # El stop loss, el take profit y la duración máxima son de cada candidata
                # (`group_contract`, precisión del PR 4c de ADR-0023 §14).
                contract = {
                    **contract,
                    **{
                        name: other["contract"][name]
                        for name in ("max_duration_ms", "stop_loss", "take_profit")
                    },
                }
            definition = {
                **other,
                "market": base["market"],
                "data_policy": base["data_policy"],
                "contract": contract,
            }
            try:
                reference: object = tuple(
                    step.decisions for step in ev.evaluate(definition, execution, events)
                )
            except ValueError as error:
                # La rechaza el bucle con el mismo error, o la deja a la referencia.
                try:
                    rules = ev._rules(definition, events)
                    left = loop.run_candidate(series, definition, rules)
                except ValueError as raised:
                    assert (seed, str(raised)) == (seed, str(error))
                else:
                    assert (seed, left) == (seed, None)
                continue
            rows = loop.run_candidate(series, definition, ev._rules(definition, events))
            assert rows is not None
            compiled += 1
            assert (seed, loop.decode(series, definition, rows)) == (seed, reference)
    assert compiled == 156


@pytest.mark.parametrize("vector", CASES, ids=[vector["name"] for vector in CASES])
def test_una_candidata_que_su_json_schema_rechaza_da_su_error(vector: dict[str, Any]) -> None:
    definition = vector["definition"]
    events = [to_event(definition, raw) for raw in vector["events"]]
    series = loop.compile_series(definition, execution_of(vector), events)
    assert series is not None
    rules = ev._rules(definition, events)
    other = {**definition, "signals": {**definition["signals"], "max_entries_per_day": 0}}
    with pytest.raises(ValueError, match="no es válida: signals/max_entries_per_day"):
        loop.run_candidate(series, other, rules)


# ---------------------------------------------------------------------------------------------
# La serie armada de evento en evento, en archivos (PR 4d1 de ADR-0023 §14)


def test_la_serie_en_archivos_da_las_mismas_filas(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Con bloques de 7 filas, que cada serie cruza, y columnas que se unen de 5 en 5 valores,
    la serie que arma `SeriesBuilder` en sus archivos, y la que `open_series` vuelve a abrir,
    tienen los mismos arrays, los mismos importes y la misma forma que la de `compile_series`, y
    dan sus mismas filas."""
    monkeypatch.setattr(loop, "_BLOCK_ROWS", 7)
    monkeypatch.setattr(loop, "_COPY_VALUES", 5)
    compared = 0
    for seed in SEEDS:
        rng = np.random.default_rng(seed)
        definition = _definition(rng, candles=seed % 4 == 3)
        execution = ev.EvaluatorExecution(latency_ms=1000, cost_scale="1")
        events = _series(rng, definition, seed % 3 == 1)
        memory = loop.compile_series(definition, execution, events)
        directory = tmp_path / str(seed)
        directory.mkdir()
        builder = loop.SeriesBuilder(definition, execution, directory)
        for event in iter(events):
            builder.add(event)
        stored = builder.finish()
        assert (memory is None) == (stored is None)
        if memory is None or stored is None:
            continue
        reopened = loop.open_series(directory, definition, execution)
        for series in (memory, stored, reopened):
            # En orden de columnas, en memoria y en sus archivos: el bucle se compila una vez. Con
            # 0 o 1 filas, un array es de los dos órdenes, y Numba lo compila aparte (`_Sink`).
            for name in ("integers", "numbers", "exact"):
                values = getattr(series, name)
                assert values.flags.f_contiguous, (seed, name)
                assert values.shape[0] < 2 or not values.flags.c_contiguous, (seed, name)
        for series in (stored, reopened):
            for name in ("integers", "numbers", "exact", "starts", "ends", "data", "block"):
                values = getattr(series, name)
                assert values.dtype == getattr(memory, name).dtype
                assert np.array_equal(values, getattr(memory, name)), (seed, name)
            assert (series.day_from, series.days, series.points) == (
                memory.day_from,
                memory.days,
                memory.points,
            )
            assert series.quote_amounts == memory.quote_amounts
        try:
            rules = ev._rules(definition, events)
        except ValueError:
            continue
        expected = loop.run_candidate(memory, definition, rules)
        for series in (stored, reopened):
            assert series.events is None
            assert not series.integers.flags.writeable
            rows = loop.run_candidate(series, definition, rules)
            assert (expected is None) == (rows is None)
            if expected is not None and rows is not None:
                assert np.array_equal(rows, expected)
                if len(rows):
                    with pytest.raises(ValueError, match="no guarda sus eventos"):
                        loop.decode(series, definition, rows)
        compared += expected is not None
    assert compared >= 300


def _long_ticks(definition: dict[str, Any], count: int, *, unordered: bool = False) -> list[Any]:
    """Un horario, la oferta, una cotización, la ventana y `count` ticks, uno por segundo; con
    `unordered`, el último con una hora de la fuente anterior a la del penúltimo, que la referencia
    rechaza en su paso."""
    begin = START - 1
    events: list[Any] = [
        ev.ScheduleEvent(begin, ev._date_of(START // DAY), ((START, START + DAY),)),
        ev.OfferEvent(instant_ms=begin, offered=True, basis="offer"),
        ev.QuoteEvent(
            instant_ms=begin,
            quote=ev.EvaluatorQuote("0.36", "quote", ev.QuoteRef("lotes_cotizaciones", 1, "q", 1)),
        ),
        ev.WindowOpenEvent(instant_ms=START, window_to_ms=START + (count + 1) * 1000),
    ]
    market = definition["market"]
    profile = ev.DataProfile(market["quality_profile_id"], market["quality_profile_sha256"], False)
    for index in range(count):
        source = START + (index + 1) * 1000 - (2000 if unordered and index == count - 1 else 0)
        tick = ev.EvaluatorTick(
            price=_decimal(100_000 + index % 97),
            source_time_ms=source,
            origin="stream",
            place=ev.ObservationRef(market["symbol"], 1, f"t{index}"),
            after_unrecorded=False,
        )
        events.append(
            ev.TickEvent(
                instant_ms=START + (index + 1) * 1000,
                tick=tick,
                profile=profile,
                closed_candle=None,
            )
        )
    events.append(ev.WindowCloseEvent(instant_ms=START + (count + 1) * 1000))
    return events


def _long_definition() -> dict[str, Any]:
    definition: dict[str, Any] = copy.deepcopy(TICK_TEMPLATE["definition"])
    definition["market"]["timeframe"] = "tick"
    definition["contract"] = {
        "contract_type": "MULTUP",
        "max_duration_ms": 60_000,
        "multiplier": 100,
        "stop_loss": None,
        "take_profit": None,
    }
    return definition


def test_los_archivos_de_la_serie_van_por_columnas_y_sin_sus_paginas_en_0(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Con 20 000 ticks, cada columna de un array ocupa unas 39 páginas de 4 KiB, y se une de
    3000 en 3000 valores, que no son páginas enteras. Los archivos de la serie tienen los arrays
    de `compile_series` en orden de columnas, sin los archivos de cada columna, y las columnas que
    un tick no usa, como la hora de fin de una vela de Deriv, quedan como huecos: el archivo de los
    enteros ocupa en el disco menos que su tamaño."""
    monkeypatch.setattr(loop, "_COPY_VALUES", 3000)
    definition = _long_definition()
    execution = ev.EvaluatorExecution(latency_ms=1000, cost_scale="1")
    events = _long_ticks(definition, 20_000)
    memory = loop.compile_series(definition, execution, events)
    assert memory is not None
    directory = tmp_path / "serie"
    directory.mkdir()
    builder = loop.SeriesBuilder(definition, execution, directory)
    for event in events:
        builder.add(event)
    stored = builder.finish()
    assert stored is not None
    assert sorted(path.name for path in directory.iterdir()) == sorted(
        [*loop._ARRAY_FILES, loop._LAYOUT_FILE]
    )
    count = memory.integers.shape[0]
    for name, values in (
        ("integers.bin", memory.integers),
        ("numbers.bin", memory.numbers),
        ("exact.bin", memory.exact),
        ("data.bin", memory.data),
        ("block.bin", memory.block),
    ):
        path = directory / name
        raw = np.fromfile(path, dtype=values.dtype)
        assert path.stat().st_size == values.size * 8
        # El archivo, columna tras columna.
        assert np.array_equal(raw.reshape(-1, count).T.reshape(values.shape), values), name
    integers = (directory / "integers.bin").stat()
    assert integers.st_blocks * 512 < integers.st_size // 2
    assert not np.any(memory.integers[:, loop.E_MINUTE_END])


def test_una_serie_que_no_se_compila_no_deja_los_archivos_de_sus_columnas(
    tmp_path: Path,
) -> None:
    definition = _long_definition()
    execution = ev.EvaluatorExecution(latency_ms=1000, cost_scale="1")
    events = _long_ticks(definition, 70_000, unordered=True)
    assert loop.compile_series(definition, execution, events) is None
    builder = loop.SeriesBuilder(definition, execution, tmp_path)
    for event in events:
        builder.add(event)
    assert builder.finish() is None
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize("offset", [0, 8, 37 * 8, 4096, 4096 * 3 - 8])
def test_escribir_sin_las_paginas_en_0_deja_los_mismos_valores(tmp_path: Path, offset: int) -> None:
    """Desde un byte que empieza una página o no, los valores se leen igual, y una página del
    archivo que solo tiene ceros no ocupa el disco."""
    rng = np.random.default_rng(offset)
    values = np.zeros(20 * 512, dtype=np.int64)
    for page in (1, 2, 7, 15):
        values[page * 512 + int(rng.integers(0, 512))] = int(rng.integers(1, 1000))
    values[-1] = -1
    path = tmp_path / "valores.bin"
    size = offset + values.size * 8 + 4096
    with path.open("wb", buffering=0) as file:
        file.truncate(size)
        loop._write_sparse(file.fileno(), offset, values[: values.size // 2])
        loop._write_sparse(file.fileno(), offset + values.size // 2 * 8, values[values.size // 2 :])
    raw = path.read_bytes()
    assert len(raw) == size
    assert raw[:offset] == bytes(offset)
    assert np.array_equal(np.frombuffer(raw[offset : offset + values.size * 8], np.int64), values)
    assert raw[offset + values.size * 8 :] == bytes(4096)
    # Como mucho, las páginas con algo distinto de 0: 5 valores, cada uno en dos como mucho.
    assert path.stat().st_blocks * 512 <= 10 * 4096
    empty = tmp_path / "ceros.bin"
    with empty.open("wb", buffering=0) as file:
        file.truncate(values.size * 8)
        loop._write_sparse(file.fileno(), 0, np.zeros(values.size, dtype=np.float64))
    assert empty.stat().st_blocks == 0
    assert empty.read_bytes() == bytes(values.size * 8)


def _exact_from_events(
    series: loop.CompiledSeries, definition: dict[str, Any], state: Any
) -> tuple[int, int, int] | None:
    """La respuesta en punto fijo con los textos de los eventos, como la daba `_exact_answer`
    antes del PR 4d1, que los leía de `series.events`: la referencia de la que lee los arrays."""
    events = series.events
    assert events is not None
    request = [int(value) for value in state[loop._S_REQUEST : loop._S_REQUEST + 8]]

    def fixed(event: ev.EvaluatorEvent, field: int) -> int:
        text = loop._price(event, field)
        if text is None:
            raise ValueError("Sin precio.")
        return parse_fixed(text)

    quote = events[request[loop.R_QUOTE]]
    assert isinstance(quote, ev.QuoteEvent)
    contract = definition["contract"]
    kind = contract["contract_type"]
    try:
        applied = parse_fixed(
            ev._applied_cost(definition, quote.quote.amount, series.execution.cost_scale)
        )
        stake = parse_fixed(definition["position"]["stake"])
        entry = fixed(events[request[loop.R_ENTRY]], request[loop.R_ENTRY_FIELD])
        kernel = request[loop.R_KERNEL]
        if kernel == loop.KERNEL_CALL_PUT:
            exit_ = fixed(events[request[loop.R_PRICE]], request[loop.R_PRICE_FIELD])
            won, cents = kernels.exact_callput_settle(kind == "CALL", stake, applied, entry, exit_)
            return won, cents, 0
        up = kind == "MULTUP"
        stop_loss = None if contract["stop_loss"] is None else parse_fixed(contract["stop_loss"])
        take_profit = (
            None if contract["take_profit"] is None else parse_fixed(contract["take_profit"])
        )
        price_event = events[request[loop.R_PRICE]]
        if kernel == loop.KERNEL_TICK:
            code, cents = kernels.exact_tick_multiplier_step(
                up,
                stake,
                contract["multiplier"],
                applied,
                stop_loss,
                take_profit,
                entry,
                fixed(price_event, loop._FIELD_PRICE),
                request[loop.R_FLAG],
            )
            return code, cents, 0
        if kernel == loop.KERNEL_CENTS:
            price = fixed(price_event, request[loop.R_PRICE_FIELD])
            cents = kernels.exact_multiplier_cents(
                up, stake, contract["multiplier"], applied, entry, price
            )
            return kernels.OPEN, cents, 0
        assert isinstance(price_event, ev.DerivCandleEvent) and price_event.candle is not None
        candle = price_event.candle
        code, cents, at_open = kernels.exact_candle_multiplier_step(
            up,
            stake,
            contract["multiplier"],
            applied,
            stop_loss,
            take_profit,
            entry,
            parse_fixed(candle.open),
            parse_fixed(candle.high),
            parse_fixed(candle.low),
            request[loop.R_FLAG] == 1,
        )
        return code, cents, 1 if at_open else 0
    except ValueError:
        return None


def test_las_respuestas_exactas_de_los_arrays_son_las_de_los_eventos(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Cada respuesta en punto fijo que piden las series al azar de `test_al_azar_igual_que_la_
    referencia`, de los cuatro núcleos, es la que da el cálculo con los textos de los eventos."""
    kernels_seen: set[int] = set()
    exact = loop._exact_answer

    def compared(
        series: loop.CompiledSeries, definition: dict[str, Any], state: Any
    ) -> tuple[int, int, int] | None:
        answer = exact(series, definition, state)
        assert answer == _exact_from_events(series, definition, state)
        kernels_seen.add(int(state[loop._S_REQUEST + loop.R_KERNEL]))
        return answer

    monkeypatch.setattr(loop, "_exact_answer", compared)
    for seed in SEEDS:
        rng = np.random.default_rng(seed)
        definition = _definition(rng, candles=seed % 4 == 3)
        grid = seed % 3 == 1
        latency = int(rng.integers(0, 2000))
        execution = ev.EvaluatorExecution(
            latency_ms=latency // 1000 * 1000 if grid else latency,
            cost_scale=_choice(rng, ("1", "1.5", "2")),
        )
        events = _series(rng, definition, grid)
        try:
            loop.evaluate(definition, execution, events)
        except ValueError:
            continue
    assert kernels_seen == {
        loop.KERNEL_TICK,
        loop.KERNEL_CANDLE,
        loop.KERNEL_CENTS,
        loop.KERNEL_CALL_PUT,
    }


def test_los_precios_exactos_de_los_arrays_son_los_de_cada_evento() -> None:
    """Hasta el cierre de la ventana, cada tick y cada vela de 1 minuto guardan en `exact` sus
    precios en punto fijo, los que da `parse_fixed` con sus textos."""
    checked = {"tick": 0, "candle": 0}
    for seed in SEEDS:
        rng = np.random.default_rng(seed)
        definition = _definition(rng, candles=seed % 4 == 3)
        events = _series(rng, definition, seed % 3 == 1)
        series = loop.compile_series(definition, EXECUTION, events)
        if series is None:
            continue
        for index, event in enumerate(events):
            if isinstance(event, ev.WindowCloseEvent):
                break
            if isinstance(event, ev.TickEvent):
                value = loop._fixed_price(series, index, loop._FIELD_PRICE)
                assert value == parse_fixed(event.tick.price)
                checked["tick"] += 1
            elif isinstance(event, ev.DerivCandleEvent) and event.candle is not None:
                candle = event.candle
                for column, text in (
                    (loop._X_OPEN, candle.open),
                    (loop._X_HIGH, candle.high),
                    (loop._X_LOW, candle.low),
                    (loop._X_CLOSE, candle.close),
                ):
                    assert loop._exact_value(series, index, column) == parse_fixed(text)
                checked["candle"] += 1
    assert checked["tick"] > 1000 and checked["candle"] > 1000
