"""El anfitrión de ADR-0024 §3 (`strategy-host-1.0.0`), con sus precisiones del PR 4a en §12, como
`packages/strategy-sdk/src/host.ts` (PR 4b de ADR-0023 §14).

Une por su instante la serie de datos (la historia descargada y la vista de cada log, o las velas
de Deriv) con los registros de los lotes (ADR-0024 §4), y la convierte en los eventos del
evaluador de ADR-0022 §8, a los que suma la apertura y el cierre de la ventana y el paso del
tiempo en cada plazo. Arma las velas de buoh con los ticks que se usan, los agregados de las velas
de Deriv, el horario de cada día y si se ofrece el contrato de la estrategia, y pasa solo su
cotización. Da los mismos eventos que TypeScript, y lo fijan los vectores compartidos de
`test-vectors/strategy-host/v1`.

A diferencia de TypeScript, no evalúa la estrategia: da los eventos, y el evaluador
(`buoh_research.evaluator.evaluate`) o el bucle compilado (`buoh_research.compiled_loop`) los
evalúan después, con la ventana entera, porque calculan los indicadores sobre la serie (ADR-0023
§3). Lo único que el anfitrión necesita del evaluador es el próximo plazo, que depende del instante
del último evento, de los horarios, del último dato usado y de la antigüedad máxima, no de las
reglas ni de la posición: lo calcula con `evaluator.DeadlinePlan`, que usa también
`evaluator.policy_deadline`, la misma función del evaluador, con los horarios como los guarda el
evaluador, sin los días desde la entrada de una posición, que no cambian el plazo. Por eso los
eventos no dependen de los supuestos de ejecución, y unos mismos eventos sirven para las variantes
de latencia y de costos de ADR-0024 §6 y para cada candidata con el mismo mercado, la misma
política de datos, el mismo contrato y la misma apuesta.

No lee el reloj, la red, el azar ni ningún archivo salvo el JSON Schema de `packages/contracts`:
quien lee los datasets le da sus registros, con la forma de `HostInput`.
"""

import dataclasses
import functools
import re
from collections.abc import Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Final, Literal

from buoh_research import evaluator as ev
from buoh_research.amounts import MAX_SAFE_INTEGER, parse_fixed
from buoh_research.indicators import decimal_to_binary64

STRATEGY_HOST_VERSION: Final = "strategy-host-1.0.0"

_DAY_MS: Final = 86_400_000
_MINUTE_MS: Final = 60_000
_TIMEFRAME_MS: Final[Mapping[str, int]] = {
    "tick": 0,
    "5s": 5_000,
    "15s": 15_000,
    "1m": 60_000,
    "5m": 300_000,
    "15m": 900_000,
    "60m": 3_600_000,
}
_DATE: Final = re.compile(r"([0-9]{4})-([0-9]{2})-([0-9]{2})", re.ASCII)


# ---------------------------------------------------------------------------------------------
# Lo que recibe el anfitrión, de cada fuente en su orden (ADR-0024 §4)
#
# - de la serie de datos, `HistoryTickInput` y `UnrecordedInput` (los ticks de la historia
#   descargada y sus tramos sin datos, `tick_gap`, por la hora de su último segundo), seguidos de
#   `ViewTickInput` y `HealthInput` (los `DataViewEvent` de cada log, desde su segmento 0); o, con
#   velas de Deriv, `DerivCandleInput`, las de la historia y después las de `lotes_velas`;
# - de los horarios, `SessionInput` y `OfferInput` (`TradingSession` y `ContractOffer`);
# - de las cotizaciones, `QuoteInput` y `RejectionInput` (`ContractQuote` y las incidencias
#   `contract_rejected`, por su observación).


@dataclass(frozen=True, slots=True)
class ViewTickInput:
    # `instant_utc` del `DataViewEvent` (ADR-0024 §3).
    instant_ms: int
    symbol: str
    price: str
    source_time_ms: int
    origin: Literal["stream", "history_recovery"]
    place: ev.ObservationRef
    after_unrecorded: bool
    # El perfil de publicación del dataset.
    profile: ev.EvaluatorProfile
    kind: Literal["view_tick"] = "view_tick"


@dataclass(frozen=True, slots=True)
class HistoryTickInput:
    """Un tick de la historia descargada (`MarketTick` 1.1.0): su instante es su hora de la
    fuente."""

    symbol: str
    price: str
    source_time_ms: int
    place: ev.ObservationRef
    profile: ev.EvaluatorProfile
    kind: Literal["history_tick"] = "history_tick"


@dataclass(frozen=True, slots=True)
class UnrecordedInput:
    """Un tramo sin ticks de la historia (`tick_gap`): el tick siguiente lleva
    `after_unrecorded`."""

    symbol: str
    from_ms: int
    to_ms: int
    kind: Literal["unrecorded"] = "unrecorded"


@dataclass(frozen=True, slots=True)
class HealthInput:
    instant_ms: int
    health: ev.EvaluatorHealth
    kind: Literal["health"] = "health"


@dataclass(frozen=True, slots=True)
class DerivCandleInput:
    """Una vela de 1 minuto de Deriv (`MarketCandle`): su instante es su fin."""

    symbol: str
    # De la historia descargada, cuyo perfil es equivalente al declarado (ADR-0024 §4).
    history: bool
    start_ms: int
    open: str
    high: str
    low: str
    close: str
    place: ev.ObservationRef
    profile: ev.EvaluatorProfile
    kind: Literal["deriv_candle"] = "deriv_candle"


@dataclass(frozen=True, slots=True)
class SessionInput:
    symbol: str
    received_at_ms: int
    date: str
    intervals: tuple[tuple[int, int], ...]
    kind: Literal["session"] = "session"


@dataclass(frozen=True, slots=True)
class OfferInput:
    symbol: str
    received_at_ms: int
    # Los `ContractTypeOffer` del `ContractOffer`, en su forma JSON.
    offers: tuple[Mapping[str, Any], ...]
    kind: Literal["offer"] = "offer"


@dataclass(frozen=True, slots=True)
class MultiplierQuoted:
    contract_type: Literal["MULTUP", "MULTDOWN"]
    # `multiplier_decimal`.
    multiplier: str
    category: Literal["multiplier"] = "multiplier"


@dataclass(frozen=True, slots=True)
class CallPutQuoted:
    contract_type: Literal["CALL", "PUT"]
    duration: int
    duration_unit: Literal["t", "s", "m", "h", "d"]
    category: Literal["callput"] = "callput"


@dataclass(frozen=True, slots=True)
class QuoteInput:
    symbol: str
    received_at_ms: int
    place: ev.ObservationRef
    contract: MultiplierQuoted | CallPutQuoted
    stake: str
    # La comisión de un multiplicador o el pago de un sube/baja, en USD.
    amount: str
    kind: Literal["quote"] = "quote"


@dataclass(frozen=True, slots=True)
class RejectionInput:
    symbol: str
    received_at_ms: int
    contract_type: Literal["MULTUP", "MULTDOWN"]
    multiplier: str
    kind: Literal["rejection"] = "rejection"


type HostInput = (
    ViewTickInput
    | HistoryTickInput
    | UnrecordedInput
    | HealthInput
    | DerivCandleInput
    | SessionInput
    | OfferInput
    | QuoteInput
    | RejectionInput
)


@dataclass(frozen=True, slots=True)
class HostItem:
    """Un registro con su instante en la serie, que nunca retrocede dentro de su fuente (§3)."""

    input: HostInput
    instant_ms: int


# El orden con el mismo instante (ADR-0024 §3): el cierre de la ventana, el cambio de día UTC, los
# horarios y los contratos, la apertura de la ventana, el principio de los indicadores, los datos y
# las cotizaciones. El cambio de día no es un evento: el evaluador cuenta el día por el instante.
_RANK_CLOSE: Final = 0
_RANK_RECORDS: Final = 1
_RANK_OPEN: Final = 2
_RANK_INDICATORS: Final = 3
_RANK_DATA: Final = 4
_RANK_QUOTES: Final = 5
# Después de cualquier lugar: lo que pasa sin registros hasta un instante, incluido.
_RANK_AFTER: Final = 6


def _check_time(value: object, name: str) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or not 0 <= value <= MAX_SAFE_INTEGER:
        raise ValueError(f"{name} es un entero de milisegundos no negativo.")
    return value


def _day_of(instant_ms: int) -> int:
    return instant_ms // _DAY_MS


def _date_of(day: int) -> str:
    return ev._date_of(day)


def day_of_date(text: str) -> int:
    """El día UTC de `AAAA-MM-DD` desde 1970 (`days_from_civil` de Howard Hinnant), como
    `Date.parse` de ECMAScript entre 86 400 000. Rechaza un día que no es del calendario."""
    # Un `str` exacto pasa por la caché, con el mismo resultado y el mismo error.
    if type(text) is str:
        return _day_of_text(text)
    return _day_of_date(text)


@functools.lru_cache(maxsize=ev.DATE_CACHE)
def _day_of_text(text: str) -> int:
    return _day_of_date(text)


def _day_of_date(text: str) -> int:
    match = _DATE.fullmatch(text) if isinstance(text, str) else None
    if match is None:
        raise ValueError("El día del horario es AAAA-MM-DD.")
    year, month, day = (int(part) for part in match.groups())
    if 1 <= month <= 12 and 1 <= day <= 31:
        shifted_year = year - 1 if month <= 2 else year
        era = shifted_year // 400
        year_of_era = shifted_year - era * 400
        day_of_year = (153 * ((month + 9) % 12) + 2) // 5 + day - 1
        day_of_era = year_of_era * 365 + year_of_era // 4 - year_of_era // 100 + day_of_year
        days = era * 146_097 + day_of_era - 719_468
        if _date_of(days) == text:
            return days
    raise ValueError("El día del horario no es del calendario.")


def host_input_instant(input_: HostInput) -> int:
    """El instante de un registro, antes de que su fuente lo deje sin retroceder (§3 y §4)."""
    match input_:
        case ViewTickInput() | HealthInput():
            return input_.instant_ms
        case HistoryTickInput():
            return input_.source_time_ms
        case UnrecordedInput():
            return input_.to_ms
        case DerivCandleInput():
            return input_.start_ms + _MINUTE_MS
        case SessionInput() | OfferInput() | QuoteInput() | RejectionInput():
            return input_.received_at_ms


def _rank_of(input_: HostInput) -> int:
    match input_:
        case SessionInput() | OfferInput():
            return _RANK_RECORDS
        case QuoteInput() | RejectionInput():
            return _RANK_QUOTES
        case _:
            return _RANK_DATA


def merge_host_inputs(sources: Sequence[Iterable[HostInput]]) -> Iterator[HostItem]:
    """Une las fuentes por su instante (§3), con un registro adelantado de cada una como mucho.

    Dentro de cada una se conserva su orden y su reloj nunca retrocede: un registro con un instante
    anterior al del previo de su fuente lleva el del previo. Con el mismo instante, van por su lugar
    en el orden de §3 y, después, por su fuente.
    """
    iterators = [iter(source) for source in sources]
    last: list[int | None] = [None] * len(iterators)

    def advance(index: int) -> tuple[int, int, HostInput] | None:
        value = next(iterators[index], None)
        if value is None:
            return None
        raw = _check_time(host_input_instant(value), "El instante")
        previous = last[index]
        instant = previous if previous is not None and raw < previous else raw
        last[index] = instant
        return instant, _rank_of(value), value

    heads = [advance(index) for index in range(len(iterators))]
    while True:
        # El primero por su instante y su lugar; con los dos iguales, el de la primera fuente.
        best = -1
        chosen: tuple[int, int, HostInput] | None = None
        for index, head in enumerate(heads):
            if head is not None and (
                chosen is None
                or head[0] < chosen[0]
                or (head[0] == chosen[0] and head[1] < chosen[1])
            ):
                best = index
                chosen = head
        if chosen is None:
            return
        yield HostItem(input=chosen[2], instant_ms=chosen[0])
        heads[best] = advance(best)


# ---------------------------------------------------------------------------------------------
# Lo que el anfitrión sabe antes de empezar (ADR-0024 §4)


@dataclass(frozen=True, slots=True)
class DaySession:
    date: str
    intervals: tuple[tuple[int, int], ...]


@dataclass(frozen=True, slots=True)
class HostPrelude:
    """Lo que se aplica hacia atrás o desde las 00:00, antes del paso de los lotes (ADR-0024 §4):
    sale de un recorrido previo de los registros de los lotes, que son pocos, con `prepare_host`."""

    # El primer día cuyo horario vale desde su recepción: el siguiente al primero en que el paso de
    # los lotes guardó un horario del mercado (uno recibido el día que describe o antes). `None` si
    # no guardó ninguno.
    receipt_from_day: int | None
    # El último horario recibido de cada día anterior a `receipt_from_day`, en orden.
    sessions: tuple[DaySession, ...]
    # La primera cotización del contrato, que vale hacia atrás (ADR-0024 §6).
    first_quote: ev.EvaluatorQuote | None
    # Si el primer `ContractOffer` del mercado ofrece el tipo y la duración de la estrategia.
    first_offer: bool | None
    # Con un multiplicador, si la primera respuesta a su `proposal` fue una cotización o un rechazo.
    first_multiplier_quoted: bool | None


def _is_multiplier(definition: Mapping[str, Any]) -> bool:
    return "multiplier" in definition["contract"]


def _duration_scale(unit: str) -> tuple[bool, int]:
    """Si la unidad es de ticks, y cuántos segundos vale una."""
    match unit:
        case "t":
            return True, 1
        case "s":
            return False, 1
        case "m":
            return False, 60
        case "h":
            return False, 3600
        case _:
            return False, 86_400


def _offer_allows(definition: Mapping[str, Any], offers: Sequence[Mapping[str, Any]]) -> bool:
    """Si un `ContractOffer` ofrece el tipo de contrato de la estrategia y, en un sube/baja, su
    duración."""
    contract = definition["contract"]
    if "multiplier" in contract:
        return any(
            offer["contract_category"] == "multiplier"
            and offer["contract_type"] == contract["contract_type"]
            for offer in offers
        )
    ticks, factor = _duration_scale(contract["duration"]["duration_unit"])
    magnitude = contract["duration"]["duration"] * factor
    for offer in offers:
        if (
            offer["contract_category"] != "callput"
            or offer["contract_type"] != contract["contract_type"]
        ):
            continue
        low, high = offer["min_contract_duration"], offer["max_contract_duration"]
        min_ticks, min_factor = _duration_scale(low["duration_unit"])
        max_ticks, max_factor = _duration_scale(high["duration_unit"])
        if (
            min_ticks == ticks
            and max_ticks == ticks
            and low["duration"] * min_factor <= magnitude <= high["duration"] * max_factor
        ):
            return True
    return False


def _quote_matches(definition: Mapping[str, Any], input_: QuoteInput) -> bool:
    """Si una cotización es la del contrato de la estrategia, con su apuesta (ADR-0024 §4)."""
    if input_.symbol != definition["market"]["symbol"] or parse_fixed(input_.stake) != parse_fixed(
        definition["position"]["stake"]
    ):
        return False
    contract = definition["contract"]
    quoted = input_.contract
    if "multiplier" in contract:
        return (
            isinstance(quoted, MultiplierQuoted)
            and quoted.contract_type == contract["contract_type"]
            and parse_fixed(quoted.multiplier) == parse_fixed(str(contract["multiplier"]))
        )
    return (
        isinstance(quoted, CallPutQuoted)
        and quoted.contract_type == contract["contract_type"]
        and quoted.duration == contract["duration"]["duration"]
        and quoted.duration_unit == contract["duration"]["duration_unit"]
    )


def _rejection_matches(definition: Mapping[str, Any], input_: RejectionInput) -> bool:
    contract = definition["contract"]
    return (
        "multiplier" in contract
        and input_.symbol == definition["market"]["symbol"]
        and input_.contract_type == contract["contract_type"]
        and parse_fixed(input_.multiplier) == parse_fixed(str(contract["multiplier"]))
    )


def _quote_of(
    input_: QuoteInput, basis: Literal["quote", "first_quote_backwards"]
) -> ev.EvaluatorQuote:
    return ev.EvaluatorQuote(
        amount=input_.amount,
        basis=basis,
        ref=ev.QuoteRef(
            sequence=input_.place.sequence,
            log_number=input_.place.log_number,
            observation_id=input_.place.observation_id,
            received_at_ms=input_.received_at_ms,
        ),
    )


def _session_of(input_: SessionInput) -> DaySession:
    day_of_date(input_.date)
    return DaySession(date=input_.date, intervals=tuple(input_.intervals))


class HostPreludeBuilder:
    """`prepare_host` de registro en registro, para quien los lee por partes: `add` recibe cada
    uno en su orden, `quote_known` dice si ya llegó la primera cotización del contrato, después de
    la cual las cotizaciones y los rechazos ya no cambian nada, y `finish` da lo mismo que
    `prepare_host` con esos registros."""

    def __init__(self, definition: Mapping[str, Any]) -> None:
        self._definition = definition
        self._symbol: str = definition["market"]["symbol"]
        self._sessions: dict[str, DaySession] = {}
        self._first_receipt_day: int | None = None
        self._first_quote: ev.EvaluatorQuote | None = None
        self._first_offer: bool | None = None
        self._first_multiplier_quoted: bool | None = None

    def add(self, input_: HostInput) -> None:
        definition = self._definition
        match input_:
            case SessionInput():
                if input_.symbol != self._symbol:
                    return
                session = _session_of(input_)
                self._sessions[session.date] = session
                received_day = _day_of(input_.received_at_ms)
                if self._first_receipt_day is None and day_of_date(session.date) >= received_day:
                    self._first_receipt_day = received_day
            case OfferInput():
                if input_.symbol == self._symbol and self._first_offer is None:
                    self._first_offer = _offer_allows(definition, input_.offers)
            case QuoteInput():
                if _quote_matches(definition, input_):
                    if self._first_quote is None:
                        self._first_quote = _quote_of(input_, "first_quote_backwards")
                    if self._first_multiplier_quoted is None and _is_multiplier(definition):
                        self._first_multiplier_quoted = True
            case RejectionInput():
                if _rejection_matches(definition, input_) and self._first_multiplier_quoted is None:
                    self._first_multiplier_quoted = False
            case _:
                pass

    def quote_known(self) -> bool:
        return self._first_quote is not None

    def finish(self) -> HostPrelude:
        receipt_from = None if self._first_receipt_day is None else self._first_receipt_day + 1
        before = sorted(
            (
                item
                for item in self._sessions.values()
                if receipt_from is None or day_of_date(item.date) < receipt_from
            ),
            key=lambda item: item.date,
        )
        return HostPrelude(
            receipt_from_day=receipt_from,
            sessions=tuple(before),
            first_quote=self._first_quote,
            first_offer=self._first_offer,
            first_multiplier_quoted=self._first_multiplier_quoted,
        )


def prepare_host(definition: Mapping[str, Any], records: Iterable[HostInput]) -> HostPrelude:
    """Recorre los registros de los lotes (`session`, `offer`, `quote` y `rejection`, en su orden;
    los demás no cuentan) y da lo que el anfitrión aplica hacia atrás o desde las 00:00 (§4)."""
    builder = HostPreludeBuilder(definition)
    for input_ in records:
        builder.add(input_)
    return builder.finish()


def missing_schedule_days(prelude: HostPrelude, from_ms: int, to_ms: int) -> tuple[str, ...]:
    """Los días de `[desde, hasta)` anteriores al paso de los lotes que no tienen horario: con
    alguno, el backtest se rechaza con `schedule_missing` (ADR-0024 §4)."""
    _check_time(from_ms, "El inicio")
    _check_time(to_ms, "El fin")
    if not to_ms > from_ms:
        return ()
    known = {item.date for item in prelude.sessions}
    last = _day_of(to_ms - 1) if prelude.receipt_from_day is None else prelude.receipt_from_day - 1
    return tuple(
        _date_of(day)
        for day in range(_day_of(from_ms), min(last, _day_of(to_ms - 1)) + 1)
        if _date_of(day) not in known
    )


# ---------------------------------------------------------------------------------------------
# El anfitrión


#: Los perfiles de publicación equivalentes entre sí (ADR-0031 §6): el v1 y el v2 de cada símbolo,
#: con la misma fuente, el mismo esquema y los mismos umbrales; el v2 solo recupera además las
#: paradas previstas (reglas 5.0.0). Por su id y el SHA-256 de su JCS. Es la tabla de
#: `EQUIVALENT_PUBLICATION_PROFILES` de `packages/strategy-sdk`, y las dos las fija
#: `test-vectors/strategy-host/v1/profiles.json`.
EQUIVALENT_PUBLICATION_PROFILES: Final = (
    (
        ev.EvaluatorProfile(
            id="deriv_options-publication-v1-R_100",
            sha256="1c81b3aba106d53bae9acfd7c666bad14c16830025aa4e095c55307960aea775",
        ),
        ev.EvaluatorProfile(
            id="deriv_options-publication-v2-R_100",
            sha256="f017bd4d9949d9f05495b2d592da55b3ec97c16ea017218200e8cdff0da6a13f",
        ),
    ),
    (
        ev.EvaluatorProfile(
            id="deriv_options-publication-v1-frxXAUUSD",
            sha256="d55f170d962775132e3f4f66ec242fc4767f4c5ea1f450cde96ec9916f5e9a9d",
        ),
        ev.EvaluatorProfile(
            id="deriv_options-publication-v2-frxXAUUSD",
            sha256="753c2e71c5b9c05ad5d76ede17514875504b1b82e0e894fee95596cf5526ebae",
        ),
    ),
)


def _same_profile(left: ev.EvaluatorProfile | ev.DataProfile, right: ev.EvaluatorProfile) -> bool:
    return left.id == right.id and left.sha256 == right.sha256


def equivalent_publication_profile(
    profile: ev.EvaluatorProfile | ev.DataProfile, declared: ev.EvaluatorProfile
) -> bool:
    """Si el perfil de un dato es uno de publicación equivalente al declarado, y no el mismo
    (ADR-0031 §6): los dos en el mismo grupo de `EQUIVALENT_PUBLICATION_PROFILES`."""
    return not _same_profile(profile, declared) and any(
        any(_same_profile(profile, item) for item in group)
        and any(_same_profile(declared, item) for item in group)
        for group in EQUIVALENT_PUBLICATION_PROFILES
    )


@dataclass(frozen=True, slots=True)
class HostConfig:
    """Lo que fija el `BacktestSpec` (ADR-0024 §1), o el motor `shadow`, que no cierra la ventana.

    Sin los supuestos de ejecución, que no cambian los eventos: los recibe el evaluador.
    """

    indicators_from_ms: int
    window_from_ms: int
    # `None` en `shadow`.
    window_to_ms: int | None
    # El perfil de la historia descargada del mercado, equivalente al declarado (§4). Los de
    # publicación equivalentes son los de `EQUIVALENT_PUBLICATION_PROFILES` (ADR-0031 §6).
    history_profile: ev.EvaluatorProfile | None


type _Synthetic = tuple[int, int, Literal["close", "sessions", "open", "indicators", "aggregate"]]


class StrategyHost:
    """El estado del anfitrión de una estrategia, de registro en registro.

    `step` aplica un registro, en el orden de `merge_host_inputs` en un backtest; `advance` pasa lo
    que ocurre sin registros hasta un instante. Los dos dan los eventos que pasa al evaluador, en
    orden. Como en TypeScript, un registro con un instante anterior al último lleva el del último
    (ADR-0024 §3), y el estado se puede copiar (`copy.deepcopy`) para seguir después.
    """

    def __init__(
        self, definition: Mapping[str, Any], config: HostConfig, prelude: HostPrelude
    ) -> None:
        ev._check_definition(definition)
        _check_time(config.indicators_from_ms, "indicators_from_utc")
        _check_time(config.window_from_ms, "window_from_utc")
        if config.indicators_from_ms > config.window_from_ms:
            raise ValueError("indicators_from_utc no puede ser posterior a window_from_utc.")
        if config.window_to_ms is not None:
            _check_time(config.window_to_ms, "window_to_utc")
            if not config.window_to_ms > config.window_from_ms:
                raise ValueError("La ventana no puede estar vacía.")
        market = definition["market"]
        if market["data"] == "deriv_candles" and config.window_to_ms is None:
            raise ValueError("Con velas de Deriv, la ventana se cierra: no van a shadow.")
        self.definition = definition
        self.config = config
        self.prelude = prelude
        self._symbol: str = market["symbol"]
        self._declared = ev.EvaluatorProfile(
            id=market["quality_profile_id"], sha256=market["quality_profile_sha256"]
        )
        self._interval = _TIMEFRAME_MS[market["timeframe"]]
        self._max_age = ev.data_age_limit(definition)
        # El instante del último registro aplicado, o hasta el que se pasó el tiempo.
        self.last_instant_ms: int | None = None
        self.started = False
        self.window_opened = False
        self.window_closed = False
        self.indicators_started = False
        # El último día cuyo horario se pasó desde las 00:00, antes del paso de los lotes.
        self.sessions_through_day: int | None = None
        # Los horarios pasados al evaluador desde el día que todavía pueden servir.
        self.schedules: list[DaySession] = []
        # Del último `ContractOffer` recibido, o `None` si todavía ninguno.
        self.offer_allows: bool | None = None
        # De la última cotización o el último rechazo del multiplicador, o `None` si ninguno.
        self.multiplier_quoted: bool | None = None
        self.last_offer: tuple[bool, str] | None = None
        # La última cotización recibida del contrato.
        self.quote: ev.EvaluatorQuote | None = None
        # La hora de la fuente del último tick de la serie, se haya usado o no.
        self.last_tick_ms: int | None = None
        self.last_tick_history: bool | None = None
        # Un tramo sin ticks de la historia que marca el tick siguiente.
        self.pending_unrecorded = False
        self.candle: ev.EvaluatorCandle | None = None
        # El fin de la última vela de Deriv de la serie, se haya usado o no.
        self.last_deriv_end_ms: int | None = None
        self.last_deriv_profile: ev.DataProfile | None = None
        self.aggregate: ev.EvaluatorCandle | None = None
        # Lo que el evaluador sabe para su próximo plazo: el instante del último evento, la hora
        # del último dato usado, si la ventana se cerró y sus horarios, que poda con el instante
        # de cada evento, a diferencia de `schedules`, que se poda con el del registro que llega.
        self._event_ms: int | None = None
        self._evaluator_schedules: list[DaySession] = []
        # El plan del próximo plazo y la lista de horarios de la que sale (`_deadline`).
        self._plan_schedules: list[DaySession] | None = None
        self._plan: ev.DeadlinePlan | None = None
        self._last_data_ms: int | None = None
        self._evaluator_closed = False
        self._out: list[ev.EvaluatorEvent] = []

    # -- Lo que pasa al evaluador

    def _deadline(self) -> int | None:
        if self._event_ms is None or self._evaluator_closed:
            return None
        # `evaluator.policy_deadline`, con un plan por lista de horarios: `_with_schedule` da otra
        # lista solo cuando cambian, y ninguna se cambia en su sitio.
        schedules = self._evaluator_schedules
        if self._plan_schedules is not schedules:
            # El plan antes que su lista: si el plan falla, el siguiente plazo lo vuelve a intentar.
            self._plan = ev.DeadlinePlan(schedules)
            self._plan_schedules = schedules
        assert self._plan is not None
        return self._plan.deadline(self._event_ms, self._last_data_ms, self._max_age)

    def _pass(self, event: ev.EvaluatorEvent) -> None:
        """Pasa un evento, después del paso del tiempo de cada plazo anterior a su instante (§3):
        un evento con el mismo instante que un plazo llega dentro de él."""
        self._start(event.instant_ms)
        while True:
            deadline = self._deadline()
            if deadline is None or deadline >= event.instant_ms:
                break
            self._apply(ev.TimeEvent(instant_ms=deadline))
        self._apply(event)

    def _apply(self, event: ev.EvaluatorEvent) -> None:
        self._out.append(event)
        self._event_ms = event.instant_ms
        if not self._evaluator_closed:
            match event:
                case ev.TickEvent():
                    self._last_data_ms = event.tick.source_time_ms
                case ev.DerivCandleEvent() if event.candle is not None:
                    self._last_data_ms = event.candle.end_ms
                case ev.WindowCloseEvent():
                    self._evaluator_closed = True
                case _:
                    pass
            # El evaluador guarda cada horario y poda desde el día anterior al del evento; con una
            # posición abierta guarda también los días desde su entrada, que son anteriores y no
            # cambian el plazo, porque cada intervalo va dentro de su día (`TradingSession`).
            self._evaluator_schedules = _with_schedule(
                self._evaluator_schedules, event, _date_of(_day_of(event.instant_ms) - 1)
            )
        self.schedules = _with_schedule(self.schedules, event, None)

    def _start(self, instant_ms: int) -> None:
        """Antes del primer evento: el contrato que se ofrece y el horario de hoy y de mañana."""
        if self.started:
            return
        self.started = True
        self._emit_offer(instant_ms)
        self._emit_sessions_through(instant_ms, _day_of(instant_ms) + 1)

    def _emit_sessions_through(self, instant_ms: int, through_day: int) -> None:
        """Antes del paso de los lotes, el horario de cada día vale desde las 00:00, y el del
        siguiente también. `prelude.sessions` solo tiene los días anteriores a ese paso."""
        previous = self.sessions_through_day
        first = (previous if previous is not None else _day_of(instant_ms) - 1) + 1
        for session in self.prelude.sessions:
            if first <= day_of_date(session.date) <= through_day:
                self._pass(
                    ev.ScheduleEvent(
                        instant_ms=instant_ms, date=session.date, intervals=session.intervals
                    )
                )
        self.sessions_through_day = max(through_day, first - 1)

    def _offer_now(self) -> tuple[bool, Literal["offer", "first_offer_backwards"]]:
        prelude = self.prelude
        backwards = False
        allows = self.offer_allows
        if allows is None:
            allows = prelude.first_offer
            backwards = allows is not None
        basis: Literal["offer", "first_offer_backwards"]
        if allows is None or prelude.first_quote is None:
            # Sin ningún `ContractOffer`, o sin ninguna cotización del contrato, no se ofrece.
            basis = "first_offer_backwards" if backwards else "offer"
            return False, basis
        if _is_multiplier(self.definition):
            quoted = self.multiplier_quoted
            if quoted is None:
                quoted = prelude.first_multiplier_quoted
                backwards = backwards or quoted is not None
            allows = allows and quoted is True
        basis = "first_offer_backwards" if backwards else "offer"
        return allows, basis

    def _emit_offer(self, instant_ms: int) -> None:
        # Con el primer evento, el contrato va antes que el horario, también si lo cambia un
        # registro.
        self._start(instant_ms)
        offer = self._offer_now()
        if self.last_offer == offer:
            return
        self.last_offer = offer
        self._pass(ev.OfferEvent(instant_ms=instant_ms, offered=offer[0], basis=offer[1]))

    # -- El horario que ve el anfitrión, para las velas incompletas

    def _overlaps_hours(self, from_ms: int, to_ms: int) -> bool:
        """Si un intervalo sin datos `(desde, hasta)` se solapa con el horario; sin horario, sí."""
        if not to_ms - from_ms > 1:
            return False
        for day in range(_day_of(from_ms + 1), _day_of(to_ms - 1) + 1):
            date = _date_of(day)
            schedule = next((item for item in self.schedules if item.date == date), None)
            if schedule is None:
                return True
            if any(start < to_ms and end > from_ms + 1 for start, end in schedule.intervals):
                return True
        return False

    def _gap_touches(self, from_ms: int, to_ms: int, start_ms: int, end_ms: int) -> bool:
        """Si el intervalo sin datos `(desde, hasta)` toca la vela `[inicio, fin)` en el horario."""
        return self._overlaps_hours(max(from_ms, start_ms - 1), min(to_ms, end_ms))

    def _prune_schedules(self, instant_ms: int) -> None:
        """Los horarios que pueden servir: desde el día del último dato o desde ayer."""
        keep_from = _day_of(instant_ms) - 1
        for value in (self.last_tick_ms, self.last_deriv_end_ms):
            if value is not None:
                keep_from = min(keep_from, _day_of(value))
        first = _date_of(keep_from)
        self.schedules = [item for item in self.schedules if item.date >= first]

    # -- Lo que pasa sin que llegue un registro (ADR-0024 §3)

    def _next_synthetic(self) -> _Synthetic | None:
        config, prelude = self.config, self.prelude
        candidates: list[_Synthetic] = []
        if config.window_to_ms is not None and not self.window_closed:
            candidates.append((config.window_to_ms, _RANK_CLOSE, "close"))
        through = self.sessions_through_day
        if (
            self.started
            and through is not None
            and prelude.sessions
            and day_of_date(prelude.sessions[-1].date) > through
            and (prelude.receipt_from_day is None or through + 1 < prelude.receipt_from_day)
        ):
            candidates.append((through * _DAY_MS, _RANK_RECORDS, "sessions"))
        if not self.window_opened:
            candidates.append((config.window_from_ms, _RANK_OPEN, "open"))
        if not self.indicators_started:
            candidates.append((config.indicators_from_ms, _RANK_INDICATORS, "indicators"))
        if self.aggregate is not None:
            candidates.append((self.aggregate.end_ms, _RANK_DATA, "aggregate"))
        best: _Synthetic | None = None
        for item in candidates:
            if best is None or item[:2] < best[:2]:
                best = item
        return best

    def _run_synthetic(self, item: _Synthetic) -> None:
        instant_ms, _, kind = item
        match kind:
            case "close":
                self.window_closed = True
                self._pass(ev.WindowCloseEvent(instant_ms=instant_ms))
            case "sessions":
                self._emit_sessions_through(instant_ms, _day_of(instant_ms) + 1)
            case "open":
                self.window_opened = True
                self._pass(
                    ev.WindowOpenEvent(instant_ms=instant_ms, window_to_ms=self.config.window_to_ms)
                )
            case "indicators":
                self.indicators_started = True
                quote = self.quote if self.quote is not None else self.prelude.first_quote
                if quote is not None:
                    self._pass(ev.QuoteEvent(instant_ms=instant_ms, quote=quote))
            case "aggregate":
                aggregate, profile = self.aggregate, self.last_deriv_profile
                if aggregate is None or profile is None:
                    raise TypeError("Falta el agregado.")
                # Le faltan sus últimos minutos: el intervalo sin datos va del fin de la última
                # vela al suyo.
                last = (
                    self.last_deriv_end_ms
                    if self.last_deriv_end_ms is not None
                    else aggregate.start_ms
                )
                incomplete = aggregate.incomplete or self._overlaps_hours(
                    last - 1, aggregate.end_ms
                )
                self.aggregate = None
                self._pass(
                    ev.DerivCandleEvent(
                        instant_ms=instant_ms,
                        candle=None,
                        profile=profile,
                        closed_candle=dataclasses.replace(aggregate, incomplete=incomplete),
                    )
                )

    def _run_synthetic_before(self, instant_ms: int, rank: int, input_: HostInput | None) -> None:
        """Pasa lo que llega antes de la clave `(instante, lugar)`, o con ella si no es el
        agregado."""
        while not self.window_closed:
            item = self._next_synthetic()
            if item is None:
                return
            before = item[:2] < (instant_ms, rank)
            same = item[:2] == (instant_ms, rank)
            # La vela del último minuto de un agregado llega con él (precisión del PR 3c2 de
            # ADR-0022 §13).
            joins = (
                same
                and item[2] == "aggregate"
                and isinstance(input_, DerivCandleInput)
                and input_.start_ms + _MINUTE_MS == instant_ms
            )
            if not before and not (same and not joins):
                return
            self._run_synthetic(item)

    # -- Cada registro

    def _on_tick(self, input_: ViewTickInput | HistoryTickInput, instant_ms: int) -> None:
        if input_.symbol != self._symbol:
            return
        _check_time(input_.source_time_ms, "La hora de la fuente")
        history = isinstance(input_, HistoryTickInput)
        previous = self.last_tick_ms
        # En la historia, un tick repetido no se usa (§4).
        if history and previous is not None and input_.source_time_ms <= previous:
            return
        # La historia llega hasta el primer tick en vivo: ese no lleva `after_unrecorded` por ser
        # el primero de su log, sino solo si la historia termina con un tramo sin datos (§12, PR
        # 4a).
        origin: Literal["stream", "history_recovery", "history_download"]
        if isinstance(input_, HistoryTickInput):
            origin = "history_download"
            after_unrecorded = self.pending_unrecorded
        else:
            origin = input_.origin
            after_unrecorded = (
                self.pending_unrecorded
                if self.last_tick_history is True
                else input_.after_unrecorded or self.pending_unrecorded
            )
        self.last_tick_history = history
        self.last_tick_ms = input_.source_time_ms
        self.pending_unrecorded = False
        if not self.indicators_started:
            return
        interval = self._interval
        closed_candle: ev.EvaluatorCandle | None = None
        if interval > 0:
            current = self.candle
            gap = after_unrecorded and previous is not None
            if (
                current is not None
                and gap
                and previous is not None
                and self._gap_touches(
                    previous, input_.source_time_ms, current.start_ms, current.end_ms
                )
            ):
                current = dataclasses.replace(current, incomplete=True)
            bucket = input_.source_time_ms // interval * interval
            if current is not None and bucket > current.start_ms:
                closed_candle = current
                current = None
            if current is None:
                # La primera vela es la del primer intervalo que empieza en `indicators_from_utc`
                # o después.
                if bucket >= self.config.indicators_from_ms:
                    current = ev.EvaluatorCandle(
                        start_ms=bucket,
                        end_ms=bucket + interval,
                        open=input_.price,
                        high=input_.price,
                        low=input_.price,
                        close=input_.price,
                        incomplete=gap
                        and previous is not None
                        and self._gap_touches(
                            previous, input_.source_time_ms, bucket, bucket + interval
                        ),
                    )
            else:
                current = _extend(current, input_.price, input_.price, input_.price)
            self.candle = current
        history_profile = self.config.history_profile
        profile = input_.profile
        equivalent = (
            history
            and history_profile is not None
            and profile.id == history_profile.id
            and profile.sha256 == history_profile.sha256
        ) or equivalent_publication_profile(profile, self._declared)
        self._pass(
            ev.TickEvent(
                instant_ms=instant_ms,
                tick=ev.EvaluatorTick(
                    price=input_.price,
                    source_time_ms=input_.source_time_ms,
                    origin=origin,
                    place=input_.place,
                    after_unrecorded=after_unrecorded,
                ),
                profile=ev.DataProfile(id=profile.id, sha256=profile.sha256, equivalent=equivalent),
                closed_candle=closed_candle,
            )
        )

    def _on_deriv_candle(self, input_: DerivCandleInput, instant_ms: int) -> None:
        if input_.symbol != self._symbol:
            return
        _check_time(input_.start_ms, "La apertura de la vela")
        previous = self.last_deriv_end_ms
        # Una vela repetida, como las de la historia y las de los lotes que se solapan, no se usa.
        if previous is not None and input_.start_ms < previous:
            return
        end_ms = input_.start_ms + _MINUTE_MS
        # Una vela que no sigue a la anterior deja un intervalo sin datos (ADR-0024 §5).
        after_unrecorded = previous is not None and input_.start_ms > previous
        history_profile = self.config.history_profile
        profile = ev.DataProfile(
            id=input_.profile.id,
            sha256=input_.profile.sha256,
            equivalent=(
                input_.history
                and history_profile is not None
                and input_.profile.id == history_profile.id
                and input_.profile.sha256 == history_profile.sha256
            )
            or equivalent_publication_profile(input_.profile, self._declared),
        )
        self.last_deriv_end_ms = end_ms
        self.last_deriv_profile = profile
        if not self.indicators_started:
            return
        interval = self._interval
        closed_candle: ev.EvaluatorCandle | None = None
        if interval > _MINUTE_MS:
            current = self.aggregate
            if (
                current is not None
                and after_unrecorded
                and previous is not None
                and self._gap_touches(
                    previous - 1, input_.start_ms, current.start_ms, current.end_ms
                )
            ):
                current = dataclasses.replace(current, incomplete=True)
            if current is None:
                bucket = input_.start_ms // interval * interval
                if bucket >= self.config.indicators_from_ms:
                    current = ev.EvaluatorCandle(
                        start_ms=bucket,
                        end_ms=bucket + interval,
                        open=input_.open,
                        high=input_.high,
                        low=input_.low,
                        close=input_.close,
                        incomplete=after_unrecorded
                        and previous is not None
                        and self._gap_touches(
                            previous - 1, input_.start_ms, bucket, bucket + interval
                        ),
                    )
            else:
                current = _extend(current, input_.high, input_.low, input_.close)
            if current is not None and current.end_ms == end_ms:
                closed_candle = current
                current = None
            self.aggregate = current
        self._pass(
            ev.DerivCandleEvent(
                instant_ms=instant_ms,
                candle=ev.EvaluatorDerivCandle(
                    start_ms=input_.start_ms,
                    end_ms=end_ms,
                    open=input_.open,
                    high=input_.high,
                    low=input_.low,
                    close=input_.close,
                    place=input_.place,
                    after_unrecorded=after_unrecorded,
                ),
                profile=profile,
                closed_candle=closed_candle,
            )
        )

    def _on_record(self, input_: HostInput, instant_ms: int) -> None:
        definition = self.definition
        match input_:
            case ViewTickInput() | HistoryTickInput():
                self._on_tick(input_, instant_ms)
            case DerivCandleInput():
                self._on_deriv_candle(input_, instant_ms)
            case UnrecordedInput():
                if input_.symbol == self._symbol:
                    self.pending_unrecorded = True
            case HealthInput():
                self._pass(ev.HealthEvent(instant_ms=instant_ms, health=input_.health))
            case SessionInput():
                receipt_from = self.prelude.receipt_from_day
                # Antes del paso de los lotes, el horario vale desde las 00:00; después, desde su
                # recepción.
                if (
                    input_.symbol == self._symbol
                    and receipt_from is not None
                    and day_of_date(input_.date) >= receipt_from
                ):
                    session = _session_of(input_)
                    self._pass(
                        ev.ScheduleEvent(
                            instant_ms=instant_ms, date=session.date, intervals=session.intervals
                        )
                    )
            case OfferInput():
                if input_.symbol == self._symbol:
                    self.offer_allows = _offer_allows(definition, input_.offers)
                    self._emit_offer(instant_ms)
            case QuoteInput():
                if _quote_matches(definition, input_):
                    quote = _quote_of(input_, "quote")
                    self.multiplier_quoted = True if _is_multiplier(definition) else None
                    self.quote = quote
                    self._emit_offer(instant_ms)
                    if self.indicators_started:
                        self._pass(ev.QuoteEvent(instant_ms=instant_ms, quote=quote))
            case RejectionInput():
                if _rejection_matches(definition, input_):
                    self.multiplier_quoted = False
                    self._emit_offer(instant_ms)

    def _take(self) -> tuple[ev.EvaluatorEvent, ...]:
        events = tuple(self._out)
        self._out = []
        return events

    def step(self, item: HostItem) -> tuple[ev.EvaluatorEvent, ...]:
        """Aplica un registro, en el orden de `merge_host_inputs`, y da los eventos que pasa.

        Pasa antes lo que ocurre sin registros hasta su instante (la ventana, los horarios desde
        las 00:00, el principio de los indicadores, un agregado sin su último minuto y el paso del
        tiempo en cada plazo) y después lo que el registro da al evaluador.
        """
        _check_time(item.instant_ms, "El instante")
        # El reloj de la serie nunca retrocede (ADR-0024 §3).
        last = self.last_instant_ms
        instant_ms = item.instant_ms if last is None else max(item.instant_ms, last)
        self.last_instant_ms = instant_ms
        if self.window_closed:
            return ()
        self._run_synthetic_before(instant_ms, _rank_of(item.input), item.input)
        if not self.window_closed:
            self._prune_schedules(instant_ms)
            self._on_record(item.input, instant_ms)
        return self._take()

    def advance(self, until_ms: int) -> tuple[ev.EvaluatorEvent, ...]:
        """Pasa lo que ocurre sin registros hasta `until_ms`, incluido: al terminar la serie de un
        backtest, hasta `window_to_utc`, que cierra la ventana; en `shadow`, hasta el plazo que el
        reloj del motor da por cumplido (ADR-0026 §2). Después admite registros con ese instante
        o uno posterior."""
        _check_time(until_ms, "El instante")
        if self.window_closed:
            return ()
        if self.last_instant_ms is not None and until_ms < self.last_instant_ms:
            raise ValueError("El tiempo no retrocede.")
        self._run_synthetic_before(until_ms, _RANK_AFTER, None)
        if not self.window_closed and self.started:
            while True:
                deadline = self._deadline()
                if deadline is None or deadline > until_ms:
                    break
                self._apply(ev.TimeEvent(instant_ms=deadline))
        self.last_instant_ms = until_ms
        return self._take()


def _with_schedule(
    schedules: list[DaySession], event: ev.EvaluatorEvent, keep_from: str | None
) -> list[DaySession]:
    """Los horarios con el de un `ScheduleEvent`, que sustituye al de su día, desde `keep_from`."""
    if isinstance(event, ev.ScheduleEvent):
        schedules = [item for item in schedules if item.date != event.date]
        schedules.append(DaySession(date=event.date, intervals=tuple(event.intervals)))
        schedules.sort(key=lambda item: item.date)
    # La misma lista si no cambia, para que el plan del próximo plazo siga sirviendo.
    if keep_from is not None and any(item.date < keep_from for item in schedules):
        schedules = [item for item in schedules if item.date >= keep_from]
    return schedules


def _higher(left: str, right: str) -> str:
    return right if decimal_to_binary64(right) > decimal_to_binary64(left) else left


def _lower(left: str, right: str) -> str:
    return right if decimal_to_binary64(right) < decimal_to_binary64(left) else left


def _extend(candle: ev.EvaluatorCandle, high: str, low: str, close: str) -> ev.EvaluatorCandle:
    # Como `dataclasses.replace`, sin su costo por campo: se llama con cada tick.
    return ev.EvaluatorCandle(
        start_ms=candle.start_ms,
        end_ms=candle.end_ms,
        open=candle.open,
        high=_higher(candle.high, high),
        low=_lower(candle.low, low),
        close=close,
        incomplete=candle.incomplete,
    )


def host_events(
    definition: Mapping[str, Any],
    config: HostConfig,
    prelude: HostPrelude,
    items: Iterable[HostItem],
    until_ms: int,
) -> Iterator[ev.EvaluatorEvent]:
    """Los eventos de una serie, de registro en registro y hasta `until_ms`, como `step` con cada
    registro y `advance` al final; quien los recibe puede ir pasándolos a sus arrays sin guardar la
    serie entera."""
    host = StrategyHost(definition, config, prelude)
    for item in items:
        yield from host.step(item)
    yield from host.advance(until_ms)
