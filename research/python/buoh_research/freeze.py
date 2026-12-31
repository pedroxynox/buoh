"""La familia, los controles y la congelación, del lado del motor (ADR-0025 §3 a §5; PR 6b de su
§15).

- **La espera a la familia** (`wait_family`). El motor pide los estadísticos de la familia de su
  búsqueda (`GET /api/v1/investigacion/familias/{busqueda}`) y espera mientras alguno está en la
  cola de la API (`pending`), cada 5 minutos y como mucho 26 horas: la cola puede esperar 24 horas
  después de tres cortes seguidos (ADR-0025 §7). Sin respuesta en ese tiempo, o con la ruta
  rechazada, no calcula los filtros que la necesitan.
- **La familia de un control** (`control_families`), antes del resumen: la de la API, con la
  búsqueda en curso, que todavía no tiene resumen, contada con sus propias mediciones, como la
  contará la API al recalcularlas (§3).
- **La congelación** (`freeze_bodies` y `Evaluation.freeze`), después de la repetición con los
  filtros. Solo de una búsqueda sobre ticks de R_100 o del oro (ADR-0023 §6), con todos sus
  controles calculados, sin la PBO por encima de 0,5, sin una diferencia de paridad en la versión
  del motor y con menos de 4 aprobados en los últimos 20 controles de esa versión, ni antes ni
  ahora: una versión cuyos controles fallaron no congela hasta una versión nueva (§4). Congela
  cada finalista que pasa todos los filtros de su repetición, con sus repeticiones registradas en
  `match` o, en sus variantes, `not_compared`, ninguna fallida, y todas sus vecinas con
  resultado. Si no pasa ninguna, tampoco entre las que no puede citar, y de cada una se sabe que
  no pasa, congela como candidata de demostración la de mayor Sharpe diario en validación, con un
  empate la de menor número, con lo mismo salvo los filtros (`F2-SEARCH-001`). Desde el PR de la
  repetición (precisión de ADR-0023 §14), solo tienen sus filtros las finalistas que pasan la
  muestra mínima con un resultado neto positivo en su validación repetida, y de las demás se sabe
  que no pasan; y la de demostración es la que repitió con sus variantes
  (`replay.demonstration_pick`), sin sus vecinas si no pasa la muestra. El mecanismo va siempre
  como `not_identified`: el motor no sabe por qué funciona una regla que encontró. La API
  comprueba todo otra vez y puede rechazarla; el motor sigue con la siguiente.
- **Lo que cuenta el informe semanal** (ADR-0023 §14, precisión del PR del informe semanal): de
  cada búsqueda repetida con sus filtros, en cualquier mercado, cuántas finalistas tienen sus
  filtros y cuántas pasan cada uno (`market_filters`), y, en una búsqueda que no puede congelar,
  las que habría congelado con lo mismo si fuera sobre ticks de R_100 o del oro (`findings`), que
  son sus hallazgos.
"""

import functools
import hashlib
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from fractions import Fraction
from typing import Any, Final, Protocol

from buoh_research import evidence as ef
from buoh_research import replay as rp
from buoh_research import search as se
from buoh_research import statistics as st
from buoh_research.api_client import ApiRejectedError
from buoh_research.contracts import canonical_json, load_validator
from buoh_research.retry import Retrying, retry

#: Cada cuánto vuelve a preguntar por una familia pendiente, y hasta cuándo.
FAMILY_POLL_MS: Final = 300_000
FAMILY_WAIT_MS: Final = 26 * 3_600_000
#: Los mercados que se capturan en vivo (`EVALUATION_LIVE_SYMBOLS`).
LIVE_SYMBOLS: Final = frozenset({"R_100", "frxXAUUSD"})
#: Un control falla con 4 aprobados de los últimos 20 (ADR-0025 §4).
FAILING_CONTROLS: Final = 4
#: Los campos de identidad, fuera de la huella de las reglas (ADR-0025 §5).
IDENTITY_FIELDS: Final = ("strategy_id", "semantic_version", "responsible", "origin", "description")
_PBO_MAX: Final = Fraction(1, 2)


class EvaluationApi(Protocol):
    def family(self, search_id: str) -> Mapping[str, Any]: ...

    def freeze(self, body: Mapping[str, Any]) -> tuple[Mapping[str, Any], bool]: ...


class Clock(Protocol):
    def now_ms(self) -> int: ...


def filters_apply(spec: Mapping[str, Any]) -> bool:
    """Si la búsqueda puede congelar: sobre ticks de un mercado que se captura en vivo. Los filtros
    de su serie del mercado se calculan en todos los mercados."""
    market = spec["market"]
    return market["data"] == "ticks" and market["symbol"] in LIVE_SYMBOLS


def rules_id(definition: Mapping[str, Any]) -> str:
    """La huella de las reglas: el SHA-256 del JCS de la definición sin sus campos de identidad
    (`deriveStrategyRulesId`)."""
    rules = {key: value for key, value in definition.items() if key not in IDENTITY_FIELDS}
    return "sha256:" + hashlib.sha256(canonical_json(rules)).hexdigest()


class _FamilyUnavailableError(Exception):
    pass


def wait_family(
    api: EvaluationApi,
    search_id: str,
    *,
    clock: Clock,
    retrying: Retrying,
    wait_ms: int = FAMILY_WAIT_MS,
) -> Mapping[str, Any] | None:
    """La familia de la búsqueda sin nada pendiente, o `None` si la API la rechaza o si sigue
    pendiente pasado `wait_ms`."""
    deadline = clock.now_ms() + wait_ms
    while True:
        try:
            family = retry(lambda: api.family(search_id), retrying)
        except ApiRejectedError:
            return None
        if not family["pending"]:
            return family
        if clock.now_ms() >= deadline:
            return None
        retrying.sleep(FAMILY_POLL_MS / 1000)


def _statistics(document: Mapping[str, Any]) -> st.Statistics:
    return st.Statistics(
        int(document["count"]), int(document["sum_micros"]), int(document["sum_squares_micros"])
    )


def control_families(
    family: Mapping[str, Any], spec: Mapping[str, Any], result: se.SearchResult
) -> dict[str, ef.Family]:
    """La familia de cada control con sus finalistas medidas, antes del resumen: la de la API, con
    esta búsqueda, todavía en curso, contada con lo que midió. `N_val` suma de ella el mayor de sus
    `validation_finalists` y de lo medido, y sus estadísticos, los suyos (ADR-0025 §3)."""
    out: dict[str, ef.Family] = {}
    by_role = {item["role"]: item for item in family["series"]}
    for index, item in enumerate(spec["series"]):
        role = item["role"]
        if role == "market" or index >= len(result.series):
            continue
        series = result.series[index]
        found = by_role.get(role)
        if found is None or not series.finalists:
            continue
        n = int(found["validation"]["n"])
        statistics = _statistics(found["validation"]["statistics"])
        own = next(
            (search for search in found["searches"] if search["search_id"] == result.search_id),
            None,
        )
        if own is not None and own["state"] == "running":
            measured = series.statistics("validation")
            registered = int(own["validation_finalists"])
            n += max(registered, measured.count) - registered
            statistics = st.Statistics(
                statistics.count + measured.count,
                statistics.sum_micros + measured.sum_micros,
                statistics.sum_squares_micros + measured.sum_squares_micros,
            )
        out[role] = ef.Family(n, statistics)
    return out


def market_family(family: Mapping[str, Any]) -> ef.Family | None:
    """La familia de la serie del mercado para el encargo con los filtros, o `None` si alguna
    búsqueda de la familia es inconsistente o falló (`family_blocked`)."""
    if family["blocked"] or family["pending"]:
        return None
    market = family["series"][0]
    return ef.Family(
        int(market["validation"]["n"]), _statistics(market["validation"]["statistics"])
    )


@dataclass(frozen=True, slots=True)
class Gate:
    """Lo que decide si una búsqueda congela algo, además de sus filtros: los últimos controles de
    la versión del motor (considerados y aprobados), si esa versión tiene una diferencia de
    paridad (ADR-0024 §9) y si sus controles fallaron alguna vez, que la detiene hasta una versión
    nueva (ADR-0025 §4)."""

    considered: int
    approved: int
    mismatch: bool
    failing: bool = False

    @property
    def closed(self) -> bool:
        """Si la versión no congela nada."""
        return self.mismatch or self.failing or self.approved >= FAILING_CONTROLS


def _backtests(
    plan: rp.ReplayPlan, backtests: Sequence[rp.Backtest], number: int
) -> dict[str, str] | None:
    """Las repeticiones de una finalista que cita la congelación, si están registradas como pide
    la API: el entrenamiento y la validación en `match`, las variantes `not_compared`, y la
    variante de la latencia de la búsqueda, la validación misma; ninguna fallida ni rechazada por
    la API (`ReplayPlan.unusable`)."""
    own = [item for item in backtests if item.candidate_number == number and not item.neighbor]
    cited: dict[str, str] = {}
    for item in own:
        expected = "match" if item.variant is None else "not_compared"
        if plan.done.get(item.backtest_id) != expected:
            return None
        cited[item.window if item.variant is None else item.variant] = item.backtest_id
        if item.backtest_id in plan.unusable:
            return None
    validation = cited.get("validation")
    if validation is None or "train" not in cited:
        return None
    for name in ("latency_0", "latency_2000"):
        cited.setdefault(name, validation)
    names = ("train", "validation", "cost_scale_1.5", "cost_scale_2", "latency_0", "latency_2000")
    if any(name not in cited for name in names):
        return None
    return {name: cited[name] for name in names}


def _validations(plan: rp.ReplayPlan, backtests: Sequence[rp.Backtest]) -> dict[int, str]:
    return {
        item.candidate_number: item.backtest_id
        for item in backtests
        if item.window == "validation" and item.variant is None and not item.neighbor
    }


def _filters_of(
    plan: rp.ReplayPlan, validations: Mapping[int, str]
) -> list[Mapping[str, Any] | None]:
    """Los filtros de cada finalista del plan, en su orden, o `None` si no los tiene."""
    return [plan.filters.get(validations.get(item.candidate_number, "")) for item in plan.finalists]


def _eligible(
    summary: Mapping[str, Any], plan: rp.ReplayPlan, gate: Gate
) -> list[dict[str, Any]] | None:
    """Los controles del resumen si la búsqueda puede dar algo, salvo por su mercado: repetida con
    sus filtros, sin nada que detenga la versión del motor, con la PBO hasta 0,5 y con todos sus
    controles calculados; si no, `None`."""
    controls = [{"result": item["control"], "role": item["role"]} for item in summary["series"][1:]]
    pbo = summary["pbo"]
    if (
        plan.family_state != "ready"
        or gate.closed
        or (pbo is not None and Fraction(pbo) > _PBO_MAX)
        or any(item["result"] == "not_computed" for item in controls)
    ):
        return None
    return controls


def can_freeze(
    spec: Mapping[str, Any], summary: Mapping[str, Any], plan: rp.ReplayPlan, gate: Gate
) -> bool:
    """Si la búsqueda puede congelar alguna finalista, salvo por sus filtros: sobre ticks en vivo,
    repetida con sus filtros, con la PBO hasta 0,5, con todos sus controles calculados y sin nada
    que detenga la versión del motor. Solo entonces se repiten las variantes de la de
    demostración (`replay.demonstration_pick`)."""
    return filters_apply(spec) and _eligible(summary, plan, gate) is not None


def _ready(
    plan: rp.ReplayPlan, backtests: Sequence[rp.Backtest]
) -> list[tuple[rp.FinalistPlan, dict[str, str], Mapping[str, Any]]]:
    """Las finalistas que se pueden citar, con sus repeticiones y sus filtros, y todas sus vecinas
    con resultado."""
    validations = _validations(plan, backtests)
    ready: list[tuple[rp.FinalistPlan, dict[str, str], Mapping[str, Any]]] = []
    for finalist in plan.finalists:
        cited = _backtests(plan, backtests, finalist.candidate_number)
        filters = plan.filters.get(validations.get(finalist.candidate_number, ""))
        if (
            cited is None
            or filters is None
            or any(item["validation_net_result_cents"] is None for item in filters["neighbors"])
        ):
            continue
        ready.append((finalist, cited, filters))
    return ready


def market_filters(
    plan: rp.ReplayPlan, backtests: Sequence[rp.Backtest]
) -> tuple[int, tuple[int, ...]] | None:
    """Los filtros de la serie del mercado de una búsqueda repetida con ellos: cuántas finalistas
    los tienen y cuántas de ellas pasan cada uno, en el orden de `RESEARCH_FILTERS`
    (`evidence.FILTERS`); `None` si la repetición fue sin filtros."""
    if plan.family_state != "ready":
        return None
    found = [item for item in _filters_of(plan, _validations(plan, backtests)) if item is not None]
    return len(found), tuple(
        sum(1 for item in found if name not in item["failed"]) for name in ef.FILTERS
    )


def findings(
    spec: Mapping[str, Any],
    summary: Mapping[str, Any],
    plan: rp.ReplayPlan,
    backtests: Sequence[rp.Backtest],
    gate: Gate,
) -> list[tuple[int, str]]:
    """Los hallazgos de una búsqueda que no puede congelar: las finalistas que habría congelado
    con lo mismo sobre ticks de R_100 o del oro, por su número y su versión, en su orden. Una de
    demostración no es un hallazgo."""
    if filters_apply(spec) or _eligible(summary, plan, gate) is None:
        return []
    return [
        (finalist.candidate_number, finalist.strategy_version_id)
        for finalist, _cited, filters in _ready(plan, backtests)
        if not filters["failed"]
    ]


def freeze_bodies(
    spec: Mapping[str, Any],
    summary: Mapping[str, Any],
    plan: rp.ReplayPlan,
    backtests: Sequence[rp.Backtest],
    gate: Gate,
) -> list[dict[str, Any]]:
    """Las congelaciones que pide el motor de una búsqueda repetida con sus filtros, en el orden de
    sus finalistas: las que pasan todos, o, si no pasa ninguna, la de demostración."""
    controls = _eligible(summary, plan, gate)
    if not filters_apply(spec) or controls is None:
        return []
    pbo = summary["pbo"]
    ready = _ready(plan, backtests)

    def body(
        finalist: rp.FinalistPlan,
        cited: Mapping[str, str],
        filters: Mapping[str, Any],
        demonstration: bool,
    ) -> dict[str, Any]:
        document = {
            "backtests": dict(cited),
            "candidate_number": finalist.candidate_number,
            "controls": controls,
            "definition": finalist.definition,
            "demonstration": demonstration,
            "mechanism": "not_identified",
            "neighbors": [
                {
                    "strategy_version_id": item["strategy_version_id"],
                    "validation_net_result_cents": item["validation_net_result_cents"],
                }
                for item in filters["neighbors"]
            ],
            "pbo": pbo,
            "recent_controls": {"approved": gate.approved, "considered": gate.considered},
            "rules_id": rules_id(finalist.definition),
            "schema_version": "1.0.0",
            "search_id": plan.search_id,
            "strategy_version_id": finalist.strategy_version_id,
        }
        if load_validator("research-candidate-freeze").errors(document):
            raise ValueError("El motor armó una congelación que no cumple su contrato.")
        return document

    validations = _validations(plan, backtests)
    found = _filters_of(plan, validations)
    # «Si ninguna pasa» mira todas las finalistas con sus filtros, también las que no se pueden
    # citar: si alguna pasa, no hay de demostración.
    if any(item is not None and not item["failed"] for item in found):
        return [body(*item, False) for item in ready if not item[2]["failed"]]
    # Una finalista sin filtros puede haber pasado si pasó la muestra en su validación repetida,
    # porque su encargo de las variantes falló o lo que dejó `buoh-backtest` no valía, o si su
    # validación no se repitió y pasa la muestra en lo que midió la búsqueda: sin saberlo, no hay
    # de demostración. Sin la muestra no pasa la de ADR-0025 §4 o el Sharpe deflactado (precisión
    # del PR de la repetición en ADR-0023 §14).
    for finalist, item in zip(plan.finalists, found, strict=True):
        if item is not None:
            continue
        state = rp.sample_state(plan, finalist, validations.get(finalist.candidate_number, ""))
        if state == "passes" or (state == "unknown" and rp.measured_passes(finalist)):
            return []
    ranked = [
        (Fraction(item[2]["daily_sharpe"]["sharpe"]), -item[0].candidate_number, item)
        for item in ready
        if item[2]["daily_sharpe"] is not None and item[2]["daily_sharpe"]["sharpe"] is not None
    ]
    if not ranked:
        return []
    best = max(ranked, key=lambda entry: (entry[0], entry[1]))[2]
    return [body(*best, True)]


class FreezeLimitError(Exception):
    """La API no admite más congelaciones esta semana (`limit_reached`, ADR-0023 §5)."""


@dataclass(frozen=True, slots=True)
class Evaluation:
    """Lo que el servicio necesita de la API y del registro del motor para los filtros y la
    congelación: la API, cómo esperar y contar los fallos, el reloj y, por la versión del motor,
    sus últimos controles y si tiene una diferencia de paridad."""

    api: EvaluationApi
    retrying: Retrying
    clock: Clock
    recent_controls: Callable[..., tuple[int, int]]
    mismatch: Callable[[str], bool]
    failing: Callable[[str], bool] = lambda _version: False
    wait_ms: int = FAMILY_WAIT_MS

    def family(self, search_id: str) -> Mapping[str, Any] | None:
        return wait_family(
            self.api, search_id, clock=self.clock, retrying=self.retrying, wait_ms=self.wait_ms
        )

    def gate(self, engine_version: str, extra: Sequence[str] = ()) -> Gate:
        """Lo que decide si la versión congela, con los controles de `extra` como los últimos,
        para una búsqueda que todavía no está en el registro."""
        considered, approved = self.recent_controls(engine_version, extra)
        return Gate(
            considered, approved, self.mismatch(engine_version), self.failing(engine_version)
        )

    def freeze(
        self,
        spec: Mapping[str, Any],
        summary: Mapping[str, Any],
        plan: rp.ReplayPlan,
        backtests: Sequence[rp.Backtest],
        on_frozen: Callable[[Mapping[str, Any]], None] | None = None,
    ) -> list[Mapping[str, Any]]:
        """Pide cada congelación de `freeze_bodies` y da las registradas. Un rechazo de la API, que
        ya cuenta `retry`, o el tope de la semana, que cuenta aquí, deja esa y sigue. Con
        `on_frozen`, avisa con el cuerpo de cada una en cuanto la API la registra, antes de pedir la
        siguiente."""
        gate = self.gate(spec["versions"]["engine"])
        registered: list[Mapping[str, Any]] = []
        for body in freeze_bodies(spec, summary, plan, backtests, gate):
            try:
                found, _new = retry(functools.partial(self._post, body), self.retrying)
            except ApiRejectedError:
                continue
            except FreezeLimitError:
                self.retrying.on_error("api_rejected")
                continue
            registered.append(found)
            if on_frozen is not None:
                on_frozen(body)
        return registered

    def _post(self, body: Mapping[str, Any]) -> tuple[Mapping[str, Any], bool]:
        try:
            return self.api.freeze(body)
        except ApiRejectedError as error:
            if error.status == 429 and error.error == "limit_reached":
                raise FreezeLimitError from None
            raise
