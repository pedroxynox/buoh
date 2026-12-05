"""El encargo de la vista, del lado del motor (ADR-0024 §9, «Encargos», «Fallos» y «Las series
del motor»; precisión del PR 5a de ADR-0023 §14; contratos de dominio, «El encargo de la vista»).

La serie de una búsqueda necesita la vista de cada dataset de la captura (`buoh_research.view`),
que escribe `apps/backtest` en la unidad `buoh-backtest`, sin red ni credenciales, desde la caché
del motor. `ViewJobs.views` da la de los datasets de una secuencia de la captura, en su orden, como
`DatasetView` de la caché de las series (`buoh_research.cache`). De cada log:

1. toma de su índice, en la caché, la vista de los datasets que ya tiene, del primero en adelante.
   Cada dataset se nombra por la versión del motor de la búsqueda, el dataset y el nombre del
   anterior de su log, así que la vista de un dataset vale solo después de los mismos datasets y
   con el mismo `apps/backtest`. El final del log, por el nombre de su último dataset y el primer
   dataset del log siguiente;
2. pide lo que falta en encargos de como mucho `RESEARCH_VIEW_JOB_MAX_DATASETS` datasets, cada uno
   desde el estado con el que sigue el log después del anterior (`SavedLogView`), que guarda la
   caché, y con el final del log en el último. Deja un encargo a la vez, con su nombre, en
   `encargos/`, y espera su resultado en `resultados/`;
3. comprueba el resultado y cada parte entera al guardarla en la caché, y el estado por su SHA-256,
   y después escribe el índice y borra los archivos del resultado.

Un encargo interrumpido, como por el reinicio de las 04:00, se repite una vez; uno que falla de
otra forma, o que no tiene resultado en `JOB_DEADLINE_MS`, da `ViewJobError` con su código. Lo que
deja `buoh-backtest` es dato no confiable: un resultado que no cumple su contrato es `internal`, y
una parte que no es la de su nombre, `part_integrity_failed`.
"""

import hashlib
import json
import os
import shutil
import stat
from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Final, Protocol

from buoh_research import evaluator as ev
from buoh_research.cache import VIEW_FORMAT, DatasetView, SeriesCache, ViewPartRef
from buoh_research.contracts import canonical_json, load_validator
from buoh_research.datasets import MANIFEST_MAX_BYTES, DatasetRef, ObjectCache
from buoh_research.storage import ObjectReadError
from buoh_research.view import VIEW_PART_MAX_OBJECT_BYTES, ViewPartError

JOB_SCHEMA_VERSION: Final = "1.0.0"
#: Los datasets de un encargo, como mucho (`RESEARCH_VIEW_JOB_MAX_DATASETS`).
MAX_DATASETS: Final = 200
#: Un encargo o su resultado, en JCS, y un estado guardado, como mucho.
DOCUMENT_MAX_BYTES: Final = 1024 * 1024
STATE_MAX_BYTES: Final = 16 * 1024 * 1024
#: Cada cuánto mira el motor si está el resultado.
POLL_SECONDS: Final = 10.0
#: Lo que espera un resultado: el plazo de `buoh-backtest` (`RuntimeMaxSec=12h`) y una hora más.
JOB_DEADLINE_MS: Final = 13 * 3_600_000

JOBS: Final = "encargos"
RUNNING: Final = "en-curso"
RESULTS: Final = "resultados"
#: Donde el motor escribe cada encargo antes de ponerlo en `encargos/`, fuera de la unidad `.path`.
PREPARING: Final = "preparando"
#: Los estados guardados de la vista, que lee `buoh-backtest`, y el índice, que solo lee el motor.
STATES: Final = Path(VIEW_FORMAT) / "estados"
INDEX: Final = Path(VIEW_FORMAT) / "indice"


class Clock(Protocol):
    def now_ms(self) -> int: ...


class ViewJobError(Exception):
    """Un encargo que falló, con su código (`RESEARCH_VIEW_JOB_ERRORS`)."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code: Final = code


@dataclass(frozen=True, slots=True)
class _Entry:
    """La vista de un dataset en la caché: sus partes y el estado con el que sigue su log."""

    parts: tuple[ViewPartRef, ...]
    saved_sha256: str | None


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _manifest(ref: DatasetRef) -> dict[str, Any]:
    """El dataset como lo lleva un encargo (`ResearchDatasetManifest`)."""
    return {
        "dataset_id": ref.dataset_id,
        "sequence": ref.sequence,
        "log_number": ref.log_number,
        "first_segment": ref.first_segment,
        "last_segment": ref.last_segment,
        "manifest_key": ref.manifest_key,
        "manifest_document_sha256": ref.manifest_document_sha256,
        "manifest_object_bytes_sha256": ref.manifest_object_bytes_sha256,
    }


def _write_atomic(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_name(f"{path.name}.{os.getpid()}.parcial")
    try:
        partial.write_bytes(data)
        partial.replace(path)
    finally:
        partial.unlink(missing_ok=True)


def _read_capped(path: Path, max_bytes: int) -> bytes | None:
    """Los bytes de un archivo normal, hasta `max_bytes`; `None` si no está, no es un archivo
    normal o pasa del tope. Lo abre sin seguir un enlace y lee como mucho un byte más que el tope,
    así que un archivo que cambia entre medias no le hace leer más."""
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    with os.fdopen(descriptor, "rb") as file:
        if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
            return None
        data = file.read(max_bytes + 1)
    return data if len(data) <= max_bytes else None


def _remove(path: Path) -> None:
    """Quita un archivo, un enlace o una carpeta que no debería estar ahí."""
    if path.is_dir() and not path.is_symlink():
        shutil.rmtree(path, ignore_errors=True)
    else:
        path.unlink(missing_ok=True)


def _canonical_document(data: bytes) -> Any:
    """El documento de `data`, si es su JCS; si no, `None`."""
    try:
        value = json.loads(data.decode("utf-8", errors="strict"))
        return value if canonical_json(value) == data else None
    except UnicodeDecodeError, ValueError, TypeError, OverflowError:
        return None


def result_rule_errors(result: Mapping[str, Any]) -> list[str]:
    """Las reglas de `ResearchViewJobResult` que no están en su JSON Schema."""
    errors: list[str] = []
    failed = result["status"] == "failed"
    if failed != (result["error_code"] is not None):
        errors.append("Solo un encargo fallido lleva su código.")
    if failed and (result["datasets"] or result["end_parts"] is not None):
        errors.append("Un encargo fallido no da partes.")
    lists = [item["parts"] for item in result["datasets"]]
    if result["end_parts"] is not None:
        lists.append(result["end_parts"])
    if any(part["part_index"] != index for parts in lists for index, part in enumerate(parts)):
        errors.append("Las partes van en orden, desde 0.")
    return errors


def _logs(refs: Sequence[DatasetRef]) -> Iterator[list[DatasetRef]]:
    """Los datasets de cada log, en su orden."""
    current: list[DatasetRef] = []
    for ref in refs:
        if current and ref.log_number != current[-1].log_number:
            yield current
            current = []
        current.append(ref)
    if current:
        yield current


@dataclass
class ViewJobs:
    """Los encargos de la vista en `folder`, la carpeta que comparten el motor y `buoh-backtest`,
    con la caché del motor en `cache_root` (la de `ObjectCache` y `SeriesCache`). `version` es la
    versión del motor de la búsqueda, el commit de `main` de esa versión instalada, que puede no ser
    la más nueva si la búsqueda sigue de un punto de control (ADR-0024 §9). `on_wait`, si está, se
    llama en cada espera, para que el ciclo escriba su estado (ADR-0023 §10)."""

    folder: Path
    cache_root: Path
    version: str
    clock: Clock
    sleep: Callable[[float], None]
    on_wait: Callable[[], None] | None = None
    series: SeriesCache = field(init=False)
    objects: ObjectCache = field(init=False)

    def __post_init__(self) -> None:
        self.series = SeriesCache(self.cache_root)
        self.objects = ObjectCache(self.cache_root)
        self._job_validator = load_validator("research-view-job")
        self._result_validator = load_validator("research-view-job-result")

    # -- La caché y su índice

    def _key(self, **fields: Any) -> str:
        return _sha256(canonical_json({"version": self.version, **fields}))

    def _index_path(self, key: str) -> Path:
        return self.cache_root / INDEX / f"{key}.json"

    def _state_path(self, sha256: str) -> Path:
        return self.cache_root / STATES / f"{sha256}.json"

    def _entry(self, key: str, *, state: bool) -> _Entry | None:
        """La entrada del índice, si sus partes, y su estado si lo lleva, siguen en la caché."""
        data = _read_capped(self._index_path(key), DOCUMENT_MAX_BYTES)
        document = None if data is None else _canonical_document(data)
        if not isinstance(document, dict) or not isinstance(document.get("parts"), list):
            return None
        try:
            parts = tuple(ViewPartRef(*item) for item in document["parts"])
            if not all(self.series.has_view_part(part) for part in parts):
                return None
        except TypeError, ValueError:
            return None
        saved = document.get("saved_sha256")
        if saved is not None and not isinstance(saved, str):
            return None
        if state and (saved is None or not self._state_path(saved).is_file()):
            return None
        return _Entry(parts, saved)

    def _save_entry(self, key: str, entry: _Entry) -> None:
        document: dict[str, Any] = {
            "parts": [
                [part.object_sha256, part.logical_sha256, part.row_count] for part in entry.parts
            ]
        }
        if entry.saved_sha256 is not None:
            document["saved_sha256"] = entry.saved_sha256
        _write_atomic(self._index_path(key), canonical_json(document))

    def _profile(self, ref: DatasetRef) -> ev.EvaluatorProfile:
        """El perfil del manifiesto del dataset, ya verificado en la caché de objetos."""
        try:
            manifest = json.loads(self.objects.get(ref.manifest_key, MANIFEST_MAX_BYTES))
        except ObjectReadError:
            raise ViewJobError("part_integrity_failed") from None
        core = manifest["manifest_core"]
        return ev.EvaluatorProfile(
            id=core["quality_profile_id"], sha256=core["quality_profile_sha256"]
        )

    # -- La vista de una secuencia

    def views(self, refs: Sequence[DatasetRef]) -> tuple[DatasetView, ...]:
        """La vista de los datasets de una secuencia de la captura, en el orden del conjunto de la
        búsqueda: cada log desde su segmento 0. Los del final de un log van con su último dataset;
        el último log de la serie termina sin final, como en `apps/backtest`."""
        if len({ref.sequence for ref in refs}) > 1:
            raise ValueError("La vista se pide de una secuencia a la vez.")
        logs = list(_logs(refs))
        views: list[DatasetView] = []
        for index, log in enumerate(logs):
            following = logs[index + 1][0] if index + 1 < len(logs) else None
            entries, end = self._log(log, following)
            for position, (ref, entry) in enumerate(zip(log, entries, strict=True)):
                parts = entry.parts + (end if position == len(log) - 1 else ())
                views.append(DatasetView(ref.sequence, ref.log_number, self._profile(ref), parts))
        return tuple(views)

    def _log(
        self, log: Sequence[DatasetRef], following: DatasetRef | None
    ) -> tuple[list[_Entry], tuple[ViewPartRef, ...]]:
        keys: list[str] = []
        previous: str | None = None
        for ref in log:
            previous = self._key(previous=previous, dataset=_manifest(ref))
            keys.append(previous)
        end_key = (
            None
            if following is None
            else self._key(end_of=keys[-1], next_log_first=_manifest(following))
        )
        entries: list[_Entry] = []
        for key in keys:
            entry = self._entry(key, state=True)
            if entry is None:
                break
            entries.append(entry)
        end: _Entry | None = None
        if end_key is not None and len(entries) == len(log):
            end = self._entry(end_key, state=False)
        while len(entries) < len(log) or (end_key is not None and end is None):
            start = len(entries)
            chunk = list(log[start : start + MAX_DATASETS])
            last = start + len(chunk) == len(log)
            resume = None
            if start > 0:
                resume = {
                    "saved_sha256": entries[-1].saved_sha256,
                    "dataset": _manifest(log[start - 1]),
                }
            job = {
                "schema_version": JOB_SCHEMA_VERSION,
                "version": self.version,
                "resume": resume,
                "datasets": [_manifest(ref) for ref in chunk],
                "next_log_first": _manifest(following) if last and following is not None else None,
            }
            result, files = self._run(job)
            # Lo que deja buoh-backtest se borra también si no entra en la caché: con el mismo
            # encargo, la vuelta siguiente lo pide otra vez.
            try:
                datasets = zip(keys[start : start + len(chunk)], result["datasets"], strict=True)
                for key, item in datasets:
                    entry = _Entry(self._parts(item["parts"], files), self._state(item, files))
                    self._save_entry(key, entry)
                    entries.append(entry)
                if job["next_log_first"] is not None and end_key is not None:
                    end = _Entry(self._parts(result["end_parts"], files), None)
                    self._save_entry(end_key, end)
            finally:
                self._discard(files)
        return entries, () if end is None else end.parts

    # -- Las partes y los estados de un resultado

    def _parts(
        self, parts: Sequence[Mapping[str, Any]], files: list[Path]
    ) -> tuple[ViewPartRef, ...]:
        refs: list[ViewPartRef] = []
        for part in parts:
            ref = ViewPartRef(part["object_sha256"], part["logical_sha256"], part["row_count"])
            path = self.folder / RESULTS / f"{ref.object_sha256}.ndjson.gz"
            files.append(path)
            # Se comprueba entera también si la caché ya la tiene: así lo que guarda el índice, su
            # NDJSON y sus filas, es lo de esa parte y no solo lo que dice el resultado.
            data = _read_capped(path, VIEW_PART_MAX_OBJECT_BYTES)
            if data is None or len(data) != part["object_bytes"]:
                raise ViewJobError("part_integrity_failed")
            try:
                self.series.add_view_part(data, ref)
            except ViewPartError:
                raise ViewJobError("part_integrity_failed") from None
            refs.append(ref)
        return tuple(refs)

    def _state(self, item: Mapping[str, Any], files: list[Path]) -> str:
        sha256 = item["saved_sha256"]
        path = self.folder / RESULTS / f"{sha256}.estado.json"
        files.append(path)
        target = self._state_path(sha256)
        if not target.is_file():
            data = _read_capped(path, STATE_MAX_BYTES)
            if data is None or len(data) != item["saved_bytes"] or _sha256(data) != sha256:
                raise ViewJobError("part_integrity_failed")
            _write_atomic(target, data)
        return str(sha256)

    def _discard(self, files: Sequence[Path]) -> None:
        for path in files:
            _remove(path)

    # -- Un encargo

    def _run(self, job: Mapping[str, Any]) -> tuple[dict[str, Any], list[Path]]:
        """Deja el encargo, espera su resultado y lo comprueba. Da el resultado y la lista de los
        archivos que hay que borrar después de guardarlo, que empieza por el propio resultado."""
        data = canonical_json(job)
        if self._job_validator.errors(job) or len(data) > DOCUMENT_MAX_BYTES:
            raise ValueError("El motor armó un encargo que no cumple su contrato.")
        sha256 = _sha256(data)
        retried = False
        while True:
            result = self._wait(sha256, data)
            path = self.folder / RESULTS / f"{sha256}.json"
            if result["status"] == "completed":
                self._check(job, result)
                return result, [path]
            _remove(path)
            if result["error_code"] == "interrupted" and not retried:
                retried = True
                continue
            raise ViewJobError(result["error_code"])

    def _check(self, job: Mapping[str, Any], result: Mapping[str, Any]) -> None:
        """Un resultado completo da cada dataset del encargo, en orden, y su final si lo pedía."""
        ids = [item["dataset_id"] for item in job["datasets"]]
        if [item["dataset_id"] for item in result["datasets"]] != ids or (
            (result["end_parts"] is None) != (job["next_log_first"] is None)
        ):
            _remove(self.folder / RESULTS / f"{result['job_sha256']}.json")
            raise ViewJobError("internal")

    def _wait(self, sha256: str, data: bytes) -> dict[str, Any]:
        """El resultado del encargo: el que ya está, o el que deja `buoh-backtest` después de
        dejarle el encargo."""

        def valid(document: dict[str, Any]) -> bool:
            return not self._result_validator.errors(document) and not result_rule_errors(document)

        return wait_for_result(
            self.folder,
            sha256,
            data,
            clock=self.clock,
            sleep=self.sleep,
            on_wait=self.on_wait,
            valid=valid,
            error=ViewJobError,
        )


def wait_for_result(
    folder: Path,
    sha256: str,
    data: bytes,
    *,
    clock: Clock,
    sleep: Callable[[float], None],
    on_wait: Callable[[], None] | None,
    valid: Callable[[dict[str, Any]], bool],
    error: Callable[[str], Exception],
) -> dict[str, Any]:
    """El resultado del encargo `data`, de nombre `sha256`, en la carpeta `folder` que comparten
    el motor y `buoh-backtest`: el que ya está, o el que deja `buoh-backtest` después de dejarle
    el encargo. Sirve para el de la vista y para el de la repetición (PR 5d de ADR-0024 §12). Sin
    resultado en `JOB_DEADLINE_MS`, da `error("timeout")`; con uno que no es JCS, no cumple `valid`
    o es de otro encargo, `error("internal")`."""
    name = f"{sha256}.json"
    result_path = folder / RESULTS / name
    if not result_path.exists():
        leave_job(folder, name, data)
    deadline = clock.now_ms() + JOB_DEADLINE_MS
    while not result_path.exists():
        if clock.now_ms() >= deadline:
            for item in (JOBS, RUNNING):
                _remove(folder / item / name)
            raise error("timeout")
        if on_wait is not None:
            on_wait()
        sleep(POLL_SECONDS)
    raw = _read_capped(result_path, DOCUMENT_MAX_BYTES)
    document = None if raw is None else _canonical_document(raw)
    if not isinstance(document, dict) or not valid(document) or document["job_sha256"] != sha256:
        _remove(result_path)
        raise error("internal")
    return document


def leave_job(folder: Path, name: str, data: bytes) -> None:
    """Deja el encargo en `encargos/`, salvo si ya está o en curso, como el que dejó un motor que
    se cortó: `buoh-backtest` puede estar escribiendo ya sus partes. Si no, quita los encargos que
    no son este y, si no hay ninguno en curso, los restos de resultados anteriores: el motor deja
    un encargo a la vez."""
    jobs, running, results = (folder / item for item in (JOBS, RUNNING, RESULTS))
    if (jobs / name).exists() or (running / name).exists():
        return
    # El resultado pudo llegar entre medias: `buoh-backtest` lo escribe antes de vaciar
    # `en-curso/`, así que con él aquí no se borra nada.
    if (results / name).exists():
        return
    for path in jobs.iterdir():
        _remove(path)
    if not any(running.iterdir()):
        for path in results.iterdir():
            _remove(path)
    preparing = folder / PREPARING / name
    preparing.parent.mkdir(parents=True, exist_ok=True)
    preparing.write_bytes(data)
    preparing.replace(jobs / name)
