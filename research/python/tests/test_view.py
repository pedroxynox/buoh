"""Las partes de la vista para el motor y sus eventos como entradas del anfitrión (PR 4b de
ADR-0023 §14).

Los eventos de ejemplo son los de `packages/contracts/test/fixtures/backtest-contracts.json`, que
cumplen `DataViewEvent` en TypeScript; las partes se arman aquí como las escribe `apps/backtest`
(`writeViewParts`): una línea en JCS por evento, en un gzip.
"""

import copy
import gzip
import hashlib
import json
from typing import Any, Final

import pytest

from buoh_research import evaluator as ev
from buoh_research import host as hs
from buoh_research import view as vw
from buoh_research.contracts import canonical_json
from tests.vectors import REPO_ROOT

FIXTURES: Final = REPO_ROOT / "packages" / "contracts" / "test" / "fixtures"
with (FIXTURES / "backtest-contracts.json").open("rb") as _file:
    VIEW: Final[dict[str, Any]] = json.load(_file)["view"]
PROFILE: Final = ev.EvaluatorProfile(id="deriv_options-publication-v1-R_100", sha256="ef" * 32)


def _tick(**changes: Any) -> dict[str, Any]:
    event: dict[str, Any] = copy.deepcopy(VIEW["tick"])
    event.update(changes)
    return event


def _part(lines: list[bytes]) -> tuple[bytes, dict[str, Any]]:
    logical = b"".join(line + b"\n" for line in lines)
    data = gzip.compress(logical, mtime=0)
    return data, {
        "object_sha256": hashlib.sha256(data).hexdigest(),
        "logical_sha256": hashlib.sha256(logical).hexdigest(),
        "row_count": len(lines),
    }


def _events_part(events: list[dict[str, Any]]) -> tuple[bytes, dict[str, Any]]:
    return _part([canonical_json(event) for event in events])


def test_lee_una_parte_y_da_sus_eventos_en_orden() -> None:
    events = [VIEW["health"], VIEW["tick"]]
    data, fields = _events_part(events)
    assert vw.read_view_part(data, **fields) == tuple(events)


def test_una_parte_de_varios_miembros_de_gzip() -> None:
    first, second = canonical_json(VIEW["health"]) + b"\n", canonical_json(VIEW["tick"]) + b"\n"
    data = gzip.compress(first, mtime=0) + gzip.compress(second, mtime=0)
    events = vw.read_view_part(
        data,
        object_sha256=hashlib.sha256(data).hexdigest(),
        logical_sha256=hashlib.sha256(first + second).hexdigest(),
        row_count=2,
    )
    assert [event["kind"] for event in events] == ["health", "tick"]


def test_los_eventos_pasan_a_entradas_del_anfitrion() -> None:
    inputs = list(
        vw.view_inputs(
            [VIEW["health"], VIEW["tick"]], sequence="R_100", log_number=2, profile=PROFILE
        )
    )
    assert inputs == [
        hs.HealthInput(
            instant_ms=vw.instant_ms("2026-11-02T00:00:09.000Z"),
            health=ev.EvaluatorHealth(
                service_health="degraded",
                open_condition_types=("connection_lost",),
                pending_continuity=True,
                failure=None,
            ),
        ),
        hs.ViewTickInput(
            instant_ms=vw.instant_ms("2026-11-02T00:00:10.037Z"),
            symbol="R_100",
            price="1234.56",
            source_time_ms=vw.instant_ms("2026-11-02T00:00:10.000Z"),
            origin="stream",
            place=ev.ObservationRef(
                sequence="R_100",
                log_number=2,
                observation_id="01890a5d-ac96-7c4b-9f2e-3a1b2c3d4e5f",
            ),
            after_unrecorded=True,
            profile=PROFILE,
        ),
    ]


def test_el_origen_y_la_marca_de_cada_tick() -> None:
    recovered = _tick(origin="history_recovery", quality_flags=[])
    del recovered["unrecorded_since_utc"]
    downloaded = _tick(origin="history_download", quality_flags=["delivery_delayed"])
    del downloaded["unrecorded_since_utc"]
    inputs = list(
        vw.view_inputs([recovered, downloaded], sequence="R_100", log_number=1, profile=PROFILE)
    )
    assert [(item.origin, item.after_unrecorded) for item in inputs] == [  # type: ignore[union-attr]
        ("history_recovery", False),
        ("stream", False),
    ]
    healthy = copy.deepcopy(VIEW["health"]) | {"pending_continuity_symbols": []}
    (health,) = vw.view_inputs([healthy], sequence="R_100", log_number=1, profile=PROFILE)
    assert isinstance(health, hs.HealthInput)
    assert health.health.pending_continuity is False


def test_el_instante_es_el_de_date_parse() -> None:
    assert vw.instant_ms("1970-01-01T00:00:00.000Z") == 0
    assert vw.instant_ms("2026-01-05T00:00:01.500Z") == 1_767_571_201_500
    assert vw.instant_ms("2024-02-29T23:59:59.999Z") == 1_709_251_199_999
    for text in ("2026-01-05T24:00:00.000Z", "2026-02-30T00:00:00.000Z", "2026-01-05T00:00:00Z"):
        with pytest.raises(ValueError):
            vw.instant_ms(text)


def _fails(data: bytes, fields: dict[str, Any], match: str) -> None:
    with pytest.raises(vw.ViewPartError, match=match) as error:
        vw.read_view_part(data, **fields)
    assert error.value.code == "part_integrity_failed"


def test_un_gzip_o_un_ndjson_que_no_son_los_de_su_nombre_fallan() -> None:
    data, fields = _events_part([VIEW["tick"]])
    _fails(data, fields | {"object_sha256": "0" * 64}, "gzip de la parte no tiene")
    _fails(data, fields | {"logical_sha256": "0" * 64}, "NDJSON de la parte no tiene")
    _fails(data, fields | {"row_count": 2}, "filas")
    cut = data[:-8]
    _fails(cut, fields | {"object_sha256": hashlib.sha256(cut).hexdigest()}, "cortado")
    plain = b"no es gzip"
    _fails(plain, fields | {"object_sha256": hashlib.sha256(plain).hexdigest()}, "no es un gzip")


def test_una_linea_que_no_es_jcs_o_no_es_un_data_view_event_falla() -> None:
    spaced = json.dumps(VIEW["tick"]).encode()
    _fails(*_part([spaced]), "canónico")
    _fails(*_part([b"{"]), "canónico")
    invalid = _tick(kind="otro")
    _fails(*_events_part([invalid]), "DataViewEvent")
    _fails(*_part([canonical_json([1])]), "DataViewEvent")
    logical = canonical_json(VIEW["tick"])
    data = gzip.compress(logical, mtime=0)
    _fails(
        data,
        {
            "object_sha256": hashlib.sha256(data).hexdigest(),
            "logical_sha256": hashlib.sha256(logical).hexdigest(),
            "row_count": 1,
        },
        "salto",
    )


def test_los_topes_de_la_parte() -> None:
    long_line = canonical_json(_tick(symbol="R" * (64 * 1024)))
    _fails(*_part([long_line]), "64 KiB")
    logical = b"\n" * (vw.VIEW_PART_MAX_LOGICAL_BYTES + 1)
    data = gzip.compress(logical, mtime=0)
    _fails(
        data,
        {
            "object_sha256": hashlib.sha256(data).hexdigest(),
            "logical_sha256": hashlib.sha256(logical).hexdigest(),
            "row_count": 1,
        },
        "64 MiB",
    )
    big = b"\0" * (vw.VIEW_PART_MAX_OBJECT_BYTES + 1)
    _fails(big, {"object_sha256": "0" * 64, "logical_sha256": "0" * 64, "row_count": 1}, "16 MiB")
    with pytest.raises(ValueError, match="filas"):
        vw.read_view_part(b"", object_sha256="0" * 64, logical_sha256="0" * 64, row_count=0)
    with pytest.raises(ValueError, match="SHA-256"):
        vw.read_view_part(b"", object_sha256="X" * 64, logical_sha256="0" * 64, row_count=1)
