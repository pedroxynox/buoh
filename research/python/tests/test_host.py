"""El anfitrión con los vectores compartidos de `test-vectors/strategy-host/v1` (ADR-0024 §11).

Las entradas y los eventos esperados se escribieron a mano desde ADR-0024 §3 y §4 y la precisión
del PR 4a en §12, fuera de `packages/strategy-sdk`, y son los mismos que comprueba
`packages/strategy-sdk/test/host.test.ts`, con la misma proyección de cada evento. Además, los
eventos del anfitrión los acepta el evaluador de Python, y cada paso del tiempo cae en el próximo
plazo que da el evaluador: el anfitrión no evalúa la estrategia, pero sus plazos son los suyos.
"""

import copy
import dataclasses
from typing import Any, Final

import pytest

from buoh_research import evaluator as ev
from buoh_research import host as hs
from tests.vectors import check_manifest, read_json

DIRECTORY: Final = "strategy-host/v1"
CASES: Final[list[dict[str, Any]]] = read_json(DIRECTORY, "host.json")
T0: Final = 1_767_571_200_000
DAY: Final = 86_400_000

# Los perfiles distintos del declarado, como en `host.test.ts`.
PROFILES: Final = {
    "history": ev.EvaluatorProfile(id="deriv_options-history-v1", sha256="ab" * 32),
    "other": ev.EvaluatorProfile(id="deriv_options-measurement-v1", sha256="cd" * 32),
}


def _case(name: str) -> dict[str, Any]:
    return next(case for case in CASES if case["name"] == name)


def _profile(definition: dict[str, Any], label: str) -> ev.EvaluatorProfile:
    if label == "declared":
        market = definition["market"]
        return ev.EvaluatorProfile(
            id=market["quality_profile_id"], sha256=market["quality_profile_sha256"]
        )
    return PROFILES[label]


def _label(definition: dict[str, Any], profile_id: str) -> str:
    if profile_id == definition["market"]["quality_profile_id"]:
        return "declared"
    return next((label for label, item in PROFILES.items() if item.id == profile_id), "unknown")


def config_of(case: dict[str, Any]) -> hs.HostConfig:
    config = case["config"]
    return hs.HostConfig(
        indicators_from_ms=config["indicators_from_ms"],
        window_from_ms=config["window_from_ms"],
        window_to_ms=config["window_to_ms"],
        history_profile=PROFILES["history"] if config["history_profile"] else None,
    )


def execution_of(case: dict[str, Any]) -> ev.EvaluatorExecution:
    config = case["config"]
    return ev.EvaluatorExecution(latency_ms=config["latency_ms"], cost_scale=config["cost_scale"])


def to_input(definition: dict[str, Any], raw: dict[str, Any]) -> hs.HostInput:
    """Cada registro del vector, con la forma de `HostInput` (README de los vectores)."""
    symbol = raw.get("symbol", definition["market"]["symbol"])
    match raw["kind"]:
        case "view_tick":
            return hs.ViewTickInput(
                instant_ms=raw["instant_ms"],
                symbol=symbol,
                price=raw["price"],
                source_time_ms=raw["source_time_ms"],
                origin=raw["origin"],
                place=ev.ObservationRef(
                    sequence=symbol, log_number=raw["log"], observation_id=raw["id"]
                ),
                after_unrecorded=raw["after_unrecorded"],
                profile=_profile(definition, raw["profile"]),
            )
        case "history_tick":
            return hs.HistoryTickInput(
                symbol=symbol,
                price=raw["price"],
                source_time_ms=raw["source_time_ms"],
                place=ev.ObservationRef(
                    sequence="lotes_historia_r_100", log_number=1, observation_id=raw["id"]
                ),
                profile=_profile(definition, raw["profile"]),
            )
        case "unrecorded":
            return hs.UnrecordedInput(symbol=symbol, from_ms=raw["from_ms"], to_ms=raw["to_ms"])
        case "health":
            return hs.HealthInput(
                instant_ms=raw["instant_ms"],
                health=ev.EvaluatorHealth(
                    service_health=raw["service_health"],
                    open_condition_types=tuple(raw["open_condition_types"]),
                    pending_continuity=raw["pending_continuity"],
                    failure=None,
                ),
            )
        case "deriv_candle":
            history = raw.get("history") is True
            return hs.DerivCandleInput(
                symbol=symbol,
                history=history,
                start_ms=raw["start_ms"],
                open=raw["open"],
                high=raw["high"],
                low=raw["low"],
                close=raw["close"],
                place=ev.ObservationRef(
                    sequence="lotes_historia_velas" if history else "lotes_velas",
                    log_number=1,
                    observation_id=raw["id"],
                ),
                profile=_profile(definition, raw["profile"]),
            )
        case "session":
            return hs.SessionInput(
                symbol=symbol,
                received_at_ms=raw["received_ms"],
                date=raw["date"],
                intervals=tuple((start, end) for start, end in raw["intervals"]),
            )
        case "offer":
            return hs.OfferInput(
                symbol=symbol, received_at_ms=raw["received_ms"], offers=tuple(raw["offers"])
            )
        case "quote":
            contract = raw["contract"]
            quoted: hs.MultiplierQuoted | hs.CallPutQuoted
            if contract["category"] == "multiplier":
                quoted = hs.MultiplierQuoted(
                    contract_type=contract["contract_type"], multiplier=contract["multiplier"]
                )
            else:
                duration = contract["duration"] or {"duration": 0, "duration_unit": "t"}
                quoted = hs.CallPutQuoted(
                    contract_type=contract["contract_type"],
                    duration=duration["duration"],
                    duration_unit=duration["duration_unit"],
                )
            return hs.QuoteInput(
                symbol=symbol,
                received_at_ms=raw["received_ms"],
                place=ev.ObservationRef(
                    sequence="lotes_cotizaciones", log_number=1, observation_id=raw["id"]
                ),
                contract=quoted,
                stake=raw["stake"],
                amount=raw["amount"],
            )
        case "rejection":
            return hs.RejectionInput(
                symbol=symbol,
                received_at_ms=raw["received_ms"],
                contract_type=raw["contract_type"],
                multiplier=raw["multiplier"],
            )
    raise AssertionError(f"Registro desconocido: {raw['kind']}")


def _candle(candle: ev.EvaluatorCandle | None) -> dict[str, Any] | None:
    if candle is None:
        return None
    return {
        "close": candle.close,
        "end_ms": candle.end_ms,
        "high": candle.high,
        "incomplete": candle.incomplete,
        "low": candle.low,
        "open": candle.open,
        "start_ms": candle.start_ms,
    }


def project(definition: dict[str, Any], event: ev.EvaluatorEvent) -> dict[str, Any]:
    """La proyección de cada evento que fijan los vectores (README de los vectores)."""
    out: dict[str, Any] = {"instant_ms": event.instant_ms, "kind": event.kind}
    match event:
        case ev.TickEvent():
            tick = event.tick
            return out | {
                "after_unrecorded": tick.after_unrecorded,
                "candle": _candle(event.closed_candle),
                "equivalent": event.profile.equivalent,
                "id": tick.place.observation_id,
                "log": tick.place.log_number,
                "origin": tick.origin,
                "price": tick.price,
                "profile": _label(definition, event.profile.id),
                "source_time_ms": tick.source_time_ms,
            }
        case ev.DerivCandleEvent():
            candle = event.candle
            return out | {
                "candle": None
                if candle is None
                else {
                    "after_unrecorded": candle.after_unrecorded,
                    "close": candle.close,
                    "end_ms": candle.end_ms,
                    "high": candle.high,
                    "id": candle.place.observation_id,
                    "low": candle.low,
                    "open": candle.open,
                    "start_ms": candle.start_ms,
                },
                "closed_candle": _candle(event.closed_candle),
                "equivalent": event.profile.equivalent,
                "profile": _label(definition, event.profile.id),
            }
        case ev.HealthEvent():
            return out | {
                "open_condition_types": list(event.health.open_condition_types),
                "pending_continuity": event.health.pending_continuity,
                "service_health": event.health.service_health,
            }
        case ev.ScheduleEvent():
            return out | {
                "date": event.date,
                "intervals": [[start, end] for start, end in event.intervals],
            }
        case ev.OfferEvent():
            return out | {"basis": event.basis, "offered": event.offered}
        case ev.QuoteEvent():
            return out | {
                "amount": event.quote.amount,
                "basis": event.quote.basis,
                "received_ms": event.quote.ref.received_at_ms,
                "ref": event.quote.ref.observation_id,
            }
        case ev.WindowOpenEvent():
            return out | {"window_to_ms": event.window_to_ms}
        case _:
            return out


def prepare(case: dict[str, Any]) -> hs.StrategyHost:
    definition = case["definition"]
    records = [to_input(definition, raw) for source in case["sources"][1:] for raw in source]
    prelude = hs.prepare_host(definition, records)
    return hs.StrategyHost(definition, config_of(case), prelude)


def items(case: dict[str, Any]) -> list[hs.HostItem]:
    definition = case["definition"]
    return list(
        hs.merge_host_inputs(
            [[to_input(definition, raw) for raw in source] for source in case["sources"]]
        )
    )


def run(case: dict[str, Any], copy_each: bool = False) -> list[ev.EvaluatorEvent]:
    host = prepare(case)
    events: list[ev.EvaluatorEvent] = []
    for item in items(case):
        if copy_each:
            host = copy.deepcopy(host)
        events.extend(host.step(item))
    events.extend(host.advance(case["until_ms"]))
    return events


def test_el_manifiesto_fija_el_tamano_y_el_sha256_de_cada_archivo() -> None:
    manifest = check_manifest(DIRECTORY, ["host.json", "profiles.json"])
    assert manifest["strategy_host_version"] == hs.STRATEGY_HOST_VERSION


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_vector(case: dict[str, Any]) -> None:
    definition = case["definition"]
    assert [project(definition, event) for event in run(case)] == case["expected"]


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_copiar_el_estado_y_seguir_da_los_mismos_eventos(case: dict[str, Any]) -> None:
    definition = case["definition"]
    assert [project(definition, event) for event in run(case, True)] == case["expected"]


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_host_events_da_lo_mismo_que_cada_paso(case: dict[str, Any]) -> None:
    definition = case["definition"]
    records = [to_input(definition, raw) for source in case["sources"][1:] for raw in source]
    events = hs.host_events(
        definition,
        config_of(case),
        hs.prepare_host(definition, records),
        items(case),
        case["until_ms"],
    )
    assert [project(definition, event) for event in events] == case["expected"]


def check_deadlines(
    definition: dict[str, Any],
    execution: ev.EvaluatorExecution,
    events: list[ev.EvaluatorEvent],
    until_ms: int,
) -> None:
    """El evaluador acepta los eventos, y cada paso del tiempo cae en su próximo plazo: ningún
    evento llega después de un plazo sin el paso del tiempo antes, y al final no queda ninguno
    hasta `until_ms` (ADR-0024 §3)."""
    steps = ev.evaluate(definition, execution, events)
    assert len(steps) == len(events)
    for index, step in enumerate(steps[:-1]):
        following = events[index + 1]
        deadline = step.next_deadline
        assert deadline is None or deadline >= following.instant_ms, index
        if isinstance(following, ev.TimeEvent):
            assert following.instant_ms == deadline, index
    last = steps[-1].next_deadline
    assert last is None or last > until_ms


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_los_plazos_son_los_del_evaluador(case: dict[str, Any]) -> None:
    check_deadlines(case["definition"], execution_of(case), run(case), case["until_ms"])


def test_cada_paso_del_tiempo_cae_en_un_plazo() -> None:
    # Los vectores tienen pasos del tiempo, para que la prueba anterior compare algo.
    assert sum(isinstance(event, ev.TimeEvent) for case in CASES for event in run(case)) >= 5


DEFINITION: Final = _case("historia_y_captura")["definition"]
HOUR: Final = 3_600_000
EXECUTION: Final = ev.EvaluatorExecution(latency_ms=1000, cost_scale="1")


def _batch_session(date: str, received: int, start: int, end: int) -> hs.SessionInput:
    return hs.SessionInput(
        symbol="R_100", received_at_ms=received, date=date, intervals=((start, end),)
    )


def _contract_records(received: int) -> list[hs.HostInput]:
    return [
        hs.OfferInput(
            symbol="R_100",
            received_at_ms=received,
            offers=(
                {"contract_category": "multiplier", "contract_type": "MULTUP", "expiry_type": "x"},
            ),
        ),
        hs.QuoteInput(
            symbol="R_100",
            received_at_ms=received,
            place=ev.ObservationRef(
                sequence="lotes_cotizaciones", log_number=1, observation_id="q"
            ),
            contract=hs.MultiplierQuoted(contract_type="MULTUP", multiplier="100"),
            stake="10",
            amount="0.36",
        ),
    ]


def _live(tick_id: str, instant: int) -> hs.ViewTickInput:
    return hs.ViewTickInput(
        instant_ms=instant,
        symbol="R_100",
        price="100",
        source_time_ms=instant,
        origin="stream",
        place=ev.ObservationRef(sequence="R_100", log_number=1, observation_id=tick_id),
        after_unrecorded=False,
        profile=_profile(DEFINITION, "declared"),
    )


def _degraded(instant: int) -> hs.HealthInput:
    return hs.HealthInput(
        instant_ms=instant,
        health=ev.EvaluatorHealth(
            service_health="degraded",
            open_condition_types=(),
            pending_continuity=False,
            failure=None,
        ),
    )


def _events(
    data: list[hs.HostInput], records: list[hs.HostInput], config: hs.HostConfig, until_ms: int
) -> list[ev.EvaluatorEvent]:
    prelude = hs.prepare_host(DEFINITION, records)
    items = hs.merge_host_inputs([data, [item for item in records if item.kind == "session"]])
    return list(hs.host_events(DEFINITION, config, prelude, items, until_ms))


@pytest.mark.parametrize("degraded", [False, True])
def test_un_registro_al_otro_dia_no_quita_el_horario_del_plazo(degraded: bool) -> None:
    # Los horarios del plazo son los del evaluador, podados con el instante de cada evento, no con
    # el del registro siguiente: si no, la reapertura de las 00:00 y el cierre de las 20:00 se
    # pierden cuando el registro siguiente llega al otro día (revisión semántica del PR 4b).
    # Desde el paso de los lotes: cada horario vale desde su recepción, y el del 2026-01-06 llega
    # al otro día, después del último tick.
    sessions = [
        _batch_session(
            "2026-01-04", T0 - DAY + 6 * HOUR, T0 - DAY + 8 * HOUR, T0 - DAY + 20 * HOUR
        ),
        _batch_session("2026-01-05", T0 - DAY + 6 * HOUR, T0, T0 + 20 * HOUR),
        _batch_session("2026-01-06", T0 + DAY + 30 * 60_000, T0 + DAY, T0 + DAY + 20 * HOUR),
    ]
    records = [*sessions, *_contract_records(T0 + 10 * DAY)]
    data: list[hs.HostInput] = [_live("a", T0 + 500)]
    if degraded:
        data.insert(0, _degraded(T0 - 2 * HOUR))
    start = T0 - DAY + 9 * HOUR
    config = hs.HostConfig(
        indicators_from_ms=start,
        window_from_ms=start,
        window_to_ms=T0 + 2 * DAY,
        history_profile=None,
    )
    events = _events(data, records, config, T0 + 2 * DAY)
    check_deadlines(DEFINITION, EXECUTION, events, T0 + 2 * DAY)
    # El mercado reabre a las 00:00, así que su gracia termina a las 00:00:05.001 (ADR-0026 §4).
    times = {event.instant_ms for event in events if isinstance(event, ev.TimeEvent)}
    assert T0 + 5001 in times


def test_sin_ticks_el_plazo_sigue_el_horario_del_dia() -> None:
    # Sin ningún dato y con el registro siguiente dos días después, el cierre de las 20:00 de cada
    # día sigue siendo un plazo (revisión semántica del PR 4b).
    sessions = [
        _batch_session("2026-01-05", T0 - DAY + 6 * HOUR, T0 + 8 * HOUR, T0 + 20 * HOUR),
        _batch_session(
            "2026-01-06", T0 - DAY + 6 * HOUR, T0 + DAY + 8 * HOUR, T0 + DAY + 20 * HOUR
        ),
        _batch_session(
            "2026-01-07", T0 + 2 * DAY + HOUR, T0 + 2 * DAY + 8 * HOUR, T0 + 2 * DAY + 20 * HOUR
        ),
    ]
    records = [*sessions, *_contract_records(T0 + 10 * DAY)]
    config = hs.HostConfig(
        indicators_from_ms=T0 + 10 * HOUR,
        window_from_ms=T0 + 10 * HOUR,
        window_to_ms=T0 + 3 * DAY,
        history_profile=None,
    )
    events = _events([], records, config, T0 + 3 * DAY)
    check_deadlines(DEFINITION, EXECUTION, events, T0 + 3 * DAY)
    times = {event.instant_ms for event in events if isinstance(event, ev.TimeEvent)}
    assert T0 + 20 * HOUR in times


def _view_tick(
    tick_id: str, instant: int, source_time: int, log: int = 1, price: str = "1"
) -> hs.HostInput:
    return to_input(
        DEFINITION,
        {
            "after_unrecorded": False,
            "id": tick_id,
            "instant_ms": instant,
            "kind": "view_tick",
            "log": log,
            "origin": "stream",
            "price": price,
            "profile": "declared",
            "source_time_ms": source_time,
        },
    )


def test_une_las_fuentes_por_su_instante_y_su_lugar_y_su_reloj_no_retrocede() -> None:
    merged = hs.merge_host_inputs(
        [
            [_view_tick("a", 2000, 2000), _view_tick("b", 1000, 2001)],
            [
                to_input(
                    DEFINITION,
                    {"date": "1970-01-01", "intervals": [], "kind": "session", "received_ms": 2000},
                )
            ],
            [
                to_input(
                    DEFINITION,
                    {
                        "amount": "0.36",
                        "contract": {
                            "category": "multiplier",
                            "contract_type": "MULTUP",
                            "multiplier": "100",
                        },
                        "id": "q",
                        "kind": "quote",
                        "received_ms": 1500,
                        "stake": "10",
                    },
                )
            ],
        ]
    )
    assert [(item.input.kind, item.instant_ms) for item in merged] == [
        ("quote", 1500),
        ("session", 2000),
        ("view_tick", 2000),
        ("view_tick", 2000),
    ]


def test_con_el_mismo_instante_el_lugar_va_antes_que_la_fuente() -> None:
    quote = to_input(
        DEFINITION,
        {
            "amount": "0.36",
            "contract": {"category": "multiplier", "contract_type": "MULTUP", "multiplier": "100"},
            "id": "q",
            "kind": "quote",
            "received_ms": 2000,
            "stake": "10",
        },
    )
    session = to_input(
        DEFINITION, {"date": "1970-01-01", "intervals": [], "kind": "session", "received_ms": 2000}
    )
    merged = hs.merge_host_inputs([[quote], [_view_tick("a", 2000, 2000)], [session]])
    assert [item.input.kind for item in merged] == ["session", "view_tick", "quote"]


def test_un_registro_con_un_instante_anterior_al_ultimo_lleva_el_del_ultimo() -> None:
    case = _case("historia_y_captura")
    later = items(case)[-1]
    host = prepare(case)
    host.step(later)
    early = _view_tick("early", later.instant_ms - 6000, later.instant_ms + 500, 2, "107")
    events = host.step(hs.HostItem(input=early, instant_ms=later.instant_ms - 6000))
    assert [(event.kind, event.instant_ms) for event in events] == [("tick", later.instant_ms)]


def test_en_shadow_tras_el_plazo_del_reloj_del_motor_admite_registros_con_su_instante() -> None:
    case = _case("shadow_sin_cierre")
    definition = case["definition"]
    host = prepare(case)
    for item in items(case):
        if item.instant_ms <= T0 + 2000:
            host.step(item)
    advanced = host.advance(T0 + 7001)
    assert [(event.kind, event.instant_ms) for event in advanced] == [("time", T0 + 7001)]
    # ADR-0026 §3: un tick ya recibido que se ve después del plazo lleva el instante del plazo, y
    # un registro de los lotes, el del último evento aplicado.
    late = to_input(
        definition,
        {
            "after_unrecorded": False,
            "id": "late",
            "instant_ms": T0 + 6950,
            "kind": "view_tick",
            "log": 1,
            "origin": "stream",
            "price": "101",
            "profile": "declared",
            "source_time_ms": T0 + 6900,
        },
    )
    events = host.step(hs.HostItem(input=late, instant_ms=T0 + 6950))
    assert [(event.kind, event.instant_ms) for event in events] == [("tick", T0 + 7001)]
    record = to_input(
        definition,
        {"date": "2026-01-06", "intervals": [], "kind": "session", "received_ms": T0 + 7001},
    )
    host.step(hs.HostItem(input=record, instant_ms=T0 + 7001))
    with pytest.raises(ValueError, match="no retrocede"):
        host.advance(T0 + 7000)


def test_un_tick_de_la_historia_con_otro_perfil_no_es_equivalente() -> None:
    case = _case("historia_y_captura")
    host = prepare(case)
    tick = to_input(
        DEFINITION,
        {
            "id": "x",
            "kind": "history_tick",
            "price": "1",
            "profile": "other",
            "source_time_ms": case["config"]["indicators_from_ms"] + 1,
        },
    )
    events = [event for item in hs.merge_host_inputs([[tick]]) for event in host.step(item)]
    ticks = [event for event in events if isinstance(event, ev.TickEvent)]
    assert len(ticks) == 1
    assert ticks[0].profile.equivalent is False


PROFILE_VECTORS: Final[dict[str, Any]] = read_json(DIRECTORY, "profiles.json")


def test_la_tabla_de_perfiles_equivalentes_es_la_de_los_vectores() -> None:
    assert [
        [dataclasses.asdict(profile) for profile in group]
        for group in hs.EQUIVALENT_PUBLICATION_PROFILES
    ] == PROFILE_VECTORS["groups"]


@pytest.mark.parametrize(
    "case", PROFILE_VECTORS["cases"], ids=[case["name"] for case in PROFILE_VECTORS["cases"]]
)
def test_perfiles_de_publicacion_equivalentes(case: dict[str, Any]) -> None:
    assert (
        hs.equivalent_publication_profile(
            ev.EvaluatorProfile(**case["profile"]), ev.EvaluatorProfile(**case["declared"])
        )
        is case["equivalent"]
    )


def test_un_tick_de_la_captura_con_el_perfil_v2_equivalente_al_v1_declarado_lo_es() -> None:
    v1, v2 = (ev.EvaluatorProfile(**item) for item in PROFILE_VECTORS["groups"][0])
    case = _case("historia_y_captura")
    definition = {
        **case["definition"],
        "market": {
            **case["definition"]["market"],
            "quality_profile_id": v1.id,
            "quality_profile_sha256": v1.sha256,
        },
    }
    declared = {**case, "definition": definition}
    for profile, equivalent in (
        (v2, True),
        (v1, False),
        (ev.EvaluatorProfile(id=v2.id, sha256="ef" * 32), False),
    ):
        host = prepare(declared)
        inputs = [
            dataclasses.replace(item, profile=profile)
            if isinstance(item, hs.ViewTickInput)
            else item
            for item in (to_input(definition, raw) for raw in case["sources"][0])
        ]
        events = [event for item in hs.merge_host_inputs([inputs]) for event in host.step(item)]
        ticks = [
            event
            for event in events
            if isinstance(event, ev.TickEvent) and event.tick.origin != "history_download"
        ]
        assert ticks
        for event in ticks:
            assert event.profile == ev.DataProfile(
                id=profile.id, sha256=profile.sha256, equivalent=equivalent
            )


def _session(date: str, received: int) -> hs.HostInput:
    return to_input(
        DEFINITION, {"date": date, "intervals": [], "kind": "session", "received_ms": received}
    )


def test_cuenta_los_dias_sin_horario_antes_del_paso_de_los_lotes() -> None:
    prelude = hs.prepare_host(
        DEFINITION,
        [
            _session("1970-01-01", 9 * DAY),
            _session("1970-01-03", 9 * DAY),
            _session("1970-01-05", 3 * DAY),
        ],
    )
    assert prelude.receipt_from_day == 4
    assert [item.date for item in prelude.sessions] == ["1970-01-01", "1970-01-03"]
    assert hs.missing_schedule_days(prelude, 0, 6 * DAY) == ("1970-01-02", "1970-01-04")
    assert hs.missing_schedule_days(prelude, 2 * DAY, 3 * DAY) == ()


def _first_offer(definition: dict[str, Any], offers: list[dict[str, Any]]) -> bool | None:
    record = hs.OfferInput(symbol="R_100", received_at_ms=T0, offers=tuple(offers))
    return hs.prepare_host(definition, [record]).first_offer


def test_un_contrato_de_otro_tipo_no_ofrece_el_de_la_estrategia() -> None:
    # Los vectores solo traen ofertas del tipo de la estrategia (ADR-0024 §12, PR 4a).
    multiplier = _case("historia_y_captura")["definition"]
    down = {"contract_category": "multiplier", "contract_type": "MULTDOWN", "expiry_type": "x"}
    assert _first_offer(multiplier, [down]) is False
    assert _first_offer(multiplier, [down, down | {"contract_type": "MULTUP"}]) is True
    callput = _case("sube_baja_ofrecido")["definition"]
    put = {
        "contract_category": "callput",
        "contract_type": "PUT",
        "expiry_type": "intraday",
        "max_contract_duration": {"duration": 1, "duration_unit": "d"},
        "min_contract_duration": {"duration": 1, "duration_unit": "m"},
    }
    assert _first_offer(callput, [put]) is False
    assert _first_offer(callput, [put | {"contract_type": "CALL"}]) is True
    assert _first_offer(callput, [down]) is False


def test_un_dia_que_no_es_del_calendario_se_rechaza() -> None:
    with pytest.raises(ValueError, match="calendario"):
        hs.prepare_host(DEFINITION, [_session("2026-02-30", T0)])
    assert hs.day_of_date("1970-01-01") == 0
    assert hs.day_of_date("2026-01-05") == T0 // DAY


def test_con_velas_de_deriv_la_ventana_se_cierra() -> None:
    case = _case("velas_de_deriv_5m")
    config = dataclasses.replace(config_of(case), window_to_ms=None)
    with pytest.raises(ValueError, match="velas de Deriv"):
        hs.StrategyHost(case["definition"], config, hs.prepare_host(case["definition"], []))


def test_la_configuracion_se_comprueba() -> None:
    case = _case("historia_y_captura")
    prelude = hs.prepare_host(DEFINITION, [])
    config = config_of(case)
    with pytest.raises(ValueError, match="posterior"):
        hs.StrategyHost(
            DEFINITION,
            dataclasses.replace(config, indicators_from_ms=config.window_from_ms + 1),
            prelude,
        )
    with pytest.raises(ValueError, match="vacía"):
        hs.StrategyHost(
            DEFINITION, dataclasses.replace(config, window_to_ms=config.window_from_ms), prelude
        )
    with pytest.raises(ValueError, match="milisegundos"):
        hs.StrategyHost(DEFINITION, dataclasses.replace(config, window_from_ms=-1), prelude)


def test_tras_el_cierre_de_la_ventana_no_pasa_nada() -> None:
    case = _case("historia_y_captura")
    host = prepare(case)
    for item in items(case):
        host.step(item)
    assert host.advance(case["until_ms"])
    after = _view_tick("after", case["until_ms"] + 1, case["until_ms"] + 1, 2)
    assert host.step(hs.HostItem(input=after, instant_ms=case["until_ms"] + 1)) == ()
    assert host.advance(case["until_ms"] + 2) == ()
