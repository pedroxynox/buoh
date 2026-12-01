"""Mide en local cuántas candidatas evalúa por hora el bucle compilado (PR 4a de ADR-0023 §14).

No es el criterio de ADR-0023 §11, que mide el PR 7 en el VPS con la búsqueda entera: mide solo
el bucle, con días sintéticos de ticks, sin datos de Deriv, sobre velas de buoh de 1 minuto. Las
candidatas comparten la serie, como en la búsqueda, y cada una calcula sus indicadores y sus reglas
y recorre todos los eventos. Compara también con el evaluador del PR 2c, su referencia.

Desde `research/python`: `uv run --no-sync python -m scripts.medir_bucle [días] [candidatas]`.
"""

import json
import sys
import time
from collections.abc import Mapping
from typing import Any

import numpy as np

from buoh_research import compiled_loop as loop
from buoh_research import evaluator as ev
from buoh_research.indicators import IndicatorSeries, compute_indicator
from buoh_research.rules import compute_rules

DAY = 86_400_000
START = 1_767_571_200_000  # 2026-01-05 00:00 UTC
MINUTE = 60_000
PROFILE_ID = "deriv_options-publication-v1-R_100"
PROFILE_SHA = "0123456789abcdef" * 4


def _decimal(units: int) -> str:
    return f"{units / 100:.2f}".rstrip("0").rstrip(".")


def _definition(index: int, rng: np.random.Generator) -> dict[str, Any]:
    threshold = ("0", "0.0001", "0.0002", "-0.0001")[index % 4]
    # El contrato es el del grupo: las candidatas de una serie lo comparten.
    return {
        "contract": {
            "contract_type": "MULTUP",
            "max_duration_ms": 30 * MINUTE,
            "multiplier": 100,
            "stop_loss": "5",
            "take_profit": None,
        },
        "data_policy": {"max_data_age_ms": 5000},
        "description": "Candidata sintética de la medición del bucle compilado.",
        "entry": {
            "groups": [
                [
                    {
                        "left": 0,
                        "operator": "gt" if index % 2 == 0 else "lt",
                        "right": {"kind": "constant", "value": threshold},
                    }
                ]
            ],
            "hours_utc": None,
            "weekdays_utc": None,
        },
        "execution_mode": "disabled",
        "exit": {
            "conditions": [
                {"left": 1, "operator": "crosses_below", "right": {"kind": "indicator", "index": 2}}
            ]
        },
        "indicator_library_version": "1.0.0",
        "indicators": [
            {"indicator": "return", "n": 1},
            {"indicator": "sma", "n": int(rng.integers(3, 20))},
            {"indicator": "sma", "n": int(rng.integers(20, 60))},
        ],
        "market": {
            "data": "ticks",
            "quality_profile_id": PROFILE_ID,
            "quality_profile_sha256": PROFILE_SHA,
            "source": "deriv_options",
            "symbol": "R_100",
            "timeframe": "1m",
        },
        "origin": {
            "candidate_number": index,
            "kind": "research_engine",
            "search_id": "sha256:" + "1f" * 32,
        },
        "position": {
            "currency": "USD",
            "initial_capital": "1000",
            "max_drawdown_percent": "50",
            "stake": "10",
        },
        "promoted_from": None,
        "responsible": "01934f3a-7b2c-7d4e-8f60-0a1b2c3d4e5f",
        "semantic_version": "1.0.0",
        "side": "up",
        "signals": {
            "max_entries_per_day": 500,
            "min_seconds_between_entries": 0,
            "signal_expiry_ms": 5000,
        },
        "strategy_id": f"medicion-{index}",
        "strategy_schema_version": "1.0.0",
    }


def _events(days: int, rng: np.random.Generator) -> list[ev.EvaluatorEvent]:
    """Un tick por segundo con un paseo al azar, velas de buoh de 1 minuto, el horario de cada
    día abierto entero, la salud, la oferta y una cotización cada 30 minutos."""
    profile = ev.DataProfile(PROFILE_ID, PROFILE_SHA, False)
    health = ev.EvaluatorHealth("healthy", (), False, None)
    events: list[ev.EvaluatorEvent] = [
        ev.HealthEvent(START, health),
        ev.OfferEvent(START, True, "offer"),
    ]
    for day in range(days + 1):
        start = START + day * DAY
        events.append(ev.ScheduleEvent(START, ev._date_of(start // DAY), ((start, start + DAY),)))
    events.append(ev.WindowOpenEvent(START, START + days * DAY))
    price = 100_000
    candle: list[int] | None = None
    steps = rng.integers(-40, 41, size=days * 86_400)
    for second in range(days * 86_400):
        source = START + second * 1000
        if second % 1800 == 0:
            ref = ev.QuoteRef("lotes_cotizaciones", 1, f"q{second}", source)
            events.append(ev.QuoteEvent(source, ev.EvaluatorQuote("0.36", "quote", ref)))
        price = max(1, price + int(steps[second]))
        start = source // MINUTE * MINUTE
        closed = None
        if candle is not None and candle[0] < start:
            closed = ev.EvaluatorCandle(
                candle[0],
                candle[0] + MINUTE,
                _decimal(candle[1]),
                _decimal(candle[2]),
                _decimal(candle[3]),
                _decimal(candle[4]),
                False,
            )
            candle = None
        if candle is None:
            candle = [start, price, price, price, price]
        else:
            candle[2], candle[3], candle[4] = max(candle[2], price), min(candle[3], price), price
        tick = ev.EvaluatorTick(
            _decimal(price),
            source,
            "stream",
            ev.ObservationRef("R_100", 1, f"t{second}"),
            False,
        )
        events.append(ev.TickEvent(source + 40, tick, profile, closed))
    events.append(ev.WindowCloseEvent(START + days * DAY))
    return events


def _series(events: list[ev.EvaluatorEvent], definition: Mapping[str, Any]) -> IndicatorSeries:
    """La serie de los indicadores, una vez para todas las candidatas, como en la búsqueda."""
    close, high, low, instants = [], [], [], []
    for event in events:
        point = ev._point_of(definition, event)
        if point is not None:
            close.append(point[0])
            high.append(point[1])
            low.append(point[2])
            instants.append(event.instant_ms)
    return IndicatorSeries(
        close=np.array(close),
        high=np.array(high),
        low=np.array(low),
        instant_ms=np.array(instants, dtype=np.int64),
    )


def main() -> None:
    days = int(sys.argv[1]) if len(sys.argv) > 1 else 1
    count = int(sys.argv[2]) if len(sys.argv) > 2 else 200
    rng = np.random.default_rng(20261201)
    execution = ev.EvaluatorExecution(latency_ms=1000, cost_scale="1")
    events = _events(days, rng)
    definitions = [_definition(index, rng) for index in range(count)]
    began = time.perf_counter()
    series = loop.compile_series(definitions[0], execution, events)
    compile_seconds = time.perf_counter() - began
    if series is None:
        raise SystemExit("La serie no se compila.")
    points = _series(events, definitions[0])

    fallbacks = 0

    def candidate(definition: Mapping[str, Any]) -> tuple[int, int]:
        nonlocal fallbacks
        indicators = [compute_indicator(item, points) for item in definition["indicators"]]
        rules = compute_rules(definition, indicators, points.instant_ms)
        rows = loop.run_candidate(series, definition, rules)
        if rows is None:
            # La decidiría la referencia: la medición no vale si pasa.
            fallbacks += 1
            return 0, 0
        settled = rows[rows[:, loop.O_KIND] == loop.D_SETTLE]
        return len(rows), len(settled)

    candidate(definitions[0])  # compila con Numba
    fallbacks = 0
    began = time.perf_counter()
    decisions = positions = 0
    for definition in definitions:
        found, settled = candidate(definition)
        decisions += found
        positions += settled
    loop_seconds = time.perf_counter() - began
    began = time.perf_counter()
    ev.evaluate(definitions[0], execution, events)
    reference_seconds = time.perf_counter() - began
    per_candidate = loop_seconds / count
    print(
        json.dumps(
            {
                "days": days,
                "events": len(events),
                "points": series.points,
                "candidates": count,
                "compile_series_s": round(compile_seconds, 3),
                "loop_s_per_candidate": round(per_candidate, 6),
                "candidates_per_hour_per_process": round(3600 / per_candidate),
                "reference_s_per_candidate": round(reference_seconds, 3),
                "decisions": decisions,
                "positions": positions,
                "fallbacks": fallbacks,
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
