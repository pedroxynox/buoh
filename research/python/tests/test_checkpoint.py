"""Los puntos de control (PR 4d3 de ADR-0023 §14; ADR-0023 §6 y §7): sus filas en trozos de NDJSON
en gzip, que no cambian una vez llenos; su documento en JCS; el disco y `estado/`, cada objeto por
su SHA-256; y que lo que no pasa sus comprobaciones no se usa."""

import dataclasses
import gzip
import hashlib
import json
from pathlib import Path
from typing import Any, Final

import pytest

from buoh_research import checkpoint as ck
from buoh_research import search as se
from buoh_research.contracts import canonical_json
from buoh_research.storage import ListedObject, ObjectReadError, StorageUnavailableError

SEARCH_ID: Final = "sha256:" + "7" * 64
OTHER_ID: Final = "sha256:" + "8" * 64


class Bucket:
    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.modified: dict[str, int] = {}
        self.fail = False

    def put_if_absent(self, key: str, data: bytes) -> bool:
        if self.fail:
            raise StorageUnavailableError("put")
        if key in self.objects:
            return False
        self.objects[key] = data
        self.modified[key] = len(self.modified)
        return True

    def get(self, key: str, max_bytes: int) -> bytes:
        if key not in self.objects:
            raise ObjectReadError("not_found")
        return self.objects[key][: max_bytes + 1]

    def list_prefix(self, prefix: str, *, delimiter: bool = False) -> tuple[ListedObject, ...]:
        return tuple(
            ListedObject(key, len(data), self.modified[key])
            for key, data in sorted(self.objects.items())
            if key.startswith(prefix) and not (delimiter and "/" in key[len(prefix) :])
        )


def _rows(count: int) -> tuple[se.CandidateRow, ...]:
    rows = []
    for number in range(count):
        duplicate = number % 5 == 4
        rows.append(
            se.CandidateRow(
                candidate_number=number,
                stage="random" if number < 10 else "optuna",
                genome=(number, 2, 3),
                duplicate_of=number - 1 if duplicate else None,
                train=None
                if duplicate
                else se.Measurement(
                    number - 7,
                    number % 3,
                    number * 10,
                    number % 4,
                    None if number % 2 else hashlib.sha256(bytes([number])).hexdigest(),
                ),
                validation=None,
            )
        )
    return tuple(rows)


def _checkpoint(
    rows: int, *, search_id: str = SEARCH_ID, written: str = "2026-12-02T01:00:00.000Z"
) -> ck.Checkpoint:
    return ck.Checkpoint(
        search_id=search_id,
        engine_version="1.0.0",
        started_at_utc="2026-12-02T00:00:00.000Z",
        written_at_utc=written,
        series=(
            ck.SeriesState(
                "market",
                rows,
                validation=None,
                pbo_done=False,
                pbo_micros=None,
                list_sha256=None,
            ),
        ),
    )


def _store(tmp_path: Path, bucket: Bucket, codes: list[str]) -> ck.CheckpointStore:
    return ck.CheckpointStore(tmp_path / "estado", bucket, codes.append)


@pytest.fixture(autouse=True)
def small_chunks(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(ck, "CHUNK_ROWS", 10)


def test_las_filas_van_y_vuelven_sin_cambiar() -> None:
    rows = _rows(23)
    data = ck.encode_rows(rows[10:20])
    assert ck.encode_rows(rows[10:20]) == data
    assert gzip.decompress(data).count(b"\n") == 10
    assert ck.decode_rows(data, 10, 10) == rows[10:20]


#: Una medición válida de una fila, en JCS.
_MEASURED: Final = (
    b'{"drawdown_cents":0,"fingerprint":null,"market_days":1,"metric_micros":1,"trade_count":0}'
)


@pytest.mark.parametrize(
    "line",
    [
        b'{"duplicate_of":null,"genome":[1],"stage":"random","train":null}',
        b'{"duplicate_of":0,"genome":[1],"stage":"random","train":' + _MEASURED + b"}",
        b'{"duplicate_of":5,"genome":[1],"stage":"random","train":null}',
        b'{"duplicate_of":null,"genome":[],"stage":"random","train":' + _MEASURED + b"}",
        b'{"duplicate_of":null,"genome":[1],"stage":"otra","train":' + _MEASURED + b"}",
        b'{"genome":[1],"duplicate_of":null,"stage":"random","train":' + _MEASURED + b"}",
        b'{"duplicate_of":null,"genome":[1],"stage":"random","train":'
        + _MEASURED.replace(b'"drawdown_cents":0', b'"drawdown_cents":-1')
        + b"}",
        b'{"duplicate_of":null,"genome":[1],"stage":"random","train":'
        b'{"drawdown_cents":0,"metric_micros":1,"trade_count":0}}',
        b'{"duplicate_of":null,"genome":[1],"stage":"random","train":'
        + _MEASURED.replace(b'"fingerprint":null', b'"fingerprint":"no"')
        + b"}",
        b'{"duplicate_of":null,"genome":[1],"stage":"random","train":'
        + _MEASURED.replace(b'"market_days":1', b'"market_days":-1')
        + b"}",
    ],
    ids=[
        "sin-medicion",
        "repetida-medida",
        "repetida-posterior",
        "genoma-vacio",
        "etapa",
        "no-jcs",
        "caida-negativa",
        "formato-1",
        "huella",
        "dias-negativos",
    ],
)
def test_una_fila_que_no_es_valida_no_se_usa(line: bytes) -> None:
    with pytest.raises(ck.CheckpointError):
        ck.decode_rows(gzip.compress(line + b"\n"), 1, 1)


def test_un_trozo_tiene_sus_filas() -> None:
    data = ck.encode_rows(_rows(3))
    with pytest.raises(ck.CheckpointError):
        ck.decode_rows(data, 0, 4)
    with pytest.raises(ck.CheckpointError):
        ck.decode_rows(b"no es gzip", 0, 3)


def test_guarda_en_el_disco_y_en_estado_y_solo_reescribe_el_ultimo_trozo(tmp_path: Path) -> None:
    bucket, codes = Bucket(), list[str]()
    store = _store(tmp_path, bucket, codes)
    rows = _rows(35)
    asked: list[tuple[int, int]] = []

    def provide(index: int, start: int, stop: int) -> tuple[se.CandidateRow, ...]:
        assert index == 0
        asked.append((start, stop))
        return rows[start:stop]

    first = store.save(_checkpoint(25), provide)
    assert asked == [(0, 10), (10, 20), (20, 25)]
    asked.clear()
    second = store.save(_checkpoint(35, written="2026-12-02T02:00:00.000Z"), provide, first)
    # Los trozos llenos no cambian; el que estaba a medias se escribe entero otra vez.
    assert asked == [(20, 30), (30, 35)]
    assert second[("market", 0, 10)] == first[("market", 0, 10)]
    directory = store.directory(SEARCH_ID)
    names = {path.name for path in directory.iterdir()}
    assert names == {"punto.json", *second.values()}
    document = (directory / "punto.json").read_bytes()
    for sha in (*second.values(), hashlib.sha256(document).hexdigest()):
        assert f"estado/{sha}" in bucket.objects
        assert hashlib.sha256(bucket.objects[f"estado/{sha}"]).hexdigest() == sha
    assert json.loads(document)["series"][0]["row_count"] == 35
    loaded = store.load(SEARCH_ID)
    assert loaded is not None and loaded.record is not None
    assert loaded.record.series[0].rows == rows
    assert loaded.checkpoint.written_at_utc == "2026-12-02T02:00:00.000Z"
    assert codes == []


def test_en_un_vps_reconstruido_lo_busca_en_estado(tmp_path: Path) -> None:
    bucket, codes = Bucket(), list[str]()
    rows = _rows(15)
    old = _store(tmp_path / "viejo", bucket, codes)
    old.save(_checkpoint(5), lambda _i, start, stop: rows[start:stop])
    old.save(
        _checkpoint(15, written="2026-12-02T03:00:00.000Z"),
        lambda _i, start, stop: rows[start:stop],
    )
    # Otra búsqueda escribió después.
    old.save(
        _checkpoint(3, search_id=OTHER_ID, written="2026-12-02T04:00:00.000Z"),
        lambda _i, start, stop: rows[start:stop],
    )
    bucket.put_if_absent("estado/" + "0" * 64, b"no es un punto de control")
    # Uno del formato 1, el de la versión 1.0.0 del motor, con su hash, no se usa ni cuenta como
    # fallo, aunque sea de la misma búsqueda y más nuevo.
    first_format = _document(format_version=1, written_at_utc="2026-12-02T03:30:00.000Z")
    bucket.put_if_absent("estado/" + hashlib.sha256(first_format).hexdigest(), first_format)
    # Las notas de cada minuto, más nuevas y más que los objetos que mira, van en su carpeta y no
    # entran en la búsqueda (ADR-0027 §2).
    for index in range(ck.SEARCH_MAX_OBJECTS + 1):
        bucket.put_if_absent(f"estado/notas/2026-12-02T05/{index:064x}", b"{}")
    new = _store(tmp_path / "nuevo", bucket, codes)
    loaded = new.load(SEARCH_ID)
    assert loaded is not None and loaded.record is not None
    assert loaded.checkpoint.written_at_utc == "2026-12-02T03:00:00.000Z"
    assert loaded.record.series[0].rows == rows
    # Deja los trozos en el disco, para la próxima vez.
    assert len(list(new.directory(SEARCH_ID).iterdir())) == 2
    assert new.load("sha256:" + "9" * 64) is None
    assert codes == []


def test_un_trozo_que_no_pasa_su_hash_se_lee_de_r2_y_si_no_esta_no_se_usa(tmp_path: Path) -> None:
    bucket, codes = Bucket(), list[str]()
    store = _store(tmp_path, bucket, codes)
    rows = _rows(12)
    written = store.save(_checkpoint(12), lambda _i, start, stop: rows[start:stop])
    sha = written[("market", 0, 10)]
    (store.directory(SEARCH_ID) / sha).write_bytes(b"roto")
    loaded = store.load(SEARCH_ID)
    assert loaded is not None and loaded.record is not None
    assert loaded.record.series[0].rows == rows
    # Un trozo válido, pero otro: no es el de su SHA-256.
    (store.directory(SEARCH_ID) / sha).write_bytes(b"roto")
    other = tuple(dataclasses.replace(row, genome=(99,)) for row in rows[:10])
    bucket.objects[f"estado/{sha}"] = ck.encode_rows(other)
    loaded = store.load(SEARCH_ID)
    assert loaded is not None and loaded.record is None
    del bucket.objects[f"estado/{sha}"]
    loaded = store.load(SEARCH_ID)
    # El documento vale, con su hora de inicio; lo medido, no.
    assert loaded is not None and loaded.record is None
    assert loaded.checkpoint.started_at_utc == "2026-12-02T00:00:00.000Z"
    assert codes == ["checkpoint_failed"] * 2


def test_si_r2_falla_la_copia_del_disco_sigue_valiendo(tmp_path: Path) -> None:
    bucket, codes = Bucket(), list[str]()
    bucket.fail = True
    store = _store(tmp_path, bucket, codes)
    rows = _rows(4)
    store.save(_checkpoint(4), lambda _i, start, stop: rows[start:stop])
    assert codes == ["storage_unavailable", "checkpoint_failed"] * 2
    bucket.fail = False
    loaded = store.load(SEARCH_ID)
    assert loaded is not None and loaded.record is not None
    # El punto siguiente escribe lo que faltaba.
    store.save(_checkpoint(4, written="2026-12-02T02:00:00.000Z"), lambda _i, s, e: rows[s:e])
    assert len(bucket.objects) == 2


def _document(**override: Any) -> bytes:
    series: dict[str, Any] = {
        "chunks": [],
        "list_sha256": None,
        "pbo_done": False,
        "pbo_micros": None,
        "role": "market",
        "row_count": 0,
        "validation": None,
    }
    series.update(override.pop("series", {}))
    document = {
        "engine_version": "1.0.0",
        "format": ck.FORMAT,
        "format_version": ck.FORMAT_VERSION,
        "search_id": SEARCH_ID,
        "series": [series],
        "started_at_utc": "2026-12-02T00:00:00.000Z",
        "written_at_utc": "2026-12-02T01:00:00.000Z",
    }
    document.update(override)
    return canonical_json(document)


@pytest.mark.parametrize(
    "document",
    [
        _document(format_version=1),
        _document(written_at_utc="2026-12-01T00:00:00.000Z"),
        _document(series={"row_count": 3}),
        _document(series={"pbo_done": True, "role": "shuffled"}),
        _document(series={"pbo_micros": 5}),
        _document(series={"list_sha256": "a" * 64}),
        _document(series={"validation": [{"candidate_number": 0, "measurement": None}]}),
        _document(extra=1),
        b'{"format": "buoh-research-checkpoint"}',
    ],
    ids=[
        "version",
        "horas",
        "filas",
        "pbo-control",
        "pbo-sin-hecha",
        "lista-a-medias",
        "finalista",
        "clave",
        "no-jcs",
    ],
)
def test_un_documento_que_no_es_valido_no_se_usa(tmp_path: Path, document: bytes) -> None:
    bucket, codes = Bucket(), list[str]()
    store = _store(tmp_path, bucket, codes)
    directory = store.directory(SEARCH_ID)
    directory.mkdir(parents=True)
    (directory / "punto.json").write_bytes(document)
    assert store.load(SEARCH_ID) is None
    assert codes == ["checkpoint_failed"]


def test_el_resumen_guardado_vuelve_igual_y_se_borra_con_lo_demas(tmp_path: Path) -> None:
    bucket, codes = Bucket(), list[str]()
    store = _store(tmp_path, bucket, codes)
    assert store.load_summary(SEARCH_ID) is None
    summary = canonical_json({"search_id": SEARCH_ID})
    store.save_summary(SEARCH_ID, summary)
    assert store.load_summary(SEARCH_ID) == {"search_id": SEARCH_ID}
    store.discard(SEARCH_ID)
    assert not store.directory(SEARCH_ID).exists()
    store.discard(SEARCH_ID)
    assert codes == []
