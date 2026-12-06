"""La agenda del motor (PR 4d3b de ADR-0023 §14; ADR-0023 §1, paso 1): la de `research/python` da
especificaciones válidas, y cada entrada compone la suya con los datos que hay, como la API compone
el conjunto (contratos de dominio, «El conjunto»)."""

import copy
from typing import Any, Final

import pytest

from buoh_research import agenda as ag
from buoh_research import grammar as gr
from buoh_research.view import instant_ms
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
        "r100-ticks-multiplicadores-hasta-2026-06-15",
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
        expected = end if entry.end_ms is None else entry.end_ms
        assert spec["period"]["to_utc"] == ds.iso(expected)


def test_la_busqueda_fija_de_la_agenda_es_la_que_decidio_el_propietario() -> None:
    """La opción A del 2026-12-06: 122 días, del 2026-02-13 al 2026-06-15, con 2 de arranque, 90 de
    entrenamiento y 30 de validación, dentro de la historia de R_100 verificada, con la captura en
    vivo desde el 2026-11-01. Las otras entradas no cambian."""
    entries = {entry.name: entry for entry in ag.load_agenda().entries}
    fixed = entries["r100-ticks-multiplicadores-hasta-2026-06-15"]
    moving = entries["r100-ticks-multiplicadores"]
    assert fixed.document["end_utc"] == "2026-06-15T00:00:00.000Z"
    assert {**fixed.document, "name": moving.name, "end_utc": None} == {
        **moving.document,
        "end_utc": None,
    }
    assert "end_utc" not in moving.document
    assert "end_utc" not in entries["r100-ticks-sube-baja"].document
    coverage = _coverage(
        (
            "R_100",
            "ticks",
            [_interval(instant_ms("2026-11-01T00:06:08.000Z"), ds.START + 335 * DAY, 1)],
        ),
        (
            "lotes_historia_r_100",
            "ticks",
            [
                _interval(
                    instant_ms("2025-11-28T00:00:00.000Z"),
                    instant_ms("2026-06-15T05:59:58.000Z"),
                )
            ],
        ),
    )
    spec = ag.compose_spec(fixed, coverage)
    assert spec is not None
    assert spec["period"] == {
        "from_utc": "2026-02-13T00:00:00.000Z",
        "to_utc": "2026-06-15T00:00:00.000Z",
    }
    assert spec["windows"] == {
        "train": {"from_utc": "2026-02-15T00:00:00.000Z", "to_utc": "2026-05-16T00:00:00.000Z"},
        "validation": {
            "from_utc": "2026-05-16T00:00:00.000Z",
            "to_utc": "2026-06-15T00:00:00.000Z",
        },
    }
    for item in spec["series"]:
        assert item["sequences"] == ["lotes_cotizaciones", "lotes_historia_r_100", "lotes_horarios"]
    assert ag.spec_errors(spec) == []
    # Con toda la historia verificada hasta la captura en vivo, es la misma búsqueda.
    verified = copy.deepcopy(coverage)
    verified["sequences"][1]["intervals"][0]["to_utc"] = "2026-11-01T00:06:06.000Z"
    later = ag.compose_spec(fixed, verified)
    assert later is not None
    assert ag.search_id_of(later) == ag.search_id_of(spec)


def test_un_final_fijo_termina_la_serie_ahi_y_no_en_los_datos_mas_recientes() -> None:
    entry = ag.parse_agenda(_agenda(_entry(end_utc=ds.iso(ds.START + 9 * DAY)))).entries[0]

    def spec_until(to_ms: int) -> dict[str, Any]:
        found = ag.compose_spec(entry, _coverage(("R_100", "ticks", [_interval(ds.START, to_ms)])))
        assert found is not None
        return found

    first = spec_until(ds.START + 9 * DAY)
    assert first["period"] == {
        "from_utc": ds.iso(ds.START + DAY),
        "to_utc": ds.iso(ds.START + 9 * DAY),
    }
    assert first["windows"]["validation"] == {
        "from_utc": ds.iso(ds.START + 6 * DAY),
        "to_utc": ds.iso(ds.START + 9 * DAY),
    }
    # Con datos de otros días, la misma búsqueda: el motor la corre una vez.
    later = spec_until(ds.START + 30 * DAY + 5 * HOUR)
    assert ag.search_id_of(later) == ag.search_id_of(first)
    # La entrada sin final fijo, con los mismos días, da otra.
    moving = ag.parse_agenda(_agenda(_entry())).entries[0]
    found = ag.compose_spec(
        moving, _coverage(("R_100", "ticks", [_interval(ds.START, ds.START + 9 * DAY)]))
    )
    assert found is not None
    assert found["period"] == first["period"]
    assert found["seed"] != first["seed"]


def test_con_un_final_fijo_sin_datos_que_cubran_su_periodo_espera() -> None:
    entry = ag.parse_agenda(_agenda(_entry(end_utc=ds.iso(ds.START + 9 * DAY)))).entries[0]
    ends_before = _coverage(("R_100", "ticks", [_interval(ds.START, ds.START + 9 * DAY - 1)]))
    assert ag.compose_spec(entry, ends_before) is None
    starts_after = _coverage(
        ("R_100", "ticks", [_interval(ds.START + DAY + 1, ds.START + 20 * DAY)])
    )
    assert ag.compose_spec(entry, starts_after) is None
    # Un hueco dentro del período: el tramo que llega al final no empieza en el arranque.
    gap = _coverage(
        (
            "R_100",
            "ticks",
            [
                _interval(ds.START, ds.START + 4 * DAY),
                _interval(ds.START + 5 * DAY, ds.START + 20 * DAY, first_log=4),
            ],
        )
    )
    assert ag.compose_spec(entry, gap) is None
    # Un tramo que termina antes del período no cuenta: el siguiente lo cubre.
    before = _coverage(
        (
            "R_100",
            "ticks",
            [
                _interval(ds.START - 20 * DAY, ds.START - 10 * DAY),
                _interval(ds.START, ds.START + 20 * DAY, first_log=4),
            ],
        )
    )
    assert ag.compose_spec(entry, before) is not None
    nothing = _coverage(("R_100", "ticks", []))
    assert ag.compose_spec(entry, nothing) is None


def test_con_un_final_fijo_la_historia_y_la_captura_se_siguen_si_las_dos_tocan_el_periodo() -> None:
    series = [
        {**item, "sequences": sorted([*item["sequences"], "lotes_historia_r_100"])}
        for item in _entry()["series"]
    ]
    entry = ag.parse_agenda(
        _agenda(_entry(series=series, end_utc=ds.iso(ds.START + 9 * DAY)))
    ).entries[0]

    def coverage(first_log: int, live_from: int) -> dict[str, Any]:
        return _coverage(
            ("R_100", "ticks", [_interval(live_from, ds.START + 30 * DAY, first_log)]),
            ("lotes_historia_r_100", "ticks", [_interval(ds.START, ds.START + 6 * DAY)]),
        )

    spec = ag.compose_spec(entry, coverage(1, ds.START + 6 * DAY))
    assert spec is not None
    assert spec["series"][0]["sequences"] == [
        "R_100",
        "lotes_cotizaciones",
        "lotes_historia_r_100",
        "lotes_horarios",
    ]
    # Una captura que no empieza en su log 1 no sigue a la historia.
    assert ag.compose_spec(entry, coverage(3, ds.START + 6 * DAY)) is None
    # Una captura que empieza después del final no toca el período y sale de la serie, y la
    # historia sola no llega al final.
    assert ag.compose_spec(entry, coverage(1, ds.START + 10 * DAY)) is None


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
        (_agenda(_entry(end_utc=None)), "end_utc"),
        (_agenda(_entry(end_utc="2026-01-14")), "end_utc"),
        (_agenda(_entry(end_utc="2026-01-14T01:00:00.000Z")), "end_utc"),
        (_agenda(_entry(end_utc="2026-01-14T00:00:00Z")), "end_utc"),
        (_agenda(_entry(end_utc="1969-12-31T00:00:00.000Z")), "end_utc"),
        (_agenda(_entry(end_utc="1970-01-05T00:00:00.000Z")), "end_utc"),
        (_agenda(_entry(end_utc="0000-01-01T00:00:00.000Z")), "end_utc"),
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
