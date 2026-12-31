"""Los puntos de control de una búsqueda (ADR-0023 §6 y §7; PR 4d3 de su §14).

Un punto de control guarda lo que la búsqueda ya midió y no se puede volver a sacar sin medirlo:
cada fila de cada serie empezada, con su medición de entrenamiento y lo que la lista no lleva: la
caída de su resultado, que necesita el afinado con NSGA-II, y sus días con horario y la huella de
sus decisiones, que necesita la selección de las finalistas; las finalistas medidas en
validación; la PBO; la hora en que empezó la búsqueda, de la que cuenta su tope de 48 horas; y el
SHA-256 de la lista de cada serie terminada, cuyas partes ya están escritas. El estado de los
muestreadores no se guarda tal cual: al seguir, la búsqueda vuelve a recorrer sus etapas con la
semilla registrada y con estas mediciones, sin evaluar otra vez, y los muestreadores vuelven al
estado en que estaban (`buoh_research.search.run_search` con `recorded`). Así un punto de control
no depende de cómo guarda Optuna sus estudios.

Las filas van en trozos (*chunks*) de 50 000, en NDJSON en gzip, con una fila en JCS por línea y
sin fecha en el gzip. Un trozo lleno no cambia, así que cada punto de control escribe solo los
trozos nuevos y el último, que puede estar a medias. El documento del punto de control, en JCS,
nombra sus trozos por su SHA-256 y su tamaño. Todo va al disco del VPS, en
`<state_dir>/puntos-de-control/<SHA-256 de la especificación>/`, y a `estado/` de
`buoh-investigacion`, cada objeto con su SHA-256 por nombre (ADR-0023 §7), donde dura 7 días: lo
que permite seguir la búsqueda en un VPS reconstruido, que lo busca en el listado de `estado/`.

Un punto de control es un dato del propio motor, pero lo que se lee del disco o de R2 se comprueba
entero, con sus hashes, antes de usarlo: uno que no pasa no se usa, y la búsqueda vuelve a medir
desde el principio, con la misma hora de inicio si el documento se pudo leer. Como la búsqueda es
determinista, eso da la misma lista, solo más tarde.
"""

import gzip
import hashlib
import io
import json
import os
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final, Protocol

from buoh_research import search as se
from buoh_research.contracts import canonical_json
from buoh_research.storage import ListedObject, ObjectReadError, StorageUnavailableError
from buoh_research.view import instant_ms

FORMAT: Final = "buoh-research-checkpoint"
#: La 2, desde la versión 1.1.0 del motor, guarda también los días con horario y la huella de las
#: decisiones de cada medición (`search.Measurement`); un punto de control de la 1 no se usa.
FORMAT_VERSION: Final = 2
#: Las filas de cada trozo.
CHUNK_ROWS: Final = 50_000
#: Un trozo en gzip y descomprimido, como una parte de una lista, y el documento, como mucho.
CHUNK_MAX_BYTES: Final = 16 * 1024 * 1024
CHUNK_LOGICAL_MAX_BYTES: Final = 64 * 1024 * 1024
DOCUMENT_MAX_BYTES: Final = 4 * 1024 * 1024
#: Los objetos de `estado/` que se leen, como mucho, para encontrar un punto de control.
SEARCH_MAX_OBJECTS: Final = 2000
PREFIX: Final = "estado/"
_DIRECTORY: Final = "puntos-de-control"
_DOCUMENT: Final = "punto.json"
_SUMMARY: Final = "resumen.json"
#: Lo que repite el motor de la búsqueda y lo que ya hizo (`buoh_research.replay`).
_REPLAY: Final = "repeticion.json"
_STAGES: Final = ("random", "evolutionary", "optuna")
_ROLES: Final = ("market", "shuffled", "r_100")


class CheckpointError(Exception):
    """Un punto de control que no se puede usar: falta, no es del formato o no pasa sus hashes."""


class CheckpointBucket(Protocol):
    """Lo que usa del bucket: escribir objetos nuevos, leerlos y listar un prefijo."""

    def put_if_absent(self, key: str, data: bytes) -> bool: ...

    def get(self, key: str, max_bytes: int) -> bytes: ...

    def list_prefix(self, prefix: str, *, delimiter: bool = False) -> tuple[ListedObject, ...]: ...


@dataclass(frozen=True, slots=True)
class SeriesState:
    """Lo que guarda el documento de una serie, además de sus filas."""

    role: str
    row_count: int
    validation: tuple[tuple[int, se.Measurement], ...] | None
    pbo_done: bool
    pbo_micros: int | None
    # El SHA-256 del manifiesto de su lista, si sus partes ya están escritas.
    list_sha256: str | None


@dataclass(frozen=True, slots=True)
class Checkpoint:
    search_id: str
    engine_version: str
    started_at_utc: str
    written_at_utc: str
    series: tuple[SeriesState, ...]


@dataclass(frozen=True, slots=True)
class LoadedCheckpoint:
    """Un punto de control leído: su documento y lo medido, o `None` si sus trozos no se pudieron
    usar."""

    checkpoint: Checkpoint
    record: se.SearchRecord | None


@dataclass(frozen=True, slots=True)
class _Chunk:
    first: int
    rows: int
    sha256: str
    size: int

    def document(self) -> dict[str, Any]:
        return {"bytes": self.size, "first": self.first, "rows": self.rows, "sha256": self.sha256}


# ---------------------------------------------------------------------------------------------
# Las filas


def _measurement(value: se.Measurement) -> dict[str, Any]:
    return {
        "drawdown_cents": value.drawdown_cents,
        "fingerprint": value.fingerprint,
        "market_days": value.market_days,
        "metric_micros": value.metric_micros,
        "trade_count": value.trade_count,
    }


def encode_rows(rows: Sequence[se.CandidateRow]) -> bytes:
    """Las filas de un trozo, en NDJSON en gzip, sin su número, que sale de su lugar."""
    lines = []
    for row in rows:
        document = {
            "duplicate_of": row.duplicate_of,
            "genome": list(row.genome),
            "stage": row.stage,
            "train": None if row.train is None else _measurement(row.train),
        }
        lines.append(canonical_json(document) + b"\n")
    return gzip.compress(b"".join(lines), compresslevel=6, mtime=0)


def _int(value: Any, low: int, high: int) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or not low <= value <= high:
        raise CheckpointError("Un número del punto de control no es válido.")
    return value


_BIG: Final = 2**63 - 1


def _parse_measurement(value: Any) -> se.Measurement:
    if not isinstance(value, dict) or set(value) != {
        "drawdown_cents",
        "fingerprint",
        "market_days",
        "metric_micros",
        "trade_count",
    }:
        raise CheckpointError("Una medición del punto de control no es válida.")
    fingerprint = value["fingerprint"]
    return se.Measurement(
        metric_micros=_int(value["metric_micros"], -_BIG, _BIG),
        trade_count=_int(value["trade_count"], 0, _BIG),
        drawdown_cents=_int(value["drawdown_cents"], 0, _BIG),
        market_days=_int(value["market_days"], 0, _BIG),
        fingerprint=None if fingerprint is None else _hex(fingerprint),
    )


def decode_rows(data: bytes, first: int, count: int) -> tuple[se.CandidateRow, ...]:
    """Las filas de un trozo, numeradas desde `first`; `CheckpointError` si no son `count` filas
    válidas, cada una en JCS."""
    try:
        with gzip.GzipFile(fileobj=io.BytesIO(data)) as stream:
            logical = stream.read(CHUNK_LOGICAL_MAX_BYTES + 1)
    except OSError, EOFError:
        raise CheckpointError("Un trozo no es gzip.") from None
    if len(logical) > CHUNK_LOGICAL_MAX_BYTES or not logical.endswith(b"\n"):
        raise CheckpointError("Un trozo no es NDJSON o pasa de su tope.")
    lines = logical.split(b"\n")[:-1]
    if len(lines) != count:
        raise CheckpointError("Un trozo no tiene sus filas.")
    rows = []
    for offset, line in enumerate(lines):
        try:
            document = json.loads(line)
        except ValueError:
            raise CheckpointError("Una fila no es JSON.") from None
        if (
            not isinstance(document, dict)
            or set(document) != {"duplicate_of", "genome", "stage", "train"}
            or canonical_json(document) != line
        ):
            raise CheckpointError("Una fila no es la de un punto de control.")
        number = first + offset
        duplicate_of = document["duplicate_of"]
        if duplicate_of is not None:
            _int(duplicate_of, 0, number - 1)
        genome = document["genome"]
        if not isinstance(genome, list) or not 1 <= len(genome) <= 256:
            raise CheckpointError("Un genoma no es válido.")
        stage = document["stage"]
        if stage not in _STAGES:
            raise CheckpointError("Una etapa no es válida.")
        train = None if document["train"] is None else _parse_measurement(document["train"])
        if (train is None) != (duplicate_of is not None):
            raise CheckpointError("Solo una repetida va sin medición.")
        rows.append(
            se.CandidateRow(
                candidate_number=number,
                stage=stage,
                genome=tuple(_int(item, 0, 2**31 - 1) for item in genome),
                duplicate_of=duplicate_of,
                train=train,
                validation=None,
            )
        )
    return tuple(rows)


# ---------------------------------------------------------------------------------------------
# El documento


def _hex(value: Any) -> str:
    if (
        not isinstance(value, str)
        or len(value) != 64
        or any(char not in "0123456789abcdef" for char in value)
    ):
        raise CheckpointError("Un SHA-256 no es válido.")
    return value


def _series_document(state: SeriesState, chunks: Sequence[_Chunk]) -> dict[str, Any]:
    return {
        "chunks": [chunk.document() for chunk in chunks],
        "list_sha256": state.list_sha256,
        "pbo_done": state.pbo_done,
        "pbo_micros": state.pbo_micros,
        "role": state.role,
        "row_count": state.row_count,
        "validation": None
        if state.validation is None
        else [
            {"candidate_number": number, "measurement": _measurement(value)}
            for number, value in state.validation
        ],
    }


def _document(checkpoint: Checkpoint, chunks: Sequence[Sequence[_Chunk]]) -> bytes:
    return canonical_json(
        {
            "engine_version": checkpoint.engine_version,
            "format": FORMAT,
            "format_version": FORMAT_VERSION,
            "search_id": checkpoint.search_id,
            "series": [
                _series_document(state, items)
                for state, items in zip(checkpoint.series, chunks, strict=True)
            ],
            "started_at_utc": checkpoint.started_at_utc,
            "written_at_utc": checkpoint.written_at_utc,
        }
    )


def _parse_document(data: bytes) -> tuple[Checkpoint, tuple[tuple[_Chunk, ...], ...]]:
    try:
        document = json.loads(data)
    except ValueError:
        raise CheckpointError("El punto de control no es JSON.") from None
    if not isinstance(document, dict) or canonical_json(document) != data:
        raise CheckpointError("El punto de control no está en JCS.")
    keys = {
        "engine_version",
        "format",
        "format_version",
        "search_id",
        "series",
        "started_at_utc",
        "written_at_utc",
    }
    if (
        set(document) != keys
        or document["format"] != FORMAT
        or document["format_version"] != FORMAT_VERSION
    ):
        raise CheckpointError("El documento no es un punto de control de este formato.")
    search_id = document["search_id"]
    if not isinstance(search_id, str) or not search_id.startswith("sha256:"):
        raise CheckpointError("La búsqueda del punto de control no es válida.")
    _hex(search_id.removeprefix("sha256:"))
    try:
        started = instant_ms(document["started_at_utc"])
        written = instant_ms(document["written_at_utc"])
    except ValueError:
        raise CheckpointError("Una hora del punto de control no es válida.") from None
    if written < started or not isinstance(document["engine_version"], str):
        raise CheckpointError("El punto de control no es válido.")
    series_documents = document["series"]
    if not isinstance(series_documents, list) or len(series_documents) > len(_ROLES):
        raise CheckpointError("Las series del punto de control no son válidas.")
    states: list[SeriesState] = []
    chunks: list[tuple[_Chunk, ...]] = []
    for item in series_documents:
        state, items = _parse_series(item)
        states.append(state)
        chunks.append(items)
    for index, state in enumerate(states):
        complete = state.validation is not None and (state.role != "market" or state.pbo_done)
        if (index < len(states) - 1 and not complete) or (
            state.list_sha256 is not None and not complete
        ):
            raise CheckpointError("Solo la última serie va a medias.")
    return (
        Checkpoint(
            search_id=search_id,
            engine_version=document["engine_version"],
            started_at_utc=document["started_at_utc"],
            written_at_utc=document["written_at_utc"],
            series=tuple(states),
        ),
        tuple(chunks),
    )


def _parse_series(item: Any) -> tuple[SeriesState, tuple[_Chunk, ...]]:
    keys = {
        "chunks",
        "list_sha256",
        "pbo_done",
        "pbo_micros",
        "role",
        "row_count",
        "validation",
    }
    if not isinstance(item, dict) or set(item) != keys or item["role"] not in _ROLES:
        raise CheckpointError("Una serie del punto de control no es válida.")
    row_count = _int(item["row_count"], 0, _BIG)
    raw_chunks = item["chunks"]
    if not isinstance(raw_chunks, list):
        raise CheckpointError("Los trozos de una serie no son válidos.")
    chunks: list[_Chunk] = []
    expected = 0
    for raw in raw_chunks:
        if not isinstance(raw, dict) or set(raw) != {"bytes", "first", "rows", "sha256"}:
            raise CheckpointError("Un trozo no es válido.")
        chunk = _Chunk(
            first=_int(raw["first"], 0, _BIG),
            rows=_int(raw["rows"], 1, CHUNK_ROWS),
            sha256=_hex(raw["sha256"]),
            size=_int(raw["bytes"], 1, CHUNK_MAX_BYTES),
        )
        if chunk.first != expected or (chunks and chunks[-1].rows != CHUNK_ROWS):
            raise CheckpointError("Los trozos de una serie no van en orden.")
        expected += chunk.rows
        chunks.append(chunk)
    if expected != row_count:
        raise CheckpointError("Los trozos de una serie no suman sus filas.")
    validation: tuple[tuple[int, se.Measurement], ...] | None = None
    if item["validation"] is not None:
        if not isinstance(item["validation"], list):
            raise CheckpointError("La validación de una serie no es válida.")
        measured = []
        for entry in item["validation"]:
            if not isinstance(entry, dict) or set(entry) != {"candidate_number", "measurement"}:
                raise CheckpointError("Una finalista no es válida.")
            measured.append(
                (
                    _int(entry["candidate_number"], 0, row_count - 1),
                    _parse_measurement(entry["measurement"]),
                )
            )
        numbers = [number for number, _ in measured]
        if numbers != sorted(set(numbers)):
            raise CheckpointError("Las finalistas no van en orden.")
        validation = tuple(measured)
    pbo_done = item["pbo_done"]
    pbo_micros = item["pbo_micros"]
    if not isinstance(pbo_done, bool) or (pbo_done and item["role"] != "market"):
        raise CheckpointError("Solo la serie del mercado tiene PBO.")
    if pbo_micros is not None:
        _int(pbo_micros, 0, 1_000_000)
        if not pbo_done:
            raise CheckpointError("La PBO va con pbo_done.")
    list_sha256 = None if item["list_sha256"] is None else _hex(item["list_sha256"])
    return (
        SeriesState(item["role"], row_count, validation, pbo_done, pbo_micros, list_sha256),
        tuple(chunks),
    )


# ---------------------------------------------------------------------------------------------
# El disco y R2


def _digest(search_id: str) -> str:
    return _hex(search_id.removeprefix("sha256:"))


def _write_atomic(path: Path, data: bytes) -> None:
    partial = path.with_name(path.name + ".parcial")
    partial.write_bytes(data)
    os.replace(partial, path)


class CheckpointStore:
    """Los puntos de control de las búsquedas, en el disco del VPS y en `estado/`.

    `on_error` cuenta cada fallo por su código (`checkpoint_failed` y, de R2, el suyo). Escribir en
    R2 es un solo intento: si falla, la copia del disco sigue valiendo, y el punto siguiente vuelve
    a escribir lo que falte."""

    def __init__(
        self,
        state_dir: Path,
        bucket: CheckpointBucket,
        on_error: Callable[[str], None],
    ) -> None:
        self._root: Final = state_dir / _DIRECTORY
        self._bucket: Final = bucket
        self._on_error: Final = on_error
        # Los trozos ya escritos en R2, por su SHA-256.
        self._uploaded: set[str] = set()

    def directory(self, search_id: str) -> Path:
        return self._root / _digest(search_id)

    def save(
        self,
        checkpoint: Checkpoint,
        rows: Callable[[int, int, int], Sequence[se.CandidateRow]],
        previous: Mapping[tuple[str, int, int], str] | None = None,
    ) -> dict[tuple[str, int, int], str]:
        """Guarda `checkpoint`, con las filas de cada serie (`rows(serie, desde, hasta)`). De los
        trozos de `previous`, los de la llamada anterior por su papel, su principio y sus filas, no
        vuelve a pedir las filas. Da los de esta. Un fallo cuenta como `checkpoint_failed` y no
        sale de aquí: la búsqueda sigue."""
        known = dict(previous or {})
        written: dict[tuple[str, int, int], str] = {}
        chunks: list[list[_Chunk]] = []
        directory = self.directory(checkpoint.search_id)
        try:
            directory.mkdir(parents=True, exist_ok=True)
            for index, state in enumerate(checkpoint.series):
                items: list[_Chunk] = []
                for first in range(0, state.row_count, CHUNK_ROWS):
                    count = min(CHUNK_ROWS, state.row_count - first)
                    key = (state.role, first, count)
                    sha = known.get(key)
                    path = directory / sha if sha is not None else None
                    if sha is None or path is None or not path.is_file():
                        data = encode_rows(rows(index, first, first + count))
                        sha = hashlib.sha256(data).hexdigest()
                        _write_atomic(directory / sha, data)
                    else:
                        data = path.read_bytes()
                    items.append(_Chunk(first, count, sha, len(data)))
                    written[key] = sha
                    self._upload(sha, data)
                chunks.append(items)
            document = _document(checkpoint, chunks)
            if len(document) > DOCUMENT_MAX_BYTES:
                raise CheckpointError("El punto de control pasa de su tope.")
            _write_atomic(directory / _DOCUMENT, document)
            # Los trozos que ya no nombra, como el último a medias del punto anterior.
            kept = {
                _DOCUMENT,
                _SUMMARY,
                _REPLAY,
                *(chunk.sha256 for items in chunks for chunk in items),
            }
            for path in directory.iterdir():
                if path.name not in kept:
                    path.unlink()
        except OSError, CheckpointError:
            self._on_error("checkpoint_failed")
            return written
        self._upload(hashlib.sha256(document).hexdigest(), document)
        return written

    def _upload(self, sha: str, data: bytes) -> None:
        if sha in self._uploaded:
            return
        try:
            self._bucket.put_if_absent(PREFIX + sha, data)
        except StorageUnavailableError as error:
            self._on_error(error.code)
            self._on_error("checkpoint_failed")
            return
        self._uploaded.add(sha)

    def load(self, search_id: str) -> LoadedCheckpoint | None:
        """El último punto de control de la búsqueda: el del disco o, si no hay, el más nuevo de
        `estado/`. `None` si no hay ninguno que se pueda leer."""
        directory = self.directory(search_id)
        document: bytes | None = None
        try:
            document = (directory / _DOCUMENT).read_bytes()
        except FileNotFoundError:
            document = None
        except OSError:
            self._on_error("checkpoint_failed")
        parsed = self._parsed(document, search_id) if document is not None else None
        if parsed is None:
            parsed = self._find(search_id)
        if parsed is None:
            return None
        checkpoint, chunks = parsed
        try:
            record = self._record(directory, checkpoint, chunks)
        except CheckpointError:
            self._on_error("checkpoint_failed")
            record = None
        return LoadedCheckpoint(checkpoint, record)

    def _parsed(
        self, document: bytes, search_id: str
    ) -> tuple[Checkpoint, tuple[tuple[_Chunk, ...], ...]] | None:
        try:
            checkpoint, chunks = _parse_document(document)
        except CheckpointError:
            self._on_error("checkpoint_failed")
            return None
        if checkpoint.search_id != search_id:
            return None
        return checkpoint, chunks

    def _find(self, search_id: str) -> tuple[Checkpoint, tuple[tuple[_Chunk, ...], ...]] | None:
        """El punto de control más nuevo de la búsqueda en `estado/`, por la hora de su escritura,
        de los `SEARCH_MAX_OBJECTS` objetos más nuevos que caben en un documento."""
        try:
            # Solo la raíz de `estado/`: las notas y los estados van en sus carpetas.
            listed = self._bucket.list_prefix(PREFIX, delimiter=True)
        except (StorageUnavailableError, ObjectReadError) as error:
            if isinstance(error, StorageUnavailableError):
                self._on_error(error.code)
            self._on_error("checkpoint_failed")
            return None
        candidates = sorted(
            (item for item in listed if 0 < item.size <= DOCUMENT_MAX_BYTES),
            key=lambda item: (-item.modified_ms, item.key),
        )[:SEARCH_MAX_OBJECTS]
        for item in candidates:
            try:
                data = self._bucket.get(item.key, DOCUMENT_MAX_BYTES)
            except ObjectReadError:
                continue
            except StorageUnavailableError as error:
                self._on_error(error.code)
                self._on_error("checkpoint_failed")
                return None
            if hashlib.sha256(data).hexdigest() != item.key.removeprefix(PREFIX):
                continue
            try:
                checkpoint, chunks = _parse_document(data)
            except CheckpointError:
                continue
            # Del más nuevo al más viejo: el primero de la búsqueda es su último punto de control.
            if checkpoint.search_id == search_id:
                return checkpoint, chunks
        return None

    def _record(
        self,
        directory: Path,
        checkpoint: Checkpoint,
        chunks: Sequence[Sequence[_Chunk]],
    ) -> se.SearchRecord:
        series: list[se.RecordedSeries] = []
        for state, items in zip(checkpoint.series, chunks, strict=True):
            rows: list[se.CandidateRow] = []
            for chunk in items:
                rows.extend(decode_rows(self._chunk(directory, chunk), chunk.first, chunk.rows))
            series.append(
                se.RecordedSeries(
                    role=state.role,
                    rows=tuple(rows),
                    validation=state.validation,
                    pbo_done=state.pbo_done,
                    pbo_micros=state.pbo_micros,
                )
            )
        return se.SearchRecord(tuple(series))

    def _chunk(self, directory: Path, chunk: _Chunk) -> bytes:
        path = directory / chunk.sha256
        try:
            data = path.read_bytes()
            if len(data) == chunk.size and hashlib.sha256(data).hexdigest() == chunk.sha256:
                return data
        except OSError:
            pass
        try:
            data = self._bucket.get(PREFIX + chunk.sha256, CHUNK_MAX_BYTES)
        except ObjectReadError:
            raise CheckpointError("Falta un trozo del punto de control.") from None
        except StorageUnavailableError as error:
            self._on_error(error.code)
            raise CheckpointError("No se pudo leer un trozo del punto de control.") from None
        if len(data) != chunk.size or hashlib.sha256(data).hexdigest() != chunk.sha256:
            raise CheckpointError("Un trozo no es el de su SHA-256.")
        try:
            directory.mkdir(parents=True, exist_ok=True)
            _write_atomic(path, data)
        except OSError:
            self._on_error("checkpoint_failed")
        return data

    def save_summary(self, search_id: str, summary: bytes) -> None:
        """Guarda en el disco el resumen de una búsqueda, ya con sus listas escritas, antes de
        registrarlo: si el servicio se corta, al volver registra el mismo, con las mismas horas."""
        directory = self.directory(search_id)
        directory.mkdir(parents=True, exist_ok=True)
        _write_atomic(directory / _SUMMARY, summary)

    def load_summary(self, search_id: str) -> Mapping[str, Any] | None:
        """El resumen guardado de la búsqueda, o `None`."""
        try:
            data = (self.directory(search_id) / _SUMMARY).read_bytes()
        except FileNotFoundError:
            return None
        except OSError:
            self._on_error("checkpoint_failed")
            return None
        try:
            document = json.loads(data)
        except ValueError:
            document = None
        if not isinstance(document, dict) or canonical_json(document) != data:
            self._on_error("checkpoint_failed")
            return None
        return document

    def save_replay(self, search_id: str, plan: bytes) -> None:
        """Guarda en el disco el plan de la repetición de la búsqueda, con lo hecho
        (`buoh_research.replay.ReplayPlan`): antes del resumen y después de cada encargo."""
        directory = self.directory(search_id)
        directory.mkdir(parents=True, exist_ok=True)
        _write_atomic(directory / _REPLAY, plan)

    def load_replay(self, search_id: str) -> Mapping[str, Any] | None:
        """El plan guardado de la repetición de la búsqueda, o `None`."""
        try:
            data = (self.directory(search_id) / _REPLAY).read_bytes()
        except FileNotFoundError:
            return None
        except OSError:
            self._on_error("checkpoint_failed")
            return None
        try:
            document = json.loads(data)
        except ValueError:
            document = None
        if not isinstance(document, dict) or canonical_json(document) != data:
            self._on_error("checkpoint_failed")
            return None
        return document

    def discard(self, search_id: str) -> None:
        """Borra del disco los puntos de control de una búsqueda ya resumida. Los de `estado/`
        vencen solos, a los 8 días."""
        directory = self.directory(search_id)
        try:
            for path in directory.iterdir():
                path.unlink()
            directory.rmdir()
        except FileNotFoundError:
            return
        except OSError:
            self._on_error("checkpoint_failed")
