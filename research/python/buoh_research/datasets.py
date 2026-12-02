"""La lectura de los datasets de `buoh-captura`, con sus hashes, y su caché (ADR-0023 §4; PR 4d2 de
su §14).

La API da, de cada dataset del conjunto de una búsqueda, su lugar en `dataset_log_ranges` y su
manifiesto: su clave en `buoh-captura` y los SHA-256 de su documento canónico y de sus bytes
(`ResearchSearchRegistration`). El motor lee el manifiesto y comprueba que su SHA-256 es el de la
API, que es un `DatasetManifest` en JCS y que es del dataset; después lee cada objeto que usa
`apps/backtest` y comprueba que su tamaño y su SHA-256 son los del manifiesto, antes de usarlo. Un
dataset que no pasa queda fuera, con su código de `RESEARCH_DATASET_EXCLUSIONS`, que va al estado
(ADR-0023 §10).

Lee de uno en uno, con el tope de cada objeto: 16 MiB el manifiesto y 32 MiB cada objeto, como
`apps/backtest`, y suelta cada uno antes del siguiente. De cada dataset verificado guarda solo su
referencia y las claves de sus objetos, no su manifiesto, que queda en la caché
(`F2-RESEARCH-001`).

Los objetos verificados quedan en `ObjectCache`, tal como están en R2 y con su clave de R2 por
ruta, para que `apps/backtest` escriba la vista de cada dataset sin credenciales (ADR-0024 §9). Un
objeto entra solo verificado, así que estar en la caché basta; la caché se puede borrar cuando sea,
y se vuelve a llenar desde R2. Un manifiesto de la caché se vuelve a comparar con la API, y si no
coincide se lee otra vez de R2.
"""

import functools
import hashlib
import json
import os
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Final, Literal

from buoh_research.contracts import ContractValidator, canonical_json, load_validator
from buoh_research.storage import ObjectReader, ObjectReadError, check_key

#: El manifiesto de un dataset, como en el replay y en `apps/backtest` (`MANIFEST_MAX_BYTES`).
MANIFEST_MAX_BYTES: Final = 16 * 1024 * 1024
#: Un objeto de un dataset, como en `apps/backtest` (`PART_MAX_OBJECT_BYTES`).
OBJECT_MAX_BYTES: Final = 32 * 1024 * 1024
#: El formato de la caché de los objetos: su clave de R2 bajo esta carpeta.
OBJECTS_FORMAT: Final = "objetos"

#: Lo que lee `apps/backtest` de un dataset de la captura y de uno de los lotes (`LIVE_ROLES` y
#: `BATCH_ROLES` de `apps/backtest/src/parts.ts`), y los dos documentos que lee de los dos
#: (`readDocument`).
_LIVE_ROLES: Final = frozenset({"source_events", "quality_incidents"})
_BATCH_ROLES: Final = frozenset(
    {
        "contract_offers",
        "contract_quotes",
        "market_candles",
        "normalized_ticks",
        "quality_incidents",
        "trading_sessions",
    }
)
_DOCUMENT_ROLES: Final = frozenset({"quality_profile", "source_schema"})
_BATCH_CORE_VERSION: Final = "1.1.0"
_DATASETS_PREFIX: Final = "datasets/"
_OBJECT_URI_PREFIX: Final = "s3://"

ExclusionCode = Literal[
    "manifest_hash_mismatch",
    "object_hash_mismatch",
    "object_missing",
    "object_too_large",
    "record_invalid",
]


@functools.cache
def _manifest_validator() -> ContractValidator:
    return load_validator("dataset-manifest")


@dataclass(frozen=True, slots=True)
class DatasetRef:
    """Un dataset del conjunto, como lo da la API (`ResearchDatasetManifest`): su lugar en
    `dataset_log_ranges` y su manifiesto."""

    dataset_id: str
    sequence: str
    log_number: int
    first_segment: int
    last_segment: int
    manifest_key: str
    manifest_document_sha256: str
    manifest_object_bytes_sha256: str

    @classmethod
    def of(cls, entry: Mapping[str, object]) -> DatasetRef:
        """El de una entrada de `datasets` de un registro ya validado (`api_client`)."""

        def text(name: str) -> str:
            value = entry[name]
            if not isinstance(value, str):
                raise TypeError(f"{name} es un texto.")
            return value

        def integer(name: str) -> int:
            value = entry[name]
            if not isinstance(value, int) or isinstance(value, bool):
                raise TypeError(f"{name} es un entero.")
            return value

        return cls(
            dataset_id=text("dataset_id"),
            sequence=text("sequence"),
            log_number=integer("log_number"),
            first_segment=integer("first_segment"),
            last_segment=integer("last_segment"),
            manifest_key=text("manifest_key"),
            manifest_document_sha256=text("manifest_document_sha256"),
            manifest_object_bytes_sha256=text("manifest_object_bytes_sha256"),
        )


@dataclass(frozen=True, slots=True)
class VerifiedDataset:
    """Un dataset verificado: su referencia y las claves de R2 de los objetos que usa
    `apps/backtest`, que están en la caché con su manifiesto."""

    ref: DatasetRef
    object_keys: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class DatasetExclusion:
    """Un dataset que quedó fuera, con su código (`excluded_datasets` de `ResearchEngineStatus`)."""

    dataset_id: str
    code: ExclusionCode


class _ExcludedError(Exception):
    def __init__(self, code: ExclusionCode) -> None:
        super().__init__(code)
        self.code: Final = code


class ObjectCache:
    """Los objetos verificados de `buoh-captura`, tal como están en R2, en
    `<raíz>/objetos/<clave de R2>`. Solo escribe el motor, cada objeto entero y con un nombre
    aparte antes de ponerlo en su ruta, así que quien lee nunca ve uno a medias."""

    def __init__(self, root: Path) -> None:
        self._root: Final = Path(root) / OBJECTS_FORMAT

    def path(self, key: str) -> Path:
        """La ruta del objeto de `key`."""
        return self._root.joinpath(*check_key(key).split("/"))

    def has(self, key: str) -> bool:
        return self.path(key).is_file()

    def get(self, key: str, max_bytes: int) -> bytes:
        """Los bytes de `key`, como `ObjectReader`: `ObjectReadError` si no está o pasa del tope."""
        path = self.path(key)
        try:
            size = path.stat().st_size
            if size > max_bytes:
                raise ObjectReadError("too_large")
            data = path.read_bytes()
        except FileNotFoundError:
            raise ObjectReadError("not_found") from None
        if len(data) > max_bytes:
            raise ObjectReadError("too_large")
        return data

    def add(self, key: str, data: bytes) -> None:
        """Guarda `data`, ya verificado, en la ruta de `key`."""
        path = self.path(key)
        path.parent.mkdir(parents=True, exist_ok=True)
        partial = path.with_name(f"{path.name}.{os.getpid()}.parcial")
        try:
            partial.write_bytes(data)
            partial.replace(path)
        finally:
            partial.unlink(missing_ok=True)


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _manifest(source: ObjectReader, cache: ObjectCache, ref: DatasetRef) -> Mapping[str, object]:
    """El manifiesto de `ref`, verificado: de la caché si está y tiene el SHA-256 de la API, y si
    no, de `source`."""
    if not ref.manifest_key.startswith(_DATASETS_PREFIX):
        raise _ExcludedError("record_invalid")

    def matches(data: bytes) -> bool:
        return _sha256(data) == ref.manifest_object_bytes_sha256 == ref.manifest_document_sha256

    data: bytes | None = None
    from_cache = False
    if cache.has(ref.manifest_key):
        try:
            cached = cache.get(ref.manifest_key, MANIFEST_MAX_BYTES)
        except ObjectReadError:
            cached = None
        if cached is not None and matches(cached):
            data, from_cache = cached, True
    if data is None:
        try:
            data = source.get(ref.manifest_key, MANIFEST_MAX_BYTES)
        except ObjectReadError as error:
            code: ExclusionCode = (
                "object_missing" if error.reason == "not_found" else "object_too_large"
            )
            raise _ExcludedError(code) from None
        if not matches(data):
            raise _ExcludedError("manifest_hash_mismatch")
    try:
        document = json.loads(data.decode("utf-8", errors="strict"))
    except UnicodeDecodeError, ValueError:
        raise _ExcludedError("record_invalid") from None
    if (
        canonical_json(document) != data
        or not isinstance(document, dict)
        or not _manifest_validator().is_valid(document)
        or document["dataset_id"] != ref.dataset_id
    ):
        raise _ExcludedError("record_invalid")
    if not from_cache:
        cache.add(ref.manifest_key, data)
    return document


def _object_key(entry: Mapping[str, object]) -> str:
    """La clave de un objeto del manifiesto: `datasets/sha256/<su SHA-256>`, en cualquier bucket de
    su URI, como la escribe la publicación (ADR-0020 §5)."""
    uri = entry["uri"]
    digest = entry["object_bytes_sha256"]
    if not isinstance(uri, str) or not uri.startswith(_OBJECT_URI_PREFIX):
        raise _ExcludedError("record_invalid")
    _, _, key = uri.removeprefix(_OBJECT_URI_PREFIX).partition("/")
    if key != f"{_DATASETS_PREFIX}sha256/{digest}":
        raise _ExcludedError("record_invalid")
    return key


def _objects(manifest: Mapping[str, object]) -> list[Mapping[str, object]]:
    """Los objetos del manifiesto que usa `apps/backtest`, en su orden."""
    core = manifest["manifest_core"]
    assert isinstance(core, dict)
    roles = (_BATCH_ROLES if core["schema_version"] == _BATCH_CORE_VERSION else _LIVE_ROLES) | (
        _DOCUMENT_ROLES
    )
    objects = manifest["storage_objects"]
    assert isinstance(objects, list)
    return [entry for entry in objects if entry["role"] in roles]


def _fetch_object(source: ObjectReader, cache: ObjectCache, entry: Mapping[str, object]) -> str:
    key = _object_key(entry)
    if cache.has(key):
        return key
    size = entry["size_bytes"]
    assert isinstance(size, int)
    if size > OBJECT_MAX_BYTES:
        raise _ExcludedError("object_too_large")
    try:
        data = source.get(key, size)
    except ObjectReadError as error:
        # Uno más grande que su manifiesto no es el de su SHA-256.
        raise _ExcludedError(
            "object_missing" if error.reason == "not_found" else "object_hash_mismatch"
        ) from None
    if len(data) != size or _sha256(data) != entry["object_bytes_sha256"]:
        raise _ExcludedError("object_hash_mismatch")
    cache.add(key, data)
    return key


def fetch_dataset(
    source: ObjectReader, cache: ObjectCache, ref: DatasetRef
) -> VerifiedDataset | DatasetExclusion:
    """El dataset de `ref`, con su manifiesto y sus objetos verificados en `cache`, o su exclusión.
    Un fallo de R2 que no dice nada del dataset (`StorageUnavailableError`) sale tal cual: el
    servicio lo vuelve a intentar."""
    try:
        manifest = _manifest(source, cache, ref)
        keys = tuple(_fetch_object(source, cache, entry) for entry in _objects(manifest))
    except _ExcludedError as excluded:
        return DatasetExclusion(ref.dataset_id, excluded.code)
    return VerifiedDataset(ref, keys)


def fetch_datasets(
    source: ObjectReader, cache: ObjectCache, refs: Iterable[DatasetRef]
) -> tuple[tuple[VerifiedDataset, ...], tuple[DatasetExclusion, ...]]:
    """Los datasets de `refs`, de uno en uno y en su orden: los verificados y los que quedan
    fuera."""
    verified: list[VerifiedDataset] = []
    excluded: list[DatasetExclusion] = []
    for ref in refs:
        result = fetch_dataset(source, cache, ref)
        if isinstance(result, DatasetExclusion):
            excluded.append(result)
        else:
            verified.append(result)
    return tuple(verified), tuple(excluded)


def dataset_refs(datasets: Sequence[Mapping[str, object]]) -> tuple[DatasetRef, ...]:
    """Los de `datasets` de un registro ya validado, en su orden."""
    return tuple(DatasetRef.of(entry) for entry in datasets)
