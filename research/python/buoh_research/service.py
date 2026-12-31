"""El servicio del motor: una búsqueda de principio a fin (ADR-0023 §1, §6 y §7; PR 4d3a de su
§14).

`run_registered_search` hace los pasos 3 a 5 del ciclo de ADR-0023 §1 con una especificación:

1. registra la búsqueda en la API y espera su respuesta antes de evaluar nada; sin respuesta,
   espera (`buoh_research.retry`);
2. busca su último punto de control (`buoh_research.checkpoint`) y, si lo hay, sigue desde él, con
   la hora en que empezó la búsqueda;
3. corre la búsqueda (`buoh_research.search.run_search`). Después de cada lote mira el reloj: al
   llegar a las 48 horas desde que empezó, la corta. Cada hora, y al terminar cada serie, guarda un
   punto de control. Al terminar una serie, escribe en `temporal/` las partes de su lista: una
   parte se completa entonces, porque hasta medir las finalistas cualquiera de sus filas puede
   recibir su medición de validación;
4. escribe los manifiestos de las listas y arma el resumen, `completed` o `interrupted`, con sus
   horas: el principio de la búsqueda y el fin del último lote que entra en sus listas. Un lote
   que termina después del tope no entra, así que una búsqueda nunca pasa de 48 horas;
5. guarda el resumen en el disco y lo registra en la API, otra vez sin rendirse ante un fallo
   pasajero. Si el servicio se corta antes de registrarlo, al volver registra el mismo resumen;
6. con F2.7, repite sus finalistas en `apps/backtest` y registra cada repetición con su paridad
   (`buoh_research.replay`; PR 5d de ADR-0024 §12). Lo que repite sale de los datos y del
   resultado de la búsqueda, y lo guarda antes del resumen, con lo que va haciendo: si el servicio
   se corta, al volver sigue la repetición sin volver a buscar. Una búsqueda que vuelve después de
   su tope, o un plan que falta, lo arma de nuevo con su último punto de control y sus datos. Los
   puntos de control se borran al terminar la repetición.

Con la API de la evaluación (`ServiceContext.evaluation`; PR 6b de ADR-0025 §15), antes del
resumen calcula los filtros de ADR-0025 §4 de cada control con la familia de la API
(`buoh_research.freeze`), y su resultado va en el resumen. Después del resumen, en cualquier
mercado, espera a que la API tenga los estadísticos de su familia y repite sus finalistas: la base
de todas; con los filtros, las variantes y las vecinas de las que pasan la muestra mínima, y las
variantes de las que las repiten para ser la de demostración, sin sus vecinas si no la pasan
(precisión del PR de la repetición en ADR-0023 §14); en una búsqueda sobre ticks de R_100 o del
oro, pide después la congelación de las que los pasan, o de la de demostración. Los filtros de su
serie del mercado, sus hallazgos, en las demás, y cada congelación registrada llegan al ciclo para
el informe semanal (`SearchObserver.evaluated` y `SearchObserver.frozen`; precisión del PR del
informe semanal en ADR-0023 §14). Las listas de una búsqueda con finalistas que se pueden
congelar van a `permanente/`, y las demás a `temporal/` (ADR-0023 §6). El resumen, que dice
dónde están, se registra antes de la repetición, así que van a `permanente/` las de una búsqueda
que puede congelar con lo que se sabe entonces (`_location`): sobre ticks en vivo, con
finalistas, con la PBO hasta 0,5, con todos sus controles calculados y sin nada que detenga su
familia o la versión del motor.

El reloj y la espera llegan de fuera (`Clock` y `Retrying`), para que las pruebas no usen el reloj
real. El ciclo, con la agenda, el estudio, el estado de cada hora y el informe semanal, está en
`buoh_research.cycle` (PR 4d3b), que sigue la búsqueda con un `SearchObserver`. Las series de cada
búsqueda llegan como `load_series`: el ciclo las arma desde la caché con
`buoh_research.series.SeriesLoader` (PR 5b).
"""

import datetime
import functools
import importlib.metadata
import platform
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Final, Literal, Protocol

from buoh_research import freeze as fz
from buoh_research import grammar as gr
from buoh_research import lists as ls
from buoh_research import replay as rp
from buoh_research import search as se
from buoh_research.api_client import ApiRejectedError
from buoh_research.checkpoint import Checkpoint, CheckpointStore, SeriesState
from buoh_research.contracts import canonical_json, load_validator
from buoh_research.retry import Retrying, retry
from buoh_research.view import instant_ms

#: Cada cuánto se guarda un punto de control, como mucho, además de al terminar cada serie.
CHECKPOINT_INTERVAL_MS: Final = 3_600_000
#: Las bibliotecas que van en el entorno del resumen.
ENVIRONMENT_PACKAGES: Final = (
    "boto3",
    "jsonschema",
    "llvmlite",
    "numba",
    "numpy",
    "optuna",
    "rfc8785",
    "urllib3",
)
_EPOCH: Final = datetime.datetime(1970, 1, 1, tzinfo=datetime.UTC)

type Outcome = Literal["completed", "interrupted"]


class Clock(Protocol):
    def now_ms(self) -> int:
        """Los milisegundos UTC desde 1970."""
        ...


class SystemClock:
    """El reloj del sistema."""

    def now_ms(self) -> int:
        return time.time_ns() // 1_000_000


def utc_text(ms: int) -> str:
    """Un instante como lo escriben los contratos: `AAAA-MM-DDTHH:MM:SS.mmmZ`."""
    instant = _EPOCH + datetime.timedelta(milliseconds=ms)
    if not 1970 <= instant.year <= 9999:
        raise ValueError("El instante no cabe en los contratos.")
    return instant.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def engine_environment(cpu_info: Path = Path("/proc/cpuinfo")) -> dict[str, Any]:
    """El entorno del resumen: las versiones de Python, del motor y de sus bibliotecas, y la CPU,
    que no entra en la comparación (ADR-0023 §6)."""
    model = "desconocida"
    try:
        for line in cpu_info.read_text(encoding="utf-8", errors="replace").splitlines():
            name, _, value = line.partition(":")
            if name.strip() == "model name" and value.strip():
                model = value.strip()
                break
    except OSError:
        pass
    printable = "".join(char for char in model if " " <= char <= "~")[:256].strip()
    return {
        "cpu_model": printable or "desconocida",
        "engine_version": gr.ENGINE_VERSION,
        "packages": [
            {"name": name, "version": importlib.metadata.version(name)}
            for name in ENVIRONMENT_PACKAGES
        ],
        "python_version": platform.python_version(),
    }


class SearchApi(Protocol):
    def register_search(self, spec: Mapping[str, Any]) -> tuple[Mapping[str, Any], bool]: ...

    def register_summary(
        self, search_id: str, summary: Mapping[str, Any]
    ) -> tuple[Mapping[str, Any], bool]: ...


class ResearchStore(Protocol):
    def put_if_absent(self, key: str, data: bytes) -> bool: ...

    def copy_if_absent(self, source_key: str, key: str) -> bool: ...


type SeriesLoader = Callable[[Mapping[str, Any]], Mapping[str, se.SeriesData]]


class SearchObserver(Protocol):
    """Quien sigue la búsqueda para el estado del motor (`buoh_research.cycle`). Recibe la hora que
    ya leyó el servicio, sin leer el reloj otra vez, y no lanza excepciones: una suya cortaría la
    búsqueda."""

    def started(self, search_id: str, started_ms: int) -> None:
        """La búsqueda empieza o sigue, con la hora en que empezó."""
        ...

    def batch(self, now_ms: int, progress: se.SearchProgress, checkpoint_ms: int | None) -> None:
        """Terminó un lote, a `now_ms`; `checkpoint_ms` es la hora del último punto de control de
        la búsqueda, si lo tiene."""
        ...

    def phase(self, role: str, stage: str) -> None:
        """Empieza una etapa o la validación de la serie `role` (`on_stage` de `run_search`).
        Sin hora: la lee quien observa."""
        ...

    def summarizing(self) -> None:
        """La búsqueda escribe sus listas y registra su resumen."""
        ...

    def replaying(self, outcome: SearchOutcome) -> None:
        """El resumen de `outcome` está registrado, y la búsqueda repite sus finalistas."""
        ...

    def evaluated(
        self,
        search_id: str,
        market_filters: tuple[int, tuple[int, ...]],
        findings: Sequence[tuple[int, str]],
    ) -> None:
        """La repetición con los filtros terminó: cuántas finalistas de la serie del mercado tienen
        sus filtros y cuántas pasan cada uno, y sus hallazgos, si la búsqueda no puede congelar."""
        ...

    def frozen(self, search_id: str, body: Mapping[str, Any]) -> None:
        """La API registró la congelación de `body`."""
        ...


@dataclass(frozen=True, slots=True)
class ServiceContext:
    """Lo que necesita el servicio: la API, `buoh-investigacion`, los puntos de control, el reloj,
    cómo esperar y contar los fallos, el entorno del resumen y la cuenta de la credencial."""

    api: SearchApi
    bucket: ResearchStore
    checkpoints: CheckpointStore
    clock: Clock
    retrying: Retrying
    environment: Mapping[str, Any]
    responsible: str
    processes: int = 1
    work_dir: Path | None = None
    observer: SearchObserver | None = None
    #: Quien repite las finalistas en `apps/backtest`; sin él, como fuera del VPS, no se repiten.
    replayer: rp.Replayer | None = None
    #: La familia, los controles y la congelación (`buoh_research.freeze`; PR 6b de ADR-0025
    #: §15); sin ella, los controles van sin calcular y el motor no congela nada.
    evaluation: fz.Evaluation | None = None


@dataclass(frozen=True, slots=True)
class SearchOutcome:
    """Lo que dejó una búsqueda: su resumen y la respuesta de la API, o `None` si la API ya tenía
    otro resumen de esa búsqueda (`already_summarized`)."""

    summary: Mapping[str, Any]
    registration: Mapping[str, Any] | None


class _DeadlineReachedError(Exception):
    """La búsqueda llegó a su tope de 48 horas."""


class _ReplayDeadlineError(Exception):
    """La búsqueda llegó a su tope mientras repetía lo que guardó su punto de control."""


@dataclass(slots=True)
class _Tracker:
    """Lo que el servicio sabe de la búsqueda en curso, entre dos lotes."""

    spec: Mapping[str, Any]
    search_id: str
    started_ms: int
    context: ServiceContext
    # La última marca que entra en las listas, con su hora.
    last_mark: se.SearchMark = ()
    last_ms: int = 0
    # Las listas de las series terminadas, con sus partes ya escritas.
    lists: dict[int, se.CandidateList] = field(default_factory=dict)
    written: dict[int, str] = field(default_factory=dict)
    checkpoint_mark: se.SearchMark | None = None
    checkpoint_ms: int = 0
    chunks: dict[tuple[str, int, int], str] = field(default_factory=dict)
    # Al seguir desde un punto de control: hasta dónde llega lo que guardó, y su hora. Los lotes
    # que la búsqueda repite hasta ahí ya terminaron a esa hora: no se comparan con el tope ni
    # guardan otro punto de control.
    replay: se.SearchMark | None = None
    replay_ms: int = 0

    @property
    def deadline_ms(self) -> int:
        return self.started_ms + se.MAX_SEARCH_MS

    def on_batch(self, progress: se.SearchProgress) -> None:
        mark = progress.mark()
        if self.replay is not None and _within(mark, self.replay):
            # Repetir lo guardado puede tardar: si pasa el tope mientras tanto, se resume lo
            # guardado sin terminar de repetirlo.
            now = self.context.clock.now_ms()
            if now > self.deadline_ms:
                raise _ReplayDeadlineError
            self._lists(progress, mark)
            self.last_mark, self.last_ms = mark, self.replay_ms
            self._observe(now, progress)
            return
        self.replay = None
        now = self.context.clock.now_ms()
        if now > self.deadline_ms:
            raise _DeadlineReachedError
        completed = self._lists(progress, mark)
        self.last_mark, self.last_ms = mark, now
        if mark != self.checkpoint_mark and (
            completed or now - self.checkpoint_ms >= CHECKPOINT_INTERVAL_MS
        ):
            self.save(progress, mark, now)
        self._observe(now, progress)

    def _observe(self, now: int, progress: se.SearchProgress) -> None:
        if self.context.observer is not None:
            checkpoint = self.checkpoint_ms if self.checkpoint_mark is not None else None
            self.context.observer.batch(now, progress, checkpoint)

    def _lists(self, progress: se.SearchProgress, mark: se.SearchMark) -> bool:
        """Escribe las partes de las series que terminaron desde el lote anterior, si no estaban
        escritas, y dice si terminó alguna."""
        completed = False
        for index, item in enumerate(mark):
            if item.complete and index not in self.lists:
                result = se.result_from_record(
                    self.spec, progress.record(mark), responsible=self.context.responsible
                )
                listed = se.candidate_list(self.search_id, result.series[index])
                if self.written.get(index) != listed.manifest_sha256:
                    retry(
                        functools.partial(ls.write_parts, self.context.bucket, listed),
                        self.context.retrying,
                    )
                self.lists[index] = listed
                self.written[index] = listed.manifest_sha256
                completed = True
        return completed

    def save(self, progress: se.SearchProgress, mark: se.SearchMark, now: int) -> None:
        states = []
        for index, item in enumerate(mark):
            measured = progress.measured(mark, index)
            states.append(
                SeriesState(
                    role=item.role,
                    row_count=item.rows,
                    validation=measured.validation,
                    pbo_done=measured.pbo_done,
                    pbo_micros=measured.pbo_micros,
                    list_sha256=self.written.get(index) if item.complete else None,
                )
            )
        checkpoint = Checkpoint(
            search_id=self.search_id,
            engine_version=gr.ENGINE_VERSION,
            started_at_utc=utc_text(self.started_ms),
            written_at_utc=utc_text(now),
            series=tuple(states),
        )
        self.chunks = self.context.checkpoints.save(
            checkpoint,
            lambda index, start, stop: progress.rows(mark, index, start, stop),
            self.chunks,
        )
        self.checkpoint_mark, self.checkpoint_ms = mark, now


def _record_mark(record: se.SearchRecord) -> se.SearchMark:
    return tuple(
        se.SeriesMark(item.role, len(item.rows), item.validation is not None, item.pbo_done)
        for item in record.series
    )


def _within(mark: se.SearchMark, limit: se.SearchMark) -> bool:
    """Si `mark` no pasa de `limit` en ninguna serie."""
    return len(mark) <= len(limit) and all(
        item.role == bound.role
        and item.rows <= bound.rows
        and (bound.validated or not item.validated)
        and (bound.pbo_done or not item.pbo_done)
        for item, bound in zip(mark, limit, strict=False)
    )


def _complete(spec: Mapping[str, Any], record: se.SearchRecord) -> bool:
    """Si lo guardado tiene todas las series de la búsqueda, terminadas."""
    return len(record.series) == len(spec["series"]) and all(
        item.complete for item in record.series
    )


def _summary_errors(summary: Mapping[str, Any]) -> list[str]:
    errors = load_validator("research-search-summary").errors(summary)
    return ["/".join(str(part) for part in error.path) for error in errors]


def _register_summary(
    search_id: str, summary: Mapping[str, Any], context: ServiceContext
) -> SearchOutcome:
    try:
        registration, _new = retry(
            lambda: context.api.register_summary(search_id, summary), context.retrying
        )
    except ApiRejectedError as error:
        if error.status == 422 and error.reason == "already_summarized":
            # Otro proceso ya la resumió: la búsqueda está hecha, y sus finalistas no son las suyas.
            return SearchOutcome(summary, None)
        raise
    return SearchOutcome(summary, registration)


def _save_plan(context: ServiceContext, plan: rp.ReplayPlan) -> None:
    context.checkpoints.save_replay(plan.search_id, plan.document())


def _make_plan(
    spec: Mapping[str, Any],
    data: Mapping[str, se.SeriesData],
    result: se.SearchResult,
    context: ServiceContext,
) -> rp.ReplayPlan:
    plan = rp.replay_plan(
        spec,
        data,
        result,
        responsible=context.responsible,
        processes=context.processes,
        work_dir=context.work_dir,
        filters=context.evaluation is not None,
    )
    _save_plan(context, plan)
    return plan


def _controls(
    spec: Mapping[str, Any],
    data: Mapping[str, se.SeriesData],
    result: se.SearchResult,
    context: ServiceContext,
) -> tuple[tuple[se.ControlFilters, ...], bool]:
    """Los filtros de cada control con sus finalistas medidas, antes del resumen, con la familia
    de la API (ADR-0025 §3 y §4), y si alguna búsqueda de la familia es inconsistente o falló: sin
    la familia, o sin nada medido en un control, ese control va sin calcular."""
    evaluation = context.evaluation
    if evaluation is None:
        return (), False
    family = evaluation.family(result.search_id)
    if family is None:
        return (), False
    families = fz.control_families(family, spec, result)
    if not families:
        return (), bool(family["blocked"])
    return se.control_filters(
        spec,
        data,
        result,
        families,
        responsible=context.responsible,
        processes=context.processes,
        work_dir=context.work_dir,
    ), bool(family["blocked"])


def _location(
    spec: Mapping[str, Any],
    result: se.SearchResult,
    controls: Sequence[se.ControlFilters],
    blocked: bool,
    context: ServiceContext,
) -> ls.Location:
    """Dónde van las listas de la búsqueda: `permanente/` si puede congelar alguna finalista, con
    lo que se sabe antes de repetirlas, y si no, `temporal/` (ADR-0023 §6): sobre ticks en vivo,
    con finalistas, la PBO hasta 0,5, todos sus controles calculados, la familia sin búsquedas
    inconsistentes o fallidas y la versión del motor sin nada que la detenga, con estos controles
    como los últimos."""
    evaluation = context.evaluation
    if (
        evaluation is None
        or not fz.filters_apply(spec)
        or not result.finalists
        or (result.pbo_micros is not None and result.pbo_micros > 500_000)
        or len(controls) != len(spec["series"]) - 1
        or blocked
    ):
        return "temporal"
    own = ["approved" if item.approved else "not_approved" for item in controls]
    return "temporal" if evaluation.gate(spec["versions"]["engine"], own).closed else "permanente"


def _await_family(plan: rp.ReplayPlan, context: ServiceContext) -> None:
    """Con el resumen registrado, la familia de la serie del mercado para los filtros, sin nada
    pendiente: la de esta búsqueda tiene que pasar antes por la cola de la API (ADR-0025 §3). Sin
    ella, o con una búsqueda de la familia inconsistente, la repetición va sin filtros."""
    evaluation = context.evaluation
    found = None
    if evaluation is not None:
        family = evaluation.family(plan.search_id)
        found = None if family is None else fz.market_family(family)
    plan.family_state = "off" if found is None else "ready"
    plan.family = None if found is None else found.document()
    _save_plan(context, plan)


def _saved_plan(search_id: str, context: ServiceContext) -> rp.ReplayPlan | None:
    document = context.checkpoints.load_replay(search_id)
    if document is None:
        return None
    try:
        plan = rp.ReplayPlan.of(document)
    except ValueError:
        context.retrying.on_error("checkpoint_failed")
        return None
    return plan if plan.search_id == search_id else None


def _replay(
    spec: Mapping[str, Any],
    registration: Mapping[str, Any],
    outcome: SearchOutcome,
    context: ServiceContext,
    load_series: SeriesLoader,
    *,
    plan: rp.ReplayPlan | None = None,
    result: se.SearchResult | None = None,
) -> SearchOutcome:
    """Repite las finalistas de una búsqueda resumida por este motor y borra sus puntos de
    control. Sin el plan, lo arma con el resultado o con el último punto de control, y con los
    datos de la búsqueda."""
    search_id = registration["search_id"]
    replayer = context.replayer
    finalists = [item["strategy_version_id"] for item in outcome.summary["finalists"]]
    if outcome.registration is None or replayer is None or not finalists:
        context.checkpoints.discard(search_id)
        return outcome
    if context.observer is not None:
        context.observer.replaying(outcome)
    if plan is None:
        plan = _saved_plan(search_id, context)
        if plan is not None and [item.strategy_version_id for item in plan.finalists] != finalists:
            # Guardado antes de un resumen que, tras un corte, salió de un punto de control más
            # viejo: se rehace como si faltara.
            plan = None
    try:
        if plan is None:
            if result is None:
                loaded = context.checkpoints.load(search_id)
                if loaded is not None and loaded.record is not None:
                    result = se.result_from_record(
                        spec, loaded.record, responsible=context.responsible
                    )
            if result is not None:
                plan = _make_plan(spec, load_series(registration), result, context)
        if plan is None or [item.strategy_version_id for item in plan.finalists] != finalists:
            # Sin el resultado de la búsqueda, o con otras finalistas que las de su resumen, no
            # hay qué repetir: esas finalistas quedan sin repetición.
            context.retrying.on_error("internal")
            context.checkpoints.discard(search_id)
            return outcome
        if plan.family_state == "waiting":
            _await_family(plan, context)
        evaluation = context.evaluation
        demonstration = evaluation is not None and fz.can_freeze(
            spec, outcome.summary, plan, evaluation.gate(spec["versions"]["engine"])
        )
        replayer.replay(
            spec,
            registration,
            plan,
            lambda done: _save_plan(context, done),
            demonstration=demonstration,
        )
        if context.evaluation is not None and plan.family_state == "ready":
            _evaluate(
                spec, registration, outcome, plan, context=context, evaluation=context.evaluation
            )
    except rp.DataUnavailableError:
        # Ya contado por quien lee los datos. La búsqueda está resumida: se da por hecha, y lo que
        # no se repitió queda sin repetición, así que esas finalistas no se pueden congelar.
        pass
    context.checkpoints.discard(search_id)
    return outcome


def _evaluate(
    spec: Mapping[str, Any],
    registration: Mapping[str, Any],
    outcome: SearchOutcome,
    plan: rp.ReplayPlan,
    *,
    context: ServiceContext,
    evaluation: fz.Evaluation,
) -> None:
    """Con la repetición hecha con sus filtros: los filtros de la serie del mercado y los hallazgos
    van al ciclo, y después cada congelación, en cuanto la API la registra."""
    backtests = rp.finalist_backtests(spec, registration, plan)
    observer = context.observer
    counts = fz.market_filters(plan, backtests)
    if observer is not None and counts is not None:
        gate = evaluation.gate(spec["versions"]["engine"])
        observer.evaluated(
            plan.search_id, counts, fz.findings(spec, outcome.summary, plan, backtests, gate)
        )
    evaluation.freeze(
        spec,
        outcome.summary,
        plan,
        backtests,
        None if observer is None else functools.partial(observer.frozen, plan.search_id),
    )


def run_registered_search(
    spec: Mapping[str, Any], load_series: SeriesLoader, context: ServiceContext
) -> SearchOutcome:
    """Registra la búsqueda de `spec`, la corre desde su último punto de control, si lo hay, con su
    tope de 48 horas, escribe sus listas y registra su resumen. `load_series` da los datos de cada
    serie desde el registro de la API, con sus datasets. Un rechazo de la API que no es pasajero, o
    un fallo de R2 que no lo es, sale de aquí."""
    registration, _new = retry(lambda: context.api.register_search(spec), context.retrying)
    search_id = registration["search_id"]
    saved = context.checkpoints.load_summary(search_id)
    if saved is not None and saved.get("search_id") == search_id and not _summary_errors(saved):
        if context.observer is not None:
            context.observer.started(search_id, instant_ms(saved["started_at_utc"]))
            context.observer.summarizing()
        summarized = _register_summary(search_id, saved, context)
        return _replay(spec, registration, summarized, context, load_series)

    loaded = context.checkpoints.load(search_id)
    now = context.clock.now_ms()
    record = None
    started_ms = now
    if loaded is not None:
        record = loaded.record
        started_ms = instant_ms(loaded.checkpoint.started_at_utc)
        if started_ms > now:
            started_ms, record = now, None
    deadline_ms = started_ms + se.MAX_SEARCH_MS
    if now > deadline_ms and (record is None or loaded is None):
        # El tope pasó y no queda nada que resumir: la búsqueda vuelve a empezar.
        started_ms, record = now, None

    tracker = _Tracker(spec, search_id, started_ms, context, last_ms=started_ms)
    if context.observer is not None:
        context.observer.started(search_id, started_ms)
    if loaded is not None and record is not None:
        tracker.written = {
            index: state.list_sha256
            for index, state in enumerate(loaded.checkpoint.series)
            if state.list_sha256 is not None
        }
        tracker.checkpoint_ms = instant_ms(loaded.checkpoint.written_at_utc)
        tracker.checkpoint_mark = tracker.replay = _record_mark(record)
        tracker.replay_ms = tracker.last_ms = tracker.checkpoint_ms

    outcome: Outcome
    plan: rp.ReplayPlan | None = None
    controls: tuple[se.ControlFilters, ...] = ()
    blocked = False
    if record is not None and loaded is not None and now > tracker.deadline_ms:
        # Volvió después del tope: resume lo que guardó su último punto de control, a su hora,
        # como terminada si tenía todas sus series terminadas. Sus datos, si hay finalistas que
        # repetir, se leen después del resumen.
        result = se.result_from_record(spec, record, responsible=context.responsible)
        outcome = "completed" if _complete(spec, record) else "interrupted"
        finished_ms = instant_ms(loaded.checkpoint.written_at_utc)
        if context.observer is not None:
            context.observer.summarizing()
    else:
        data = load_series(registration)
        result, outcome, finished_ms = _run(spec, data, record, tracker)
        if context.observer is not None:
            context.observer.summarizing()
        controls, blocked = _controls(spec, data, result, context)
        if context.replayer is not None:
            # Antes del resumen: con él guardado, al volver no hay datos ni resultado en memoria.
            plan = _make_plan(spec, data, result, context)

    lists = [
        tracker.lists.get(index) or se.candidate_list(search_id, series)
        for index, series in enumerate(result.series)
    ]
    for index, listed in enumerate(lists):
        if tracker.written.get(index) != listed.manifest_sha256:
            retry(functools.partial(ls.write_parts, context.bucket, listed), context.retrying)
    location = _location(spec, result, controls, blocked, context)
    retry(
        lambda: ls.write_candidate_lists(context.bucket, lists, location, parts_written=True),
        context.retrying,
    )
    summary = se.summary_document(
        result,
        lists,
        location=location,
        started_at_utc=utc_text(started_ms),
        finished_at_utc=utc_text(finished_ms),
        environment=context.environment,
        outcome=outcome,
        controls=controls,
    )
    context.checkpoints.save_summary(search_id, canonical_json(summary))
    registered = _register_summary(search_id, summary, context)
    return _replay(spec, registration, registered, context, load_series, plan=plan, result=result)


def _run(
    spec: Mapping[str, Any],
    data: Mapping[str, se.SeriesData],
    record: se.SearchRecord | None,
    tracker: _Tracker,
) -> tuple[se.SearchResult, Outcome, int]:
    """La búsqueda, con su tope: su resultado, si terminó o se cortó, y la hora de su fin."""
    progress: list[se.SearchProgress] = []

    def on_batch(current: se.SearchProgress) -> None:
        if not progress:
            progress.append(current)
        tracker.on_batch(current)

    context = tracker.context
    attempts = [record, None] if record is not None else [None]
    for attempt in attempts:
        progress.clear()
        try:
            result = se.run_search(
                spec,
                data,
                responsible=context.responsible,
                processes=context.processes,
                work_dir=context.work_dir,
                recorded=attempt,
                on_batch=on_batch,
                on_stage=None if context.observer is None else context.observer.phase,
            )
        except _DeadlineReachedError:
            recorded = progress[0].record(tracker.last_mark) if progress else se.SearchRecord(())
            return (
                se.result_from_record(spec, recorded, responsible=context.responsible),
                "interrupted",
                tracker.last_ms,
            )
        except _ReplayDeadlineError:
            assert attempt is not None
            return (
                se.result_from_record(spec, attempt, responsible=context.responsible),
                "completed" if _complete(spec, attempt) else "interrupted",
                tracker.replay_ms,
            )
        except se.CheckpointMismatchError:
            # El punto de control no es de esta búsqueda: se mide otra vez desde el principio,
            # con la misma hora de inicio.
            context.retrying.on_error("checkpoint_failed")
            tracker.lists.clear()
            tracker.written.clear()
            tracker.chunks.clear()
            tracker.checkpoint_mark = tracker.replay = None
            tracker.last_mark, tracker.last_ms = (), tracker.started_ms
            continue
        return result, "completed", tracker.last_ms
    raise AssertionError("La búsqueda sin punto de control no compara filas guardadas.")
