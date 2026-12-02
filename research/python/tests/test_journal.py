"""El registro del ciclo (PR 4d3b de ADR-0023 §14; ADR-0023 §8): en el disco y en `estado/`, con lo
que se lee comprobado entero, y un VPS reconstruido que toma la copia más nueva."""

import dataclasses
from pathlib import Path
from typing import Final

import pytest

from buoh_research import journal as jn
from buoh_research.storage import ListedObject, ObjectReadError, StorageUnavailableError
from buoh_research.study import Pattern

DAY: Final = 86_400_000
NOW: Final = 1_796_000_000_000
SEARCH: Final = "sha256:" + "1" * 64


class Bucket:
    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.modified: dict[str, int] = {}
        self.failing = False

    def put_if_absent(self, key: str, data: bytes) -> bool:
        if self.failing:
            raise StorageUnavailableError("PutObject")
        if key in self.objects:
            return False
        self.objects[key] = data
        self.modified[key] = len(self.modified)
        return True

    def get(self, key: str, max_bytes: int) -> bytes:
        if key not in self.objects:
            raise ObjectReadError("not_found")
        return self.objects[key][: max_bytes + 1]

    def list_prefix(self, prefix: str) -> tuple[ListedObject, ...]:
        return tuple(
            ListedObject(key, len(data), self.modified[key])
            for key, data in sorted(self.objects.items())
            if key.startswith(prefix)
        )


def _journal() -> jn.Journal:
    journal = jn.Journal(NOW - 3 * DAY, NOW - 3 * DAY)
    journal.searches[SEARCH] = jn.SearchEntry(
        search_id=SEARCH,
        engine_version="1.0.0",
        symbol="R_100",
        data="ticks",
        started_ms=NOW - DAY,
        last_ms=NOW - 1000,
        status="completed",
        finished_ms=NOW - 1000,
        summary_sha256="2" * 64,
        candidates_evaluated=1234,
        finalists=5,
        controls=(("shuffled", "not_computed"),),
    )
    running = "sha256:" + "3" * 64
    journal.searches[running] = jn.SearchEntry(
        running, "1.0.0", "frxXAUUSD", "ticks", NOW - 10, NOW, "running"
    )
    pattern = Pattern("autocorrelation", "R_100", None, 1, NOW - 9 * DAY, NOW - 2 * DAY, -51, 900)
    journal.studies[(NOW - 3 * DAY, "R_100")] = jn.StudyEntry(
        NOW - 3 * DAY, "R_100", NOW - DAY, (pattern,)
    )
    return journal


def test_el_registro_sale_igual_de_su_jcs() -> None:
    journal = _journal()
    parsed = jn.parse_journal(jn.journal_document(journal, NOW))
    assert parsed == journal
    assert parsed.done(SEARCH)
    assert not parsed.done("sha256:" + "3" * 64)
    assert not parsed.done("sha256:" + "4" * 64)


@pytest.mark.parametrize(
    "change",
    [
        lambda text: text.replace(b'"format_version":1', b'"format_version":2'),
        lambda text: text.replace(b'"status":"completed"', b'"status":"running"'),
        lambda text: text.replace(b'"summary_sha256":"2222', b'"summary_sha256":"zzzz'),
        lambda text: text + b"\n",
        lambda text: text.replace(b'"first_week_ms"', b'"otra":1,"first_week_ms"'),
        lambda text: text.replace(b'"data":"ticks"', b'"data":"velas"', 1),
    ],
)
def test_un_registro_que_no_es_el_del_motor_no_se_usa(change: object) -> None:
    data = jn.journal_document(_journal(), NOW)
    changed = change(data)  # type: ignore[operator]
    assert changed != data
    with pytest.raises(jn.JournalError):
        jn.parse_journal(changed)


def test_un_vps_reconstruido_toma_la_copia_mas_nueva_de_estado(tmp_path: Path) -> None:
    bucket = Bucket()
    codes: list[str] = []
    store = jn.JournalStore(tmp_path / "a", bucket, codes.append)
    journal = _journal()
    store.save(journal, NOW, upload=True)
    journal.reported_until_ms = NOW
    store.save(journal, NOW + 1, upload=True)
    # Un objeto que no es un registro, o que no tiene el SHA-256 de su nombre, más nuevo, no cuenta.
    bucket.put_if_absent("estado/" + "9" * 64, b"{}")
    renamed = jn.journal_document(jn.Journal(1, 1), NOW + 5)
    bucket.put_if_absent("estado/" + "8" * 64, renamed)
    assert store.load(NOW) == journal
    rebuilt = jn.JournalStore(tmp_path / "b", bucket, codes.append)
    found = rebuilt.load(NOW + 2)
    assert found is not None
    assert found.reported_until_ms == NOW
    assert codes == []
    # Un registro del disco que no se puede usar cuenta, y se toma el de `estado/`.
    (tmp_path / "b" / "registro.json").parent.mkdir(parents=True)
    (tmp_path / "b" / "registro.json").write_bytes(b"{")
    assert rebuilt.load(NOW + 3) == found
    assert codes == ["checkpoint_failed"]
    assert jn.JournalStore(tmp_path / "c", Bucket(), codes.append).load(NOW) is None


def test_se_copia_a_estado_al_cambiar_y_una_vez_al_dia(tmp_path: Path) -> None:
    bucket = Bucket()
    codes: list[str] = []
    store = jn.JournalStore(tmp_path, bucket, codes.append)
    journal = _journal()
    store.save(journal, NOW, upload=False)
    assert len(bucket.objects) == 1
    store.save(journal, NOW + 1000, upload=False)
    assert len(bucket.objects) == 1
    store.save(journal, NOW + 2000, upload=True)
    assert len(bucket.objects) == 2
    store.save(journal, NOW + 2000 + jn.UPLOAD_INTERVAL_MS, upload=False)
    assert len(bucket.objects) == 3
    # Si R2 falla, cuenta y el disco sigue valiendo.
    bucket.failing = True
    journal.reported_until_ms = NOW
    store.save(journal, NOW + 3 * DAY, upload=True)
    assert codes == ["storage_unavailable", "checkpoint_failed"]
    assert store.load(NOW) is not None
    assert (store.load(NOW) or journal).reported_until_ms == NOW


def test_guarda_las_busquedas_de_90_dias_y_los_estudios_sin_informe() -> None:
    journal = _journal()
    old = dataclasses.replace(
        journal.searches[SEARCH],
        search_id="sha256:" + "5" * 64,
        last_ms=NOW - 91 * DAY,
        finished_ms=NOW - 91 * DAY,
    )
    journal.searches[old.search_id] = old
    stale = dataclasses.replace(
        journal.searches["sha256:" + "3" * 64], search_id="sha256:" + "6" * 64, last_ms=0
    )
    journal.searches[stale.search_id] = stale
    journal.reported_until_ms = NOW - 2 * DAY
    journal.prune(NOW)
    assert sorted(journal.searches) == [SEARCH, "sha256:" + "3" * 64, stale.search_id]
    assert journal.studies == {}
