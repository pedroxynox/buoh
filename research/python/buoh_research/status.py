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

Para la nota de cada minuto (`buoh_research.note`; ADR-0027 §2), el mismo objeto sabe también las
fases de la búsqueda en curso, con su hora, el presupuesto de cada serie y los errores de la última
hora, y los da en el parte (`StatusReporter.parte`), que el ciclo deja para el proceso de las
notas.
"""

import hashlib
import itertools
from collections import deque
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Final, Protocol

from buoh_research.contracts import canonical_json, load_validator
from buoh_research.datasets import DatasetExclusion
from buoh_research.note import MAX_ERROR_TIMES, Probe, phase_rank, update_errors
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


class StatusBucket(Protocol):
    def put_if_absent(self, key: str, data: bytes) -> bool: ...


@dataclass(slots=True)
class _Search:
    search_id: str
    started_ms: int
    stage: str
    role: str
    evaluated: int
    # Para la nota (ADR-0027 §2): las fases empezadas, con su serie y su hora, y el presupuesto y
    # lo evaluado de cada serie, en el orden de la especificación.
    phases: list[tuple[str, str | None, int]] = field(default_factory=list)
    series: list[tuple[str, int]] = field(default_factory=list)
    evaluated_by_role: dict[str, int] = field(default_factory=dict)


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
        # Para la nota: la hora de cada error, de la última hora como mucho, la de la última vez
        # que el ciclo empezó a registrar una búsqueda y las fases que dejó el parte anterior.
        self._recent: dict[str, deque[int]] = {}
        self._registering_ms: int | None = None
        self._restored: tuple[str, int, list[tuple[str, str | None, int]]] | None = None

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
        self._recent.setdefault(code, deque(maxlen=MAX_ERROR_TIMES)).append(now_ms)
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

    def registering(self, now_ms: int) -> None:
        """El ciclo empieza a registrar una búsqueda: la hora de su fase `registration`."""
        self._registering_ms = now_ms
        self._seen(now_ms)

    def started(
        self,
        search_id: str,
        started_ms: int,
        now_ms: int,
        *,
        budgets: Sequence[tuple[str, int]] = (),
    ) -> None:
        """La búsqueda empieza o sigue, con el presupuesto de cada serie. Si es la del parte
        anterior, como tras un reinicio, conserva sus fases, con sus horas."""
        self._search = _Search(search_id, started_ms, "study", "market", 0, series=list(budgets))
        self._checkpoint_ms = None
        restored = self._restored
        self._restored = None
        if restored is not None and restored[:2] == (search_id, started_ms):
            self._search.phases = list(restored[2])
            self._seen(max(at for _phase, _role, at in restored[2]))
        else:
            registered = now_ms if self._registering_ms is None else self._registering_ms
            self._search.phases = [("registration", None, registered)]
        self._registering_ms = None
        self._seen(max(started_ms, now_ms))

    def confirming(
        self,
        search_id: str,
        started_ms: int,
        summarized_ms: int,
        now_ms: int,
        *,
        budgets: Sequence[tuple[str, int]] = (),
        evaluated: Mapping[str, int] | None = None,
    ) -> None:
        """Empieza o sigue la confirmación en ticks de una búsqueda ya resumida (ADR-0033 §8; PR 4b
        de su §9): la búsqueda, con su hora de inicio, su presupuesto y lo evaluado de cada serie,
        y las fases que se saben de ella, su registro a su hora de inicio y su resumen a la de su
        fin, y después la confirmación. Las de en medio no se saben, y no se escriben. Si es la
        del parte anterior, como tras un reinicio, conserva sus fases."""
        self.started(search_id, started_ms, now_ms, budgets=budgets)
        search = self._search
        assert search is not None
        if not any(phase == "summary" for phase, _role, _at in search.phases):
            search.phases = [
                ("registration", None, started_ms),
                ("summary", None, max(summarized_ms, started_ms)),
            ]
        if evaluated is not None:
            search.evaluated_by_role = dict(evaluated)
        search.stage = "summary"
        self.phase("confirmation", None, now_ms)

    def phase(self, phase: str, role: str | None, now_ms: int) -> None:
        """Empieza una fase de la búsqueda en curso. Una que no va después de la última, como las
        que la búsqueda vuelve a recorrer al seguir de un punto de control, no cuenta."""
        search = self._search
        if search is None:
            return
        roles = [role for role, _budget in search.series]
        rank = phase_rank(phase, role, roles)
        if rank is None:
            return
        if search.phases:
            last_phase, last_role, last_ms = search.phases[-1]
            last = phase_rank(last_phase, last_role, roles)
            if last is not None and rank <= last:
                return
            now_ms = max(now_ms, last_ms)
        search.phases.append((phase, role, now_ms))
        self._seen(now_ms)

    def restore(self, parte: Mapping[str, Any] | None) -> None:
        """Las fases de la búsqueda del parte anterior, si las tiene, para seguirla con la misma
        hora de inicio. Si vuelve a empezar, como sin punto de control, empieza sin ellas."""
        try:
            search = None if parte is None else parte["search"]
            if search is None:
                return
            phases = [
                (item["phase"], item["role"], instant_ms(item["started_at_utc"]))
                for item in search["phases"]
            ]
            search_id = search["search_id"]
            started_ms = instant_ms(search["started_at_utc"])
        except KeyError, TypeError, ValueError:
            return
        if (
            isinstance(search_id, str)
            and phases
            and all(
                isinstance(phase, str) and (role is None or isinstance(role, str))
                for phase, role, _at in phases
            )
        ):
            self._restored = (search_id, started_ms, phases)

    def progress(
        self,
        now_ms: int,
        *,
        role: str,
        stage: str,
        evaluated: int,
        measured: int,
        checkpoint_ms: int | None,
        evaluated_by_role: Mapping[str, int] | None = None,
    ) -> None:
        """Lo que va de la búsqueda en curso: `measured` son las que midió en este proceso, y
        `evaluated_by_role`, las evaluadas de cada serie empezada."""
        if self._search is not None:
            self._search.role, self._search.stage, self._search.evaluated = role, stage, evaluated
            if evaluated_by_role is not None:
                self._search.evaluated_by_role = dict(evaluated_by_role)
        self._checkpoint_ms = checkpoint_ms
        self._current = measured
        self._seen(now_ms)
        self._sample(now_ms)

    def stage(self, stage: str) -> None:
        if self._search is not None:
            self._search.stage = stage

    def evaluated(self, by_role: Mapping[str, int]) -> None:
        """Las evaluadas de cada serie, como las cuenta un resumen."""
        if self._search is not None:
            self._search.evaluated_by_role = dict(by_role)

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

    def parte(self, now_ms: int, agenda: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
        """Lo que el proceso de las notas necesita del ciclo (`buoh_research.note`): la búsqueda
        en curso, con sus fases y el presupuesto de cada serie; las candidatas medidas desde que
        arrancó; el último punto de control y la última comprobación del actualizador; los datasets
        que dejó fuera; la agenda; y la hora de cada error de la última hora, por su código."""
        self._seen(now_ms)
        latest = self._latest_ms
        update = self._update(latest)
        search = self._search
        for times in self._recent.values():
            while times and times[0] <= latest - HOUR_MS:
                times.popleft()
        return {
            "agenda": [dict(item) for item in agenda],
            "engine_version": self._engine_version,
            "errors": {code: list(times) for code, times in sorted(self._recent.items()) if times},
            "excluded_datasets": [
                {"code": code, "dataset_id": dataset_id}
                for dataset_id, code in sorted(self._excluded.items())
            ][:MAX_EXCLUDED],
            "last_checkpoint_utc": None
            if self._checkpoint_ms is None
            else utc_text(min(self._checkpoint_ms, latest)),
            "last_update": update,
            "latest_ms": latest,
            "measured": self._measured_total + self._current,
            "search": None
            if search is None
            else {
                "phases": [
                    {"phase": phase, "role": role, "started_at_utc": utc_text(at)}
                    for phase, role, at in search.phases
                ],
                "search_id": search.search_id,
                "series": [
                    {
                        "budget": budget,
                        "candidates_evaluated": search.evaluated_by_role.get(role, 0),
                        "role": role,
                    }
                    for role, budget in search.series
                ],
                "started_at_utc": utc_text(search.started_ms),
            },
        }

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
