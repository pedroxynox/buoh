"""La caché de las series del motor (PR 4d1 de ADR-0023 §14): cada parte de la vista se comprueba
al entrar, y después la serie se lee de parte en parte con los mismos eventos que da
`view_inputs`."""

import copy
import gzip
import hashlib
import json
from pathlib import Path
from typing import Any, Final

import pytest

from buoh_research import evaluator as ev
from buoh_research import host as hs
from buoh_research import view as vw
from buoh_research.cache import CachedSeries, DatasetView, SeriesCache, ViewPartRef
from buoh_research.contracts import canonical_json
from scripts import datos_sinteticos as ds
from tests.vectors import REPO_ROOT

FIXTURES: Final = REPO_ROOT / "packages" / "contracts" / "test" / "fixtures"
with (FIXTURES / "backtest-contracts.json").open("rb") as _file:
    VIEW: Final[dict[str, Any]] = json.load(_file)["view"]
PROFILE: Final = ev.EvaluatorProfile(id="deriv_options-publication-v1-R_100", sha256="ef" * 32)


def _part(events: list[dict[str, Any]]) -> tuple[bytes, ViewPartRef]:
    logical = b"".join(canonical_json(event) + b"\n" for event in events)
    data = gzip.compress(logical, mtime=0)
    return data, ViewPartRef(
        object_sha256=hashlib.sha256(data).hexdigest(),
        logical_sha256=hashlib.sha256(logical).hexdigest(),
        row_count=len(events),
    )


def _events() -> list[dict[str, Any]]:
    """Salud degradada con su continuidad pendiente, y ticks con cada origen y cada marca."""
    recovered = copy.deepcopy(VIEW["tick"])
    recovered.update(
        origin="history_recovery",
        quality_flags=[],
        observation_id="01890a5d-ac96-7c4b-9f2e-3a1b2c3d4e60",
        instant_utc="2026-11-02T00:00:11.037Z",
        event_time_utc="2026-11-02T00:00:11.000Z",
        quote_decimal="1234.5",
        symbol="frxXAUUSD",
    )
    del recovered["unrecorded_since_utc"]
    downloaded = copy.deepcopy(recovered)
    downloaded.update(
        origin="history_download",
        quality_flags=["delivery_delayed"],
        observation_id="01890a5d-ac96-7c4b-9f2e-3a1b2c3d4e61",
        quote_decimal="-0.000001",
    )
    return [VIEW["health"], VIEW["tick"], recovered, downloaded]


def test_una_parte_de_la_cache_da_los_eventos_de_view_inputs(tmp_path: Path) -> None:
    events = _events()
    data, ref = _part(events)
    cache = SeriesCache(tmp_path)
    assert not cache.has_view_part(ref)
    cache.add_view_part(data, ref)
    assert cache.has_view_part(ref)
    view = DatasetView(sequence="R_100", log_number=4, profile=PROFILE, parts=(ref,))
    expected = list(vw.view_inputs(events, sequence="R_100", log_number=4, profile=PROFILE))
    assert list(cache.view_inputs(view)) == expected
    # Se lee igual otra vez, y sin `pickle`: solo arrays de NumPy.
    assert list(cache.view_inputs(view)) == expected
    assert [path.name for path in (tmp_path / "vista-1").iterdir()] == [f"{ref.object_sha256}.npz"]


def test_una_parte_que_no_es_la_de_su_referencia_no_entra(tmp_path: Path) -> None:
    data, ref = _part(_events())
    cache = SeriesCache(tmp_path)
    for wrong in (
        ViewPartRef("0" * 64, ref.logical_sha256, ref.row_count),
        ViewPartRef(ref.object_sha256, "0" * 64, ref.row_count),
        ViewPartRef(ref.object_sha256, ref.logical_sha256, ref.row_count + 1),
    ):
        with pytest.raises(vw.ViewPartError):
            cache.add_view_part(data, wrong)
    assert not (tmp_path / "vista-1").exists() or not any((tmp_path / "vista-1").iterdir())


def test_una_parte_que_falta_en_la_cache(tmp_path: Path) -> None:
    _data, ref = _part(_events())
    view = DatasetView(sequence="R_100", log_number=1, profile=PROFILE, parts=(ref,))
    with pytest.raises(FileNotFoundError):
        list(SeriesCache(tmp_path).view_inputs(view))
    with pytest.raises(ValueError, match="SHA-256"):
        SeriesCache(tmp_path).has_view_part(ViewPartRef("../x", "0" * 64, 1))


def test_la_serie_de_la_cache_es_la_de_memoria(tmp_path: Path) -> None:
    # Partes de 1000 filas: la serie cruza varias.
    cached = ds.cached_series(SeriesCache(tmp_path), "R_100", 2, seed=1, pattern=True, rows=1000)
    memory = ds.series("R_100", 2, seed=1, pattern=True)
    source = cached.items
    assert isinstance(source, CachedSeries)
    assert len(source.views[0].parts) > 3
    assert tuple(source) == memory.items
    # Se recorre más de una vez, con los mismos registros, y los de los lotes sin leer la vista.
    assert tuple(source) == memory.items
    records = [item.input for item in memory.items if not isinstance(item.input, hs.ViewTickInput)]
    assert list(source.records()) == [
        item for item in records if not isinstance(item, hs.HealthInput)
    ]
    assert (cached.symbol, cached.quality_profile_id) == (memory.symbol, memory.quality_profile_id)
