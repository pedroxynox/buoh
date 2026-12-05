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
(`buoh_research.report`).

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
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any, Final, Protocol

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
from buoh_research.replay import DataUnavailableError, Replayer, backtest_environment
from buoh_research.report import WEEK_MS, report_rule_errors, week_start, weekly_report
from buoh_research.retry import Retrying, error_code, retry
from buoh_research.series import SeriesError, SeriesExclusionError
from buoh_research.service import Clock, SearchOutcome, ServiceContext, run_registered_search
from buoh_research.status import Probe, StatusReporter
from buoh_research.storage import (
    ListedObject,
    ObjectReader,
    StorageRejectedError,
    StorageUnavailableError,
)
from buoh_research.study import ClosesStore, study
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


class CycleApi(Protocol):
    def datasets(self) -> Mapping[str, Any]: ...

    def search(self, search_id: str) -> Mapping[str, Any]: ...

    def register_search(self, spec: Mapping[str, Any]) -> tuple[Mapping[str, Any], bool]: ...

    def register_summary(
        self, search_id: str, summary: Mapping[str, Any]
    ) -> tuple[Mapping[str, Any], bool]: ...

    def register_backtest(self, body: Mapping[str, Any]) -> tuple[Mapping[str, Any], bool]: ...


class CycleBucket(Protocol):
    def put_if_absent(self, key: str, data: bytes) -> bool: ...

    def copy_if_absent(self, source_key: str, key: str) -> bool: ...

    def get(self, key: str, max_bytes: int) -> bytes: ...

    def list_prefix(self, prefix: str) -> tuple[ListedObject, ...]: ...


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


class VersionChangedError(Exception):
    """Hay otra versión lista y ninguna búsqueda en curso de la que corre sigue dentro de su tope:
    el ciclo sale."""


class DatasetsExcludedError(DataUnavailableError):
    """Un dataset del conjunto de la búsqueda quedó fuera: la búsqueda no corre, o, con su resumen
    ya registrado, no se repite."""


class SeriesUnavailableError(DataUnavailableError):
    """La serie de la búsqueda no se pudo armar (`SeriesError`): la búsqueda no corre."""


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

    # -- El estado, el registro y el informe

    def _error(self, code: str) -> None:
        self.reporter.error(code, self.context.clock.now_ms())

    def _sleep(self, seconds: float) -> None:
        self.tick(self.context.clock.now_ms())
        self.context.sleep(seconds)

    def _waiting(self) -> None:
        """Mientras espera un encargo de una búsqueda, el estado de cada hora sigue saliendo, y una
        repetición que espera su encargo avanza."""
        now = self.context.clock.now_ms()
        entry = self.journal.searches.get(self._search_id or "")
        if entry is not None and entry.replaying and entry.last_ms < now:
            self.journal.update(entry.search_id, last_ms=now)
        self.tick(now)

    def tick(self, now_ms: int) -> None:
        """Escribe el informe de cada semana que terminó y, si pasó una hora, el estado."""
        self._reports(now_ms)
        if self.reporter.due(now_ms):
            self._status(now_ms)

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
        self.reporter.started(search_id, started_ms, started_ms)
        spec = self._spec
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
            )
            entry = self.journal.searches.get(self._search_id or "")
            if entry is not None and not entry.done:
                self.journal.update(entry.search_id, candidates_evaluated=evaluated, last_ms=now_ms)
        self.tick(now_ms)

    def summarizing(self) -> None:
        self.reporter.stage("summary")

    def replaying(self, outcome: SearchOutcome) -> None:
        """Con su resumen registrado, la búsqueda queda terminada en el registro, para el informe
        semanal, y marcada para seguir su repetición si el motor se corta."""
        self.reporter.stage("summary")
        spec, search_id = self._spec, self._search_id
        if spec is None or search_id is None:
            return
        entry = self._finished_entry(spec, search_id, outcome, replaying=True)
        previous = self.journal.searches.get(search_id)
        if previous is not None and previous.replaying:
            # Al seguirla, conserva la última vez que avanzó su repetición.
            entry = replace(entry, last_ms=previous.last_ms)
        self.journal.searches[search_id] = entry
        self.journals.save(self.journal, self.context.clock.now_ms(), upload=True)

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
            self._error("out_of_memory" if error.code == "out_of_memory" else "internal")
            raise SeriesUnavailableError from None
        now = self.context.clock.now_ms()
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
        self.journal.searches[search_id] = self._finished_entry(
            spec, search_id, outcome, replaying=False
        )
        self.journals.save(self.journal, self.context.clock.now_ms(), upload=True)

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
        )
        self._spec, self._created = spec, False
        self._attempted.add(search_id)
        try:
            outcome = run_registered_search(spec, functools.partial(self._load, spec), context)
        except DatasetsExcludedError, SeriesUnavailableError:
            # No corrió: sale del registro si entró en este intento, y vuelve en la vuelta
            # siguiente si la agenda da la misma especificación. Después del resumen no llega
            # aquí: el servicio da la búsqueda por hecha.
            if self._created:
                self.journal.searches.pop(search_id, None)
                self.journals.save(self.journal, self.context.clock.now_ms(), upload=True)
            return False
        except ApiRejectedError, StorageRejectedError:
            # Ya contados: la búsqueda vuelve en la vuelta siguiente.
            return False
        finally:
            self.reporter.finished(self._measured)
            self._measured = 0
            self._search_id, self._spec, self._created = None, None, False
        self._finish(spec, search_id, outcome)
        return True

    def run_entry(self, entry: AgendaEntry, coverage: Mapping[str, Any]) -> bool:
        """Corre la búsqueda de `entry` si tiene datos y no está resumida. Dice si la corrió."""
        spec = compose_spec(entry, coverage)
        if spec is None:
            return False
        search_id = search_id_of(spec)
        if self.journal.done(search_id) or search_id in self._attempted:
            return False
        running = self.journal.searches.get(search_id)
        if running is not None and running.engine_commit != self.context.commit:
            # En curso con otro commit: la sigue esa versión, que no mezcla con esta.
            return False
        return self._run_spec(spec, search_id)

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
        """Si una búsqueda en curso de esta versión sigue dentro de su tope de 48 horas: hasta
        entonces, la versión no cambia (ADR-0023 §9). Pasado el tope, se resume con su punto de
        control al seguirla, o queda sin resumen."""
        now = self.context.clock.now_ms()
        return any(now <= entry.started_ms + se.MAX_SEARCH_MS for entry in self._own_running())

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
            self.tick(self.context.clock.now_ms())
        return ran

    # -- Las vueltas

    def run_round(self) -> bool:
        """Una vuelta a la agenda. Dice si corrió alguna búsqueda. Sigue las en curso antes que
        nada, antes de que el registro quite las que no avanzaron en 8 días, como las de un motor
        que estuvo parado."""
        self._attempted = set()
        ran = self.resume()
        self.tick(self.context.clock.now_ms())
        coverage = retry(self.context.api.datasets, self.retrying)
        for entry in self.agenda.entries:
            # Con otra versión lista, esta no empieza búsquedas: solo sigue las suyas.
            if self._newer_ready():
                self._check_version()
                break
            ran = self.run_entry(entry, coverage) or ran
            self.tick(self.context.clock.now_ms())
        return ran

    def wait(self, duration_ms: int) -> None:
        """Espera `duration_ms`, con el estado escrito entre medias. Con un actualizador, mira cada
        15 minutos si hay otra versión lista (`VersionChangedError`)."""
        slice_ms = SLEEP_SLICE_MS if self.context.current_version is None else VERSION_SLICE_MS
        now = self.context.clock.now_ms()
        end = now + duration_ms
        while now < end:
            self.tick(now)
            self._check_version()
            self.context.sleep(min(end - now, slice_ms) / 1000)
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
                self._status(self.context.clock.now_ms())
                return
            except Exception as error:
                now = self.context.clock.now_ms()
                if error_code(error) is None:
                    self.reporter.error("internal", now)
                self._status(now)
                raise
