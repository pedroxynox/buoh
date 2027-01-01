"""El evaluador con los vectores compartidos de `test-vectors/strategy-evaluator/v1` (ADR-0022 §11).

Las decisiones esperadas se escribieron a mano desde las ADR, fuera de `packages/strategy-sdk`, y
son las mismas que comprueba `packages/strategy-sdk/test/evaluator.test.ts`: la misma proyección
de cada decisión y el mismo próximo plazo.
"""

import copy
import dataclasses
from collections.abc import Callable
from typing import Any, Final

import pytest

from buoh_research import evaluator as ev
from buoh_research.amounts import format_fixed, parse_fixed
from tests.vectors import check_manifest, read_json

DIRECTORY: Final = "strategy-evaluator/v1"
TICK_CASES: Final[list[dict[str, Any]]] = read_json(DIRECTORY, "evaluator.json")
CANDLE_CASES: Final[list[dict[str, Any]]] = read_json(DIRECTORY, "candles.json")
CASES: Final = [*TICK_CASES, *CANDLE_CASES]

# Los perfiles distintos del declarado, como en `evaluator.test.ts`.
PROFILES: Final = {
    "equivalent": ev.DataProfile(
        id="deriv_options-history-v1-R_100", sha256="ab" * 32, equivalent=True
    ),
    "other": ev.DataProfile(
        id="deriv_options-measurement-v1-R_100", sha256="cd" * 32, equivalent=False
    ),
}


def _candle(raw: dict[str, Any] | None) -> ev.EvaluatorCandle | None:
    if raw is None:
        return None
    return ev.EvaluatorCandle(
        start_ms=raw["start_ms"],
        end_ms=raw["end_ms"],
        open=raw["open"],
        high=raw["high"],
        low=raw["low"],
        close=raw["close"],
        incomplete=raw["incomplete"],
    )


def to_event(definition: dict[str, Any], raw: dict[str, Any]) -> ev.EvaluatorEvent:
    instant = raw["instant_ms"]

    def profile() -> ev.DataProfile:
        label = raw["profile"]
        if label == "declared":
            market = definition["market"]
            return ev.DataProfile(
                id=market["quality_profile_id"],
                sha256=market["quality_profile_sha256"],
                equivalent=False,
            )
        return PROFILES[label]

    match raw["kind"]:
        case "deriv_candle":
            candle = raw["candle"]
            return ev.DerivCandleEvent(
                instant_ms=instant,
                candle=None
                if candle is None
                else ev.EvaluatorDerivCandle(
                    start_ms=candle["start_ms"],
                    end_ms=candle["end_ms"],
                    open=candle["open"],
                    high=candle["high"],
                    low=candle["low"],
                    close=candle["close"],
                    place=ev.ObservationRef(
                        sequence="lotes_velas", log_number=1, observation_id=candle["id"]
                    ),
                    after_unrecorded=candle["after_unrecorded"],
                ),
                profile=profile(),
                closed_candle=_candle(raw["closed_candle"]),
            )
        case "tick":
            return ev.TickEvent(
                instant_ms=instant,
                tick=ev.EvaluatorTick(
                    price=raw["price"],
                    source_time_ms=raw["source_time_ms"],
                    origin=raw["origin"],
                    place=ev.ObservationRef(
                        sequence=definition["market"]["symbol"],
                        log_number=1,
                        observation_id=raw["id"],
                    ),
                    after_unrecorded=raw["after_unrecorded"],
                ),
                profile=profile(),
                closed_candle=_candle(raw["candle"]),
            )
        case "schedule":
            return ev.ScheduleEvent(
                instant_ms=instant,
                date=raw["date"],
                intervals=tuple((start, end) for start, end in raw["intervals"]),
            )
        case "offer":
            return ev.OfferEvent(instant_ms=instant, offered=raw["offered"], basis=raw["basis"])
        case "quote":
            return ev.QuoteEvent(
                instant_ms=instant,
                quote=ev.EvaluatorQuote(
                    amount=raw["amount"],
                    basis=raw["basis"],
                    ref=ev.QuoteRef(
                        sequence="lotes_cotizaciones",
                        log_number=1,
                        observation_id=raw["ref"],
                        received_at_ms=instant,
                    ),
                ),
            )
        case "health":
            return ev.HealthEvent(
                instant_ms=instant,
                health=ev.EvaluatorHealth(
                    service_health=raw["service_health"],
                    open_condition_types=tuple(raw["open_condition_types"]),
                    pending_continuity=raw["pending_continuity"],
                    failure=raw["failure"],
                ),
            )
        case "window_open":
            return ev.WindowOpenEvent(instant_ms=instant, window_to_ms=raw["window_to_ms"])
        case "engine_unavailable":
            return ev.EngineUnavailableEvent(instant_ms=instant, until_ms=raw["until_ms"])
        case "pause":
            return ev.PauseEvent(instant_ms=instant, cause=raw["cause"])
        case "integrity":
            return ev.IntegrityEvent(instant_ms=instant, cause=raw["cause"])
        case "time":
            return ev.TimeEvent(instant_ms=instant)
        case "window_close":
            return ev.WindowCloseEvent(instant_ms=instant)
        case "resume":
            return ev.ResumeEvent(instant_ms=instant)
    raise AssertionError(f"Evento desconocido: {raw['kind']}")


def project(definition: dict[str, Any], decision: ev.EvaluatorDecision) -> dict[str, Any]:
    """La proyección de cada decisión que fijan los vectores (README de los vectores)."""
    out: dict[str, Any] = {
        "cause": decision.cause,
        "decision": decision.decision,
        "instant_ms": decision.instant_ms,
        "place": None if decision.place is None else decision.place.observation_id,
    }
    if decision.profile.id != definition["market"]["quality_profile_id"]:
        out["profile"] = next(
            (label for label, item in PROFILES.items() if item.id == decision.profile.id),
            "unknown",
        )
    match decision.decision:
        case "entrar":
            out["purchase_ms"] = decision.purchase_ms
            out["signal_expires_ms"] = decision.signal_expires_ms
        case "salir":
            out["position_number"] = decision.position_number
        case "omitir":
            out["omitted"] = decision.omitted
        case "liquidar":
            position = decision.position
            assert position is not None
            out["position_number"] = decision.position_number
            out["result_cents"] = decision.result_cents
            out["position"] = {
                "applied": position.costs.applied,
                "entry_price": position.entry_price,
                "estimated": position.estimated,
                "exit_place": position.exit_place.observation_id,
                "exit_price": position.exit_price,
                "liquidated_at_window_close": position.liquidated_at_window_close,
                "won": position.won,
            }
    return out


def execution_of(vector: dict[str, Any]) -> ev.EvaluatorExecution:
    return ev.EvaluatorExecution(
        latency_ms=vector["execution"]["latency_ms"],
        cost_scale=vector["execution"]["cost_scale"],
    )


def run(vector: dict[str, Any]) -> tuple[ev.EvaluatorStep, ...]:
    definition = vector["definition"]
    events = [to_event(definition, raw) for raw in vector["events"]]
    return ev.evaluate(definition, execution_of(vector), events)


def test_el_manifiesto_fija_cada_archivo() -> None:
    manifest = check_manifest(DIRECTORY, ["candles.json", "evaluator.json"])
    assert manifest["strategy_evaluator_version"] == ev.STRATEGY_EVALUATOR_VERSION
    assert len(TICK_CASES) == 52
    assert len(CANDLE_CASES) == 13


@pytest.mark.parametrize("vector", CASES, ids=[vector["name"] for vector in CASES])
def test_vector(vector: dict[str, Any]) -> None:
    definition = vector["definition"]
    steps = run(vector)
    assert len(steps) == len(vector["events"])
    for index, (raw, step) in enumerate(zip(vector["events"], steps, strict=True)):
        decisions = [project(definition, item) for item in step.decisions]
        assert {"event": index, "decisions": decisions} == {
            "event": index,
            "decisions": raw["expected"],
        }
        if "deadline" in raw:
            assert (index, step.next_deadline) == (index, raw["deadline"])


def test_los_vectores_dan_cada_causa() -> None:
    """Los vectores cubren cada causa de cierre, de detención y de reanudación."""
    seen = {
        f"{item['decision']}:{item['cause']}"
        for vector in CASES
        for raw in vector["events"]
        for item in raw["expected"]
    }
    closes = ("exit_rule", "expiry", "stop_loss", "max_duration", "stop_out", "take_profit")
    for cause in (*closes, "window_close"):
        assert f"liquidar:{cause}" in seen
    for cause in (*ev.DATA_STOP_CAUSES, *ev.MANUAL_STOP_CAUSES):
        assert f"detener:{cause}" in seen
    assert {"reanudar:data_policy_met", "reanudar:owner_resume"} <= seen
    assert all(vector["definition"]["market"]["data"] == "deriv_candles" for vector in CANDLE_CASES)


FIRST: Final = TICK_CASES[0]
CANDLES: Final = CANDLE_CASES[0]
EXECUTION: Final = ev.EvaluatorExecution(latency_ms=1000, cost_scale="1")


def _events(vector: dict[str, Any]) -> list[ev.EvaluatorEvent]:
    return [to_event(vector["definition"], raw) for raw in vector["events"]]


def test_rechaza_una_definicion_invalida_y_unos_supuestos_fuera_de_rango() -> None:
    definition = FIRST["definition"]
    with pytest.raises(ValueError, match="no es válida"):
        ev.evaluate({**definition, "indicators": []}, EXECUTION, [])
    with pytest.raises(ValueError, match="latencia"):
        ev.evaluate(definition, ev.EvaluatorExecution(latency_ms=5001, cost_scale="1"), [])
    with pytest.raises(ValueError, match="cost_scale"):
        ev.evaluate(definition, ev.EvaluatorExecution(latency_ms=0, cost_scale="3"), [])  # type: ignore[arg-type]


def test_rechaza_un_evento_anterior_y_un_tick_anterior_al_ultimo_usado() -> None:
    definition = FIRST["definition"]
    first = to_event(definition, FIRST["events"][4])
    assert isinstance(first, ev.TickEvent)
    with pytest.raises(ValueError, match="orden de su instante"):
        ev.evaluate(definition, EXECUTION, [first, ev.TimeEvent(instant_ms=first.instant_ms - 1)])
    earlier = dataclasses.replace(
        first, tick=dataclasses.replace(first.tick, source_time_ms=first.tick.source_time_ms - 1)
    )
    with pytest.raises(ValueError, match="hora de la fuente"):
        ev.evaluate(definition, EXECUTION, [first, earlier])


def test_una_estrategia_sobre_ticks_no_recibe_velas_de_deriv() -> None:
    candle = to_event(CANDLES["definition"], CANDLES["events"][3])
    with pytest.raises(ValueError, match="velas de Deriv"):
        ev.evaluate(FIRST["definition"], EXECUTION, [candle])


def test_sin_decisiones_antes_de_abrir_la_ventana_ni_despues_de_cerrarla() -> None:
    definition = FIRST["definition"]
    events = _events(FIRST)
    later = to_event(
        definition,
        {**FIRST["events"][6], "instant_ms": 1767571300000, "source_time_ms": 1767571300000},
    )
    steps = ev.evaluate(definition, EXECUTION, [*events, later])
    assert all(step.decisions == () for step in steps[:5])
    assert steps[-1].decisions == ()
    assert steps[-1].next_deadline is None


def test_no_modifica_la_definicion_ni_los_eventos() -> None:
    definition = copy.deepcopy(FIRST["definition"])
    events = _events(FIRST)
    ev.evaluate(definition, EXECUTION, events)
    assert definition == FIRST["definition"]
    assert events == _events(FIRST)


def test_con_velas_de_deriv_sin_salud_ni_eventos_de_shadow_y_la_ventana_se_cierra() -> None:
    definition = CANDLES["definition"]
    instant = CANDLES["events"][3]["instant_ms"]
    health = ev.EvaluatorHealth(
        service_health="healthy", open_condition_types=(), pending_continuity=False, failure=None
    )
    for event in (
        ev.HealthEvent(instant_ms=instant, health=health),
        ev.ResumeEvent(instant_ms=instant),
        ev.PauseEvent(instant_ms=instant, cause="owner_pause"),
        ev.IntegrityEvent(instant_ms=instant, cause="integrity_incident"),
        ev.EngineUnavailableEvent(instant_ms=instant, until_ms=instant + 1),
        to_event(FIRST["definition"], FIRST["events"][4]),
    ):
        with pytest.raises(ValueError, match="velas de Deriv"):
            ev.evaluate(definition, EXECUTION, [event])
    with pytest.raises(ValueError, match="no van a shadow"):
        ev.evaluate(
            definition, EXECUTION, [ev.WindowOpenEvent(instant_ms=instant, window_to_ms=None)]
        )


def test_una_vela_de_deriv_que_no_es_de_1_minuto_no_llega_en_su_fin_o_tiene_mal_sus_precios() -> (
    None
):
    definition = CANDLES["definition"]
    first = to_event(definition, CANDLES["events"][3])
    assert isinstance(first, ev.DerivCandleEvent) and first.candle is not None
    candle = first.candle

    def bad(instant_ms: int = first.instant_ms, **change: Any) -> Callable[[], object]:
        event = dataclasses.replace(
            first, instant_ms=instant_ms, candle=dataclasses.replace(candle, **change)
        )
        return lambda: ev.evaluate(definition, EXECUTION, [event])

    for call in (
        bad(first.instant_ms + 1),
        bad(start_ms=candle.start_ms + 1),
        bad(high="1999"),
        bad(low="2001"),
        bad(low="0"),
    ):
        with pytest.raises(ValueError):
            call()
    with pytest.raises(ValueError, match="sin solaparse"):
        ev.evaluate(definition, EXECUTION, [first, first])
    with pytest.raises(ValueError, match="o los dos"):
        ev.evaluate(
            definition, EXECUTION, [dataclasses.replace(first, candle=None, closed_candle=None)]
        )
    aggregate = ev.EvaluatorCandle(
        start_ms=candle.start_ms,
        end_ms=candle.end_ms,
        open=candle.open,
        high=candle.high,
        low=candle.low,
        close=candle.close,
        incomplete=False,
    )
    with pytest.raises(ValueError, match="ningún agregado"):
        ev.evaluate(definition, EXECUTION, [dataclasses.replace(first, closed_candle=aggregate)])


def test_un_agregado_de_otra_temporalidad_que_no_cierra_en_su_fin_o_sin_ninguna_vela_antes() -> (
    None
):
    aggregated = next(
        vector for vector in CANDLE_CASES if vector["definition"]["market"]["timeframe"] == "5m"
    )
    definition = aggregated["definition"]
    raw = next(
        item
        for item in aggregated["events"]
        if item["kind"] == "deriv_candle" and item["closed_candle"] is not None
    )
    closing = to_event(definition, raw)
    assert isinstance(closing, ev.DerivCandleEvent) and closing.closed_candle is not None
    closed = closing.closed_candle
    shifted = dataclasses.replace(closed, start_ms=closed.start_ms + 60_000)
    with pytest.raises(ValueError, match="temporalidad"):
        ev.evaluate(definition, EXECUTION, [dataclasses.replace(closing, closed_candle=shifted)])
    late = dataclasses.replace(closing, candle=None, instant_ms=closing.instant_ms + 1)
    with pytest.raises(ValueError, match="cierra en su fin"):
        ev.evaluate(definition, EXECUTION, [late])
    with pytest.raises(ValueError, match="alguna de sus velas"):
        ev.evaluate(definition, EXECUTION, [dataclasses.replace(closing, candle=None)])
    # Con solo la vela de un agregado anterior, el siguiente no tiene ninguna suya.
    following = dataclasses.replace(
        closing,
        candle=None,
        closed_candle=dataclasses.replace(
            closed, start_ms=closed.start_ms + 300_000, end_ms=closed.end_ms + 300_000
        ),
        instant_ms=closing.instant_ms + 300_000,
    )
    with pytest.raises(ValueError, match="alguna de sus velas"):
        ev.evaluate(definition, EXECUTION, [closing, following])


@pytest.mark.parametrize(
    ("day", "date"),
    [
        (-1, "1969-12-31"),
        (0, "1970-01-01"),
        (59, "1970-03-01"),
        (11_016, "2000-02-29"),
        (20_458, "2026-01-05"),
        (2_932_896, "9999-12-31"),
        # Como `toISOString().slice(0, 10)`, desde el año 10 000.
        (2_932_897, "+010000-01"),
        (100_000_000, "+275760-09"),
    ],
)
def test_el_dia_utc_es_el_de_ecmascript(day: int, date: str) -> None:
    assert ev._date_of(day) == date


def test_un_dia_fuera_de_las_fechas_de_ecmascript_falla() -> None:
    with pytest.raises(ValueError, match="fecha"):
        ev._date_of(100_000_001)


def reopen_events() -> list[ev.EvaluatorEvent]:
    """Una salud degradada con el mercado abierto cuya causa cambia durante el cierre."""
    definition = FIRST["definition"]
    day = 1767571200000
    market = definition["market"]
    declared = ev.DataProfile(
        id=market["quality_profile_id"], sha256=market["quality_profile_sha256"], equivalent=False
    )

    def health(service: Any, conditions: tuple[str, ...] = ()) -> ev.EvaluatorHealth:
        return ev.EvaluatorHealth(
            service_health=service,
            open_condition_types=conditions,
            pending_continuity=False,
            failure=None,
        )

    events: list[ev.EvaluatorEvent] = [
        ev.ScheduleEvent(
            instant_ms=day,
            date="2026-01-05",
            intervals=((day, day + 10_000), (day + 20_000, day + 86_400_000)),
        ),
        ev.OfferEvent(instant_ms=day, offered=True, basis="offer"),
        ev.QuoteEvent(
            instant_ms=day,
            quote=ev.EvaluatorQuote(
                amount="0.36",
                basis="quote",
                ref=ev.QuoteRef(
                    sequence="lotes_cotizaciones",
                    log_number=1,
                    observation_id="q",
                    received_at_ms=day,
                ),
            ),
        ),
        ev.HealthEvent(instant_ms=day, health=health("healthy")),
        ev.TickEvent(
            instant_ms=day + 1000,
            tick=ev.EvaluatorTick(
                price="1000",
                source_time_ms=day + 1000,
                origin="stream",
                place=ev.ObservationRef(sequence="R_100", log_number=1, observation_id="a"),
                after_unrecorded=False,
            ),
            profile=declared,
            closed_candle=None,
        ),
        ev.WindowOpenEvent(instant_ms=day + 2000, window_to_ms=day + 60_000),
        ev.HealthEvent(instant_ms=day + 3000, health=health("degraded")),
        ev.HealthEvent(instant_ms=day + 15_000, health=health("degraded", ("connection_lost",))),
        ev.TimeEvent(instant_ms=day + 20_000),
    ]
    return events


def test_una_salud_degradada_con_el_mercado_abierto_detiene_en_la_gracia_de_la_reapertura() -> None:
    """La salud que empezó con el mercado abierto no espera a la gracia (precisión de ADR-0026
    §4): al reabrir, la causa nueva, que llegó con el mercado cerrado, detiene. Los vectores no lo
    separan de una salud que empezó cerrado; `evaluator.ts` da lo mismo con estos eventos."""
    day = 1767571200000
    steps = ev.evaluate(FIRST["definition"], EXECUTION, reopen_events())
    stops = [
        [(item.decision, item.cause, item.instant_ms - day) for item in step.decisions]
        for step in steps
    ]
    assert stops == [
        [],
        [],
        [],
        [],
        [],
        [],
        [("detener", "health_not_healthy", 3000)],
        [],
        [("detener", "connection_lost", 20_000)],
    ]


def _with_trailing_zero(amount: str) -> str:
    return f"{amount}0" if "." in amount else f"{amount}.0"


def test_una_cotizacion_con_ceros_finales_da_la_posicion_con_su_importe_canonico() -> None:
    """Deriv manda el importe con su lexema, como `17.40`, y la cotización lo guarda así: la
    posición lo da como decimal canónico, como `evaluator.ts` (ADR-0024 §12, precisión del PR de
    las cotizaciones con ceros finales). Con los ceros, las decisiones son las mismas."""
    checked = 0
    for vector in [*TICK_CASES, *CANDLE_CASES]:
        quotes = [raw for raw in vector["events"] if raw["kind"] == "quote"]
        if not quotes:
            continue
        changed = {
            **vector,
            "events": [
                {**raw, "amount": _with_trailing_zero(raw["amount"])}
                if raw["kind"] == "quote"
                else raw
                for raw in vector["events"]
            ],
        }
        before = run(vector)
        after = run(changed)
        assert [[project(vector["definition"], d) for d in s.decisions] for s in after] == [
            [project(vector["definition"], d) for d in s.decisions] for s in before
        ]
        amounts = {format_fixed(parse_fixed(raw["amount"])) for raw in quotes}
        for step in after:
            for decision in step.decisions:
                if decision.position is not None:
                    assert decision.position.costs.quoted in amounts
                    checked += 1
    assert checked > 0
