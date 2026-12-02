"""La lectura de los datasets de `buoh-captura` con sus hashes y su caché (PR 4d2 de ADR-0023 §14):
el manifiesto tiene el SHA-256 de la API, cada objeto el de su manifiesto, y un hash que no coincide
deja fuera su dataset (ADR-0023 §13). El dataset es el del vector `market-data/v1`, con sus objetos
en `datasets/sha256/`."""

import copy
import hashlib
import json
from collections.abc import Callable
from pathlib import Path
from typing import Any, Final

import pytest

from buoh_research import datasets as ds
from buoh_research.contracts import canonical_json
from buoh_research.storage import ObjectReadError, StorageUnavailableError
from tests.vectors import VECTORS

VECTOR: Final = VECTORS / "market-data" / "v1"
#: Lo que lee `apps/backtest` de un dataset de la captura: sus segmentos, sus incidencias y sus dos
#: documentos, no sus ticks normalizados ni sus condiciones.
READ_ROLES: Final = {"source_events", "quality_incidents", "quality_profile", "source_schema"}


def _object_key(data: bytes) -> str:
    return f"datasets/sha256/{hashlib.sha256(data).hexdigest()}"


class MemoryReader:
    """`buoh-captura` en memoria, que cuenta lo que lee."""

    def __init__(self, objects: dict[str, bytes]) -> None:
        self.objects = objects
        self.reads: list[str] = []
        self.failure: Exception | None = None

    def get(self, key: str, max_bytes: int) -> bytes:
        self.reads.append(key)
        if self.failure is not None:
            raise self.failure
        if key not in self.objects:
            raise ObjectReadError("not_found")
        data = self.objects[key]
        if len(data) > max_bytes:
            raise ObjectReadError("too_large")
        return data


def _dataset(
    edit: Callable[[dict[str, Any]], None] | None = None,
) -> tuple[dict[str, Any], dict[str, bytes]]:
    """El manifiesto del vector, con cada objeto en su clave de `buoh-captura`, y esos objetos."""
    manifest = json.loads((VECTOR / "expected-dataset.canonical.json").read_bytes())
    objects: dict[str, bytes] = {}
    for entry in manifest["storage_objects"]:
        data = (VECTOR / entry["uri"].removeprefix("fixture://")).read_bytes()
        assert hashlib.sha256(data).hexdigest() == entry["object_bytes_sha256"]
        entry["uri"] = f"s3://buoh-captura/{_object_key(data)}"
        objects[_object_key(data)] = data
    if edit is not None:
        edit(manifest)
    return manifest, objects


def _published(
    manifest: dict[str, Any], objects: dict[str, bytes], data: bytes | None = None
) -> tuple[ds.DatasetRef, MemoryReader]:
    """El dataset publicado: su manifiesto en su clave y su referencia, como la da la API."""
    data = canonical_json(manifest) if data is None else data
    digest = hashlib.sha256(data).hexdigest()
    key = f"datasets/manifests/{manifest['dataset_id']}/{manifest['publication_id']}/{digest}.json"
    ref = ds.DatasetRef(
        dataset_id=manifest["dataset_id"],
        sequence="R_100",
        log_number=1,
        first_segment=0,
        last_segment=1,
        manifest_key=key,
        manifest_document_sha256=digest,
        manifest_object_bytes_sha256=digest,
    )
    return ref, MemoryReader({**objects, key: data})


def _excluded(result: ds.VerifiedDataset | ds.DatasetExclusion) -> str:
    assert isinstance(result, ds.DatasetExclusion)
    return result.code


def test_verifica_el_manifiesto_y_los_objetos_que_usa_el_backtest_y_los_guarda(
    tmp_path: Path,
) -> None:
    manifest, objects = _dataset()
    ref, reader = _published(manifest, objects)
    cache = ds.ObjectCache(tmp_path)
    result = ds.fetch_dataset(reader, cache, ref)
    assert isinstance(result, ds.VerifiedDataset)
    assert json.loads(cache.get(ref.manifest_key, ds.MANIFEST_MAX_BYTES)) == manifest
    expected = [
        _object_key(objects[_object_key_of(entry)])
        for entry in manifest["storage_objects"]
        if entry["role"] in READ_ROLES
    ]
    assert list(result.object_keys) == expected
    assert reader.reads == [ref.manifest_key, *expected]
    # Tal como están en R2, en su clave.
    for key in [ref.manifest_key, *expected]:
        assert (tmp_path / "objetos" / key).read_bytes() == reader.objects[key]
        assert cache.get(key, len(reader.objects[key])) == reader.objects[key]
    assert not (tmp_path / "objetos" / _object_key_of(_role(manifest, "normalized_ticks"))).exists()
    # Lo que ya está en la caché no se vuelve a leer.
    reader.reads.clear()
    again = ds.fetch_dataset(reader, cache, ref)
    assert again == result
    assert reader.reads == []
    assert not list(tmp_path.rglob("*.parcial"))


def _object_key_of(entry: dict[str, Any]) -> str:
    return str(entry["uri"]).removeprefix("s3://buoh-captura/")


def _role(manifest: dict[str, Any], role: str) -> dict[str, Any]:
    return next(entry for entry in manifest["storage_objects"] if entry["role"] == role)


def test_un_manifiesto_con_otro_sha256_que_el_de_la_api_deja_fuera_su_dataset(
    tmp_path: Path,
) -> None:
    manifest, objects = _dataset()
    ref, reader = _published(manifest, objects)
    cache = ds.ObjectCache(tmp_path)
    for field in ("manifest_document_sha256", "manifest_object_bytes_sha256"):
        other = ds.DatasetRef(**{**_fields(ref), field: "0" * 64})
        assert _excluded(ds.fetch_dataset(reader, cache, other)) == "manifest_hash_mismatch"
    # Otros bytes en la clave del manifiesto.
    reader.objects[ref.manifest_key] = canonical_json({**manifest, "state": "published "})
    assert _excluded(ds.fetch_dataset(reader, cache, ref)) == "manifest_hash_mismatch"
    assert reader.reads == [ref.manifest_key] * 3
    assert not (tmp_path / "objetos").exists()


def _fields(ref: ds.DatasetRef) -> dict[str, Any]:
    return {name: getattr(ref, name) for name in ref.__dataclass_fields__}


@pytest.mark.parametrize(
    ("data", "code"),
    [
        # Con el SHA-256 de sus bytes, pero sin ser su JCS.
        (lambda manifest: json.dumps(manifest, indent=2).encode(), "record_invalid"),
        (lambda manifest: b"\xff" + canonical_json(manifest), "record_invalid"),
        (lambda manifest: canonical_json({**manifest, "state": "draft"}), "record_invalid"),
        (lambda manifest: canonical_json([manifest]), "record_invalid"),
        (
            lambda manifest: canonical_json({**manifest, "dataset_id": "sha256:" + "0" * 64}),
            "record_invalid",
        ),
    ],
)
def test_un_manifiesto_que_no_es_un_dataset_manifest_en_jcs_del_dataset_lo_deja_fuera(
    tmp_path: Path, data: Callable[[dict[str, Any]], bytes], code: str
) -> None:
    manifest, objects = _dataset()
    ref, reader = _published(manifest, objects, data(manifest))
    ref = ds.DatasetRef(**{**_fields(ref), "dataset_id": manifest["dataset_id"]})
    assert _excluded(ds.fetch_dataset(reader, ds.ObjectCache(tmp_path), ref)) == code
    assert not (tmp_path / "objetos").exists()


def test_un_manifiesto_que_falta_o_pasa_de_16_mib_deja_fuera_su_dataset(tmp_path: Path) -> None:
    manifest, objects = _dataset()
    ref, reader = _published(manifest, objects)
    del reader.objects[ref.manifest_key]
    assert _excluded(ds.fetch_dataset(reader, ds.ObjectCache(tmp_path), ref)) == "object_missing"
    reader.failure = ObjectReadError("too_large")
    assert _excluded(ds.fetch_dataset(reader, ds.ObjectCache(tmp_path), ref)) == "object_too_large"
    outside = ds.DatasetRef(**{**_fields(ref), "manifest_key": "logs/000002/manifiesto.json"})
    reader.failure = None
    reader.reads.clear()
    assert _excluded(ds.fetch_dataset(reader, ds.ObjectCache(tmp_path), outside)) == (
        "record_invalid"
    )
    assert reader.reads == []


def test_un_objeto_con_otro_sha256_o_que_falta_deja_fuera_su_dataset(tmp_path: Path) -> None:
    manifest, objects = _dataset()
    incidents = _object_key_of(_role(manifest, "quality_incidents"))
    changes: list[tuple[Callable[[bytes], bytes] | None, str]] = [
        (lambda data: data[:-1] + b" ", "object_hash_mismatch"),
        (lambda data: data + b"\n", "object_hash_mismatch"),
        (lambda data: data[:-1], "object_hash_mismatch"),
        (None, "object_missing"),
    ]
    for change, code in changes:
        ref, reader = _published(manifest, objects)
        if change is None:
            del reader.objects[incidents]
        else:
            reader.objects[incidents] = change(reader.objects[incidents])
        cache = ds.ObjectCache(tmp_path / code / str(len(reader.reads)))
        assert _excluded(ds.fetch_dataset(reader, cache, ref)) == code
        assert not cache.has(incidents)


def test_un_objeto_de_mas_de_32_mib_o_fuera_de_su_sha256_no_se_lee(tmp_path: Path) -> None:
    def too_large(manifest: dict[str, Any]) -> None:
        _role(manifest, "source_schema")["size_bytes"] = ds.OBJECT_MAX_BYTES + 1

    def elsewhere(manifest: dict[str, Any]) -> None:
        entry = _role(manifest, "source_schema")
        entry["uri"] = "s3://buoh-captura/logs/000002/sha256/" + entry["object_bytes_sha256"]

    def other_name(manifest: dict[str, Any]) -> None:
        _role(manifest, "source_schema")["uri"] = "s3://buoh-captura/datasets/sha256/" + "0" * 64

    for edit, code in [
        (too_large, "object_too_large"),
        (elsewhere, "record_invalid"),
        (other_name, "record_invalid"),
    ]:
        manifest, objects = _dataset(edit)
        ref, reader = _published(manifest, objects)
        result = ds.fetch_dataset(reader, ds.ObjectCache(tmp_path / code), ref)
        assert _excluded(result) == code
        source_schema = _role(manifest, "source_schema")["object_bytes_sha256"]
        assert all(not key.endswith(source_schema) for key in reader.reads)


def test_un_manifiesto_de_la_cache_que_no_coincide_con_la_api_se_lee_otra_vez(
    tmp_path: Path,
) -> None:
    manifest, objects = _dataset()
    ref, reader = _published(manifest, objects)
    cache = ds.ObjectCache(tmp_path)
    assert isinstance(ds.fetch_dataset(reader, cache, ref), ds.VerifiedDataset)
    cache.path(ref.manifest_key).write_bytes(b"{}")
    reader.reads.clear()
    assert isinstance(ds.fetch_dataset(reader, cache, ref), ds.VerifiedDataset)
    assert reader.reads == [ref.manifest_key]
    assert cache.get(ref.manifest_key, ds.MANIFEST_MAX_BYTES) == reader.objects[ref.manifest_key]


def test_de_un_dataset_de_los_lotes_lee_sus_registros_y_sus_incidencias() -> None:
    roles = [
        "contract_offers",
        "contract_quotes",
        "market_candles",
        "normalized_ticks",
        "operational_conditions",
        "quality_incidents",
        "quality_profile",
        "source_events",
        "source_schema",
        "trading_sessions",
    ]
    entries = [{"role": role} for role in roles]
    batch = ds._objects({"manifest_core": {"schema_version": "1.1.0"}, "storage_objects": entries})
    assert [entry["role"] for entry in batch] == [
        "contract_offers",
        "contract_quotes",
        "market_candles",
        "normalized_ticks",
        "quality_incidents",
        "quality_profile",
        "source_schema",
        "trading_sessions",
    ]
    live = ds._objects({"manifest_core": {"schema_version": "1.0.0"}, "storage_objects": entries})
    assert [entry["role"] for entry in live] == [
        "quality_incidents",
        "quality_profile",
        "source_events",
        "source_schema",
    ]


def test_un_fallo_de_r2_no_deja_fuera_el_dataset(tmp_path: Path) -> None:
    manifest, objects = _dataset()
    ref, reader = _published(manifest, objects)
    reader.failure = StorageUnavailableError("get")
    with pytest.raises(StorageUnavailableError):
        ds.fetch_dataset(reader, ds.ObjectCache(tmp_path), ref)


def test_lee_los_datasets_en_su_orden_y_separa_los_que_quedan_fuera(tmp_path: Path) -> None:
    manifest, objects = _dataset()
    ref, reader = _published(manifest, objects)
    other = copy.deepcopy(manifest)
    other["publication_id"] = "0190f0f0-0000-7000-8000-000000000000"
    other_ref, other_reader = _published(other, objects)
    reader.objects.update(other_reader.objects)
    broken = ds.DatasetRef(**{**_fields(other_ref), "manifest_document_sha256": "0" * 64})
    verified, excluded = ds.fetch_datasets(
        reader, ds.ObjectCache(tmp_path), [broken, ref, other_ref]
    )
    assert [item.ref for item in verified] == [ref, other_ref]
    assert excluded == (ds.DatasetExclusion(manifest["dataset_id"], "manifest_hash_mismatch"),)


def test_la_referencia_sale_de_cada_entrada_del_registro() -> None:
    entry = {
        "dataset_id": "sha256:" + "1" * 64,
        "sequence": "lotes_horarios",
        "log_number": 2,
        "first_segment": 3,
        "last_segment": 5,
        "manifest_key": "datasets/manifests/x/y/z.json",
        "manifest_document_sha256": "a" * 64,
        "manifest_object_bytes_sha256": "b" * 64,
    }
    assert ds.dataset_refs([entry]) == (
        ds.DatasetRef(
            dataset_id="sha256:" + "1" * 64,
            sequence="lotes_horarios",
            log_number=2,
            first_segment=3,
            last_segment=5,
            manifest_key="datasets/manifests/x/y/z.json",
            manifest_document_sha256="a" * 64,
            manifest_object_bytes_sha256="b" * 64,
        ),
    )
    with pytest.raises(TypeError, match="log_number"):
        ds.DatasetRef.of({**entry, "log_number": True})


def test_la_cache_de_objetos_responde_como_un_lector(tmp_path: Path) -> None:
    cache = ds.ObjectCache(tmp_path)
    key = "datasets/sha256/" + "e" * 64
    with pytest.raises(ObjectReadError) as error:
        cache.get(key, 10)
    assert error.value.reason == "not_found"
    cache.add(key, b"12345")
    assert cache.get(key, 5) == b"12345"
    with pytest.raises(ObjectReadError) as error:
        cache.get(key, 4)
    assert error.value.reason == "too_large"
    with pytest.raises(ValueError, match="clave"):
        cache.path("datasets/../../fuera")
