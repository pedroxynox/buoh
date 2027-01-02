"""La nota de cada minuto (`ResearchEngineNote`, la 2.0.0 de `ResearchEngineStatus`; ADR-0027 §2
y §3; PR 1b de su §9).

Además del estado de cada hora (`buoh_research.status`), el motor escribe cada minuto una nota en
`estado/notas/<hora UTC>/<sha256>` de `buoh-investigacion`, con `If-None-Match: *`: también en
medio de un lote, mientras lee los datos, estudia el mercado o compila. La escribe un proceso
pequeño aparte, `python -m buoh_research.note`, que arranca `buoh_research.start` junto al ciclo.
No es un hilo, que no convive con el `fork` de la búsqueda (`buoh_research.search`), y este módulo
no importa el motor (Numba, NumPy ni Optuna), para que ese proceso ocupe poca memoria.

Lo que sabe el proceso principal le llega por dos archivos de `<state_dir>/notas/`:

- `parte.json`, lo que el ciclo sabe de la búsqueda en curso, sus fases y su presupuesto, de la
  agenda, de los datasets y de sus errores (`buoh_research.status.StatusReporter.parte`). El ciclo
  lo reescribe entre lotes, en las esperas, al empezar cada fase y entre las entradas de la agenda;
- `aviso.json`, el último aviso del proceso principal y la hora hasta la que puede tardar el
  siguiente (`Beacon`). Lo dejan el ciclo y la búsqueda, antes de medir cada candidata o las
  decisiones de cada finalista, también desde sus procesos (`buoh_research.search.set_pulse`).
  Un proceso no lo reescribe si el que hay tiene menos de 30 s y ya anuncia su plazo.

Los tramos que no pueden avisar cada minuto anuncian 1 hora (`LONG_MS`): medir una candidata, que
puede armar su grupo con un año de datos y, la primera vez, compilar el bucle; las decisiones de
una finalista; leer los datos de la búsqueda; estudiar el mercado; y escribir sus listas y su
resumen. Antes de dormir, el aviso anuncia lo que duerme más 5 minutos. Así la regla 2 de ADR-0027
§5 no dice «Sin noticias» con el motor sano, y un proceso principal colgado se ve como mucho 1 hora
después de su último aviso.

El proceso de las notas lee los dos archivos cada minuto, suma el disco y la memoria
(`SystemProbe`), desde la cuenta del parte el ritmo medio de las últimas horas y las candidatas de
la última hora, que van a sus muestras de cada hora, y los errores de la última hora, la valida con
su contrato y sus reglas (`note_rule_errors`) y la escribe. Las muestras de cada hora van en
`muestras.json`, en la misma carpeta, junto al registro del ciclo, así que sobreviven a un reinicio.
Un fallo al escribir se cuenta en los errores de la nota siguiente y no corta nada. Sin parte o sin
aviso, como antes del primero del ciclo, no escribe. Sale cuando su proceso padre ya no es el que lo
arrancó.

Como el estado, la nota nunca lleva un mensaje, una variable del entorno, una dirección ni una
credencial: solo campos de listas cerradas, números, fechas UTC, hashes y los nombres de la
agenda, con su patrón.
"""

import argparse
import datetime
import functools
import hashlib
import itertools
import json
import os
import shutil
import sys
import time
from collections import deque
from collections.abc import Callable, Iterable, Mapping, Sequence
from pathlib import Path
from typing import Any, Final, Protocol

from buoh_research import config as cf
from buoh_research import storage
from buoh_research.contracts import SCHEMA_DIRECTORY, canonical_json, load_validator
from buoh_research.storage import StorageUnavailableError

NOTE_PREFIX: Final = "estado/notas/"
NOTE_SCHEMA_VERSION: Final = "2.0.0"
#: La carpeta de los archivos del parte, del aviso y de las muestras, dentro de `state_dir`.
NOTES_DIR: Final = "notas"
PARTE_FILE: Final = "parte.json"
AVISO_FILE: Final = "aviso.json"
SAMPLES_FILE: Final = "muestras.json"
MINUTE_MS: Final = 60_000
HOUR_MS: Final = 3_600_000
SAMPLE_HOURS: Final = 48
#: Las horas del ritmo medio de la nota (`candidates_per_hour`): más que un lote de 4096 al azar,
#: que en el VPS llegó a durar casi 3 horas, así que entre lotes no da 0 (ADR-0027 §4, precisión del
#: PR que avisa antes de una entrada que no cabe).
AVERAGE_MS: Final = 3 * HOUR_MS
#: El plazo más largo que admite el contrato para el siguiente aviso: el tope de una búsqueda.
MAX_NEXT_MS: Final = 48 * HOUR_MS
#: Lo que anuncia un aviso sin plazo propio: los 5 minutos de la regla 2 de ADR-0027 §5.
GRACE_MS: Final = 5 * MINUTE_MS
#: Lo que anuncia el aviso de un tramo que no puede avisar cada minuto.
LONG_MS: Final = HOUR_MS
#: Cada cuánto escribe el aviso un proceso, como mucho, si no anuncia un plazo más largo.
BEAT_MS: Final = 30_000
DOCUMENT_MAX_BYTES: Final = 1024 * 1024
#: Las horas de cada error que guarda el parte, como mucho: con más en una hora, la cuenta se queda
#: en este número.
MAX_ERROR_TIMES: Final = 1000

SERIES_ROLES: Final = ("market", "shuffled", "r_100")
SERIES_ORDERS: Final = (("market", "shuffled"), ("market", "shuffled", "r_100"))
SERIES_PHASES: Final = ("random", "evolutionary", "optuna", "validation")
PHASES: Final = (
    "registration",
    "data",
    "study",
    *SERIES_PHASES,
    "summary",
    "replay",
    "confirmation",
)

#: Los códigos del actualizador de cada resultado: ninguno, o uno de su clase (ADR-0023 §9).
UPDATE_CODES: Final[Mapping[str, frozenset[str] | None]] = {
    "installed": None,
    "unchanged": None,
    "rejected": frozenset(
        {"checks_not_passed", "not_first_parent_descendant", "not_merged_by_owner"}
    ),
    "failed": frozenset({"build_failed", "github_unavailable", "tests_failed"}),
}

_EPOCH: Final = datetime.datetime(1970, 1, 1, tzinfo=datetime.UTC)


def utc_text(ms: int) -> str:
    """Un instante como lo escriben los contratos: `AAAA-MM-DDTHH:MM:SS.mmmZ`."""
    instant = _EPOCH + datetime.timedelta(milliseconds=ms)
    return instant.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def utc_ms(text: str) -> int:
    """Los milisegundos de un instante de los contratos, ya validado con su patrón."""
    instant = datetime.datetime.fromisoformat(text)
    return (instant - _EPOCH) // datetime.timedelta(milliseconds=1)


def write_atomic(path: Path, data: bytes) -> None:
    """Reemplaza `path` de una vez, con un archivo parcial de este proceso: varios procesos de la
    búsqueda escriben el mismo aviso."""
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_name(f".{path.name}.{os.getpid()}.parcial")
    try:
        partial.write_bytes(data)
        os.replace(partial, path)
    finally:
        partial.unlink(missing_ok=True)


def read_document(path: Path) -> dict[str, Any] | None:
    """El objeto JSON de `path`, o `None` si falta, pasa de su tope o no es un objeto."""
    try:
        with path.open("rb") as file:
            data = file.read(DOCUMENT_MAX_BYTES + 1)
    except OSError:
        return None
    if len(data) > DOCUMENT_MAX_BYTES:
        return None
    try:
        document = json.loads(data)
    except ValueError:
        return None
    return document if isinstance(document, dict) else None


# ---------------------------------------------------------------------------------------------
# El disco y la memoria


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


# ---------------------------------------------------------------------------------------------
# Las reglas entre campos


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


@functools.cache
def agenda_reasons() -> frozenset[str]:
    """Los motivos de una entrada de la agenda que espera, de su contrato
    (`RESEARCH_AGENDA_REASONS`)."""
    with (SCHEMA_DIRECTORY / "research-engine-note.schema.json").open("rb") as file:
        schema = json.load(file)
    reason = schema["$defs"]["ResearchEngineNote"]["properties"]["agenda"]["items"]["properties"]
    return frozenset(
        value for option in reason["reason"]["anyOf"] for value in option.get("enum", ())
    )


def phase_rank(phase: str, role: str | None, roles: Sequence[str]) -> int | None:
    """El lugar de una fase en el orden del motor, con las series `roles`, o `None` si no es de
    ellas: el registro, los datos y el estudio; las etapas y la validación de cada serie, en su
    orden; y el resumen, la repetición y la confirmación en ticks (ADR-0033 §8; PR 4b de su §9)."""
    if phase in SERIES_PHASES:
        if role is None or role not in roles:
            return None
        return 3 + list(roles).index(role) * len(SERIES_PHASES) + SERIES_PHASES.index(phase)
    if role is not None or phase not in PHASES:
        return None
    index = PHASES.index(phase)
    return index if index < 3 else 1000 + index


def _sorted_unique(values: Sequence[str]) -> bool:
    return all(earlier < later for earlier, later in itertools.pairwise(values))


def _search_errors(search: Mapping[str, Any], written: int) -> list[str]:
    errors: list[str] = []
    roles = [item["role"] for item in search["series"]]
    if tuple(roles) not in SERIES_ORDERS:
        errors.append("search.series")
    started = utc_ms(search["started_at_utc"])
    if started > written:
        errors.append("search.started_at_utc")
    previous, previous_at = -1, None
    for index, item in enumerate(search["phases"]):
        rank = phase_rank(item["phase"], item["role"], roles)
        if rank is None or rank <= previous:
            errors.append(f"search.phases.{index}")
        else:
            previous = rank
        at = utc_ms(item["started_at_utc"])
        anchored = item["phase"] == "registration" or at >= started
        if (previous_at is not None and at < previous_at) or at > written or not anchored:
            errors.append(f"search.phases.{index}.started_at_utc")
        else:
            previous_at = at
    return errors


def note_rule_errors(note: Mapping[str, Any]) -> list[str]:
    """Las reglas entre campos de `researchEngineNoteSchema`, sobre una nota que ya cumple su JSON
    Schema: las rutas de lo que no cumple."""
    errors: list[str] = []
    written = utc_ms(note["written_at_utc"])
    if note["disk"]["used_bytes"] > note["disk"]["total_bytes"]:
        errors.append("disk")
    update = note["last_update"]
    if update is not None:
        errors.extend(update_errors(update))
    if not _sorted_unique([item["dataset_id"] for item in note["excluded_datasets"]]):
        errors.append("excluded_datasets")
    if not _sorted_unique([item["code"] for item in note["errors"]]):
        errors.append("errors")
    last = utc_ms(note["main"]["last_at_utc"])
    if last > written:
        errors.append("main.last_at_utc")
    if not 0 < utc_ms(note["main"]["next_by_utc"]) - last <= MAX_NEXT_MS:
        errors.append("main.next_by_utc")
    for name, value in (
        ("last_checkpoint_utc", note["last_checkpoint_utc"]),
        ("last_update", None if update is None else update["checked_at_utc"]),
    ):
        if value is not None and utc_ms(value) > written:
            errors.append(name)
    if any(
        not written - HOUR_MS < utc_ms(item["last_at_utc"]) <= written for item in note["errors"]
    ):
        errors.append("errors")
    hours = [utc_ms(item["at_utc"]) for item in note["hourly"]]
    if any(later - earlier < HOUR_MS for earlier, later in itertools.pairwise(hours)) or any(
        not written - SAMPLE_HOURS * HOUR_MS < at <= written for at in hours
    ):
        errors.append("hourly")
    if any(item["disk_used_bytes"] > note["disk"]["total_bytes"] for item in note["hourly"]):
        errors.append("hourly")
    agenda = note["agenda"]
    if len({item["name"] for item in agenda}) != len(agenda):
        errors.append("agenda")
    for state in ("running", "next"):
        if sum(item["state"] == state for item in agenda) > 1:
            errors.append("agenda")
    search = note["search"]
    for index, item in enumerate(agenda):
        if item["state"] == "done" and item["search_id"] is None:
            errors.append(f"agenda.{index}.search_id")
        if (item["state"] == "waiting") != (item["reason"] is not None):
            errors.append(f"agenda.{index}.reason")
        if item["state"] == "running" and (
            item["search_id"] is None or search is None or item["search_id"] != search["search_id"]
        ):
            errors.append(f"agenda.{index}.search_id")
    if search is not None:
        errors.extend(_search_errors(search, written))
    return errors


# ---------------------------------------------------------------------------------------------
# El aviso del proceso principal


class Beacon:
    """El aviso de que el proceso principal sigue: su hora y hasta cuándo puede tardar el
    siguiente, en `<carpeta>/aviso.json`. Lo usan el ciclo y los procesos de la búsqueda, que lo
    heredan con `fork`. Antes de escribirlo, cada uno lee el que hay, de quien sea: si tiene menos
    de `BEAT_MS` y ya anuncia su plazo, salvo `BEAT_MS`, no lo reescribe. Así los procesos de la
    búsqueda no lo reescriben a cada candidata, y el de 5 minutos que deja el ciclo entre dos
    lotes no tapa el de 1 hora del lote siguiente. Un fallo al escribirlo no corta nada: la nota
    dice que el aviso es viejo."""

    def __init__(self, directory: Path, clock: Callable[[], int]) -> None:
        self.path: Final = directory / AVISO_FILE
        self._clock: Final = clock

    def beat(self, within_ms: int = GRACE_MS) -> None:
        now = self._clock()
        within = max(1, min(within_ms, MAX_NEXT_MS))
        current = read_document(self.path)
        if current is not None:
            last, next_by = current.get("last_ms"), current.get("next_by_ms")
            if (
                isinstance(last, int)
                and isinstance(next_by, int)
                and 0 <= now - last < BEAT_MS
                and next_by >= now + within - BEAT_MS
            ):
                return
        try:
            write_atomic(self.path, canonical_json({"last_ms": now, "next_by_ms": now + within}))
        except OSError:
            return


# ---------------------------------------------------------------------------------------------
# El proceso que escribe las notas


class NoteBucket(Protocol):
    def put_if_absent(self, key: str, data: bytes) -> bool: ...


def _count(value: Any) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or value < 0:
        raise ValueError("No es una cuenta.")
    return value


def _series_since(search: Any) -> int | None:
    """La hora en que empezó la primera fase de una serie de la búsqueda del parte, o `None` si no
    hay búsqueda o ninguna serie empezó."""
    if search is None:
        return None
    for item in search["phases"]:
        if item["phase"] in SERIES_PHASES:
            return utc_ms(item["started_at_utc"])
    return None


def _error_times(parte: Mapping[str, Any]) -> dict[str, list[int]]:
    errors = parte["errors"]
    if not isinstance(errors, dict):
        raise ValueError("Los errores del parte no son un objeto.")
    return {str(code): [_count(at) for at in times] for code, times in errors.items()}


class NoteWriter:
    """Escribe una nota con lo que dejó el proceso principal en `directory` (`step`)."""

    def __init__(
        self,
        directory: Path,
        bucket: NoteBucket,
        probe: Probe,
        clock: Callable[[], int],
    ) -> None:
        self.directory: Final = directory
        self._bucket: Final = bucket
        self._probe: Final = probe
        self._clock: Final = clock
        self._validator: Final = load_validator("research-engine-note")
        # Las candidatas que contó el parte, con la hora de cada nota, para las de la última hora.
        self._counts: deque[tuple[int, int]] = deque()
        self._errors: dict[str, deque[int]] = {}
        self._oom_kills: int | None = None
        self._latest_ms = 0
        self.samples: list[dict[str, Any]] = self._load_samples()

    def _load_samples(self) -> list[dict[str, Any]]:
        document = read_document(self.directory / SAMPLES_FILE)
        samples = document.get("hourly") if document is not None else None
        if not isinstance(samples, list):
            return []
        kept: list[dict[str, Any]] = []
        for item in samples:
            try:
                sample: dict[str, Any] = {
                    "anon_bytes": _count(item["anon_bytes"]),
                    "at_utc": utc_text(utc_ms(item["at_utc"])),
                    "candidates": _count(item["candidates"]),
                    "disk_used_bytes": _count(item["disk_used_bytes"]),
                }
            except KeyError, TypeError, ValueError, OverflowError:
                return []
            if kept and utc_ms(sample["at_utc"]) - utc_ms(kept[-1]["at_utc"]) < HOUR_MS:
                return []
            kept.append(sample)
        return kept

    def error(self, code: str, now_ms: int) -> None:
        self._errors.setdefault(code, deque(maxlen=MAX_ERROR_TIMES)).append(now_ms)

    def _base(self, limit: int) -> tuple[int, int]:
        """La última nota contada a la hora `limit` o antes o, si no hay, la más vieja."""
        found = self._counts[0]
        for item in self._counts:
            if item[0] > limit:
                break
            found = item
        return found

    def _per_hour(self, written: int, measured: int, since_ms: int | None) -> tuple[int, int]:
        """Las candidatas de la última hora y el ritmo medio de las últimas horas.

        Las de la última hora son lo contado desde la última nota de hace una hora o más o, si no
        hay, desde que arrancó este proceso. El ritmo medio es lo contado desde la última nota de
        hace `AVERAGE_MS` o más, por hora del tiempo entre las dos notas, con una hora como mínimo:
        con menos de una hora contada, es lo contado. Con `since_ms`, la hora en que empezó la
        primera serie de la búsqueda en curso, no cuenta lo de antes, así que no baja con la
        lectura de los datos ni con la búsqueda anterior. Sin ella, como entre búsquedas, el ritmo
        medio es el de la última hora. Si la cuenta baja, como tras un reinicio, las dos vuelven a
        contar desde ahí."""
        if self._counts and measured < self._counts[-1][1]:
            self._counts.clear()
        self._counts.append((written, measured))
        start = written - HOUR_MS if since_ms is None else max(written - AVERAGE_MS, since_ms)
        keep = min(start, written - HOUR_MS)
        while len(self._counts) > 1 and self._counts[1][0] <= keep:
            self._counts.popleft()
        last_hour = max(0, measured - self._base(written - HOUR_MS)[1])
        at, counted = self._base(start)
        average = max(0, measured - counted) * HOUR_MS // max(written - at, HOUR_MS)
        return last_hour, average

    def _hourly(self, written: int, per_hour: int, anon: int, used: int) -> list[dict[str, Any]]:
        """Las muestras de las últimas 48 horas, con una nueva si la última tiene una hora."""
        samples = [
            item
            for item in self.samples
            if utc_ms(item["at_utc"]) > written - SAMPLE_HOURS * HOUR_MS
        ]
        if samples and utc_ms(samples[-1]["at_utc"]) > written:
            # Un reloj que retrocedió: las muestras de después de la nota no valen.
            samples = []
        if not samples or written - utc_ms(samples[-1]["at_utc"]) >= HOUR_MS:
            samples.append(
                {
                    "anon_bytes": anon,
                    "at_utc": utc_text(written),
                    "candidates": per_hour,
                    "disk_used_bytes": used,
                }
            )
            try:
                write_atomic(self.directory / SAMPLES_FILE, canonical_json({"hourly": samples}))
            except OSError:
                self.error("checkpoint_failed", written)
        self.samples = samples
        return samples

    def _note_errors(self, written: int, parte: Mapping[str, Any]) -> list[dict[str, Any]]:
        merged: dict[str, list[int]] = {}
        for code, times in itertools.chain(
            _error_times(parte).items(),
            ((code, list(times)) for code, times in self._errors.items()),
        ):
            merged.setdefault(code, []).extend(
                at for at in times if written - HOUR_MS < at <= written
            )
        return [
            {"code": code, "count": len(times), "last_at_utc": utc_text(max(times))}
            for code, times in sorted(merged.items())
            if times
        ][:100]

    def note(
        self, now_ms: int, parte: Mapping[str, Any], aviso: Mapping[str, Any]
    ) -> dict[str, Any]:
        """La nota de `now_ms` con el parte y el aviso. Su hora no es anterior a nada de lo que
        cuenta, como en el estado."""
        last = _count(aviso["last_ms"])
        next_by = _count(aviso["next_by_ms"])
        times = [at for values in _error_times(parte).values() for at in values]
        written = max(now_ms, last, _count(parte["latest_ms"]), *times, self._latest_ms)
        self._latest_ms = written
        anon, maximum, oom_kills = self._probe.memory()
        if self._oom_kills is not None and oom_kills > self._oom_kills:
            for _kill in range(min(oom_kills - self._oom_kills, MAX_ERROR_TIMES)):
                self.error("out_of_memory", written)
        self._oom_kills = oom_kills
        used, total = self._probe.disk()
        used = min(used, total)
        last_hour, average = self._per_hour(
            written, _count(parte["measured"]), _series_since(parte["search"])
        )
        hourly = self._hourly(written, last_hour, anon, used)
        return {
            "agenda": parte["agenda"],
            "candidates_per_hour": average,
            "disk": {"total_bytes": total, "used_bytes": used},
            "engine_version": parte["engine_version"],
            "errors": self._note_errors(written, parte),
            "excluded_datasets": parte["excluded_datasets"],
            "hourly": hourly,
            "last_checkpoint_utc": parte["last_checkpoint_utc"],
            "last_update": parte["last_update"],
            "main": {
                "last_at_utc": utc_text(last),
                "next_by_utc": utc_text(min(max(next_by, last + 1), last + MAX_NEXT_MS)),
            },
            "memory": {"anon_bytes": anon, "max_bytes": maximum},
            "schema_version": NOTE_SCHEMA_VERSION,
            "search": parte["search"],
            "written_at_utc": utc_text(written),
        }

    def step(self) -> bool:
        """Escribe la nota de ahora, si hay parte y aviso. Dice si la escribió."""
        now = self._clock()
        parte = read_document(self.directory / PARTE_FILE)
        aviso = read_document(self.directory / AVISO_FILE)
        if parte is None or aviso is None:
            return False
        try:
            note = self.note(now, parte, aviso)
            invalid = bool(self._validator.errors(note)) or bool(note_rule_errors(note))
            data = canonical_json(note)
        except KeyError, TypeError, ValueError, OverflowError:
            invalid, note, data = True, {}, b""
        if invalid or len(data) > DOCUMENT_MAX_BYTES:
            self.error("internal", now)
            return False
        hour = note["written_at_utc"][:13]
        key = f"{NOTE_PREFIX}{hour}/{hashlib.sha256(data).hexdigest()}"
        try:
            self._bucket.put_if_absent(key, data)
        except StorageUnavailableError as error:
            self.error(error.code, utc_ms(note["written_at_utc"]))
            return False
        return True


def run_writer(
    writer: NoteWriter,
    *,
    clock: Callable[[], int],
    sleep: Callable[[float], None],
    alive: Callable[[], bool],
    steps: int | None = None,
) -> None:
    """Una nota al empezar cada minuto, mientras `alive`, o `steps` notas."""
    done = 0
    while alive() and (steps is None or done < steps):
        try:
            writer.step()
        except Exception:
            # Ningún fallo para las notas: el siguiente minuto lo vuelve a intentar.
            writer.error("internal", clock())
        done += 1
        now = clock()
        sleep(max(1, MINUTE_MS - now % MINUTE_MS) / 1000)


def _now_ms() -> int:
    return time.time_ns() // 1_000_000


def main(argv: Iterable[str] | None = None) -> int:
    """`python -m buoh_research.note --config <archivo>`, con las credenciales de systemd en
    `CREDENTIALS_DIRECTORY`, como `buoh_research.start`: escribe una nota cada minuto en
    `buoh-investigacion` con `motor-investigacion`, mientras viva el proceso que lo arrancó."""
    parser = argparse.ArgumentParser(prog="python -m buoh_research.note")
    parser.add_argument("--config", type=Path, required=True)
    args = parser.parse_args(None if argv is None else list(argv))
    parent = os.getppid()
    try:
        config = cf.load_config(args.config)
        directory_name = os.environ.get("CREDENTIALS_DIRECTORY")
        if not directory_name or not directory_name.startswith("/"):
            raise cf.ConfigError("Las credenciales llegan en CREDENTIALS_DIRECTORY, de systemd.")
        research = cf.load_note_key(Path(directory_name))
        bucket = storage.ResearchBucket(
            storage.s3_client(
                config.r2_endpoint, research.access_key_id, research.secret_access_key
            ),
            cf.RESEARCH_BUCKET,
        )
    except cf.ConfigError as error:
        print(f"buoh-motor (notas): {error}", file=sys.stderr)
        return 1
    except Exception as error:
        print(f"buoh-motor (notas): {type(error).__name__}", file=sys.stderr)
        return 1
    writer = NoteWriter(
        config.state_dir / NOTES_DIR, bucket, SystemProbe(config.state_dir), _now_ms
    )
    run_writer(writer, clock=_now_ms, sleep=time.sleep, alive=lambda: os.getppid() == parent)
    return 0


if __name__ == "__main__":
    sys.exit(main())
