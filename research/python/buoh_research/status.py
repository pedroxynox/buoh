"""El estado de cada hora (`ResearchEngineStatus`; ADR-0023 §8, §10 y §11; PR 4d3b de su §14).

Cada hora, el motor escribe en `estado/estados/` de `buoh-investigacion`, con su SHA-256 por nombre
(ADR-0023 §7; PR 6a de su §14), su versión; la búsqueda en curso, con su etapa, la serie y sus
candidatas evaluadas; las candidatas que midió en la última hora; su último punto de control; el
disco de su carpeta de estado; la memoria anónima de su cgroup y su tope (`anon` de `memory.stat` y
`memory.max`, ADR-0023 §11); los datasets que dejó fuera, con su código (ADR-0023 §4); y los errores
desde el estado anterior, por su código. Un proceso que el kernel mató por memoria (`oom_kill` de
`memory.events`) cuenta como `out_of_memory`.

Nunca lleva un mensaje, una variable del entorno, una línea de comandos, una dirección ni una
credencial: solo códigos de listas cerradas, números, fechas UTC y hashes (ADR-0023 §5). La última
comprobación del actualizador (`last_update`) la deja el actualizador del VPS en su carpeta
(`buoh_research.updater.last_update`), con otro usuario: el estado la toma tal cual solo si cumple
sus reglas y no es posterior a su hora, y si no, o fuera del VPS, va `null`.

El motor no usa hilos, porque crea sus procesos con `fork` (`buoh_research.search`): el estado se
escribe cuando el ciclo tiene el control, después de cada lote, antes de cada espera y entre las
entradas de la agenda. Un lote largo, como armar los grupos de una serie de un año, puede
retrasarlo. Un fallo al escribir se cuenta y no corta nada: los errores siguen para el siguiente.
"""

import hashlib
import itertools
import shutil
from collections import deque
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final, Protocol

from buoh_research.contracts import canonical_json, load_validator
from buoh_research.datasets import DatasetExclusion
from buoh_research.service import utc_text
from buoh_research.storage import StorageUnavailableError
from buoh_research.view import instant_ms

PREFIX: Final = "estado/"
#: Los estados, con su SHA-256 por nombre, aparte de los puntos de control, el registro del ciclo y
#: los diagnósticos, para que la API encuentre el último sin leer los demás (PR 6a de ADR-0023 §14).
STATUS_PREFIX: Final = PREFIX + "estados/"
HOUR_MS: Final = 3_600_000
DOCUMENT_MAX_BYTES: Final = 1024 * 1024
MAX_EXCLUDED: Final = 1000
#: Los códigos del actualizador de cada resultado: ninguno, o uno de su clase (ADR-0023 §9).
UPDATE_CODES: Final[Mapping[str, frozenset[str] | None]] = {
    "installed": None,
    "unchanged": None,
    "rejected": frozenset(
        {"checks_not_passed", "not_first_parent_descendant", "not_merged_by_owner"}
    ),
    "failed": frozenset({"build_failed", "github_unavailable", "tests_failed"}),
}


class Probe(Protocol):
    def disk(self) -> tuple[int, int]:
        """Los bytes usados y los totales del disco del motor."""
        ...

    def memory(self) -> tuple[int, int, int]:
        """La memoria anónima del servicio, su tope y los procesos que el kernel mató por memoria
        desde que arrancó su cgroup."""
        ...


class SystemProbe:
    """El disco de `disk_path` y la memoria del cgroup v2 del proceso, de `/proc` y
    `/sys/fs/cgroup`. Lo que no puede leer cuenta como 0."""

    def __init__(
        self,
        disk_path: Path,
        proc: Path = Path("/proc"),
        cgroup_root: Path = Path("/sys/fs/cgroup"),
    ) -> None:
        self._disk_path: Final = disk_path
        self._proc: Final = proc
        self._cgroup_root: Final = cgroup_root

    def disk(self) -> tuple[int, int]:
        try:
            usage = shutil.disk_usage(self._disk_path)
        except OSError:
            return 0, 0
        return usage.used, usage.total

    def _cgroup(self) -> Path | None:
        try:
            lines = (self._proc / "self" / "cgroup").read_text(encoding="ascii").splitlines()
        except OSError, UnicodeDecodeError:
            return None
        for line in lines:
            if line.startswith("0::/"):
                relative = line.removeprefix("0::/").strip()
                if ".." in relative.split("/"):
                    return None
                return self._cgroup_root / relative
        return None

    def _keyed(self, path: Path, key: str) -> int:
        try:
            for line in path.read_text(encoding="ascii").splitlines():
                name, _, value = line.partition(" ")
                if name == key and value.strip().isdigit():
                    return int(value)
        except OSError, UnicodeDecodeError:
            pass
        return 0

    def _total(self) -> int:
        try:
            for line in (self._proc / "meminfo").read_text(encoding="ascii").splitlines():
                parts = line.split()
                if len(parts) == 3 and parts[0] == "MemTotal:" and parts[1].isdigit():
                    return int(parts[1]) * 1024
        except OSError, UnicodeDecodeError:
            pass
        return 0

    def memory(self) -> tuple[int, int, int]:
        cgroup = self._cgroup()
        if cgroup is None:
            return 0, self._total(), 0
        anon = self._keyed(cgroup / "memory.stat", "anon")
        try:
            limit = (cgroup / "memory.max").read_text(encoding="ascii").strip()
        except OSError, UnicodeDecodeError:
            limit = "max"
        maximum = int(limit) if limit.isdigit() else self._total()
        return anon, maximum, self._keyed(cgroup / "memory.events", "oom_kill")


class StatusBucket(Protocol):
    def put_if_absent(self, key: str, data: bytes) -> bool: ...


@dataclass(slots=True)
class _Search:
    search_id: str
    started_ms: int
    stage: str
    role: str
    evaluated: int


def update_errors(update: Mapping[str, Any]) -> list[str]:
    """Las reglas de `last_update`: solo una versión instalada lleva su commit, y un rechazo o un
    fallo, su código de su clase."""
    errors: list[str] = []
    codes = UPDATE_CODES.get(update["result"], frozenset())
    if (update["result"] == "installed") != (update["commit"] is not None):
        errors.append("last_update.commit")
    if (update["code"] is None) != (codes is None) or (
        codes is not None and update["code"] not in codes
    ):
        errors.append("last_update.code")
    return errors


def status_rule_errors(status: Mapping[str, Any]) -> list[str]:
    """Las reglas entre campos de `researchEngineStatusSchema` que el motor puede romper, sobre un
    estado que ya cumple su JSON Schema: las rutas de lo que no cumple."""
    errors: list[str] = []
    if status["disk"]["used_bytes"] > status["disk"]["total_bytes"]:
        errors.append("disk")
    update = status["last_update"]
    if update is not None:
        errors.extend(update_errors(update))
    excluded = [item["dataset_id"] for item in status["excluded_datasets"]]
    if any(earlier >= later for earlier, later in itertools.pairwise(excluded)):
        errors.append("excluded_datasets")
    codes = [item["code"] for item in status["errors"]]
    if any(earlier >= later for earlier, later in itertools.pairwise(codes)):
        errors.append("errors")
    written = instant_ms(status["written_at_utc"])
    times = [
        ("search", None if status["search"] is None else status["search"]["started_at_utc"]),
        ("last_checkpoint_utc", status["last_checkpoint_utc"]),
        ("last_update", None if update is None else update["checked_at_utc"]),
        *(("errors", item["last_at_utc"]) for item in status["errors"]),
    ]
    for name, value in times:
        if value is not None and instant_ms(value) > written:
            errors.append(name)
    return errors


class StatusReporter:
    """Lo que el motor sabe para su estado, y su escritura en `estado/estados/`."""

    def __init__(
        self,
        bucket: StatusBucket,
        probe: Probe,
        engine_version: str,
        *,
        last_update: Callable[[], Mapping[str, Any] | None] | None = None,
    ) -> None:
        self._bucket: Final = bucket
        self._probe: Final = probe
        self._engine_version: Final = engine_version
        self._last_update: Final = last_update
        self._errors: dict[str, tuple[int, int]] = {}
        self._excluded: dict[str, str] = {}
        self._search: _Search | None = None
        self._checkpoint_ms: int | None = None
        # Las candidatas medidas desde que arrancó el motor, en las búsquedas terminadas y en la en
        # curso, y su total en algunas horas, para las de la última hora.
        self._measured_total = 0
        self._current = 0
        self._samples: deque[tuple[int, int]] = deque()
        self._latest_ms = 0
        self._oom_kills: int | None = None
        self.written_ms: int | None = None

    def _seen(self, ms: int) -> None:
        self._latest_ms = max(self._latest_ms, ms)

    def _sample(self, now_ms: int) -> None:
        self._samples.append((now_ms, self._measured_total + self._current))

    def start(self, now_ms: int) -> None:
        """El motor arranca: lo medido en la última hora cuenta desde aquí."""
        self._seen(now_ms)
        self._sample(now_ms)

    def error(self, code: str, now_ms: int) -> None:
        count, _last = self._errors.get(code, (0, 0))
        self._errors[code] = (count + 1, now_ms)
        self._seen(now_ms)

    def datasets(self, checked: Mapping[str, str | None]) -> None:
        """El resultado de comprobar unos datasets: su código si quedó fuera, o `None`."""
        for dataset_id, code in checked.items():
            if code is None:
                self._excluded.pop(dataset_id, None)
            else:
                self._excluded[dataset_id] = code

    def exclusions(self, verified: list[str], excluded: tuple[DatasetExclusion, ...]) -> None:
        checked: dict[str, str | None] = dict.fromkeys(verified)
        checked.update({item.dataset_id: item.code for item in excluded})
        self.datasets(checked)

    def started(self, search_id: str, started_ms: int, now_ms: int) -> None:
        self._search = _Search(search_id, started_ms, "study", "market", 0)
        self._checkpoint_ms = None
        self._seen(max(started_ms, now_ms))

    def progress(
        self,
        now_ms: int,
        *,
        role: str,
        stage: str,
        evaluated: int,
        measured: int,
        checkpoint_ms: int | None,
    ) -> None:
        """Lo que va de la búsqueda en curso: `measured` son las que midió en este proceso."""
        if self._search is not None:
            self._search.role, self._search.stage, self._search.evaluated = role, stage, evaluated
        self._checkpoint_ms = checkpoint_ms
        self._current = measured
        self._seen(now_ms)
        self._sample(now_ms)

    def stage(self, stage: str) -> None:
        if self._search is not None:
            self._search.stage = stage

    def finished(self, measured: int) -> None:
        """La búsqueda en curso terminó o se cortó, con `measured` candidatas medidas."""
        self._measured_total += measured
        self._current = 0
        self._search = None
        self._checkpoint_ms = None

    def _per_hour(self, now_ms: int) -> int:
        """Lo medido desde la última muestra de hace una hora o más o, si no hay, desde que
        arrancó."""
        while len(self._samples) > 1 and self._samples[1][0] <= now_ms - HOUR_MS:
            self._samples.popleft()
        base = self._samples[0][1] if self._samples else 0
        return max(0, self._measured_total + self._current - base)

    def _update(self, now_ms: int) -> dict[str, Any] | None:
        """La última comprobación del actualizador, si cumple las reglas del estado y no es
        posterior a `now_ms`: la escribe otro usuario, y una hora adelantada no mueve la del
        estado."""
        update = None if self._last_update is None else self._last_update()
        if update is None:
            return None
        document = dict(update)
        try:
            if instant_ms(document["checked_at_utc"]) > now_ms or update_errors(document):
                return None
        except KeyError, TypeError, ValueError:
            return None
        return document

    def document(self, now_ms: int) -> dict[str, Any]:
        written = max(now_ms, self._latest_ms)
        update = self._update(written)
        anon, maximum, oom_kills = self._probe.memory()
        if self._oom_kills is not None and oom_kills > self._oom_kills:
            count, _last = self._errors.get("out_of_memory", (0, 0))
            self._errors["out_of_memory"] = (count + oom_kills - self._oom_kills, written)
        self._oom_kills = oom_kills
        used, total = self._probe.disk()
        search = self._search
        return {
            "candidates_per_hour": self._per_hour(written),
            "disk": {"total_bytes": total, "used_bytes": min(used, total)},
            "engine_version": self._engine_version,
            "errors": [
                {"code": code, "count": count, "last_at_utc": utc_text(last)}
                for code, (count, last) in sorted(self._errors.items())
            ][:100],
            "excluded_datasets": [
                {"code": code, "dataset_id": dataset_id}
                for dataset_id, code in sorted(self._excluded.items())
            ][:MAX_EXCLUDED],
            # Un punto de control con la hora adelantada, si el reloj retrocedió, va con la del
            # estado, que no cuenta nada posterior a la suya.
            "last_checkpoint_utc": None
            if self._checkpoint_ms is None
            else utc_text(min(self._checkpoint_ms, written)),
            "last_update": update,
            "memory": {"anon_bytes": anon, "max_bytes": maximum},
            "schema_version": "1.0.0",
            "search": None
            if search is None
            else {
                "candidates_evaluated": search.evaluated,
                "role": search.role,
                "search_id": search.search_id,
                "stage": search.stage,
                "started_at_utc": utc_text(search.started_ms),
            },
            "written_at_utc": utc_text(written),
        }

    def due(self, now_ms: int) -> bool:
        return self.written_ms is None or now_ms - self.written_ms >= HOUR_MS

    def write(self, now_ms: int) -> bool:
        """Escribe el estado en `estado/estados/`. Si lo escribe, los errores vuelven a contar desde
        0."""
        document = self.document(now_ms)
        errors = load_validator("research-engine-status").errors(document)
        rules = [] if errors else status_rule_errors(document)
        data = canonical_json(document)
        if errors or rules or len(data) > DOCUMENT_MAX_BYTES:
            raise ValueError("El estado no es un ResearchEngineStatus.")
        try:
            self._bucket.put_if_absent(STATUS_PREFIX + hashlib.sha256(data).hexdigest(), data)
        except StorageUnavailableError as error:
            self.error(error.code, instant_ms(document["written_at_utc"]))
            return False
        self._errors.clear()
        self.written_ms = instant_ms(document["written_at_utc"])
        return True
