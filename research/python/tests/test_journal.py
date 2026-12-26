"""El registro del ciclo (PR 4d3b de ADR-0023 §14; ADR-0023 §8): en el disco y en `estado/`, con lo
que se lee comprobado entero, y un VPS reconstruido que toma la copia más nueva."""

import dataclasses
import json
from pathlib import Path
from typing import Final

import pytest

from buoh_research import journal as jn
from buoh_research.contracts import canonical_json
from buoh_research.storage import ListedObject, ObjectReadError, StorageUnavailableError
from buoh_research.study import Pattern

DAY: Final = 86_400_000
NOW: Final = 1_796_000_000_000
# Los lunes a las 00:00 UTC de la semana de `NOW` y de la anterior.
MONDAY: Final = 1_795_996_800_000
LAST_MONDAY: Final = MONDAY - 7 * DAY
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

    def list_prefix(self, prefix: str, *, delimiter: bool = False) -> tuple[ListedObject, ...]:
        if self.failing:
            raise StorageUnavailableError("ListObjectsV2")
        return tuple(
            ListedObject(key, len(data), self.modified[key])
            for key, data in sorted(self.objects.items())
            if key.startswith(prefix) and not (delimiter and "/" in key[len(prefix) :])
        )


def _journal() -> jn.Journal:
    journal = jn.Journal(LAST_MONDAY, LAST_MONDAY)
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
        filtered_ms=NOW - 900,
        market_filters=(5, (5, 4, 3, 2, 1)),
        proposals=(jn.Proposal(2, "sha256:" + "8" * 64, False, NOW - 800),),
    )
    running = "sha256:" + "3" * 64
    journal.searches[running] = jn.SearchEntry(
        running,
        "1.0.0",
        "frxXAUUSD",
        "ticks",
        NOW - 10,
        NOW,
        "running",
        engine_commit="c" * 40,
    )
    journal.parity_mismatches["0.9.0"] = NOW - 200 * DAY
    journal.failing_controls["0.8.0"] = NOW - 300 * DAY
    pattern = Pattern("autocorrelation", "R_100", None, 1, NOW - 9 * DAY, NOW - 2 * DAY, -51, 900)
    journal.studies[(LAST_MONDAY, "R_100")] = jn.StudyEntry(
        LAST_MONDAY, "R_100", NOW - DAY, (pattern,)
    )
    return journal


def _older(data: bytes, version: int) -> bytes:
    """El JCS de un registro como lo escribía la versión `version`: sin lo de la repetición de cada
    búsqueda y, en la 3, sin el historial de los controles ni las versiones que fallan."""
    document = json.loads(data)
    for search in document["searches"]:
        for key in ("filtered_ms", "findings", "market_filters", "proposals"):
            del search[key]
    if version == 3:
        del document["control_history"], document["failing_controls"]
    document["format_version"] = version
    return canonical_json(document)


def _without_evaluation(journal: jn.Journal) -> jn.Journal:
    for entry in list(journal.searches.values()):
        journal.searches[entry.search_id] = dataclasses.replace(
            entry, filtered_ms=None, market_filters=None, findings=(), proposals=()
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
        # La versión 1 no llevaba el commit de cada búsqueda, y la 2, su paridad.
        lambda text: text.replace(b'"format_version":5', b'"format_version":2'),
        # La 3 no lleva los controles que fallan, y la 4, lo de la repetición; la 5, los dos.
        lambda text: text.replace(b'"format_version":5', b'"format_version":3'),
        lambda text: text.replace(b'"format_version":5', b'"format_version":4'),
        lambda text: text.replace(
            b'"filtered_ms":' + str(NOW - 900).encode(), b'"filtered_ms":null'
        ),
        lambda text: text.replace(b'"market_filters":[5,[5,4', b'"market_filters":[6,[6,4'),
        lambda text: text.replace(b'"market_filters":[5,[5,4', b'"market_filters":[4,[5,4'),
        lambda text: text.replace(b"[5,4,3,2,1]", b"[5,4,3,2]"),
        # Dos congelaciones de la misma candidata.
        lambda text: text.replace(
            b'"proposals":[[2,', b'"proposals":[[2,"sha256:' + b"8" * 64 + b'",true,1],[2,'
        ),
        lambda text: text.replace(b'"sha256:8888', b'"sha256:x888', 1),
        lambda text: text.replace(b'"failing_controls":[["0.8.0",', b'"failing_controls":[["0.8",'),
        lambda text: text.replace(b'"failing_controls":[', b'"failing_controls":[["0.8.0",1],'),
        lambda text: text.replace(b'"parity_mismatches":[["0.9.0"', b'"parity_mismatches":[["0.9"'),
        lambda text: text.replace(
            b'"parity_mismatches":[["0.9.0",', b'"parity_mismatches":[["0.9.0","1",'
        ),
        lambda text: text.replace(b'"parity_mismatches":[', b'"parity_mismatches":[["0.9.0",1],'),
        lambda text: text.replace(b'"engine_commit":null', b'"engine_commit":"abc"', 1),
        lambda text: text.replace(b'"status":"completed"', b'"status":"running"'),
        lambda text: text.replace(b'"summary_sha256":"2222', b'"summary_sha256":"zzzz'),
        lambda text: text + b"\n",
        lambda text: text.replace(b'"first_week_ms"', b'"otra":1,"first_week_ms"'),
        lambda text: text.replace(b'"data":"ticks"', b'"data":"velas"', 1),
        lambda text: text.replace(
            f'"reported_until_ms":{LAST_MONDAY}'.encode(),
            f'"reported_until_ms":{LAST_MONDAY + DAY}'.encode(),
        ),
    ],
)
def test_un_registro_que_no_es_el_del_motor_no_se_usa(change: object) -> None:
    data = jn.journal_document(_journal(), NOW)
    changed = change(data)  # type: ignore[operator]
    assert changed != data
    with pytest.raises(jn.JournalError):
        jn.parse_journal(changed)


def test_un_registro_de_la_version_3_se_lee_sin_controles_que_fallan() -> None:
    """La versión del motor que trae la 4 lee el registro de la anterior, para no volver a correr
    las búsquedas que ya resumió (PR 6b de ADR-0025 §15)."""
    journal = _journal()
    journal.failing_controls.clear()
    data = jn.journal_document(journal, NOW)
    old = _older(data, 3)
    assert old != data
    assert jn.parse_journal(old) == _without_evaluation(journal)


def test_un_registro_de_la_version_4_se_lee_sin_lo_de_la_repeticion() -> None:
    """La versión del motor que trae la 5 lee el registro de la anterior (PR del informe
    semanal): sus búsquedas quedan sin filtros, hallazgos ni congelaciones."""
    journal = _journal()
    found = jn.parse_journal(_older(jn.journal_document(journal, NOW), 4))
    assert found == _without_evaluation(journal)
    assert found.failing_controls == {"0.8.0": NOW - 300 * DAY}


def test_guarda_los_filtros_y_las_congelaciones_de_una_busqueda_una_vez() -> None:
    journal = _journal()
    entry = journal.searches[SEARCH]
    journal.searches[SEARCH] = dataclasses.replace(
        entry, filtered_ms=None, market_filters=None, proposals=()
    )
    found = ((3, "sha256:" + "7" * 64),)
    assert journal.record_filters(SEARCH, NOW, (5, (5, 5, 5, 5, 5)), found)
    # Tras un corte, la repetición los vuelve a dar: conservan su hora.
    assert not journal.record_filters(SEARCH, NOW + 1, (5, (0, 0, 0, 0, 0)), ())
    assert not journal.record_filters("sha256:" + "4" * 64, NOW, (0, (0, 0, 0, 0, 0)), ())
    assert journal.record_proposal(SEARCH, NOW + 2, 3, "sha256:" + "7" * 64, False)
    assert not journal.record_proposal(SEARCH, NOW + 3, 3, "sha256:" + "7" * 64, False)
    entry = journal.searches[SEARCH]
    assert entry.filtered_ms == NOW
    assert entry.market_filters == (5, (5, 5, 5, 5, 5))
    assert entry.findings == found
    assert entry.proposals == (jn.Proposal(3, "sha256:" + "7" * 64, False, NOW + 2),)
    assert entry.end_ms == NOW + 2
    assert jn.parse_journal(jn.journal_document(journal, NOW)) == journal


def test_lo_de_la_repeticion_sale_del_registro_cuando_ya_no_va_en_ningun_informe() -> None:
    journal = _journal()
    journal.prune(NOW)
    assert journal.searches[SEARCH].proposals != ()
    # Con su semana informada, lo deja; una que sigue repitiendo, no.
    journal.reported_until_ms = MONDAY + 7 * DAY
    replaying = dataclasses.replace(
        journal.searches[SEARCH], search_id="sha256:" + "5" * 64, replaying=True
    )
    journal.searches[replaying.search_id] = replaying
    journal.prune(NOW)
    assert journal.searches[SEARCH] == dataclasses.replace(
        _journal().searches[SEARCH],
        filtered_ms=None,
        market_filters=None,
        findings=(),
        proposals=(),
    )
    assert journal.searches[replaying.search_id] == replaying


def test_una_version_con_los_controles_fallando_queda_marcada() -> None:
    """Con 4 aprobados en los últimos 20, la versión queda marcada aunque después salgan de los 20
    (ADR-0025 §4: hasta una versión nueva), y el historial no vence con las búsquedas, que salen
    del registro a los 90 días."""
    journal = jn.Journal(LAST_MONDAY, LAST_MONDAY)

    def finish(index: int, result: jn.ControlResult, at: int) -> None:
        entry = jn.SearchEntry(
            f"sha256:{index:064x}",
            "1.0.0",
            "R_100",
            "ticks",
            at - 1,
            at,
            "completed",
            at,
            summary_sha256="2" * 64,
            controls=(("shuffled", result),),
        )
        journal.searches[entry.search_id] = entry
        journal.record_controls(entry, at)
        # Otra vez, como al terminar su repetición: no cuenta dos veces.
        journal.record_controls(entry, at)

    # Tres aprobados, cada uno a 50 días del anterior: el primero sale del registro.
    for index in range(3):
        finish(index, "approved", NOW + index * 50 * DAY)
        journal.prune(NOW + index * 50 * DAY)
    assert len(journal.searches) == 2
    assert journal.recent("1.0.0") == (3, 3)
    assert journal.failing_controls == {}
    finish(3, "approved", NOW + 150 * DAY)
    assert journal.failing_controls == {"1.0.0": NOW + 150 * DAY}
    for index in range(4, 30):
        finish(index, "not_approved", NOW + 151 * DAY + index)
    assert journal.recent("1.0.0") == (20, 0)
    assert journal.failing_controls == {"1.0.0": NOW + 150 * DAY}
    assert journal.recent("1.0.0", ["approved", "not_computed"]) == (20, 1)
    assert journal.recent("0.9.0") == (0, 0)
    # Sin calcular, ni en curso, no cuenta.
    for status in ("running", "elsewhere"):
        other = dataclasses.replace(
            journal.searches[f"sha256:{29:064x}"],
            search_id="sha256:" + "e" * 64,
            status=status,
            controls=(("shuffled", "approved"),),
        )
        journal.record_controls(other, NOW)
    assert journal.recent("1.0.0") == (20, 0)
    again = jn.parse_journal(jn.journal_document(journal, NOW + 200 * DAY))
    assert again.control_history == journal.control_history
    assert again.failing_controls == journal.failing_controls


def test_dentro_de_una_busqueda_del_oro_los_controles_van_en_el_orden_de_sus_series() -> None:
    """La barajada corre antes que R_100: de 21 controles, el que sale de los 20 es la barajada
    de la búsqueda más vieja, y el de R_100, aprobado, cuenta con otros 3 (ADR-0025 §4)."""
    journal = jn.Journal(LAST_MONDAY, LAST_MONDAY)
    gold = jn.SearchEntry(
        "sha256:" + "f" * 64,
        "1.0.0",
        "frxXAUUSD",
        "ticks",
        NOW,
        NOW + 1,
        "completed",
        NOW + 1,
        summary_sha256="2" * 64,
        controls=(("shuffled", "not_approved"), ("r_100", "approved")),
    )
    journal.searches[gold.search_id] = gold
    journal.record_controls(gold, NOW)
    for index in range(19):
        entry = jn.SearchEntry(
            f"sha256:{index:064x}",
            "1.0.0",
            "R_100",
            "ticks",
            NOW + 2 + index,
            NOW + 3 + index,
            "completed",
            NOW + 3 + index,
            summary_sha256="2" * 64,
            controls=(("shuffled", "approved" if index < 3 else "not_approved"),),
        )
        journal.searches[entry.search_id] = entry
        journal.record_controls(entry, NOW)
    assert journal.recent("1.0.0") == (20, 4)
    assert journal.failing_controls == {"1.0.0": NOW}
    history = journal.control_history["1.0.0"]
    assert history[0] == (NOW + 1, gold.search_id, "r_100", "approved")
    assert jn.parse_journal(jn.journal_document(journal, NOW)).control_history == {"1.0.0": history}
    # Un historial con R_100 antes que la barajada de la misma búsqueda no vale.
    document = json.loads(jn.journal_document(journal, NOW))
    document["control_history"] = [
        [
            "1.0.0",
            [
                [NOW + 1, gold.search_id, "r_100", "approved"],
                [NOW + 1, gold.search_id, "shuffled", "not_approved"],
            ],
        ]
    ]
    with pytest.raises(jn.JournalError, match="orden"):
        jn.parse_journal(canonical_json(document))


def test_el_historial_de_un_registro_de_la_version_3_sale_de_sus_busquedas() -> None:
    journal = jn.Journal(LAST_MONDAY, LAST_MONDAY)
    for index in range(4):
        journal.searches[f"sha256:{index:064x}"] = jn.SearchEntry(
            f"sha256:{index:064x}",
            "1.0.0",
            "frxXAUUSD",
            "ticks",
            NOW - 10 + index,
            NOW - 5 + index,
            "completed",
            NOW - 5 + index,
            summary_sha256="2" * 64,
            controls=(("shuffled", "approved"), ("r_100", "not_computed")),
        )
    data = jn.journal_document(journal, NOW)
    found = jn.parse_journal(_older(data, 3))
    assert found.recent("1.0.0") == (4, 4)
    assert found.failing_controls == {"1.0.0": NOW}
    for broken in (
        data.replace(b'"control_history":[]', b'"control_history":[["1.0.0",[]]]'),
        data.replace(
            b'"control_history":[]',
            b'"control_history":[["1.0.0",[[1,"x","shuffled","approved"]]]]',
        ),
    ):
        with pytest.raises(jn.JournalError):
            jn.parse_journal(broken)


def test_un_vps_reconstruido_toma_la_copia_mas_nueva_de_estado(tmp_path: Path) -> None:
    bucket = Bucket()
    codes: list[str] = []
    store = jn.JournalStore(tmp_path / "a", bucket, codes.append)
    journal = _journal()
    store.save(journal, NOW, upload=True)
    journal.reported_until_ms = MONDAY
    store.save(journal, NOW + 1, upload=True)
    # Un objeto que no es un registro, o que no tiene el SHA-256 de su nombre, más nuevo, no cuenta.
    bucket.put_if_absent("estado/" + "9" * 64, b"{}")
    renamed = jn.journal_document(jn.Journal(1, 1), NOW + 5)
    bucket.put_if_absent("estado/" + "8" * 64, renamed)
    assert store.load(NOW) == journal
    rebuilt = jn.JournalStore(tmp_path / "b", bucket, codes.append)
    found = rebuilt.load(NOW + 2)
    assert found is not None
    assert found.reported_until_ms == MONDAY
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
    journal.reported_until_ms = MONDAY
    store.save(journal, NOW + 2000 + jn.UPLOAD_INTERVAL_MS + 1000, upload=True)
    assert codes == ["storage_unavailable", "checkpoint_failed"]
    assert len(bucket.objects) == 3
    # La copia que no llegó va en el guardado siguiente, sin esperar un día.
    bucket.failing = False
    store.save(journal, NOW + 2000 + jn.UPLOAD_INTERVAL_MS + 2000, upload=False)
    assert len(bucket.objects) == 4
    store.save(journal, NOW + 2000 + jn.UPLOAD_INTERVAL_MS + 3000, upload=False)
    assert len(bucket.objects) == 4
    loaded = store.load(NOW)
    assert loaded is not None
    assert loaded.reported_until_ms == MONDAY
    # Un fallo de R2 al buscar el registro sale, para que el ciclo lo vuelva a intentar.
    bucket.failing = True
    rebuilt = jn.JournalStore(tmp_path / "otro", bucket, codes.append)
    with pytest.raises(StorageUnavailableError):
        rebuilt.load(NOW)


def test_guarda_las_busquedas_de_90_dias_las_en_curso_de_8_y_los_estudios_sin_informe() -> None:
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
    journal.reported_until_ms = MONDAY
    journal.prune(NOW)
    # La en curso que no avanza en 8 días sale, y la que sí avanza queda.
    assert sorted(journal.searches) == [SEARCH, "sha256:" + "3" * 64]
    assert journal.studies == {}
