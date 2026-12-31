"""La escritura de las listas en `buoh-investigacion` (PR 4d2 de ADR-0023 §14): cada objeto en
`<prefijo>/<su SHA-256>`, las partes antes que su manifiesto, y lo que comprueba la API al registrar
el resumen (`checkSummaryLists`)."""

import gzip
import hashlib
import json
from typing import Final

import pytest

from buoh_research import lists as ls
from buoh_research import search as sr
from buoh_research.contracts import canonical_json, load_validator

SEARCH_ID: Final = "sha256:" + "5" * 64


class MemoryBucket:
    """`buoh-investigacion` en memoria: no reescribe lo que existe, como su regla de bloqueo."""

    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.writes: list[str] = []

    def put_if_absent(self, key: str, data: bytes) -> bool:
        self.writes.append(key)
        if key in self.objects:
            return False
        self.objects[key] = data
        return True

    def copy_if_absent(self, source_key: str, key: str) -> bool:
        self.writes.append(f"{source_key} -> {key}")
        if key in self.objects:
            return False
        self.objects[key] = self.objects[source_key]
        return True


def _list(role: str, symbol: str, count: int) -> sr.CandidateList:
    rows = tuple(
        sr.CandidateRow(
            candidate_number=number,
            stage="random",
            genome=(number, 1, 2),
            duplicate_of=None,
            train=sr.Measurement(
                metric_micros=number - 3,
                trade_count=2,
                drawdown_cents=0,
                market_days=1,
                fingerprint=None,
            ),
            validation=None,
        )
        for number in range(count)
    )
    return sr.candidate_list(SEARCH_ID, sr.SeriesResult(role, symbol, rows, ()))


def _check_like_the_api(bucket: MemoryBucket, lists: list[sr.CandidateList], location: str) -> None:
    """Lo que comprueba la API de cada lista (`readList` y `checkSummaryLists`)."""
    validator = load_validator("research-candidate-list")
    for candidate_list in lists:
        data = bucket.objects[f"{location}/{candidate_list.manifest_sha256}"]
        assert hashlib.sha256(data).hexdigest() == candidate_list.manifest_sha256
        manifest = json.loads(data)
        assert canonical_json(manifest) == data
        assert validator.is_valid(manifest)
        assert manifest["search_id"] == SEARCH_ID
        for part in manifest["parts"]:
            stored = bucket.objects[f"{location}/{part['object_sha256']}"]
            assert len(stored) == part["object_bytes"]
            assert len(gzip.decompress(stored)) == part["logical_bytes"]


def test_las_listas_temporales_van_a_temporal_con_cada_objeto_por_su_sha256() -> None:
    lists = [_list("market", "frxXAUUSD", 3), _list("shuffled", "frxXAUUSD", 2)]
    bucket = MemoryBucket()
    ls.write_candidate_lists(bucket, lists, "temporal")
    _check_like_the_api(bucket, lists, "temporal")
    assert all(key.startswith("temporal/") for key in bucket.objects)
    # Las partes de cada lista antes que su manifiesto.
    expected = []
    for candidate_list in lists:
        expected += [
            f"temporal/{part['object_sha256']}" for part in candidate_list.manifest["parts"]
        ]
        expected.append(f"temporal/{candidate_list.manifest_sha256}")
    assert bucket.writes == expected


def test_las_listas_permanentes_copian_sus_partes_dentro_de_r2() -> None:
    lists = [_list("market", "R_100", 4)]
    bucket = MemoryBucket()
    ls.write_candidate_lists(bucket, lists, "permanente")
    _check_like_the_api(bucket, lists, "permanente")
    part = lists[0].manifest["parts"][0]["object_sha256"]
    assert bucket.writes == [
        f"temporal/{part}",
        f"temporal/{part} -> permanente/{part}",
        f"permanente/{lists[0].manifest_sha256}",
    ]
    assert f"temporal/{lists[0].manifest_sha256}" not in bucket.objects


def test_escribir_otra_vez_no_cambia_nada() -> None:
    lists = [_list("market", "R_100", 2)]
    bucket = MemoryBucket()
    ls.write_candidate_lists(bucket, lists, "permanente")
    before = dict(bucket.objects)
    ls.write_candidate_lists(bucket, lists, "permanente")
    assert bucket.objects == before


def test_una_lista_que_no_es_la_de_su_manifiesto_no_se_escribe() -> None:
    good = _list("market", "R_100", 2)
    other = _list("market", "R_100", 3)
    broken = [
        sr.CandidateList(good.manifest, "0" * 64, good.parts),
        sr.CandidateList(good.manifest, good.manifest_sha256, other.parts),
        sr.CandidateList(good.manifest, good.manifest_sha256, good.parts + good.parts),
    ]
    for candidate_list in broken:
        bucket = MemoryBucket()
        with pytest.raises(ValueError, match="manifiesto"):
            ls.write_candidate_lists(bucket, [good, candidate_list], "temporal")
        assert bucket.writes == []


def test_el_prefijo_es_permanente_o_temporal() -> None:
    with pytest.raises(ValueError, match="prefijo"):
        ls.write_candidate_lists(MemoryBucket(), [], "estado")  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="SHA-256"):
        ls.list_key("temporal", "sha256:" + "0" * 57)
    assert ls.list_key("temporal", "a" * 64) == "temporal/" + "a" * 64


def test_las_partes_se_escriben_al_completarse_y_el_manifiesto_despues() -> None:
    lists = [_list("market", "R_100", 3), _list("shuffled", "R_100", 2)]
    bucket = MemoryBucket()
    ls.write_parts(bucket, lists[0])
    parts = [f"temporal/{part['object_sha256']}" for part in lists[0].manifest["parts"]]
    assert bucket.writes == parts
    with pytest.raises(ValueError, match="manifiesto"):
        ls.write_parts(bucket, sr.CandidateList(lists[0].manifest, "0" * 64, lists[0].parts))
    bucket.writes.clear()
    ls.write_parts(bucket, lists[1])
    ls.write_candidate_lists(bucket, lists, "permanente", parts_written=True)
    _check_like_the_api(bucket, lists, "permanente")
    # Con las partes ya escritas, no las escribe otra vez: solo las copia y escribe el manifiesto.
    assert not any(
        write.startswith("temporal/") and "->" not in write
        for write in bucket.writes[len(lists[1].parts) :]
    )
