"""La versión en ticks de una finalista (ADR-0033 §2; PR 1b de su §9), con los vectores de
`test-vectors/research-tick-version/v1`."""

import copy
import json
from pathlib import Path
from typing import Any, Final

import pytest

from buoh_research import tick_version as tv
from buoh_research.contracts import strategy_version_id
from tests.vectors import check_manifest, read_json

VECTORS: Final = "research-tick-version/v1"
DOCUMENT: Final[dict[str, Any]] = read_json(VECTORS, "versions.json")
CASES: Final[list[dict[str, Any]]] = DOCUMENT["cases"]
REJECTED: Final[list[dict[str, Any]]] = DOCUMENT["rejected"]
AGENDA: Final = Path(__file__).resolve().parents[1] / "agenda.json"


def test_los_vectores_son_los_de_su_manifiesto() -> None:
    check_manifest(VECTORS, ["versions.json"])


def test_los_vectores_cubren_cada_temporalidad_y_cada_tipo_de_contrato() -> None:
    """ADR-0033 §2: los vectores fijan la salida y su huella para cada temporalidad y tipo de
    contrato de las búsquedas del oro en velas."""
    seen = {
        (case["definition"]["market"]["timeframe"], case["definition"]["contract"]["contract_type"])
        for case in CASES
    }
    assert seen == {
        (timeframe, kind)
        for timeframe in ("1m", "5m", "15m")
        for kind in ("MULTUP", "MULTDOWN", "CALL", "PUT")
    }


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_da_la_version_en_ticks_de_cada_vector_con_su_huella(case: dict[str, Any]) -> None:
    definition = case["definition"]
    before = copy.deepcopy(definition)
    assert strategy_version_id(definition) == case["definition_version_id"]
    version = tv.tick_version(definition)
    assert version == case["expected"]
    assert strategy_version_id(version) == case["expected_version_id"]
    assert version["origin"] == definition["origin"]
    # No cambia la definición que recibe.
    assert definition == before


@pytest.mark.parametrize("case", REJECTED, ids=[case["name"] for case in REJECTED])
def test_rechaza_lo_que_no_tiene_version_en_ticks(case: dict[str, Any]) -> None:
    with pytest.raises(tv.TickVersionError):
        tv.tick_version(case["definition"])


def test_el_perfil_es_el_que_declaran_las_busquedas_del_oro_en_ticks() -> None:
    """ADR-0033 §2: el perfil de la versión en ticks es el de la secuencia en vivo del oro, el que
    declaran las búsquedas del oro en ticks."""
    entries = json.loads(AGENDA.read_text(encoding="utf-8"))["entries"]
    profiles = {
        (entry["market"]["quality_profile_id"], entry["market"]["quality_profile_sha256"])
        for entry in entries
        if entry["market"]["symbol"] == "frxXAUUSD" and entry["market"]["data"] == "ticks"
    }
    profile = tv.TICK_PROFILES["frxXAUUSD"]
    assert profiles == {(profile.id, profile.sha256)}


def test_las_secuencias_de_ticks_cambian_solo_las_velas() -> None:
    sequences = [
        "lotes_cotizaciones",
        "lotes_historia_horarios",
        "lotes_historia_horarios_b",
        "lotes_historia_velas",
        "lotes_horarios",
        "lotes_velas",
    ]
    assert tv.tick_sequences("frxXAUUSD", sequences) == [
        "frxXAUUSD",
        "lotes_cotizaciones",
        "lotes_historia_frxxauusd",
        "lotes_historia_horarios",
        "lotes_historia_horarios_b",
        "lotes_horarios",
    ]


@pytest.mark.parametrize(
    ("symbol", "sequences"),
    [
        ("R_100", ["lotes_cotizaciones", "lotes_horarios", "lotes_velas"]),
        ("frxXAUUSD", ["frxXAUUSD", "lotes_cotizaciones", "lotes_horarios"]),
        ("frxXAUUSD", ["frxXAUUSD", "lotes_horarios", "lotes_velas"]),
    ],
)
def test_una_serie_sin_velas_del_oro_o_mezclada_no_tiene_serie_de_ticks(
    symbol: str, sequences: list[str]
) -> None:
    with pytest.raises(tv.TickVersionError):
        tv.tick_sequences(symbol, sequences)
