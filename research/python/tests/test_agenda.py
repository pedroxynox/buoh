"""La agenda del motor (PR 4d3b de ADR-0023 §14; ADR-0023 §1, paso 1): la de `research/python` da
especificaciones válidas, y cada entrada compone la suya con los datos que hay, como la API compone
el conjunto (contratos de dominio, «El conjunto»)."""

import copy
import json
from datetime import UTC, datetime, timedelta
from typing import Any, Final

import pytest

from buoh_research import agenda as ag
from buoh_research import cycle as cy
from buoh_research import grammar as gr
from scripts import datos_sinteticos as ds
from scripts import medir_tiempos as mt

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


def _coverage(
    *sequences: tuple[str, str, list[dict[str, Any]]],
    schedule_history: bool = True,
    schedule_day: bool = True,
) -> dict[str, Any]:
    records: list[tuple[str, str, list[dict[str, Any]]]] = [
        ("lotes_cotizaciones", "records", []),
        ("lotes_horarios", "records", []),
    ]
    if schedule_history:
        records.append(("lotes_historia_horarios", "records", []))
    if schedule_day:
        records.append(("lotes_historia_horarios_b", "records", []))
    return {
        "sequences": [
            {"data": data, "intervals": intervals, "sequence": name}
            for name, data, intervals in [*sequences, *records]
        ]
    }


def test_la_agenda_de_research_python_da_especificaciones_validas() -> None:
    agenda = ag.load_agenda()
    # La del oro en velas va primera: es la búsqueda siguiente a la del oro en ticks, que llega a su
    # tope sin terminar la serie del mercado (decisiones vigentes, «Búsqueda del oro en velas»). La
    # del oro en velas con sube/baja va después (decisiones vigentes, «Búsqueda del oro en velas
    # con sube/baja»). Las tres nuevas del oro en velas van detrás, por delante de las de R_100
    # (decisiones vigentes, «Cinco búsquedas del oro en velas»).
    assert [entry.name for entry in agenda.entries] == [
        "oro-velas-multiplicadores-hasta-2026-12-14-b",
        "oro-velas-sube-baja-hasta-2026-12-14-b",
        "oro-velas-multiplicadores-ruptura-hasta-2026-12-14",
        "oro-velas-sube-baja-reversion-hasta-2026-12-14",
        "oro-velas-impulso-hasta-2026-12-14",
        "oro-ticks-multiplicadores-hasta-2026-12-14-b",
        "r100-ticks-multiplicadores",
        "r100-ticks-sube-baja",
    ]
    for entry in agenda.entries:
        end = ds.START + 400 * DAY
        coverage = _coverage(
            ("R_100", "ticks", [_interval(end - 30 * DAY, end + 5 * HOUR)]),
            ("frxXAUUSD", "ticks", [_interval(end - 20 * DAY, end + 6 * HOUR)]),
            ("lotes_historia_frxxauusd", "ticks", [_interval(end - 390 * DAY, end - 20 * DAY)]),
            ("lotes_historia_r_100", "ticks", [_interval(end - 390 * DAY, end - 30 * DAY)]),
            ("lotes_historia_velas", "candles", [_interval(end - 450 * DAY, end - 20 * DAY)]),
            ("lotes_velas", "candles", [_interval(end - 20 * DAY, end + 6 * HOUR)]),
        )
        spec = ag.compose_spec(entry, coverage)
        assert spec is not None
        assert ag.spec_errors(spec) == []
        assert spec["versions"] == {"engine": gr.ENGINE_VERSION, "evaluator": "1.0.0"}
        expected = end if entry.end_ms is None else entry.end_ms
        assert spec["period"]["to_utc"] == ds.iso(expected)


def test_cada_serie_lleva_los_horarios_que_faltan_y_espera_a_que_esten_publicados() -> None:
    """Los horarios del 2026-11-02 al 2026-11-26 están solo en `lotes_historia_horarios`, así que
    cada serie la lleva, también la de velas, y sin ningún dataset publicado de ella ninguna
    entrada se registra (precisión del PR de los horarios que faltan de ADR-0021 §9)."""
    agenda = ag.load_agenda()
    for entry in agenda.entries:
        for series in entry.document["series"]:
            assert "lotes_historia_horarios" in series["sequences"]
        end = ds.START + 400 * DAY
        data = (
            ("R_100", "ticks", [_interval(end - 30 * DAY, end + 5 * HOUR)]),
            ("frxXAUUSD", "ticks", [_interval(end - 20 * DAY, end + 6 * HOUR)]),
            ("lotes_historia_frxxauusd", "ticks", [_interval(end - 390 * DAY, end - 20 * DAY)]),
            ("lotes_historia_r_100", "ticks", [_interval(end - 390 * DAY, end - 30 * DAY)]),
            ("lotes_historia_velas", "candles", [_interval(end - 450 * DAY, end - 20 * DAY)]),
            ("lotes_velas", "candles", [_interval(end - 20 * DAY, end + 6 * HOUR)]),
        )
        spec = ag.compose_spec(entry, _coverage(*data))
        assert spec is not None
        for series in spec["series"]:
            assert "lotes_historia_horarios" in series["sequences"]
        assert ag.compose_spec(entry, _coverage(*data, schedule_history=False)) is None


def test_solo_las_busquedas_del_oro_tienen_final_fijo() -> None:
    """La búsqueda de final fijo del 2026-12-06 corrió una vez y está resumida: su entrada salió de
    la agenda antes de los 90 días del registro (ADR-0023 §14, precisión de la búsqueda con final
    fijo). La del oro termina el 2026-12-14, antes de la última publicación de `lotes_horarios`,
    para que la API la acepte en cuanto termine la de R_100 de ese día (precisión del PR de la
    búsqueda del oro), y la del oro en velas, el mismo día (precisión del PR de la búsqueda del oro
    en velas), y la del oro en velas con sube/baja, también (precisión del PR de la búsqueda del oro
    en velas con sube/baja), y las tres nuevas del oro en velas, también (precisión del PR de las
    cinco búsquedas del oro en velas). Las demás siguen sin final fijo."""
    fixed = {entry.name: entry.document.get("end_utc") for entry in ag.load_agenda().entries}
    assert fixed == {
        "oro-velas-multiplicadores-hasta-2026-12-14-b": "2026-12-14T00:00:00.000Z",
        "oro-velas-sube-baja-hasta-2026-12-14-b": "2026-12-14T00:00:00.000Z",
        "oro-velas-multiplicadores-ruptura-hasta-2026-12-14": "2026-12-14T00:00:00.000Z",
        "oro-velas-sube-baja-reversion-hasta-2026-12-14": "2026-12-14T00:00:00.000Z",
        "oro-velas-impulso-hasta-2026-12-14": "2026-12-14T00:00:00.000Z",
        "oro-ticks-multiplicadores-hasta-2026-12-14-b": "2026-12-14T00:00:00.000Z",
        "r100-ticks-multiplicadores": None,
        "r100-ticks-sube-baja": None,
    }


def test_la_busqueda_del_oro_une_la_historia_y_la_captura_en_vivo_de_sus_series() -> None:
    """Con la forma de los datos de producción, la historia hasta el tick anterior al primero en
    vivo y la captura después, la entrada del oro busca del 2026-08-14 al 2026-12-14 con las dos
    secuencias de datos en cada serie, también con los datos de días posteriores."""
    (entry,) = (
        item
        for item in ag.load_agenda().entries
        if item.name == "oro-ticks-multiplicadores-hasta-2026-12-14-b"
    )

    def at(text: str) -> int:
        return int(datetime.fromisoformat(text).timestamp() * 1000)

    coverage = _coverage(
        ("R_100", "ticks", [_interval(at("2026-11-01T00:06:08Z"), at("2026-12-16T00:04:16Z"))]),
        ("frxXAUUSD", "ticks", [_interval(at("2026-11-25T05:09:43Z"), at("2026-12-16T00:30:10Z"))]),
        (
            "lotes_historia_frxxauusd",
            "ticks",
            [_interval(at("2025-11-28T00:00:00Z"), at("2026-11-25T05:09:42Z"))],
        ),
        (
            "lotes_historia_r_100",
            "ticks",
            [_interval(at("2025-11-28T00:00:00Z"), at("2026-11-01T00:06:06Z"))],
        ),
    )
    spec = ag.compose_spec(entry, coverage)
    assert spec is not None
    assert ag.spec_errors(spec) == []
    assert spec["period"] == {
        "from_utc": "2026-08-14T00:00:00.000Z",
        "to_utc": "2026-12-14T00:00:00.000Z",
    }
    gold = [
        "frxXAUUSD",
        "lotes_cotizaciones",
        "lotes_historia_frxxauusd",
        "lotes_historia_horarios",
        "lotes_horarios",
    ]
    r100 = [
        "R_100",
        "lotes_cotizaciones",
        "lotes_historia_horarios",
        "lotes_historia_r_100",
        "lotes_horarios",
    ]
    assert [(item["role"], item["symbol"], item["sequences"]) for item in spec["series"]] == [
        ("market", "frxXAUUSD", gold),
        ("shuffled", "frxXAUUSD", gold),
        ("r_100", "R_100", r100),
    ]
    # El nombre nuevo de la entrada cambia la semilla, y con ella la identidad de la búsqueda: la
    # de antes, `sha256:aa31da0f…`, con esta semilla, se quedó sin medir ninguna candidata porque
    # su primer lote llenaba el disco (ADR-0023 §14, precisión del PR del tope dentro del lote).
    assert spec["seed"] != "17927680686026821332"


def test_la_busqueda_del_oro_en_velas_une_la_historia_y_los_lotes_de_velas() -> None:
    """Con la forma de los datos de producción, la historia de velas hasta el 2026-11-25 y los
    lotes de velas desde el 2026-11-26, la entrada del oro en velas busca del 2025-12-17 al
    2026-12-14, un año, con las velas de Deriv y sin la serie de R_100, también con los datos de
    días posteriores (precisión del PR de la búsqueda del oro en velas)."""
    (entry, *_rest) = ag.load_agenda().entries
    assert entry.name == "oro-velas-multiplicadores-hasta-2026-12-14-b"

    def at(text: str) -> int:
        return int(datetime.fromisoformat(text).timestamp() * 1000)

    coverage = _coverage(
        (
            "lotes_historia_velas",
            "candles",
            [_interval(at("2025-11-29T00:00:00Z"), at("2026-11-25T23:59:00Z"))],
        ),
        (
            "lotes_velas",
            "candles",
            [_interval(at("2026-11-26T00:00:00Z"), at("2026-12-18T23:59:00Z"))],
        ),
    )
    spec = ag.compose_spec(entry, coverage)
    assert spec is not None
    assert ag.spec_errors(spec) == []
    assert spec["market"]["data"] == "deriv_candles"
    assert spec["period"] == {
        "from_utc": "2025-12-17T00:00:00.000Z",
        "to_utc": "2026-12-14T00:00:00.000Z",
    }
    candles = [
        "lotes_cotizaciones",
        "lotes_historia_horarios",
        "lotes_historia_horarios_b",
        "lotes_historia_velas",
        "lotes_horarios",
        "lotes_velas",
    ]
    assert [(item["role"], item["symbol"], item["sequences"]) for item in spec["series"]] == [
        ("market", "frxXAUUSD", candles),
        ("shuffled", "frxXAUUSD", candles),
    ]
    # Sin la historia de velas que llegue a su arranque, la entrada espera.
    late = _coverage(
        (
            "lotes_historia_velas",
            "candles",
            [_interval(at("2025-12-18T00:00:00Z"), at("2026-11-25T23:59:00Z"))],
        ),
        (
            "lotes_velas",
            "candles",
            [_interval(at("2026-11-26T00:00:00Z"), at("2026-12-18T23:59:00Z"))],
        ),
    )
    assert ag.compose_spec(entry, late) is None


def test_la_busqueda_del_oro_en_velas_con_sube_baja_prueba_sube_baja_en_el_mismo_periodo() -> None:
    """La segunda entrada busca sube/baja en el mismo año del oro en velas de 1 minuto de Deriv,
    con las duraciones que el oro ofrece y cotizan los lotes (decisiones vigentes, «Búsqueda del
    oro en velas con sube/baja»). Su presupuesto, el de las cinco búsquedas del oro en velas, lo
    prueba `test_las_cinco_busquedas_del_oro_en_velas_prueban_500000_candidatas_por_serie`."""
    (candles, entry, *_rest) = ag.load_agenda().entries
    assert entry.name == "oro-velas-sube-baja-hasta-2026-12-14-b"
    document = entry.document
    assert document["market"] == candles.document["market"]
    assert document["series"] == candles.document["series"]
    assert document["days"] == candles.document["days"]
    assert document["grammar"]["multiplier"] is None
    durations = [
        (item["duration"], item["duration_unit"])
        for item in document["grammar"]["callput"]["durations"]
    ]
    assert durations == [(5, "m"), (15, "m"), (60, "m"), (240, "m")]
    assert tuple(durations) == gr.MARKETS["frxXAUUSD"].durations

    def at(text: str) -> int:
        return int(datetime.fromisoformat(text).timestamp() * 1000)

    coverage = _coverage(
        (
            "lotes_historia_velas",
            "candles",
            [_interval(at("2025-11-29T00:00:00Z"), at("2026-11-25T23:59:00Z"))],
        ),
        (
            "lotes_velas",
            "candles",
            [_interval(at("2026-11-26T00:00:00Z"), at("2026-12-18T23:59:00Z"))],
        ),
    )
    spec = ag.compose_spec(entry, coverage)
    assert spec is not None
    assert ag.spec_errors(spec) == []
    assert spec["period"] == {
        "from_utc": "2025-12-17T00:00:00.000Z",
        "to_utc": "2026-12-14T00:00:00.000Z",
    }
    other = ag.compose_spec(candles, coverage)
    assert other is not None
    # Los nombres nuevos cambian las semillas, y con ellas la identidad de las dos búsquedas: las de
    # antes, `sha256:7adf45ff…` y `sha256:963e0e23…`, no tenían el horario del 2026-07-14
    # (precisión del PR del horario del 2026-07-14 de ADR-0021 §9).
    assert other["seed"] != "14738189322675038698"
    assert spec["seed"] != other["seed"]


def test_medir_tiempos_rehace_la_busqueda_de_final_fijo_con_su_semilla() -> None:
    """`scripts/medir_tiempos.py` rehace la entrada que salió de la agenda desde
    `r100-ticks-multiplicadores`: con la misma semilla que antes de salir, sus mediciones se
    comparan con las anteriores. Si cambia esa entrada, la semilla cambia y esta prueba falla."""
    spec = mt._spec(5, 3, 64)
    assert spec["seed"] == "8792832688788997842"
    assert spec["methods"]["random"] == {"candidates": 64}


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


#: Los días con horario de cada secuencia que lo da a una serie de velas, con la forma de los datos
#: de producción que leyó el agente el 2026-12-20 en los datasets de las búsquedas del oro en velas:
#: la historia de velas, del 2025-11-29 al 2026-11-25, menos el 2026-07-14, que no tiene
#: `trading_sessions`; la historia de ese día; la de los horarios que faltan, del 2026-11-02 al
#: 2026-11-26; las velas de cada día, desde el 2026-11-26, con el horario de su día; y los horarios
#: de los lotes, desde el 2026-11-27 (precisión del PR del horario del 2026-07-14 de ADR-0021 §9).
_MISSING_CANDLE_DAY: Final = "2026-07-14"


def _days(first: str, last: str | None) -> set[str]:
    start = datetime.fromisoformat(first).date()
    end = datetime.fromisoformat(last or "2027-12-31").date()
    return {
        (start + timedelta(days=offset)).isoformat() for offset in range((end - start).days + 1)
    }


_SCHEDULE_DAYS: Final[dict[str, set[str]]] = {
    "lotes_historia_velas": _days("2025-11-29", "2026-11-25") - {_MISSING_CANDLE_DAY},
    "lotes_historia_horarios_b": {_MISSING_CANDLE_DAY},
    "lotes_historia_horarios": _days("2026-11-02", "2026-11-26"),
    "lotes_velas": _days("2026-11-26", None),
    "lotes_horarios": _days("2026-11-27", None),
    "lotes_cotizaciones": set(),
}


def test_las_cinco_busquedas_del_oro_en_velas_prueban_500000_candidatas_por_serie() -> None:
    """Las cinco primeras entradas buscan en el mismo año del oro en velas de 1 minuto de Deriv, con
    500 000 candidatas por serie: 486 000 al azar, 10 000 de la evolución y 4000 de Optuna. Las dos
    `-b` suben a ese presupuesto, y las tres nuevas cambian la gramática, las temporalidades, los
    indicadores y el tipo de contrato (decisiones vigentes, «Cinco búsquedas del oro en velas»)."""

    def at(text: str) -> int:
        return int(datetime.fromisoformat(text).timestamp() * 1000)

    coverage = _coverage(
        (
            "lotes_historia_velas",
            "candles",
            [_interval(at("2025-11-29T00:00:00Z"), at("2026-11-25T23:59:00Z"))],
        ),
        (
            "lotes_velas",
            "candles",
            [_interval(at("2026-11-26T00:00:00Z"), at("2026-12-18T23:59:00Z"))],
        ),
    )
    entries = ag.load_agenda().entries[:5]
    first = entries[0].document
    seeds = set()
    grammars = []
    for entry in entries:
        document = entry.document
        assert document["market"] == first["market"]
        assert document["market"]["data"] == "deriv_candles"
        assert document["series"] == first["series"]
        assert document["days"] == first["days"]
        assert document["methods"] == first["methods"]
        assert document["end_utc"] == "2026-12-14T00:00:00.000Z"
        assert all(item in ("1m", "5m", "15m", "60m") for item in document["grammar"]["timeframes"])
        spec = ag.compose_spec(entry, coverage)
        assert spec is not None
        assert ag.spec_errors(spec) == []
        assert spec["period"] == {
            "from_utc": "2025-12-17T00:00:00.000Z",
            "to_utc": "2026-12-14T00:00:00.000Z",
        }
        assert cy.series_budgets(spec) == [("market", 500_000), ("shuffled", 500_000)]
        seeds.add(spec["seed"])
        grammars.append(json.dumps(document["grammar"], sort_keys=True))
    assert len(seeds) == 5
    assert len(set(grammars)) == 5
    kinds = [
        (
            entry.document["grammar"]["multiplier"] is not None,
            entry.document["grammar"]["callput"] is not None,
        )
        for entry in entries
    ]
    # Multiplicadores, sube/baja o los dos.
    assert set(kinds) == {(True, False), (False, True), (True, True)}


def test_los_horarios_de_cada_serie_de_velas_cubren_cada_dia_de_su_periodo() -> None:
    """Las repeticiones de `oro-velas-multiplicadores-hasta-2026-12-14` fallaron con
    `schedule_missing`, porque el 2026-07-14 no tenía horario en ninguna secuencia de su serie, y
    `replay.py` lee los indicadores desde el principio del período (ADR-0024 §4). Cada serie de
    velas de la agenda lleva ahora la historia de ese día, y sus horarios cubren cada día de su
    período, del calentamiento al final; sin esa historia, solo faltaría ese día. La tabla de días
    copia lo leído en producción, no lee datos (precisión del PR del horario del 2026-07-14 de
    ADR-0021 §9)."""

    def at(text: str) -> int:
        return int(datetime.fromisoformat(text).timestamp() * 1000)

    coverage = _coverage(
        (
            "lotes_historia_velas",
            "candles",
            [_interval(at("2025-11-29T00:00:00Z"), at("2026-11-25T23:59:00Z"))],
        ),
        (
            "lotes_velas",
            "candles",
            [_interval(at("2026-11-26T00:00:00Z"), at("2026-12-18T23:59:00Z"))],
        ),
    )
    entries = [
        entry
        for entry in ag.load_agenda().entries
        if entry.document["market"]["data"] == "deriv_candles"
    ]
    assert [entry.name for entry in entries] == [
        "oro-velas-multiplicadores-hasta-2026-12-14-b",
        "oro-velas-sube-baja-hasta-2026-12-14-b",
        "oro-velas-multiplicadores-ruptura-hasta-2026-12-14",
        "oro-velas-sube-baja-reversion-hasta-2026-12-14",
        "oro-velas-impulso-hasta-2026-12-14",
    ]
    for entry in entries:
        spec = ag.compose_spec(entry, coverage)
        assert spec is not None
        start = datetime.fromisoformat(spec["period"]["from_utc"])
        end = datetime.fromisoformat(spec["period"]["to_utc"])
        assert start.tzinfo == UTC
        # El período termina a las 00:00 de `to_utc`, así que ese día no entra.
        period = _days(start.date().isoformat(), (end - timedelta(days=1)).date().isoformat())
        assert len(period) == 362
        for series in spec["series"]:
            covered = set().union(*(_SCHEDULE_DAYS[name] for name in series["sequences"]))
            assert period - covered == set(), (entry.name, series["role"])
            without = set().union(
                *(
                    _SCHEDULE_DAYS[name]
                    for name in series["sequences"]
                    if name != "lotes_historia_horarios_b"
                )
            )
            assert period - without == {_MISSING_CANDLE_DAY}
            # La API la lista aunque no tenga datasets, así que la búsqueda se compone con ella, y
            # la API la rechaza (`datasets_not_covered`) hasta que su dataset esté verificado.
            assert "lotes_historia_horarios_b" in series["sequences"]
