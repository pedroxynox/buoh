"""La agenda del motor (PR 4d3b de ADR-0023 §14; ADR-0023 §1, paso 1): la de `research/python` da
especificaciones válidas, y cada entrada compone la suya con los datos que hay, como la API compone
el conjunto (contratos de dominio, «El conjunto»)."""

import copy
from typing import Any, Final

import pytest

from buoh_research import agenda as ag
from buoh_research import grammar as gr
from scripts import datos_sinteticos as ds

DAY: Final = ds.DAY
HOUR: Final = ds.HOUR


def _entry(**changes: Any) -> dict[str, Any]:
    spec = ds.spec(days=8, train_days=5)
    entry = {
        "days": {"train": 4, "validation": 3, "warmup": 1},
        "grammar": spec["grammar"],
        "latency_ms": 1000,
        "market": spec["market"],
        "methods": spec["methods"],
        "name": "prueba",
        "series": spec["series"],
    }
    entry.update(changes)
    return entry


def _agenda(*entries: dict[str, Any]) -> dict[str, Any]:
    return {"entries": list(entries), "format": "buoh-research-agenda", "format_version": 1}


def _interval(from_ms: int, to_ms: int, first_log: int = 1) -> dict[str, Any]:
    return {
        "dataset_count": 2,
        "first_log": first_log,
        "from_utc": ds.iso(from_ms),
        "last_log": first_log + 1,
        "to_utc": ds.iso(to_ms),
    }


def _coverage(*sequences: tuple[str, str, list[dict[str, Any]]]) -> dict[str, Any]:
    records: list[tuple[str, str, list[dict[str, Any]]]] = [
        ("lotes_cotizaciones", "records", []),
        ("lotes_horarios", "records", []),
    ]
    return {
        "sequences": [
            {"data": data, "intervals": intervals, "sequence": name}
            for name, data, intervals in [*sequences, *records]
        ]
    }


def test_la_agenda_de_research_python_da_especificaciones_validas() -> None:
    agenda = ag.load_agenda()
    assert [entry.name for entry in agenda.entries] == [
        "r100-ticks-multiplicadores",
        "r100-ticks-sube-baja",
    ]
    for entry in agenda.entries:
        end = ds.START + 400 * DAY
        coverage = _coverage(
            ("R_100", "ticks", [_interval(end - 30 * DAY, end + 5 * HOUR)]),
            ("lotes_historia_r_100", "ticks", [_interval(end - 390 * DAY, end - 30 * DAY)]),
        )
        spec = ag.compose_spec(entry, coverage)
        assert spec is not None
        assert ag.spec_errors(spec) == []
        assert spec["versions"] == {"engine": gr.ENGINE_VERSION, "evaluator": "1.0.0"}
        assert spec["period"]["to_utc"] == ds.iso(end)


def test_compone_la_serie_hacia_atras_desde_el_principio_del_dia_de_los_datos() -> None:
    entry = ag.parse_agenda(_agenda(_entry())).entries[0]
    spec = ag.compose_spec(
        entry, _coverage(("R_100", "ticks", [_interval(ds.START, ds.START + 8 * DAY + 5 * HOUR)]))
    )
    assert spec is not None
    assert spec["period"] == {"from_utc": ds.iso(ds.START), "to_utc": ds.iso(ds.START + 8 * DAY)}
    assert spec["windows"] == {
        "train": {"from_utc": ds.iso(ds.START + DAY), "to_utc": ds.iso(ds.START + 5 * DAY)},
        "validation": {
            "from_utc": ds.iso(ds.START + 5 * DAY),
            "to_utc": ds.iso(ds.START + 8 * DAY),
        },
    }
    for key in ("grammar", "market", "methods", "series"):
        assert spec[key] == entry.document[key]
    assert spec["execution"] == {
        "before_first_quote": "first_quote_backwards",
        "cost_scale": "1",
        "latency_ms": 1000,
    }
    assert 0 <= int(spec["seed"]) < 2**64


def test_los_mismos_datos_dan_la_misma_busqueda_y_los_de_otro_dia_otra() -> None:
    entry = ag.parse_agenda(_agenda(_entry())).entries[0]

    def spec_until(to_ms: int) -> dict[str, Any]:
        found = ag.compose_spec(entry, _coverage(("R_100", "ticks", [_interval(ds.START, to_ms)])))
        assert found is not None
        return found

    first = spec_until(ds.START + 8 * DAY + 5 * HOUR)
    same = spec_until(ds.START + 8 * DAY + 23 * HOUR)
    later = spec_until(ds.START + 9 * DAY + 1)
    assert ag.search_id_of(first) == ag.search_id_of(same)
    assert ag.search_id_of(first) != ag.search_id_of(later)
    assert first["seed"] != later["seed"]


def test_sin_datos_suficientes_no_compone_nada() -> None:
    entry = ag.parse_agenda(_agenda(_entry())).entries[0]
    short = _coverage(("R_100", "ticks", [_interval(ds.START + HOUR, ds.START + 8 * DAY)]))
    assert ag.compose_spec(entry, short) is None
    # Un hueco en la secuencia: solo cuenta el último tramo.
    gap = _coverage(
        (
            "R_100",
            "ticks",
            [
                _interval(ds.START, ds.START + 2 * DAY),
                _interval(ds.START + 3 * DAY, ds.START + 9 * DAY, first_log=4),
            ],
        )
    )
    assert ag.compose_spec(entry, gap) is None
    missing = {"sequences": [item for item in short["sequences"] if item["sequence"] != "R_100"]}
    assert ag.compose_spec(entry, missing) is None
    empty = _coverage(("R_100", "ticks", []))
    assert ag.compose_spec(entry, empty) is None


def test_la_historia_y_la_captura_se_siguen_si_la_captura_empieza_en_su_log_1() -> None:
    series = [
        {**item, "sequences": sorted([*item["sequences"], "lotes_historia_r_100"])}
        for item in _entry()["series"]
    ]
    entry = ag.parse_agenda(_agenda(_entry(series=series))).entries[0]
    end = ds.START + 8 * DAY + 5 * HOUR

    def coverage(first_log: int) -> dict[str, Any]:
        return _coverage(
            ("R_100", "ticks", [_interval(ds.START + 6 * DAY, end, first_log)]),
            ("lotes_historia_r_100", "ticks", [_interval(ds.START, ds.START + 6 * DAY)]),
        )

    spec = ag.compose_spec(entry, coverage(1))
    assert spec is not None
    assert spec["period"]["from_utc"] == ds.iso(ds.START)
    # Una captura que no empieza en su log 1 no sigue a la historia.
    assert ag.compose_spec(entry, coverage(3)) is None


@pytest.mark.parametrize(
    ("document", "message"),
    [
        ({"format": "buoh-research-agenda", "format_version": 1}, "format_version y entries"),
        (_agenda(), "de 1 a 64 entradas"),
        (_agenda({**_entry(), "otra": 1}), "tiene solo"),
        (_agenda(_entry(name="Prueba")), "minúsculas"),
        (_agenda(_entry(), _entry()), "se repite"),
        (_agenda(_entry(days={"train": 0, "validation": 3, "warmup": 1})), "days.train"),
        (_agenda(_entry(days={"train": 300, "validation": 300, "warmup": 0})), "400 días"),
        (_agenda(_entry(latency_ms=6000)), "execution/latency_ms"),
        (
            _agenda(_entry(market={**_entry()["market"], "data": "deriv_candles"})),
            "market/data",
        ),
    ],
)
def test_una_agenda_que_no_es_la_del_motor_no_carga(document: Any, message: str) -> None:
    with pytest.raises(ag.AgendaError, match=message):
        ag.parse_agenda(copy.deepcopy(document))


def test_la_serie_no_lleva_las_secuencias_que_no_tocan_su_periodo() -> None:
    series = [
        {**item, "sequences": sorted([*item["sequences"], "lotes_historia_r_100"])}
        for item in _entry()["series"]
    ]
    entry = ag.parse_agenda(_agenda(_entry(series=series))).entries[0]
    end = ds.START + 20 * DAY + 5 * HOUR
    # La captura en vivo cubre sola los 8 días: la historia termina antes del período.
    spec = ag.compose_spec(
        entry,
        _coverage(
            ("R_100", "ticks", [_interval(ds.START + 6 * DAY, end)]),
            ("lotes_historia_r_100", "ticks", [_interval(ds.START, ds.START + 6 * DAY)]),
        ),
    )
    assert spec is not None
    assert spec["period"]["from_utc"] == ds.iso(ds.START + 12 * DAY)
    for item in spec["series"]:
        assert item["sequences"] == ["R_100", "lotes_cotizaciones", "lotes_horarios"]
    assert ag.spec_errors(spec) == []


def test_una_secuencia_que_termina_justo_al_principio_del_periodo_lo_toca() -> None:
    series = [
        {**item, "sequences": sorted([*item["sequences"], "lotes_historia_r_100"])}
        for item in _entry()["series"]
    ]
    entry = ag.parse_agenda(_agenda(_entry(series=series))).entries[0]
    end = ds.START + 20 * DAY + 5 * HOUR
    # La historia termina en el primer instante del período: la API la cuenta (`dataSelection`).
    spec = ag.compose_spec(
        entry,
        _coverage(
            ("R_100", "ticks", [_interval(ds.START + 12 * DAY + 1, end)]),
            ("lotes_historia_r_100", "ticks", [_interval(ds.START, ds.START + 12 * DAY)]),
        ),
    )
    assert spec is not None
    assert spec["period"]["from_utc"] == ds.iso(ds.START + 12 * DAY)
    assert "lotes_historia_r_100" in spec["series"][0]["sequences"]
