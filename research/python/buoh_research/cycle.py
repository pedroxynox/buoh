"""El ciclo del motor (ADR-0023 §1 y §10; PR 4d3b de su §14).

`Engine.run` recorre la agenda (`buoh_research.agenda`) sin parar, en vueltas. Cada vuelta sigue
primero las búsquedas que su registro tiene en curso, como la que cortó un reinicio: con datos de
otro día, su entrada daría otra especificación, y la cortada no se resumiría nunca (ADR-0023 §6 y
§8). Pide su especificación a la API (`GET /api/v1/investigacion/busquedas/{id}`) y la corre desde
su punto de control, una vez por vuelta. Una búsqueda entra en el registro al empezar, antes de leer
sus datos, y sale de él si no corrió porque un dataset quedó fuera. Después pide a la API los
períodos que cubren los datasets y, de cada entrada, en orden:

1. compone la especificación con esos datos. Sin datos suficientes, pasa a la siguiente;
2. si su búsqueda ya está resumida en el registro (`buoh_research.journal`), pasa a la siguiente:
   con los mismos datos, una entrada da la misma especificación, y el motor no la vuelve a correr;
3. la registra y la corre de principio a fin (`buoh_research.service.run_registered_search`): antes
   de buscar, comprueba sus datasets con sus hashes (`buoh_research.datasets`) y estudia el mercado
   en la ventana de entrenamiento (`buoh_research.study`);
4. guarda en el registro su resultado.

Si la vuelta no corrió ninguna búsqueda, espera una hora y vuelve a preguntar: vuelve a empezar
cuando hay datos nuevos. Entre lotes, antes de cada espera y entre entradas, escribe el estado de
cada hora (`buoh_research.status`) y, cada lunes a las 00:00 UTC, el informe de la semana
(`buoh_research.report`). Con su carpeta de notas, deja también el parte y el aviso para la nota de
cada minuto, al empezar cada fase de una búsqueda y con el estado de cada entrada de la agenda
(`buoh_research.note`; ADR-0027 §2).

Lo que no se puede arreglar solo no detiene el ciclo: deja esa entrada y pasa a la siguiente, y la
vuelve a intentar en la vuelta siguiente. Así:

- un registro que la API rechaza, como uno con datos que todavía no cubre (`datasets_not_covered`,
  contratos de dominio, «El conjunto») o una entrada de la agenda que no acepta, cuenta como
  `api_rejected`; un 4xx de R2, como `storage_rejected`;
- una búsqueda con un dataset que queda fuera de su conjunto (un manifiesto o un objeto que falta,
  que pasa de su tope o que no tiene su SHA-256; ADR-0023 §4) no corre: su conjunto quedó registrado
  en la API, y sin ese dataset su serie no sería la que repiten `apps/backtest` y la API. Cada
  dataset cuenta como `dataset_excluded` y va a `excluded_datasets` del estado hasta que se
  comprueba bien. La búsqueda queda registrada y sin resumen, y fuera del informe: no corrió. Si la
  vuelta siguiente da la misma especificación, porque no hay datos nuevos, el motor vuelve a leer
  los datasets que fallaron; con datos nuevos, la entrada da otra búsqueda, con otro conjunto. Una
  búsqueda que ya pasó su tope de 48 horas no necesita sus datos: se resume con su último punto de
  control.

Las series de cada búsqueda las arma `view_loader` desde la caché (`buoh_research.series.
SeriesLoader`, PR 5b), con la vista que escribe `apps/backtest` en el VPS. Un dataset de los lotes
que no se puede leer cuenta como uno que queda fuera. Una serie que no se puede armar, como la de
un encargo de la vista que falló o una que la réplica rechazaría, tampoco corre: cuenta como
`out_of_memory` si `buoh-backtest` se quedó sin memoria y, si no, como `internal`, y el ciclo pasa a
la entrada siguiente, como con un dataset fuera.

Un fallo que no es de esos, como un error del propio motor, cuenta como `internal`, deja el estado
escrito y sale: systemd reinicia `buoh-motor` (ADR-0023 §8), y la búsqueda sigue desde su punto de
control.

En el VPS, el ciclo corre con una versión instalada por el actualizador (`buoh_research.updater`),
la de su commit (`commit`), que guarda en el registro con cada búsqueda que empieza, y solo sigue
las búsquedas en curso de ese commit: cada búsqueda corre entera con una sola versión (ADR-0023 §9).
Con otra versión lista (`current_version`), no empieza búsquedas nuevas: sigue las suyas en curso y,
cuando ninguna queda dentro de su tope de 48 horas, sale de `run`, con el estado escrito, para que
la orden que arranca el servicio (`buoh_research.start`) arranque la nueva. Así ninguna versión
espera más de 48 horas (ADR-0023 §9).
"""

import functools
import hashlib
import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any, Final, Protocol

from buoh_research import candle_measurement as cm
from buoh_research import confirmation as cf
from buoh_research import freeze as fz
from buoh_research import grammar as gr
from buoh_research import search as se
from buoh_research.agenda import Agenda, AgendaEntry, compose_spec, search_id_of
from buoh_research.api_client import ApiRejectedError
from buoh_research.checkpoint import CheckpointStore
from buoh_research.contracts import canonical_json, load_validator
from buoh_research.datasets import (
    DatasetRef,
    ObjectCache,
    VerifiedDataset,
    dataset_refs,
    fetch_datasets,
)
from buoh_research.journal import Journal, JournalStore, SearchEntry, StudyEntry
from buoh_research.note import (
    GRACE_MS,
    LONG_MS,
    PARTE_FILE,
    Beacon,
    Probe,
    agenda_reasons,
    read_document,
    write_atomic,
)
from buoh_research.replay import DataUnavailableError, Replayer, backtest_environment
from buoh_research.report import WEEK_MS, report_rule_errors, week_start, weekly_report
from buoh_research.retry import Retrying, error_code, retry
from buoh_research.series import SeriesError, SeriesExclusionError
from buoh_research.service import Clock, SearchOutcome, ServiceContext, run_registered_search
from buoh_research.status import StatusReporter
from buoh_research.storage import (
    ListedObject,
    ObjectReader,
    StorageRejectedError,
    StorageUnavailableError,
)
from buoh_research.study import ClosesStore, study
from buoh_research.tick_version import TICK_PROFILES
from buoh_research.view import instant_ms

#: Lo que espera el ciclo después de una vuelta sin búsquedas.
POLL_MS: Final = 3_600_000
#: Lo que duerme como mucho de una vez, para escribir el estado entre medias.
SLEEP_SLICE_MS: Final = 3_600_000
#: Lo que duerme como mucho de una vez con un actualizador, que revisa `main` cada 15 minutos.
VERSION_SLICE_MS: Final = 900_000
#: Los informes semanales, aparte de las listas y los backtests de `permanente/`, para que la API
#: los encuentre sin leer lo demás (PR 6a de ADR-0023 §14).
REPORT_PREFIX: Final = "permanente/informes/"
REPORT_MAX_BYTES: Final = 1024 * 1024
_SEARCH_ID: Final = re.compile(r"sha256:[0-9a-f]{64}")


class CycleApi(Protocol):
    def datasets(self) -> Mapping[str, Any]: ...

    def search(self, search_id: str) -> Mapping[str, Any]: ...

    def register_search(self, spec: Mapping[str, Any]) -> tuple[Mapping[str, Any], bool]: ...

    def register_summary(
        self, search_id: str, summary: Mapping[str, Any]
    ) -> tuple[Mapping[str, Any], bool]: ...

    def register_backtest(self, body: Mapping[str, Any]) -> tuple[Mapping[str, Any], bool]: ...

    def dataset_selection(self, query: Mapping[str, Any]) -> Mapping[str, Any]: ...

    def search_summary(self, search_id: str) -> Mapping[str, Any]: ...

    def register_confirmation(self, spec: Mapping[str, Any]) -> tuple[Mapping[str, Any], bool]: ...

    def register_confirmation_summary(
        self, confirmation_id: str, summary: Mapping[str, Any]
    ) -> tuple[Mapping[str, Any], bool]: ...


class CycleBucket(Protocol):
    def put_if_absent(self, key: str, data: bytes) -> bool: ...

    def copy_if_absent(self, source_key: str, key: str) -> bool: ...

    def get(self, key: str, max_bytes: int) -> bytes: ...

    def list_prefix(self, prefix: str, *, delimiter: bool = False) -> tuple[ListedObject, ...]: ...


#: Las series de una búsqueda: con su especificación, su registro, sus datasets verificados y qué
#: hacer mientras espera la vista (`buoh_research.series.SeriesLoader`).
type ViewLoader = Callable[
    [
        Mapping[str, Any],
        Mapping[str, Any],
        tuple[VerifiedDataset, ...],
        Callable[[], None],
    ],
    Mapping[str, se.SeriesData],
]


@dataclass(frozen=True, slots=True)
class CycleContext:
    """Lo que necesita el ciclo: la API, `buoh-captura` y su caché, `buoh-investigacion`, el reloj,
    cómo dormir, la carpeta de estado, el disco y la memoria, el entorno del resumen, la cuenta de
    la credencial y cómo armar las series de una búsqueda con sus datasets verificados. En el VPS,
    también el commit de su versión, la versión lista más nueva y la última comprobación del
    actualizador (`buoh_research.start`)."""

    api: CycleApi
    capture: ObjectReader
    objects: ObjectCache
    bucket: CycleBucket
    clock: Clock
    sleep: Callable[[float], None]
    state_dir: Path
    probe: Probe
    environment: Mapping[str, Any]
    responsible: str
    view_loader: ViewLoader
    processes: int = 1
    work_dir: Path | None = None
    commit: str | None = None
    #: La carpeta de los encargos que comparte con `buoh-backtest`: con el commit, el ciclo repite
    #: las finalistas de cada búsqueda (`buoh_research.replay`).
    jobs_dir: Path | None = None
    current_version: Callable[[], str | None] | None = None
    last_update: Callable[[], Mapping[str, Any] | None] | None = None
    #: La carpeta del parte y del aviso de la nota de cada minuto (`buoh_research.note`); sin
    #: ella, el ciclo no los deja.
    notes_dir: Path | None = None
    #: Las rutas de la familia y de la congelación (PR 6b de ADR-0025 §15): con ellas, el ciclo
    #: calcula los controles y congela lo que pasa los filtros (`buoh_research.freeze`).
    evaluation: fz.EvaluationApi | None = None


class _MeasurementStoppedError(Exception):
    """Otra versión quedó lista mientras el motor medía las velas: la medición queda para ella."""


class VersionChangedError(Exception):
    """Hay otra versión lista y ninguna búsqueda en curso de la que corre sigue dentro de su tope:
    el ciclo sale."""


class DatasetsExcludedError(DataUnavailableError):
    """Un dataset del conjunto de la búsqueda quedó fuera: la búsqueda no corre, o, con su resumen
    ya registrado, no se repite."""


class SeriesUnavailableError(DataUnavailableError):
    """La serie de la búsqueda no se pudo armar (`SeriesError`): la búsqueda no corre. `code` es
    el error que contó."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code: Final = code


type AgendaState = tuple[str, str | None, str | None]


def _restored_agenda(
    parte: Mapping[str, Any] | None, current: Mapping[str, AgendaState]
) -> dict[str, AgendaState]:
    """El estado de cada entrada de la agenda del parte anterior que sigue en la agenda: la que
    corría o iba a seguir vuelve a esperar su turno, con su búsqueda. Lo que no vale no se toma."""
    found: dict[str, AgendaState] = {}
    items = None if parte is None else parte.get("agenda")
    if not isinstance(items, list):
        return found
    reasons = agenda_reasons()
    for item in items:
        if not isinstance(item, dict) or item.get("name") not in current:
            continue
        state, reason, search_id = item.get("state"), item.get("reason"), item.get("search_id")
        if search_id is not None and not (
            isinstance(search_id, str) and _SEARCH_ID.fullmatch(search_id)
        ):
            continue
        if state in ("running", "next"):
            found[item["name"]] = ("waiting", "queued", search_id)
        elif state == "done" and reason is None and search_id is not None:
            found[item["name"]] = ("done", None, search_id)
        elif state == "waiting" and reason in reasons:
            found[item["name"]] = ("waiting", reason, search_id)
    return found


def series_budgets(spec: Mapping[str, Any]) -> list[tuple[str, int]]:
    """El presupuesto de cada serie de `spec`, en su orden (ADR-0027 §4): las candidatas al azar,
    más las generaciones por la población de la evolución, más las estructuras por los intentos de
    Optuna. Como el motor no evalúa dos veces la misma candidata, es un techo."""
    methods = spec["methods"]
    evolutionary, optuna = methods["evolutionary"], methods["optuna"]
    budget = (
        int(methods["random"]["candidates"])
        + int(evolutionary["generations"]) * int(evolutionary["population"])
        + int(optuna["structures"]) * int(optuna["trials_per_structure"])
    )
    return [(item["role"], budget) for item in spec["series"]]


class Engine:
    """El ciclo del motor, que sigue cada búsqueda para su estado (`SearchObserver`)."""

    def __init__(self, agenda: Agenda, context: CycleContext) -> None:
        self.agenda: Final = agenda
        self.context: Final = context
        self.reporter: Final = StatusReporter(
            context.bucket, context.probe, gr.ENGINE_VERSION, last_update=context.last_update
        )
        self.retrying: Final = Retrying(sleep=self._sleep, on_error=self._error)
        self.checkpoints: Final = CheckpointStore(context.state_dir, context.bucket, self._error)
        self.journals: Final = JournalStore(context.state_dir, context.bucket, self._error)
        self.closes: Final = ClosesStore(context.state_dir)
        self.confirmations: Final = cf.ConfirmationStore(context.state_dir)
        self.beacon: Final = (
            None if context.notes_dir is None else Beacon(context.notes_dir, context.clock.now_ms)
        )
        # Lo que avisa, en la búsqueda, de que sigue (`search.set_pulse`).
        self._search_pulse: Callable[[], None] | None = None
        # El estado de cada entrada de la agenda para la nota (ADR-0027 §1, punto 5): `waiting`,
        # con su motivo, o `done`, con su búsqueda si los datos la cubren. La que corre y la
        # siguiente salen de aquí al escribir el parte (`_agenda_items`).
        self._agenda: dict[str, AgendaState] = {
            entry.name: ("waiting", "queued", None) for entry in agenda.entries
        }
        if self.beacon is not None and context.notes_dir is not None:
            beacon = self.beacon
            previous = read_document(context.notes_dir / PARTE_FILE)
            self.reporter.restore(previous)
            # Tras un reinicio, la agenda del parte anterior, hasta que la primera vuelta vuelve a
            # calcular cada entrada: así la búsqueda que sigue sale como la de su entrada, y al
            # terminar, su entrada queda hecha o esperando con su motivo (`_settle`).
            self._agenda.update(_restored_agenda(previous, self._agenda))
            self._search_pulse = lambda: beacon.beat(LONG_MS)
        se.set_pulse(self._search_pulse)
        # Por qué no terminó la última vez cada búsqueda que no terminó.
        self._failures: dict[str, str] = {}
        now = context.clock.now_ms()
        self.reporter.start(now)
        self._started_ms = 0
        self._measured = 0
        self._search_id: str | None = None
        self._spec: Mapping[str, Any] | None = None
        # Si la búsqueda en curso entró en el registro en este intento.
        self._created = False
        # Las búsquedas que ya intentó la vuelta en curso.
        self._attempted: set[str] = set()
        # Si este proceso ya intentó la medición de ADR-0033 §7, o la encontró escrita.
        self._measurement_tried = False
        # Las confirmaciones en ticks que este proceso intentó sin llegar a registrarlas: vuelven
        # cuando el motor vuelve a arrancar. Las registradas por este commit vuelven en cada
        # vuelta, una vez por vuelta (`_confirm_round`), hasta su resumen.
        self._confirm_tried: set[str] = set()
        self._confirm_round: set[str] = set()
        self._pulsed_ms = 0
        # Hasta leer el registro, el ciclo no lo guarda ni escribe informes: uno vacío, subido a
        # `estado/`, pasaría por el más nuevo.
        self.journal = Journal(week_start(now), week_start(now))
        self._journal_ready = False
        try:
            loaded = retry(lambda: self.journals.load(now), self.retrying)
        except Exception:
            # Un 4xx de R2, como un token sin permiso: el estado lo dice antes de salir.
            self._status(context.clock.now_ms())
            raise
        if loaded is not None:
            self.journal = loaded
        self._journal_ready = True
        self._publish(context.clock.now_ms())

    # -- El estado, el registro y el informe

    def _error(self, code: str) -> None:
        self.reporter.error(code, self.context.clock.now_ms())

    def _sleep(self, seconds: float) -> None:
        self.tick(self.context.clock.now_ms())
        self._beat(int(seconds * 1000) + GRACE_MS)
        self.context.sleep(seconds)

    def _beat(self, within_ms: int = GRACE_MS) -> None:
        if self.beacon is not None:
            self.beacon.beat(within_ms)

    def _agenda_items(self) -> list[dict[str, Any]]:
        """Las entradas de la agenda para la nota: la de la búsqueda en curso corre, y la primera
        que espera su turno es la siguiente."""
        items: list[dict[str, Any]] = []
        running = self._search_id
        given_next = False
        for entry in self.agenda.entries:
            state, reason, search_id = self._agenda[entry.name]
            if running is not None and search_id == running:
                state, reason, running = "running", None, None
            elif state == "waiting" and reason == "queued" and not given_next:
                state, reason, given_next = "next", None, True
            items.append(
                {"name": entry.name, "reason": reason, "search_id": search_id, "state": state}
            )
        return items

    def _publish(self, now_ms: int, within_ms: int = GRACE_MS) -> None:
        """Deja el parte y el aviso para la nota de cada minuto (`buoh_research.note`)."""
        if self.beacon is None or self.context.notes_dir is None:
            return
        parte = self.reporter.parte(now_ms, self._agenda_items())
        try:
            write_atomic(self.context.notes_dir / PARTE_FILE, canonical_json(parte))
        except OSError:
            self.reporter.error("checkpoint_failed", now_ms)
        self._beat(within_ms)

    def _waiting(self) -> None:
        """Mientras espera un encargo de una búsqueda, el estado de cada hora sigue saliendo, y una
        repetición que espera su encargo avanza."""
        now = self.context.clock.now_ms()
        entry = self.journal.searches.get(self._search_id or "")
        if entry is not None and entry.replaying and entry.last_ms < now:
            self.journal.update(entry.search_id, last_ms=now)
        self.tick(now)

    def tick(self, now_ms: int) -> None:
        """Escribe el informe de cada semana que terminó, si pasó una hora, el estado, y el parte y
        el aviso de la nota."""
        self._reports(now_ms)
        if self.reporter.due(now_ms):
            self._status(now_ms)
        self._publish(now_ms)

    def _status(self, now_ms: int) -> None:
        try:
            self.reporter.write(now_ms)
        except ValueError:
            self.reporter.error("internal", now_ms)
        if self._journal_ready:
            self.journals.save(self.journal, now_ms, upload=False)

    def _reports(self, now_ms: int) -> None:
        while self._journal_ready and self.journal.reported_until_ms + WEEK_MS <= now_ms:
            week = self.journal.reported_until_ms
            report = weekly_report(self.journal, week, engine_version=gr.ENGINE_VERSION)
            data = canonical_json(report)
            errors = load_validator("research-weekly-report").errors(report)
            if errors or report_rule_errors(report) or len(data) > REPORT_MAX_BYTES:
                self.reporter.error("internal", now_ms)
                return
            key = REPORT_PREFIX + hashlib.sha256(data).hexdigest()
            try:
                self.context.bucket.put_if_absent(key, data)
            except StorageUnavailableError as error:
                self.reporter.error(error.code, now_ms)
                return
            self.journal.reported_until_ms = week + WEEK_MS
            self.journals.save(self.journal, now_ms, upload=True)

    # -- SearchObserver

    def started(self, search_id: str, started_ms: int) -> None:
        """La búsqueda entra en el registro antes de leer sus datos, para seguirla si se corta."""
        self._search_id, self._started_ms = search_id, started_ms
        spec = self._spec
        self.reporter.started(
            search_id,
            started_ms,
            started_ms,
            budgets=() if spec is None else series_budgets(spec),
        )
        self._publish(self.context.clock.now_ms())
        if spec is None or search_id in self.journal.searches:
            return
        market = spec["market"]
        now = self.context.clock.now_ms()
        self.journal.searches[search_id] = SearchEntry(
            search_id=search_id,
            engine_version=spec["versions"]["engine"],
            symbol=market["symbol"],
            data=market["data"],
            started_ms=started_ms,
            last_ms=max(now, started_ms),
            status="running",
            controls=tuple(
                (item["role"], "not_computed")
                for item in spec["series"]
                if item["role"] != "market"
            ),
            engine_commit=self.context.commit,
        )
        self._created = True
        self.journals.save(self.journal, now, upload=True)

    def batch(self, now_ms: int, progress: se.SearchProgress, checkpoint_ms: int | None) -> None:
        status = progress.status()
        if status is not None:
            role, stage, evaluated, measured = status
            self._measured = measured
            self.reporter.progress(
                now_ms,
                role=role,
                stage=stage,
                evaluated=evaluated,
                measured=measured,
                checkpoint_ms=checkpoint_ms,
                evaluated_by_role=progress.evaluated_by_role(),
            )
            entry = self.journal.searches.get(self._search_id or "")
            if entry is not None and not entry.done:
                self.journal.update(entry.search_id, candidates_evaluated=evaluated, last_ms=now_ms)
        self.tick(now_ms)

    def phase(self, role: str, stage: str) -> None:
        now = self.context.clock.now_ms()
        self.reporter.phase(stage, role, now)
        # Medir la primera candidata de una etapa puede armar su grupo.
        self._publish(now, LONG_MS)

    def summarizing(self) -> None:
        self.reporter.stage("summary")
        now = self.context.clock.now_ms()
        self.reporter.phase("summary", None, now)
        # Las listas, el resumen y las decisiones de las finalistas pueden tardar.
        self._publish(now, LONG_MS)

    def replaying(self, outcome: SearchOutcome) -> None:
        """Con su resumen registrado, la búsqueda queda terminada en el registro, para el informe
        semanal, y marcada para seguir su repetición si el motor se corta."""
        self.reporter.stage("summary")
        now = self.context.clock.now_ms()
        self.reporter.phase("replay", None, now)
        self.reporter.evaluated(
            {item["role"]: sum(item["evaluated"].values()) for item in outcome.summary["series"]}
        )
        self._publish(now)
        spec, search_id = self._spec, self._search_id
        if spec is None or search_id is None:
            return
        entry = self._finished_entry(spec, search_id, outcome, replaying=True)
        previous = self.journal.searches.get(search_id)
        if previous is not None and previous.replaying:
            # Al seguirla, conserva la última vez que avanzó su repetición y lo que supo de ella.
            entry = replace(entry, last_ms=previous.last_ms, **previous.evaluation())
        self.journal.searches[search_id] = entry
        now = self.context.clock.now_ms()
        self.journal.record_controls(entry, now)
        self.journals.save(self.journal, now, upload=True)

    def evaluated(
        self,
        search_id: str,
        market_filters: tuple[int, tuple[int, ...]],
        findings: Sequence[tuple[int, str]],
    ) -> None:
        """Los filtros de la serie del mercado y los hallazgos van al registro, con su hora, para el
        informe semanal."""
        now = self.context.clock.now_ms()
        if self.journal.record_filters(search_id, now, market_filters, findings):
            self.journals.save(self.journal, now, upload=True)

    def frozen(self, search_id: str, body: Mapping[str, Any]) -> None:
        """Una congelación registrada va al registro, con su hora, para el informe semanal."""
        now = self.context.clock.now_ms()
        if self.journal.record_proposal(
            search_id,
            now,
            body["candidate_number"],
            body["strategy_version_id"],
            body["demonstration"],
        ):
            self.journals.save(self.journal, now, upload=True)

    def _mismatch(self) -> None:
        """Una repetición no dio las decisiones de Python: las congelaciones de la versión del motor
        de la búsqueda quedan detenidas desde ahora (ADR-0024 §9)."""
        spec = self._spec
        if spec is None:
            return
        version = spec["versions"]["engine"]
        if version not in self.journal.parity_mismatches:
            now = self.context.clock.now_ms()
            self.journal.parity_mismatches[version] = now
            self.journals.save(self.journal, now, upload=True)

    # -- Una entrada de la agenda

    def _load(
        self, spec: Mapping[str, Any], registration: Mapping[str, Any]
    ) -> Mapping[str, se.SeriesData]:
        """Las series de la búsqueda, con sus datasets comprobados, y su estudio."""
        now = self.context.clock.now_ms()
        self.reporter.phase("data", None, now)
        self._publish(now, LONG_MS)
        refs = dataset_refs(registration["datasets"])
        verified, excluded = retry(
            lambda: fetch_datasets(self.context.capture, self.context.objects, refs), self.retrying
        )
        self.reporter.exclusions([item.ref.dataset_id for item in verified], excluded)
        if excluded:
            for _item in excluded:
                self._error("dataset_excluded")
            raise DatasetsExcludedError
        try:
            data = self.context.view_loader(spec, registration, verified, self._waiting)
        except SeriesExclusionError as error:
            self.reporter.datasets({item.dataset_id: item.code for item in error.exclusions})
            for _item in error.exclusions:
                self._error("dataset_excluded")
            raise DatasetsExcludedError from None
        except SeriesError as error:
            code = "out_of_memory" if error.code == "out_of_memory" else "internal"
            self._error(code)
            raise SeriesUnavailableError(code) from None
        now = self.context.clock.now_ms()
        self.reporter.phase("study", None, now)
        self._publish(now, LONG_MS)
        self._study(spec, data, now)
        self.journals.save(self.journal, now, upload=True)
        return data

    def _study(self, spec: Mapping[str, Any], data: Mapping[str, se.SeriesData], now: int) -> None:
        window = spec["windows"]["train"]
        result = study(
            data, (instant_ms(window["from_utc"]), instant_ms(window["to_utc"])), self.closes.load()
        )
        for closes in result.closes:
            try:
                self.closes.save(closes)
            except OSError:
                # Es una caché: vuelve con el próximo estudio del mercado.
                self.reporter.error("checkpoint_failed", now)
        symbol = spec["market"]["symbol"]
        week = week_start(now)
        self.journal.studies[(week, symbol)] = StudyEntry(week, symbol, now, result.patterns)

    def _finish(self, spec: Mapping[str, Any], search_id: str, outcome: SearchOutcome) -> None:
        entry = self._finished_entry(spec, search_id, outcome, replaying=False)
        previous = self.journal.searches.get(search_id)
        if previous is not None and previous.summary_sha256 == entry.summary_sha256:
            # Conserva lo que supo de su repetición: sus filtros y sus congelaciones.
            entry = replace(entry, **previous.evaluation())
        self.journal.searches[search_id] = entry
        now = self.context.clock.now_ms()
        self.journal.record_controls(entry, now)
        self.journals.save(self.journal, now, upload=True)

    def _finished_entry(
        self,
        spec: Mapping[str, Any],
        search_id: str,
        outcome: SearchOutcome,
        *,
        replaying: bool,
    ) -> SearchEntry:
        summary = outcome.summary
        now = self.context.clock.now_ms()
        finished = instant_ms(summary["finished_at_utc"])
        elsewhere = outcome.registration is None
        market = spec["market"]
        return SearchEntry(
            search_id=search_id,
            engine_version=spec["versions"]["engine"],
            symbol=market["symbol"],
            data=market["data"],
            started_ms=instant_ms(summary["started_at_utc"]),
            last_ms=max(now, finished),
            status="elsewhere" if elsewhere else summary["outcome"],
            finished_ms=finished,
            summary_sha256=None
            if elsewhere
            else hashlib.sha256(canonical_json(summary)).hexdigest(),
            candidates_evaluated=sum(sum(item["evaluated"].values()) for item in summary["series"]),
            finalists=len(summary["finalists"]),
            controls=tuple(
                (item["role"], item["control"])
                for item in summary["series"]
                if item["role"] != "market"
            ),
            engine_commit=self.context.commit,
            replaying=replaying,
        )

    def _prepare(self, refs: Sequence[DatasetRef]) -> None:
        """Antes de repetir las finalistas, los objetos de sus datasets en la caché, comprobados:
        `buoh-backtest` los lee de ahí."""
        verified, excluded = retry(
            lambda: fetch_datasets(self.context.capture, self.context.objects, tuple(refs)),
            self.retrying,
        )
        self.reporter.exclusions([item.ref.dataset_id for item in verified], excluded)
        if excluded:
            for _item in excluded:
                self._error("dataset_excluded")
            raise DatasetsExcludedError

    def _replayer(self) -> Replayer | None:
        if self.context.commit is None or self.context.jobs_dir is None:
            return None
        return Replayer(
            folder=self.context.jobs_dir,
            version=self.context.commit,
            clock=self.context.clock,
            sleep=self.context.sleep,
            api=self.context.api,
            bucket=self.context.bucket,
            retrying=self.retrying,
            environment=backtest_environment(),
            prepare=self._prepare,
            on_wait=self._waiting,
            on_mismatch=self._mismatch,
        )

    def _evaluation(self) -> fz.Evaluation | None:
        """Lo que necesitan los filtros y la congelación, con los últimos controles de la versión
        del motor y sus diferencias de paridad en el registro."""
        api = self.context.evaluation
        if api is None:
            return None
        return fz.Evaluation(
            api=api,
            retrying=self.retrying,
            clock=self.context.clock,
            recent_controls=lambda version, extra=(): self.journal.recent(version, extra),
            mismatch=lambda version: version in self.journal.parity_mismatches,
            failing=lambda version: version in self.journal.failing_controls,
        )

    def _run_spec(self, spec: Mapping[str, Any], search_id: str) -> bool:
        """Corre la búsqueda de `spec`. Dice si terminó con su resumen."""
        context = ServiceContext(
            api=self.context.api,
            bucket=self.context.bucket,
            checkpoints=self.checkpoints,
            clock=self.context.clock,
            retrying=self.retrying,
            environment=self.context.environment,
            responsible=self.context.responsible,
            processes=self.context.processes,
            work_dir=self.context.work_dir,
            observer=self,
            replayer=self._replayer(),
            evaluation=self._evaluation(),
        )
        self._spec, self._created = spec, False
        self._attempted.add(search_id)
        now = self.context.clock.now_ms()
        self.reporter.registering(now)
        self._publish(now)
        try:
            outcome = run_registered_search(spec, functools.partial(self._load, spec), context)
        except (DatasetsExcludedError, SeriesUnavailableError) as error:
            # No corrió: sale del registro si entró en este intento, y vuelve en la vuelta
            # siguiente si la agenda da la misma especificación. Después del resumen no llega
            # aquí: el servicio da la búsqueda por hecha.
            self._failures[search_id] = (
                error.code if isinstance(error, SeriesUnavailableError) else "dataset_excluded"
            )
            if self._created:
                self.journal.searches.pop(search_id, None)
                self.journals.save(self.journal, self.context.clock.now_ms(), upload=True)
            return False
        except ApiRejectedError as error:
            # Ya contado: la búsqueda vuelve en la vuelta siguiente. La nota dice por qué la
            # rechazó la API, como `datasets_not_covered`, si es uno de sus motivos.
            reason = error.reason if error.reason in agenda_reasons() else None
            self._failures[search_id] = reason or "api_rejected"
            return False
        except StorageRejectedError:
            self._failures[search_id] = "storage_rejected"
            return False
        finally:
            self.reporter.finished(self._measured)
            self._measured = 0
            self._search_id, self._spec, self._created = None, None, False
        self._failures.pop(search_id, None)
        self._finish(spec, search_id, outcome)
        return True

    def _entry_state(self, entry: AgendaEntry, coverage: Mapping[str, Any]) -> AgendaState:
        """El estado de `entry` para la nota antes de correrla, y su especificación."""
        spec = compose_spec(entry, coverage)
        if spec is None:
            return "waiting", "not_enough_data", None
        search_id = search_id_of(spec)
        if self.journal.done(search_id):
            return "done", None, search_id
        running = self.journal.searches.get(search_id)
        if running is not None and running.engine_commit != self.context.commit:
            return "waiting", "other_engine_commit", search_id
        if search_id in self._attempted:
            return "waiting", self._failures.get(search_id, "queued"), search_id
        return "waiting", "queued", search_id

    def run_entry(self, entry: AgendaEntry, coverage: Mapping[str, Any]) -> bool:
        """Corre la búsqueda de `entry` si tiene datos y no está resumida. Dice si la corrió."""
        state = self._entry_state(entry, coverage)
        self._agenda[entry.name] = state
        if state[1] != "queued":
            # Sin datos suficientes, resumida, en curso con otro commit (la sigue esa versión,
            # que no mezcla con esta) o ya intentada en esta vuelta.
            return False
        spec = compose_spec(entry, coverage)
        assert spec is not None
        search_id = search_id_of(spec)
        ran = self._run_spec(spec, search_id)
        self._settle(search_id)
        return ran

    def _own_running(self) -> list[SearchEntry]:
        """Las búsquedas en curso del registro, o que repiten sus finalistas, de esta versión del
        motor y de su commit, de la más vieja a la más nueva."""
        return sorted(
            (
                entry
                for entry in self.journal.searches.values()
                if (not entry.done or entry.replaying)
                and entry.engine_version == gr.ENGINE_VERSION
                and entry.engine_commit == self.context.commit
            ),
            key=lambda entry: (entry.started_ms, entry.search_id),
        )

    def _newer_ready(self) -> bool:
        """Si el actualizador dejó lista otra versión."""
        if self.context.commit is None or self.context.current_version is None:
            return False
        current = self.context.current_version()
        return current is not None and current != self.context.commit

    def _holding(self) -> bool:
        """Si una búsqueda en curso de esta versión sigue dentro de su tope de 48 horas, o una
        confirmación en ticks que registró, dentro del de 12 horas de su medición: hasta entonces,
        la versión no cambia (ADR-0023 §9; ADR-0033 §1). Pasado el tope, una búsqueda se resume con
        su punto de control al seguirla, o queda sin resumen, y una confirmación registra lo que
        midió."""
        now = self.context.clock.now_ms()
        return any(
            now <= entry.started_ms + se.MAX_SEARCH_MS for entry in self._own_running()
        ) or any(
            saved.started_ms is None or now <= saved.started_ms + cf.CONFIRMATION_MAX_MS
            for saved in self._own_confirmations()
        )

    def version_changed(self) -> bool:
        """Si hay otra versión lista y ninguna búsqueda en curso de la que corre la retiene."""
        return self._newer_ready() and not self._holding()

    def _check_version(self) -> None:
        if self.version_changed():
            raise VersionChangedError

    def resume(self) -> bool:
        """Sigue las búsquedas en curso del registro, de la versión del motor y de su commit, de la
        más vieja a la más nueva. Dice si terminó alguna."""
        ran = False
        running = self._own_running()
        for entry in running:
            try:
                search = retry(
                    functools.partial(self.context.api.search, entry.search_id), self.retrying
                )
            except ApiRejectedError:
                continue
            spec = search["spec"]
            if search_id_of(spec) != entry.search_id:
                self._error("api_rejected")
                continue
            ran = self._run_spec(spec, entry.search_id) or ran
            self._settle(entry.search_id)
            self.tick(self.context.clock.now_ms())
        return ran

    def _settle(self, search_id: str) -> None:
        """Tras correr una búsqueda, la entrada de la agenda que la compone, si se sabe, queda
        hecha o esperando con su motivo, como en `run_entry`."""
        for name, (_state, _reason, entry_id) in self._agenda.items():
            if entry_id == search_id:
                self._agenda[name] = (
                    ("done", None, search_id)
                    if self.journal.done(search_id)
                    else ("waiting", self._failures.get(search_id, "internal"), search_id)
                )

    # -- Las vueltas

    def run_round(self) -> bool:
        """Una vuelta a la agenda. Dice si corrió alguna búsqueda. Sigue las en curso antes que
        nada, antes de que el registro quite las que no avanzaron en 8 días, como las de un motor
        que estuvo parado."""
        self._attempted = set()
        self._confirm_round = set()
        ran = self.resume()
        self.tick(self.context.clock.now_ms())
        self.measure()
        self.confirm()
        coverage = retry(self.context.api.datasets, self.retrying)
        for entry in self.agenda.entries:
            self._agenda[entry.name] = self._entry_state(entry, coverage)
        self._publish(self.context.clock.now_ms())
        for entry in self.agenda.entries:
            # Con otra versión lista, esta no empieza búsquedas: solo sigue las suyas.
            if self._newer_ready():
                self._check_version()
                break
            if self.run_entry(entry, coverage):
                ran = True
                self.measure()
                self.confirm()
            self.tick(self.context.clock.now_ms())
        return ran

    # -- La confirmación en ticks (ADR-0033 §1 a §4; PR 4b de su §9)

    def _confirmable_entries(self) -> list[SearchEntry]:
        """Las búsquedas del registro que pueden confirmarse por lo que dice el registro: del oro
        sobre `deriv_candles`, de la versión 1.1.0 del motor o posterior, con su resumen registrado
        por este motor y sin repetición en curso, de la más antigua a la más nueva por la hora de
        su resumen. Si cumplen §1 lo decide `confirmation.confirmable`, con su resumen."""
        found = []
        for entry in self.journal.searches.values():
            version = tuple(int(part) for part in entry.engine_version.split("."))
            if (
                entry.data == "deriv_candles"
                and entry.symbol in TICK_PROFILES
                and version >= cf.FIRST_VERSION
                and entry.status in {"completed", "interrupted"}
                and entry.summary_sha256 is not None
                and entry.finished_ms is not None
                and not entry.replaying
            ):
                found.append(entry)
        return sorted(found, key=lambda entry: (entry.finished_ms or 0, entry.search_id))

    def _own_confirmations(self) -> list[cf.Saved]:
        """Las confirmaciones registradas por este commit que todavía no tienen su resumen."""
        out = []
        for entry in self._confirmable_entries():
            saved = self.confirmations.load(entry.search_id)
            if (
                saved is not None
                and saved.state == "registered"
                and saved.engine_commit == self.context.commit
            ):
                out.append(saved)
        return out

    def _confirm_pulse(self) -> None:
        """Mientras mide en ticks, el estado de cada hora y el parte siguen saliendo, como mucho una
        vez por minuto, y el aviso dice que el proceso principal sigue. Otra versión lista no la
        para: la confirmación la retiene hasta su tope (`_holding`)."""
        now = self.context.clock.now_ms()
        if now - self._pulsed_ms >= 60_000:
            self._pulsed_ms = now
            self.tick(now)
        self._beat(LONG_MS)

    def confirm(self) -> bool:
        """Entre dos búsquedas, la confirmación en ticks de cada búsqueda del registro que cumple
        §1 y no tiene la suya, de la más antigua a la más nueva, también las resumidas antes de que
        el motor la tuviera (ADR-0033 §1). Sigue la que registró este commit, desde lo que guardó,
        y deja la de otro commit, que la API no deja registrar otra vez (`already_confirmed`):
        como una repetición, solo la sigue su versión (ADR-0023 §9). Con otra versión lista, no
        empieza ninguna. Una sin registrar se intenta una vez por proceso; una registrada, una vez
        por vuelta, hasta que registra su resumen, también pasado su tope de 12 horas, con lo que
        midió. Dice si registró el resumen de alguna."""
        if not self._journal_ready or self.context.commit is None:
            return False
        done = False
        for entry in self._confirmable_entries():
            saved = self.confirmations.load(entry.search_id)
            if saved is not None and (
                saved.state != "registered" or saved.engine_commit != self.context.commit
            ):
                continue
            if saved is None:
                if self._newer_ready() or entry.search_id in self._confirm_tried:
                    continue
                self._confirm_tried.add(entry.search_id)
            elif entry.search_id in self._confirm_round:
                continue
            self._confirm_round.add(entry.search_id)
            done = self._confirm(entry, saved) or done
        return done

    def _keep(self, saved: cf.Saved) -> None:
        """Guarda lo de una confirmación; un fallo del disco cuenta `checkpoint_failed`."""
        try:
            self.confirmations.save(saved)
        except OSError:
            self._error("checkpoint_failed")

    def _skip(self, search_id: str, code: str) -> None:
        self._keep(cf.Saved(search_id=search_id, state="skipped", code=code))

    def _checked(self, verified: Sequence[Any], excluded: Sequence[Any]) -> None:
        self.reporter.exclusions([item.ref.dataset_id for item in verified], tuple(excluded))
        for _item in excluded:
            self._error("dataset_excluded")

    def _confirm(self, entry: SearchEntry, saved: cf.Saved | None) -> bool:
        """La confirmación de la búsqueda de `entry`. Dice si registró su resumen."""
        evaluation = self._evaluation()
        summary_sha256 = entry.summary_sha256
        if evaluation is None or summary_sha256 is None:
            return False
        api = self.context.api
        search_id = entry.search_id
        context = cf.ConfirmationContext(
            api=api,
            capture=self.context.capture,
            objects=self.context.objects,
            bucket=self.context.bucket,
            view_loader=self.context.view_loader,
            clock=self.context.clock,
            retrying=self.retrying,
            on_wait=self._waiting,
            environment=self.context.environment,
            responsible=self.context.responsible,
            engine_commit=self.context.commit,
            work_dir=self.context.work_dir,
            on_checked=self._checked,
        )
        se.set_pulse(self._confirm_pulse)
        try:
            search = retry(functools.partial(api.search, search_id), self.retrying)
            spec = search["spec"]
            summary = cf.load_summary(api, search_id, summary_sha256, self.retrying)
            if saved is None:
                family = evaluation.family(search_id)
                if family is None:
                    # Sin la familia, o pendiente pasadas sus 26 horas: vuelve al arrancar otra
                    # vez.
                    return False
                if not cf.confirmable(
                    spec, summary, family, evaluation.gate(spec["versions"]["engine"])
                ):
                    self._skip(search_id, "not_confirmable")
                    return False
                if self._newer_ready():
                    # La familia pudo tardar: con otra versión lista, no la registra esta.
                    return False
            now = self.context.clock.now_ms()
            self.reporter.confirming(
                search_id,
                entry.started_ms,
                instant_ms(summary["finished_at_utc"]),
                now,
                budgets=series_budgets(spec),
                evaluated={
                    item["role"]: sum(item["evaluated"].values()) for item in summary["series"]
                },
            )
            self._publish(now, LONG_MS)
            cf.run_confirmation(search, summary, context, saved=saved, on_save=self._keep)
        except cf.ConfirmationError as error:
            if error.code == "dataset_excluded":
                # Ya contado, dataset a dataset (`_checked`).
                return False
            if error.code != "lists_expired":
                # Unas listas vencidas no son un fallo: una búsqueda así no se confirma (§1).
                self._error("internal")
            self._skip(search_id, error.code)
            return False
        except ApiRejectedError as error:
            # Ya contado. Un rechazo de la confirmación no cambia al repetirla; uno de sus datos,
            # como `datasets_not_covered`, vuelve al arrancar otra vez.
            if error.error == "confirmation_rejected" and error.reason == "already_summarized":
                # Lo registró antes de un corte, con otra hora de fin que la que guardó: la API ya
                # tiene su resumen.
                current = self.confirmations.load(search_id)
                if current is not None:
                    self._keep(replace(current, state="summarized"))
            elif error.error == "confirmation_rejected":
                self._skip(search_id, error.reason or "confirmation_rejected")
            return False
        except SeriesExclusionError as error:
            self.reporter.datasets({item.dataset_id: item.code for item in error.exclusions})
            for _item in error.exclusions:
                self._error("dataset_excluded")
            return False
        except SeriesError as error:
            self._error("out_of_memory" if error.code == "out_of_memory" else "internal")
            return False
        except StorageRejectedError:
            self._error("storage_rejected")
            return False
        except Exception as error:
            # Ya contado si es un fallo de la API o de R2 que `retry` no arregló, y si no, es del
            # motor o del disco. No detiene el ciclo: la búsqueda siguiente de la agenda corre, y
            # la confirmación vuelve como dice `confirm`.
            if isinstance(error, OSError):
                self._error("checkpoint_failed")
            elif error_code(error) is None:
                self._error("internal")
            return False
        finally:
            se.set_pulse(self._search_pulse)
            self.reporter.finished(0)
            self.tick(self.context.clock.now_ms())
        return True

    # -- La medición de las velas (ADR-0033 §7; PR 1b de su §9)

    def _pulse(self) -> None:
        """Mientras mide, el estado de cada hora y el parte siguen saliendo, como mucho una vez
        por minuto, y el aviso dice que el proceso principal sigue. Con otra versión lista, la
        medición para (`_MeasurementStoppedError`): la hace la nueva, y esta no la retiene
        (ADR-0023 §9)."""
        now = self.context.clock.now_ms()
        if now - self._pulsed_ms >= 60_000:
            self._pulsed_ms = now
            self.tick(now)
            if self._newer_ready():
                raise _MeasurementStoppedError
        self._beat(LONG_MS)

    def measure(self) -> bool:
        """Entre dos búsquedas, la medición de ADR-0033 §7, una vez: en cuanto el registro tiene
        una búsqueda del oro en velas de la versión 1.1.0 o posterior con su resumen y sin
        repetición en curso, con definiciones de finalistas, y no hay una medición escrita
        (`buoh_research.candle_measurement`).
        Este proceso la intenta una sola vez: un fallo cuenta su código en el estado, no detiene el
        ciclo y no se repite hasta que el motor vuelve a arrancar, como con otra versión. Sin
        definiciones de finalistas con las que medir no es un fallo: la vuelve a intentar después.
        Con otra versión lista, no empieza, y si queda lista mientras mide, para (`_pulse`): la
        medición la hace la nueva. Dice si la escribió."""
        if self._measurement_tried or not self._journal_ready or self._newer_ready():
            # Con otra versión lista, mide la nueva: esta no la retiene horas (ADR-0023 §9).
            return False
        entries = cm.measured_searches(self.journal.searches.values())
        if not entries:
            return False
        self._measurement_tried = True
        # Las entradas en entrenamiento avisan con lo mismo que la medición.
        se.set_pulse(self._pulse)
        try:
            if cm.written(self.context.bucket, self.retrying):
                return False
            self._publish(self.context.clock.now_ms(), LONG_MS)
            cm.run_measurement(
                entries,
                cm.MeasurementContext(
                    api=self.context.api,
                    capture=self.context.capture,
                    objects=self.context.objects,
                    bucket=self.context.bucket,
                    view_loader=self.context.view_loader,
                    clock=self.context.clock,
                    retrying=self.retrying,
                    pulse=self._pulse,
                    on_wait=self._pulse,
                    engine_commit=self.context.commit,
                    work_dir=self.context.work_dir,
                    memory=cm.PeakMemory(),
                ),
            )
        except _MeasurementStoppedError:
            return False
        except cm.MeasurementNotReadyError:
            # Sin definiciones con las que medir, no es un fallo: vuelve a intentarlo después.
            self._measurement_tried = False
            return False
        except cm.MeasurementError as error:
            self._error(error.code)
            return False
        except SeriesExclusionError as error:
            for _item in error.exclusions:
                self._error("dataset_excluded")
            return False
        except SeriesError as error:
            self._error("out_of_memory" if error.code == "out_of_memory" else "internal")
            return False
        except StorageRejectedError:
            self._error("storage_rejected")
            return False
        except Exception as error:
            # Ya contado si es un fallo de la API o de R2 que `retry` no arregló; si no, es del
            # motor. No detiene el ciclo: la medición no es parte de ninguna búsqueda.
            if error_code(error) is None:
                self._error("internal")
            return False
        finally:
            se.set_pulse(self._search_pulse)
            self.tick(self.context.clock.now_ms())
        return True

    def wait(self, duration_ms: int) -> None:
        """Espera `duration_ms`, con el estado escrito entre medias. Con un actualizador, mira cada
        15 minutos si hay otra versión lista (`VersionChangedError`)."""
        slice_ms = SLEEP_SLICE_MS if self.context.current_version is None else VERSION_SLICE_MS
        now = self.context.clock.now_ms()
        end = now + duration_ms
        while now < end:
            self.tick(now)
            self._check_version()
            asleep = min(end - now, slice_ms)
            self._beat(asleep + GRACE_MS)
            self.context.sleep(asleep / 1000)
            now = self.context.clock.now_ms()

    def run(self, rounds: int | None = None) -> None:
        """Las vueltas, sin parar, o `rounds`. Un fallo que no se arregla solo sale de aquí, con
        el estado escrito, y también, sin fallo, una versión nueva lista entre búsquedas."""
        done = 0
        while rounds is None or done < rounds:
            try:
                ran = self.run_round()
                done += 1
                if not ran and (rounds is None or done < rounds):
                    self.wait(POLL_MS)
            except VersionChangedError:
                now = self.context.clock.now_ms()
                self._status(now)
                self._publish(now)
                return
            except Exception as error:
                now = self.context.clock.now_ms()
                if error_code(error) is None:
                    self.reporter.error("internal", now)
                self._status(now)
                self._publish(now)
                raise
