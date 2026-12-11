"""El estado de cada hora (PR 4d3b de ADR-0023 §14; ADR-0023 §4, §10 y §11): lo que lleva, la
memoria del cgroup y el disco, los errores desde el estado anterior y las reglas entre campos de
`researchEngineStatusSchema`."""

import hashlib
import json
from pathlib import Path
from typing import Any, Final

import pytest

from buoh_research import note as nt
from buoh_research import status as stt
from buoh_research.contracts import load_validator
from buoh_research.datasets import DatasetExclusion
from buoh_research.storage import StorageUnavailableError

NOW: Final = 1_796_000_000_000
HOUR: Final = stt.HOUR_MS
A: Final = "sha256:" + "a" * 64
B: Final = "sha256:" + "b" * 64


class Bucket:
    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.failing = False

    def put_if_absent(self, key: str, data: bytes) -> bool:
        if self.failing:
            raise StorageUnavailableError("PutObject")
        self.objects[key] = data
        return True

    def last(self) -> dict[str, Any]:
        key, data = list(self.objects.items())[-1]
        assert key == "estado/estados/" + hashlib.sha256(data).hexdigest()
        document: dict[str, Any] = json.loads(data)
        assert load_validator("research-engine-status").errors(document) == []
        assert stt.status_rule_errors(document) == []
        return document


class Probe:
    def disk(self) -> tuple[int, int]:
        return 70, 100

    def memory(self) -> tuple[int, int, int]:
        return 5, 10, 0


def _reporter() -> tuple[stt.StatusReporter, Bucket]:
    bucket = Bucket()
    reporter = stt.StatusReporter(bucket, Probe(), "1.0.0")
    reporter.start(NOW)
    return reporter, bucket


def test_el_estado_de_una_busqueda_en_curso() -> None:
    reporter, bucket = _reporter()
    reporter.started(A, NOW - HOUR, NOW)
    reporter.progress(
        NOW + 10, role="market", stage="random", evaluated=500, measured=400, checkpoint_ms=NOW
    )
    assert reporter.write(NOW + 20)
    assert bucket.last() == {
        "candidates_per_hour": 400,
        "disk": {"total_bytes": 100, "used_bytes": 70},
        "engine_version": "1.0.0",
        "errors": [],
        "excluded_datasets": [],
        "last_checkpoint_utc": "2026-11-30T00:53:20.000Z",
        "last_update": None,
        "memory": {"anon_bytes": 5, "max_bytes": 10},
        "schema_version": "1.0.0",
        "search": {
            "candidates_evaluated": 500,
            "role": "market",
            "search_id": A,
            "stage": "random",
            "started_at_utc": "2026-11-29T23:53:20.000Z",
        },
        "written_at_utc": "2026-11-30T00:53:20.020Z",
    }
    reporter.stage("summary")
    assert reporter.document(NOW + 30)["search"]["stage"] == "summary"
    reporter.finished(400)
    assert reporter.document(NOW + 40)["search"] is None


def test_las_candidatas_de_la_ultima_hora() -> None:
    reporter, _bucket = _reporter()
    reporter.started(A, NOW, NOW)
    reporter.progress(
        NOW + HOUR, role="market", stage="random", evaluated=1, measured=100, checkpoint_ms=None
    )
    reporter.progress(
        NOW + 2 * HOUR, role="market", stage="random", evaluated=1, measured=250, checkpoint_ms=None
    )
    assert reporter.document(NOW + 2 * HOUR)["candidates_per_hour"] == 150
    reporter.finished(250)
    reporter.started(B, NOW + 2 * HOUR, NOW + 2 * HOUR)
    reporter.progress(
        NOW + 2 * HOUR + 10,
        role="market",
        stage="random",
        evaluated=1,
        measured=30,
        checkpoint_ms=None,
    )
    # Las de la búsqueda anterior y las de esta, desde la muestra de hace una hora.
    assert reporter.document(NOW + 2 * HOUR + 10)["candidates_per_hour"] == 180
    assert reporter.document(NOW + 5 * HOUR)["candidates_per_hour"] == 0


def test_los_errores_cuentan_desde_el_estado_anterior() -> None:
    reporter, bucket = _reporter()
    reporter.error("storage_unavailable", NOW + 5)
    reporter.error("api_unavailable", NOW + 7)
    reporter.error("storage_unavailable", NOW + 9)
    # Si no puede escribirlo, los errores siguen, con el de la escritura.
    bucket.failing = True
    assert not reporter.write(NOW + 1)
    bucket.failing = False
    assert reporter.write(NOW + 2)
    # Un error posterior a la hora del ciclo: el estado no cuenta nada posterior a la suya.
    document = bucket.last()
    assert document["written_at_utc"] == "2026-11-30T00:53:20.009Z"
    assert document["errors"] == [
        {"code": "api_unavailable", "count": 1, "last_at_utc": "2026-11-30T00:53:20.007Z"},
        {"code": "storage_unavailable", "count": 3, "last_at_utc": "2026-11-30T00:53:20.009Z"},
    ]
    assert reporter.write(NOW + HOUR)
    assert bucket.last()["errors"] == []
    assert not reporter.due(NOW + 2 * HOUR - 1)
    assert reporter.due(NOW + 2 * HOUR)


def test_un_punto_de_control_con_la_hora_adelantada_no_rompe_el_estado() -> None:
    reporter, bucket = _reporter()
    reporter.started(A, NOW, NOW)
    reporter.progress(
        NOW + 10, role="market", stage="random", evaluated=1, measured=1, checkpoint_ms=NOW + 99
    )
    assert reporter.write(NOW + 20)
    # El estado va con su hora, y el punto de control, con la del estado.
    last = bucket.last()
    assert last["written_at_utc"] == last["last_checkpoint_utc"] == "2026-11-30T00:53:20.020Z"
    assert not reporter.due(NOW + 20 + HOUR - 1)


def test_los_datasets_fuera_hasta_que_se_comprueban_bien() -> None:
    reporter, _bucket = _reporter()
    reporter.exclusions(
        [], (DatasetExclusion(B, "object_missing"), DatasetExclusion(A, "manifest_hash_mismatch"))
    )
    assert reporter.document(NOW)["excluded_datasets"] == [
        {"code": "manifest_hash_mismatch", "dataset_id": A},
        {"code": "object_missing", "dataset_id": B},
    ]
    reporter.exclusions([A], ())
    assert reporter.document(NOW)["excluded_datasets"] == [
        {"code": "object_missing", "dataset_id": B}
    ]


def _update(
    result: str, commit: str | None, code: str | None, at: str = "2026-11-30T00:00:00.000Z"
) -> dict[str, Any]:
    return {"checked_at_utc": at, "code": code, "commit": commit, "result": result}


def test_el_estado_lleva_la_ultima_comprobacion_del_actualizador() -> None:
    # PR 5c de ADR-0023 §14: la deja el actualizador, con otro usuario; solo va si cumple sus
    # reglas y no es posterior a la hora del estado.
    updates: list[dict[str, Any] | None] = [
        _update("installed", "a" * 40, None),
        _update("rejected", None, "not_merged_by_owner", "2026-11-30T02:00:00.000Z"),
        _update("failed", None, "not_merged_by_owner"),
        {"checked_at_utc": "no es una hora", "code": None, "commit": None, "result": "unchanged"},
        None,
    ]
    bucket = Bucket()
    reporter = stt.StatusReporter(bucket, Probe(), "1.0.0", last_update=lambda: updates.pop(0))
    reporter.start(NOW)
    written = []
    for step in range(5):
        assert reporter.write(NOW + step * HOUR)
        written.append(bucket.last())
    assert written[0]["last_update"] == _update("installed", "a" * 40, None)
    # Una hora posterior a la del estado no va, ni mueve la suya.
    assert written[1]["last_update"] is None
    assert written[1]["written_at_utc"] == "2026-11-30T01:53:20.000Z"
    assert [item["last_update"] for item in written[2:]] == [None, None, None]


def _status(**changes: Any) -> dict[str, Any]:
    reporter, _bucket = _reporter()
    reporter.error("internal", NOW)
    document = reporter.document(NOW)
    document.update(changes)
    return document


@pytest.mark.parametrize(
    ("change", "error"),
    [
        ({"disk": {"total_bytes": 1, "used_bytes": 2}}, "disk"),
        (
            {
                "excluded_datasets": [
                    {"code": "object_missing", "dataset_id": B},
                    {"code": "object_missing", "dataset_id": A},
                ]
            },
            "excluded_datasets",
        ),
        (
            {
                "errors": [
                    {"code": "internal", "count": 1, "last_at_utc": "2026-11-30T00:53:20.000Z"},
                    {"code": "api_rejected", "count": 1, "last_at_utc": "2026-11-30T00:53:20.000Z"},
                ]
            },
            "errors",
        ),
        ({"last_checkpoint_utc": "2026-11-30T00:53:20.001Z"}, "last_checkpoint_utc"),
        (
            {"last_update": _update("installed", None, None)},
            "last_update.commit",
        ),
        (
            {"last_update": _update("unchanged", "a" * 40, None)},
            "last_update.commit",
        ),
        (
            {"last_update": _update("rejected", None, "tests_failed")},
            "last_update.code",
        ),
        (
            {"last_update": _update("failed", None, None)},
            "last_update.code",
        ),
        (
            {"last_update": _update("unchanged", None, None, "2026-11-30T00:53:20.001Z")},
            "last_update",
        ),
    ],
)
def test_las_reglas_entre_campos_del_estado(change: dict[str, Any], error: str) -> None:
    assert stt.status_rule_errors(_status()) == []
    assert error in stt.status_rule_errors(_status(**change))


def test_la_memoria_del_cgroup_y_el_disco(tmp_path: Path) -> None:
    proc = tmp_path / "proc"
    (proc / "self").mkdir(parents=True)
    (proc / "self" / "cgroup").write_text("0::/system.slice/buoh-motor.service\n", "ascii")
    (proc / "meminfo").write_text("MemTotal:        8000000 kB\nMemFree: 1 kB\n", "ascii")
    cgroup = tmp_path / "cgroup" / "system.slice" / "buoh-motor.service"
    cgroup.mkdir(parents=True)
    (cgroup / "memory.stat").write_text("file 10\nanon 123456\nanon_thp 0\n", "ascii")
    (cgroup / "memory.max").write_text("6442450944\n", "ascii")
    (cgroup / "memory.events").write_text("low 0\nhigh 0\nmax 3\noom 1\noom_kill 2\n", "ascii")
    probe = nt.SystemProbe(tmp_path, proc=proc, cgroup_root=tmp_path / "cgroup")
    assert probe.memory() == (123456, 6442450944, 2)
    (cgroup / "memory.max").write_text("max\n", "ascii")
    assert probe.memory() == (123456, 8_000_000 * 1024, 2)
    used, total = probe.disk()
    assert 0 < used <= total
    # Sin cgroup, sin /proc o con una ruta que sube, cuenta como 0.
    (proc / "self" / "cgroup").write_text("0::/../../etc\n", "ascii")
    assert probe.memory() == (0, 8_000_000 * 1024, 0)
    empty = nt.SystemProbe(tmp_path / "no", proc=tmp_path / "no", cgroup_root=tmp_path / "no")
    assert empty.memory() == (0, 0, 0)
    assert empty.disk() == (0, 0)


def test_el_parte_de_la_nota_lleva_las_fases_en_su_orden_y_los_errores_de_la_ultima_hora() -> None:
    reporter, _bucket = _reporter()
    reporter.error("api_unavailable", NOW - 1)
    reporter.registering(NOW)
    reporter.started(A, NOW + 5, NOW + 5, budgets=[("market", 72), ("shuffled", 72)])
    reporter.phase("data", None, NOW + 10)
    reporter.phase("study", None, NOW + 20)
    reporter.phase("random", "market", NOW + 30)
    # Lo que la búsqueda vuelve a recorrer, o lo que no es de sus series, no cuenta.
    reporter.phase("data", None, NOW + 40)
    reporter.phase("random", "market", NOW + 40)
    reporter.phase("random", "r_100", NOW + 40)
    reporter.phase("summary", "market", NOW + 40)
    reporter.progress(
        NOW + 50,
        role="market",
        stage="random",
        evaluated=30,
        measured=30,
        checkpoint_ms=None,
        evaluated_by_role={"market": 30},
    )
    reporter.error("internal", NOW + 60)
    parte = reporter.parte(NOW + HOUR - 1, [])
    assert parte["search"] == {
        "phases": [
            {"phase": "registration", "role": None, "started_at_utc": nt.utc_text(NOW)},
            {"phase": "data", "role": None, "started_at_utc": nt.utc_text(NOW + 10)},
            {"phase": "study", "role": None, "started_at_utc": nt.utc_text(NOW + 20)},
            {"phase": "random", "role": "market", "started_at_utc": nt.utc_text(NOW + 30)},
        ],
        "search_id": A,
        "series": [
            {"budget": 72, "candidates_evaluated": 30, "role": "market"},
            {"budget": 72, "candidates_evaluated": 0, "role": "shuffled"},
        ],
        "started_at_utc": nt.utc_text(NOW + 5),
    }
    assert parte["measured"] == 30
    # El de hace una hora justa ya no cuenta.
    assert parte["errors"] == {"internal": [NOW + 60]}
    assert parte["latest_ms"] == NOW + HOUR - 1


def test_tras_un_reinicio_la_misma_busqueda_conserva_sus_fases() -> None:
    first, _bucket = _reporter()
    first.registering(NOW)
    first.started(A, NOW, NOW, budgets=[("market", 72), ("shuffled", 72)])
    first.phase("data", None, NOW + 10)
    first.phase("evolutionary", "market", NOW + 20)
    saved = first.parte(NOW + 30, [])
    again, _bucket = _reporter()
    again.restore(saved)
    again.registering(NOW + HOUR)
    again.started(A, NOW, NOW + HOUR, budgets=[("market", 72), ("shuffled", 72)])
    again.phase("data", None, NOW + HOUR)
    again.phase("optuna", "market", NOW + HOUR + 10)
    phases = again.parte(NOW + HOUR + 20, [])["search"]["phases"]
    assert [(item["phase"], item["role"]) for item in phases] == [
        ("registration", None),
        ("data", None),
        ("evolutionary", "market"),
        ("optuna", "market"),
    ]
    assert phases[0]["started_at_utc"] == nt.utc_text(NOW)
    # Con el reloj atrás tras el reinicio, el parte no es anterior a las fases que conserva.
    behind, _bucket = _reporter()
    behind.restore(saved)
    behind.started(A, NOW, NOW - HOUR, budgets=[("market", 72), ("shuffled", 72)])
    assert behind.parte(NOW - HOUR, [])["latest_ms"] == NOW + 20
    # La misma búsqueda, si vuelve a empezar con otra hora, como sin punto de control, tampoco las
    # toma.
    later, _bucket = _reporter()
    later.restore(saved)
    later.registering(NOW + HOUR)
    later.started(A, NOW + HOUR, NOW + HOUR, budgets=[("market", 72), ("shuffled", 72)])
    assert later.parte(NOW + HOUR, [])["search"]["phases"] == [
        {"phase": "registration", "role": None, "started_at_utc": nt.utc_text(NOW + HOUR)}
    ]
    # Otra búsqueda empieza con su registro.
    other, _bucket = _reporter()
    other.restore(saved)
    other.registering(NOW + HOUR)
    other.started(B, NOW + HOUR, NOW + HOUR, budgets=[("market", 72), ("shuffled", 72)])
    assert other.parte(NOW + HOUR, [])["search"]["phases"] == [
        {"phase": "registration", "role": None, "started_at_utc": nt.utc_text(NOW + HOUR)}
    ]
    # Un parte que no vale no se toma.
    broken, _bucket = _reporter()
    broken.restore({"search": {"phases": [{"phase": 1}], "search_id": A}})
    broken.started(A, NOW, NOW, budgets=[("market", 72), ("shuffled", 72)])
    assert [item["phase"] for item in broken.parte(NOW, [])["search"]["phases"]] == ["registration"]
