"""La agenda del motor (PR 4d3b de ADR-0023 §14; ADR-0023 §1, paso 1): la de `research/python` da
especificaciones válidas, y cada entrada compone la suya con los datos que hay, como la API compone
el conjunto (contratos de dominio, «El conjunto»)."""

import copy
import json
import re
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Final

import pytest

from buoh_research import agenda as ag
from buoh_research import cycle as cy
from buoh_research import evidence as ev
from buoh_research import grammar as gr
from buoh_research import search as se
from scripts import datos_sinteticos as ds
from scripts import medir_oro as mo
from scripts import medir_tiempos as mt
from tests.vectors import check_manifest, read_json

DAY: Final = ds.DAY
HOUR: Final = ds.HOUR
ROOT: Final = Path(__file__).resolve().parents[3]
GOLD_TICKS: Final = (
    "oro-ticks-multiplicadores-hasta-2026-12-21",
    "oro-ticks-sube-baja-hasta-2026-12-21",
    "oro-ticks-multiplicadores-ruptura-hasta-2026-12-21",
    "oro-ticks-sube-baja-reversion-hasta-2026-12-21",
    "oro-ticks-impulso-hasta-2026-12-21",
)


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


#: Una publicación después de todos los períodos de las pruebas: los registros no limitan su final.
LATE: Final = ds.iso(ds.START + 1000 * DAY)


def _records(name: str, **changes: Any) -> dict[str, Any]:
    """Una secuencia de registros entera, en un tramo desde su log 1, con su último dataset
    publicado después de todos los períodos de las pruebas, o con `changes`."""
    count = ag.CLOSED_RECORD_SEQUENCES.get(name, 2)
    item = {
        "data": "records",
        "intervals": [
            {
                "dataset_count": count,
                "first_log": 1,
                "from_utc": None,
                "last_log": 1,
                "to_utc": None,
            }
        ],
        "last_in_interval": True,
        "last_published_at_utc": LATE,
        "sequence": name,
    }
    item.update(changes)
    return item


def _coverage(
    *sequences: tuple[str, str, list[dict[str, Any]]],
    schedule_history: bool = True,
    schedule_day: bool = True,
    records: dict[str, dict[str, Any]] | None = None,
    last_out: frozenset[str] = frozenset(),
) -> dict[str, Any]:
    """Lo que da `GET /api/v2/investigacion/datasets`: cada secuencia de datos con su último
    dataset en su último tramo, salvo las de `last_out`, y los registros enteros, con los cambios
    de `records`."""
    names = ["lotes_cotizaciones", "lotes_horarios"]
    if schedule_history:
        names.append("lotes_historia_horarios")
    if schedule_day:
        names.append("lotes_historia_horarios_b")
    changes = records or {}
    return {
        "sequences": [
            *(
                {
                    "data": data,
                    "intervals": intervals,
                    "last_in_interval": bool(intervals) and name not in last_out,
                    "last_published_at_utc": LATE,
                    "sequence": name,
                }
                for name, data, intervals in sequences
            ),
            *(_records(name, **changes.get(name, {})) for name in names),
        ]
    }


def test_la_agenda_de_research_python_da_especificaciones_validas() -> None:
    agenda = ag.load_agenda()
    # Las cinco del oro en ticks van primeras, por delante de las de R_100 (decisiones vigentes,
    # «Cinco búsquedas del oro en ticks»). Las del oro en velas y la anterior del oro en ticks ya
    # están resumidas y salieron, con sus 2 días de arranque
    # (`test_las_entradas_que_salieron_y_la_de_r100_sube_su_arranque`).
    assert [entry.name for entry in agenda.entries] == [
        *GOLD_TICKS,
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
    """Las cinco del oro en ticks terminan el lunes 2026-12-21, el último con `lotes_horarios`
    publicado y verificado al abrir el PR, para que la API las acepte sin esperar a otra
    publicación (ADR-0023 §14, precisión del PR del arranque de la agenda). Las de R_100 siguen
    sin final fijo."""
    fixed = {entry.name: entry.document.get("end_utc") for entry in ag.load_agenda().entries}
    assert fixed == {
        **dict.fromkeys(GOLD_TICKS, "2026-12-21T00:00:00.000Z"),
        "r100-ticks-multiplicadores": None,
        "r100-ticks-sube-baja": None,
    }


def _at(text: str) -> int:
    return int(datetime.fromisoformat(text).timestamp() * 1000)


#: La forma de los datos de producción que leyó el agente el 2026-12-24 a las 16:14 UTC con
#: `GET /api/v1/investigacion/datasets`, antes de la versión 2: la historia de cada símbolo hasta
#: el tick anterior al primero en vivo, y la captura en vivo después.
_PRODUCTION: Final = (
    ("R_100", "ticks", [_interval(_at("2026-11-01T00:06:08Z"), _at("2026-12-24T12:02:24Z"))]),
    ("frxXAUUSD", "ticks", [_interval(_at("2026-11-25T05:09:43Z"), _at("2026-12-24T12:01:33Z"))]),
    (
        "lotes_historia_frxxauusd",
        "ticks",
        [_interval(_at("2025-11-28T00:00:00Z"), _at("2026-11-25T05:09:42Z"))],
    ),
    (
        "lotes_historia_r_100",
        "ticks",
        [_interval(_at("2025-11-28T00:00:00Z"), _at("2026-11-01T00:06:06Z"))],
    ),
)


def test_las_cinco_busquedas_del_oro_en_ticks_buscan_92_dias_hasta_el_2026_12_21() -> None:
    """Las cinco buscan en los ticks del oro del 2026-09-20 al 2026-12-21, con 7 días de arranque,
    39 de entrenamiento y 46 de validación, y sus tres series, la del oro, la barajada y la de R_100
    (ADR-0023 §6). La primera, que el motor empezó el 2026-12-26, prueba 60 000 candidatas por
    serie: 46 000 al azar, 10 000 de la evolución y 4000 de Optuna (decisiones vigentes, «Cinco
    búsquedas del oro en ticks»). Las otras cuatro, 20 000 desde el PR del presupuesto de la agenda
    (decisiones vigentes, «Presupuesto de la agenda y antigüedad fija»). Con la forma de los datos
    de producción, cada serie une la historia y la captura en vivo."""
    entries = ag.load_agenda().entries[:5]
    assert [entry.name for entry in entries] == list(GOLD_TICKS)
    first = entries[0].document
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
    seeds = set()
    grammars = set()
    for index, entry in enumerate(entries):
        document = entry.document
        assert document["market"] == first["market"]
        assert document["market"]["data"] == "ticks"
        assert document["market"]["symbol"] == "frxXAUUSD"
        if index:
            assert document["methods"] == entries[1].document["methods"]
        assert document["days"] == {"warmup": 7, "train": 39, "validation": 46}
        spec = ag.compose_spec(entry, _coverage(*_PRODUCTION))
        assert spec is not None
        assert ag.spec_errors(spec) == []
        assert spec["period"] == {
            "from_utc": "2026-09-20T00:00:00.000Z",
            "to_utc": "2026-12-21T00:00:00.000Z",
        }
        assert spec["windows"]["train"]["from_utc"] == "2026-09-27T00:00:00.000Z"
        assert spec["windows"]["validation"]["from_utc"] == "2026-11-05T00:00:00.000Z"
        assert [(item["role"], item["symbol"], item["sequences"]) for item in spec["series"]] == [
            ("market", "frxXAUUSD", gold),
            ("shuffled", "frxXAUUSD", gold),
            ("r_100", "R_100", r100),
        ]
        budget = 20_000 if index else 60_000
        assert cy.series_budgets(spec) == [
            ("market", budget),
            ("shuffled", budget),
            ("r_100", budget),
        ]
        seeds.add(spec["seed"])
        grammars.add(json.dumps(document["grammar"], sort_keys=True))
    assert len(seeds) == 5
    assert len(grammars) == 5


def test_la_busqueda_del_oro_en_curso_conserva_su_identidad() -> None:
    """El motor empezó el 2026-12-26 a las 03:59:25 UTC la búsqueda de la primera entrada, y una
    entrada ya registrada se queda como está: cambiarla la volvería a correr con otra identidad
    (ADR-0023 §14, precisiones de las cinco búsquedas del oro en velas y del PR del presupuesto de
    la agenda). Con la forma de los datos de producción, compone su misma búsqueda."""
    (entry,) = (item for item in ag.load_agenda().entries if item.name == GOLD_TICKS[0])
    spec = ag.compose_spec(entry, _coverage(*_PRODUCTION))
    assert spec is not None
    assert (
        ag.search_id_of(spec)
        == "sha256:01587b8d535a8808f547ab3e570553e4c0c857531b47a603395559fe429f26da"
    )
    assert spec["grammar"]["max_data_age_ms"] == {"min": 5000, "max": 60000}


#: Las entradas que el motor no había empezado al abrir el PR del presupuesto de la agenda, con la
#: antigüedad máxima de los datos que prueban desde entonces: la más alta de su rango de antes.
PENDING_AGES: Final = {
    "oro-ticks-sube-baja-hasta-2026-12-21": 60_000,
    "oro-ticks-multiplicadores-ruptura-hasta-2026-12-21": 60_000,
    "oro-ticks-sube-baja-reversion-hasta-2026-12-21": 60_000,
    "oro-ticks-impulso-hasta-2026-12-21": 60_000,
    "r100-ticks-multiplicadores": 60_000,
    "r100-ticks-sube-baja": 30_000,
}


def test_las_que_faltan_prueban_20_000_por_serie_con_una_sola_antiguedad() -> None:
    """Desde el PR del presupuesto de la agenda, las seis que el motor no había empezado prueban
    20 000 candidatas por serie, 14 000 al azar, 8 generaciones de 500 y 10 estructuras de 200
    intentos, con un solo valor de la antigüedad máxima de los datos, el más alto de su rango de
    antes: así sus grupos son la cuarta parte (decisiones vigentes, «Presupuesto de la agenda y
    antigüedad fija»; ADR-0023 §14, precisión de ese PR)."""
    entries = {item.name: item for item in ag.load_agenda().entries}
    assert set(PENDING_AGES) == set(entries) - {GOLD_TICKS[0]}
    for name, age in PENDING_AGES.items():
        entry = entries[name]
        methods = entry.document["methods"]
        assert methods["random"] == {"candidates": 14_000}
        assert (methods["evolutionary"]["generations"], methods["evolutionary"]["population"]) == (
            8,
            500,
        )
        assert (methods["optuna"]["structures"], methods["optuna"]["trials_per_structure"]) == (
            10,
            200,
        )
        assert entry.document["grammar"]["max_data_age_ms"] == {"min": age, "max": age}
        end = ag._PROBE_END_MS if entry.end_ms is None else entry.end_ms
        spec = ag._spec(entry, end - entry.total_days * DAY, end)
        assert gr.Grammar(spec).data_ages == (age,)
        assert {budget for _role, budget in cy.series_budgets(spec)} == {20_000}


def test_las_cinco_busquedas_del_oro_en_ticks_son_las_cinco_familias() -> None:
    """Temporalidades desde `tick` hasta 5 minutos, y 15 minutos solo con indicadores de n ≤ 100,
    para que alcance el arranque de 7 días; sin 60 minutos. Las cinco familias de las búsquedas
    del oro en velas: multiplicadores y sube/baja generales, ruptura con multiplicadores, reversión
    con sube/baja e impulso con multiplicadores (decisiones vigentes, «Cinco búsquedas del oro en
    ticks»)."""
    entries = ag.load_agenda().entries[:5]
    families = {}
    for entry in entries:
        grammar = entry.document["grammar"]
        timeframes = grammar["timeframes"]
        assert timeframes[:4] == ["tick", "15s", "1m", "5m"]
        assert set(timeframes) <= {"tick", "15s", "1m", "5m", "15m"}
        if "15m" in timeframes:
            assert all(
                item["n"] is None or item["n"]["max"] <= 100 for item in grammar["indicators"]
            )
        indicators = {item["indicator"] for item in grammar["indicators"]}
        kind = (grammar["multiplier"] is not None, grammar["callput"] is not None)
        families[entry.name] = (kind, indicators)
    assert families["oro-ticks-multiplicadores-hasta-2026-12-21"][0] == (True, False)
    assert families["oro-ticks-sube-baja-hasta-2026-12-21"][0] == (False, True)
    breakout = families["oro-ticks-multiplicadores-ruptura-hasta-2026-12-21"]
    assert breakout[0] == (True, False)
    assert {"highest", "lowest"} <= breakout[1]
    reversion = families["oro-ticks-sube-baja-reversion-hasta-2026-12-21"]
    assert reversion[0] == (False, True)
    assert {"bollinger_pct", "rsi"} <= reversion[1]
    momentum = families["oro-ticks-impulso-hasta-2026-12-21"]
    assert momentum[0] == (True, False)
    assert {"ema", "return"} <= momentum[1]


def test_medir_oro_mide_cada_entrada_con_su_semilla_de_produccion() -> None:
    """`scripts/medir_oro.py` mide una entrada de la agenda a escala, con la semilla de la búsqueda
    que compone en producción y el tope de `work_dir` a la escala de los eventos de un grupo: con
    1 día de arranque y 6 de entrenamiento desde un lunes, 451 667 ticks del oro, uno cada 900 ms
    con el mercado abierto, frente a los 56 500 por día de calendario de los 46 de producción."""
    for entry in ag.load_agenda().entries[:5]:
        production = ag.compose_spec(entry, _coverage(*_PRODUCTION))
        assert production is not None
        spec = mo.scaled_spec(
            entry.name, warmup=1, train=6, validation=7, random=64, generations=1, structures=1
        )
        assert ag.spec_errors(spec) == []
        assert spec["seed"] == production["seed"]
        assert spec["grammar"] == production["grammar"]
        assert spec["series"] == production["series"]
        assert spec["methods"]["random"] == {"candidates": 64}
        assert mo.scaled_work_bytes(spec, entry.name) == se.WORK_BYTES * 451_667 // 2_599_000
    assert mo.market_ticks("frxXAUUSD", 7) == 451_667
    assert mo.market_ticks("R_100", 7) == 7 * 43_200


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


#: Los vectores de la cobertura, que comprueba también
#: `apps/api/test/research-coverage-vectors.test.ts` (ADR-0023 §14, precisión del PR de la
#: agenda).
COVERAGE_VECTORS: Final = "research-coverage/v1"
COVERAGE_CASES: Final[list[dict[str, Any]]] = read_json(COVERAGE_VECTORS, "coverage.json")["cases"]


def test_los_vectores_de_la_cobertura_son_los_de_su_manifiesto() -> None:
    check_manifest(COVERAGE_VECTORS, ["coverage.json"])


@pytest.mark.parametrize("case", COVERAGE_CASES, ids=[case["name"] for case in COVERAGE_CASES])
def test_compone_la_serie_que_acepta_la_api_y_no_las_que_rechaza(case: dict[str, Any]) -> None:
    """Con la cobertura de cada caso, la entrada compone la serie que la API acepta con esos
    datasets o, si la API rechaza todas, espera."""
    vector = case["entry"]
    series = [{**item, "sequences": vector["sequences"]} for item in _entry()["series"]]
    changes: dict[str, Any] = {"days": vector["days"], "series": series}
    if vector["end_utc"] is not None:
        changes["end_utc"] = vector["end_utc"]
    entry = ag.parse_agenda(_agenda(_entry(**changes))).entries[0]
    spec = ag.compose_spec(entry, case["coverage"])
    expected = case["expected"]
    if expected is None:
        assert spec is None
        return
    assert spec is not None
    assert spec["period"] == expected["period"]
    assert [item["sequences"] for item in spec["series"]] == [expected["sequences"]] * 2
    rejected = {(item["period"]["from_utc"], item["period"]["to_utc"]) for item in case["rejected"]}
    assert (spec["period"]["from_utc"], spec["period"]["to_utc"]) not in rejected


def test_una_historia_que_no_llega_a_su_ultimo_dataset_no_sigue_a_la_captura() -> None:
    """La API pide que la historia llegue a su último dataset publicado (`seriesJoins`): con uno
    sin verificar al final, o con un último tramo sin instantes, la serie empieza en la captura, y
    si la captura sola cubre el período, la historia sale de la serie."""
    series = [
        {**item, "sequences": sorted([*item["sequences"], "lotes_historia_r_100"])}
        for item in _entry()["series"]
    ]
    entry = ag.parse_agenda(_agenda(_entry(series=series))).entries[0]
    history = ("lotes_historia_r_100", "ticks", [_interval(ds.START, ds.START + 6 * DAY)])
    short = ("R_100", "ticks", [_interval(ds.START + 6 * DAY, ds.START + 8 * DAY + 5 * HOUR)])
    assert ag.compose_spec(entry, _coverage(short, history)) is not None
    assert (
        ag.compose_spec(entry, _coverage(short, history, last_out=frozenset({history[0]}))) is None
    )
    empty_tail = (
        history[0],
        "ticks",
        [*history[2], {**_interval(0, 0, first_log=3), "from_utc": None, "to_utc": None}],
    )
    assert ag.compose_spec(entry, _coverage(short, empty_tail)) is None
    long = ("R_100", "ticks", [_interval(ds.START + 6 * DAY, ds.START + 20 * DAY + 5 * HOUR)])
    spec = ag.compose_spec(entry, _coverage(long, history, last_out=frozenset({history[0]})))
    assert spec is not None
    assert spec["period"]["to_utc"] == ds.iso(ds.START + 20 * DAY)
    assert "lotes_historia_r_100" not in spec["series"][0]["sequences"]


def test_un_periodo_con_un_extremo_entre_la_historia_y_la_captura_espera() -> None:
    """Si el período empieza o termina entre el último tick de la historia y el primero en vivo,
    en la serie queda una sola de las dos, que no llega a ese extremo, y la API la rechaza: la
    entrada espera (`bounds` en `selectResearchDatasets`)."""
    series = [
        {**item, "sequences": sorted([*item["sequences"], "lotes_historia_r_100"])}
        for item in _entry()["series"]
    ]
    entry = ag.parse_agenda(_agenda(_entry(series=series))).entries[0]
    published = {"lotes_horarios": {"last_published_at_utc": ds.iso(ds.START + 12 * DAY + HOUR)}}

    def spec_with(history_to: int, live_from: int) -> dict[str, Any] | None:
        return ag.compose_spec(
            entry,
            _coverage(
                ("R_100", "ticks", [_interval(live_from, ds.START + 20 * DAY)]),
                ("lotes_historia_r_100", "ticks", [_interval(ds.START - 10 * DAY, history_to)]),
                records=published,
            ),
        )

    # El principio del período es el 4.º día. Si la captura empieza justo ahí, la cubre sola, y la
    # historia, que termina 2 s antes, sale de la serie.
    live_only = spec_with(ds.START + 4 * DAY - 2000, ds.START + 4 * DAY)
    assert live_only is not None
    assert live_only["period"]["from_utc"] == ds.iso(ds.START + 4 * DAY)
    assert "lotes_historia_r_100" not in live_only["series"][0]["sequences"]
    # Si empieza 1 s después, el principio cae en el hueco de 3 s.
    assert spec_with(ds.START + 4 * DAY - 2000, ds.START + 4 * DAY + 1000) is None
    # El final, el 12.º día, por la publicación de los horarios, cae en el hueco.
    ends = ag.compose_spec(
        entry,
        _coverage(
            ("R_100", "ticks", [_interval(ds.START + 12 * DAY + 1000, ds.START + 20 * DAY)]),
            (
                "lotes_historia_r_100",
                "ticks",
                [_interval(ds.START - 10 * DAY, ds.START + 12 * DAY - 2000)],
            ),
            records=published,
        ),
    )
    assert ends is None


def test_sin_final_fijo_la_serie_termina_como_tarde_el_dia_de_la_publicacion_de_los_horarios() -> (
    None
):
    """La API pide que el último dataset de los horarios, en el orden del log, se publique en el
    final del período o después: sin final fijo, la serie termina al principio de ese día, y la
    misma entrada da la misma búsqueda hasta la publicación siguiente."""
    entry = ag.parse_agenda(_agenda(_entry())).entries[0]

    def spec_until(to_ms: int, published_ms: int) -> dict[str, Any]:
        found = ag.compose_spec(
            entry,
            _coverage(
                ("R_100", "ticks", [_interval(ds.START, to_ms)]),
                records={"lotes_horarios": {"last_published_at_utc": ds.iso(published_ms)}},
            ),
        )
        assert found is not None
        return found

    monday = ds.START + 14 * DAY
    published = monday + 30 * 60_000 + 56_000
    first = spec_until(monday + 5 * HOUR, published)
    assert first["period"]["to_utc"] == ds.iso(monday)
    later = spec_until(monday + 3 * DAY + 5 * HOUR, published)
    assert ag.search_id_of(later) == ag.search_id_of(first)
    following = spec_until(monday + 7 * DAY + 5 * HOUR, published + 7 * DAY)
    assert following["period"]["to_utc"] == ds.iso(monday + 7 * DAY)
    # Las cotizaciones también limitan, y los datos, si terminan antes.
    found = ag.compose_spec(
        entry,
        _coverage(
            ("R_100", "ticks", [_interval(ds.START, monday + 5 * HOUR)]),
            records={"lotes_cotizaciones": {"last_published_at_utc": ds.iso(monday - DAY + 1)}},
        ),
    )
    assert found is not None
    assert found["period"]["to_utc"] == ds.iso(monday - DAY)


@pytest.mark.parametrize(
    ("name", "changes"),
    [
        ("lotes_horarios", {"last_in_interval": False}),
        ("lotes_horarios", {"intervals": []}),
        (
            "lotes_cotizaciones",
            {
                "intervals": [
                    {
                        "dataset_count": 1,
                        "first_log": 2,
                        "from_utc": None,
                        "last_log": 2,
                        "to_utc": None,
                    }
                ]
            },
        ),
        (
            "lotes_cotizaciones",
            {
                "intervals": [
                    {
                        "dataset_count": 1,
                        "first_log": 1,
                        "from_utc": None,
                        "last_log": 1,
                        "to_utc": None,
                    },
                    {
                        "dataset_count": 1,
                        "first_log": 3,
                        "from_utc": None,
                        "last_log": 3,
                        "to_utc": None,
                    },
                ]
            },
        ),
        (
            "lotes_historia_horarios",
            {
                "intervals": [
                    {
                        "dataset_count": 24,
                        "first_log": 1,
                        "from_utc": None,
                        "last_log": 1,
                        "to_utc": None,
                    }
                ]
            },
        ),
    ],
)
def test_unos_registros_que_no_van_enteros_en_un_tramo_dejan_la_entrada_esperando(
    name: str, changes: dict[str, Any]
) -> None:
    series = [
        {**item, "sequences": sorted([*item["sequences"], "lotes_historia_horarios"])}
        for item in _entry()["series"]
    ]
    entry = ag.parse_agenda(_agenda(_entry(series=series))).entries[0]
    data = ("R_100", "ticks", [_interval(ds.START, ds.START + 9 * DAY)])
    assert ag.compose_spec(entry, _coverage(data)) is not None
    assert ag.compose_spec(entry, _coverage(data, records={name: changes})) is None


def test_una_historia_de_registros_entera_no_limita_el_final() -> None:
    """Una historia de registros no recibe nada más: su publicación, antes del período, no limita
    el final, como en la API (`CLOSED_RECORD_SEQUENCES`)."""
    series = [
        {**item, "sequences": sorted([*item["sequences"], "lotes_historia_horarios"])}
        for item in _entry()["series"]
    ]
    entry = ag.parse_agenda(_agenda(_entry(series=series, end_utc=ds.iso(ds.START + 9 * DAY))))
    early = {"lotes_historia_horarios": {"last_published_at_utc": ds.iso(ds.START - DAY)}}
    spec = ag.compose_spec(
        entry.entries[0],
        _coverage(("R_100", "ticks", [_interval(ds.START, ds.START + 20 * DAY)]), records=early),
    )
    assert spec is not None
    assert spec["period"]["to_utc"] == ds.iso(ds.START + 9 * DAY)


def test_con_un_final_fijo_dos_tramos_de_una_secuencia_en_el_periodo_dejan_un_hueco() -> None:
    """La API rechaza una secuencia con más de un tramo en el período (`dataSelection`), aunque
    otra secuencia de la serie lo cubra: el tramo siguiente de la historia no empieza en su log 1,
    así que la serie empieza en él."""
    series = [
        {**item, "sequences": sorted([*item["sequences"], "lotes_historia_r_100"])}
        for item in _entry()["series"]
    ]
    entry = ag.parse_agenda(
        _agenda(_entry(series=series, end_utc=ds.iso(ds.START + 9 * DAY)))
    ).entries[0]
    live = ("R_100", "ticks", [_interval(ds.START + 6 * DAY, ds.START + 20 * DAY)])
    whole = ("lotes_historia_r_100", "ticks", [_interval(ds.START, ds.START + 6 * DAY)])
    assert ag.compose_spec(entry, _coverage(live, whole)) is not None
    split = (
        "lotes_historia_r_100",
        "ticks",
        [
            _interval(ds.START, ds.START + 3 * DAY),
            _interval(ds.START + 3 * DAY + 1, ds.START + 6 * DAY, first_log=4),
        ],
    )
    assert ag.compose_spec(entry, _coverage(live, split)) is None


#: Lo menos que cotiza el oro en `días` días UTC seguidos, en milisegundos, con los horarios de
#: Deriv (`trading_times`) del 2025-11-01 al 2027-03-31 que leyó el agente el 2026-12-24, y el
#: primer día del tramo: fines de semana, el cierre diario de una hora, los viernes hasta las
#: 20:55, los festivos (2026-12-25, 2027-01-01 y 2027-03-26) y los cierres tempranos, el más
#: corto hasta las 16:30 (ADR-0023 §14, precisión del PR del arranque de la agenda).
_GOLD_WORST_MS: Final = {
    1: (0, "2025-11-01"),
    2: (0, "2025-11-01"),
    3: (0, "2026-12-25"),
    4: (67_500_000, "2026-12-24"),
    5: (150_300_000, "2026-12-23"),
    6: (233_100_000, "2026-12-22"),
    7: (315_900_000, "2026-12-19"),
    8: (315_900_000, "2026-12-19"),
    10: (327_600_000, "2026-12-25"),
    14: (643_500_000, "2026-12-19"),
    21: (1_050_000_000, "2026-12-12"),
    30: (1_456_500_000, "2026-12-05"),
    46: (2_400_000_000, "2026-11-19"),
    60: (3_189_600_000, "2026-11-20"),
}


@pytest.mark.parametrize("days", sorted(_GOLD_WORST_MS))
def test_el_peor_caso_del_oro_no_pasa_de_lo_que_cotizo(days: int) -> None:
    """El peor caso de la agenda no cuenta más mercado del que hubo en ningún tramo de esos días
    de los horarios de Deriv: así un arranque que lo cubre cubre cualquier tramo real."""
    assert ag.worst_market_ms("frxXAUUSD", days) <= _GOLD_WORST_MS[days][0]


def test_el_peor_caso_de_r_100_es_cada_dia_entero() -> None:
    for days in (1, 2, 3, 7):
        assert ag.worst_market_ms("R_100", days) == days * DAY
    # Con 7 días, el oro tiene en el peor caso 3 días de 20 h 55 min y uno hasta las 16:30.
    assert ag.worst_market_ms("frxXAUUSD", 7) == 3 * 75_300_000 + 59_400_000


def test_la_regla_del_arranque_es_la_de_apps_backtest() -> None:
    """El intervalo de cada temporalidad y `3 * (n + 1)` son los de `warmup_too_short` en
    `apps/backtest/src/execute.ts` (ADR-0024 §7): si cambia uno, esta prueba falla."""
    source = (ROOT / "apps" / "backtest" / "src" / "execute.ts").read_text("utf-8")
    block = re.search(r"const TIMEFRAME_MS[^{]*\{(?P<body>[^}]*)\}", source)
    assert block is not None
    intervals = {
        key.strip("'\""): int(value.replace("_", ""))
        for key, value in re.findall(r"([\w']+):\s*([\d_]+)", block["body"])
    }
    assert intervals == dict(ag.WARMUP_INTERVAL_MS)
    assert "hours < 3 * (n + 1) * interval" in source
    assert "('n' in indicator ? indicator.n : 1)" in source


def test_una_entrada_sin_arranque_suficiente_no_carga() -> None:
    """Las finalistas que pide la gramática con el `n` más alto en su temporalidad más larga
    necesitan `3 * (n + 1)` intervalos de mercado en el arranque: con 5 minutos y n hasta 200,
    50,25 horas, que 2 días de R_100 no dan y 3 sí. Es la regla con la que falló el entrenamiento de
    37 de las 50 finalistas de `sha256:ec79c7a7…`, en el oro, con 15 minutos y n hasta 200."""
    grammar = copy.deepcopy(_entry()["grammar"])
    grammar["timeframes"] = ["1m", "5m"]
    grammar["indicators"] = [
        {**item, "n": {"min": 2, "max": 200}} if item["n"] is not None else item
        for item in grammar["indicators"]
    ]
    assert ag.warmup_needed_ms(grammar) == 3 * 201 * 300_000
    short = _entry(grammar=grammar, days={"train": 4, "validation": 3, "warmup": 2})
    with pytest.raises(ag.AgendaError, match="warmup_too_short"):
        ag.parse_agenda(_agenda(short))
    enough = _entry(grammar=grammar, days={"train": 4, "validation": 3, "warmup": 3})
    assert ag.parse_agenda(_agenda(enough)).entries[0].name == "prueba"
    # Sin `n` en ningún indicador, cuenta n = 1: con `tick`, 12 s.
    plain = copy.deepcopy(grammar)
    plain["timeframes"] = ["tick"]
    plain["indicators"] = [item for item in plain["indicators"] if item["n"] is None]
    assert ag.warmup_needed_ms(plain) == 3 * 2 * 2_000


def test_el_arranque_de_una_busqueda_del_oro_cuenta_las_horas_del_oro_y_de_r_100() -> None:
    """Una entrada del oro en ticks lleva la serie de R_100, y el arranque tiene que cubrir las dos:
    7 días cubren las 75,75 horas de 15 minutos con n = 100 en el oro; 3 no cubren las de R_100, y 4
    las cubren en R_100 pero no en el oro."""
    (entry, *_rest) = (
        item
        for item in ag.load_agenda().entries
        if item.name == "oro-ticks-sube-baja-hasta-2026-12-21"
    )
    assert ag.warmup_needed_ms(entry.document["grammar"]) == 3 * 101 * 900_000
    document = copy.deepcopy(dict(entry.document))
    for warmup, symbol in ((3, "R_100"), (4, "frxXAUUSD")):
        document["days"] = {**document["days"], "warmup": warmup}
        with pytest.raises(ag.AgendaError, match=f"mercado de {symbol} en el peor caso"):
            ag.parse_agenda(_agenda(document))


def test_cada_entrada_de_la_agenda_tiene_su_arranque() -> None:
    for entry in ag.load_agenda().entries:
        needed = ag.warmup_needed_ms(entry.document["grammar"])
        symbols = {series["symbol"] for series in entry.document["series"]}
        for symbol in symbols:
            assert ag.worst_market_ms(symbol, entry.document["days"]["warmup"]) >= needed


def test_las_entradas_que_salieron_y_la_de_r100_sube_su_arranque() -> None:
    """Las cinco del oro en velas y la anterior del oro en ticks, con 2 días de arranque, ya no
    están en la agenda; `r100-ticks-multiplicadores` sube a 3, y con 2 no carga."""
    for name in (
        "oro-velas-multiplicadores-hasta-2026-12-14-b",
        "oro-velas-sube-baja-hasta-2026-12-14-b",
        "oro-velas-multiplicadores-ruptura-hasta-2026-12-14",
        "oro-velas-sube-baja-reversion-hasta-2026-12-14",
        "oro-velas-impulso-hasta-2026-12-14",
        "oro-ticks-multiplicadores-hasta-2026-12-14-b",
    ):
        assert name not in {entry.name for entry in ag.load_agenda().entries}
    (r100,) = (
        entry for entry in ag.load_agenda().entries if entry.name == "r100-ticks-multiplicadores"
    )
    assert r100.document["days"]["warmup"] == 3
    document = copy.deepcopy(dict(r100.document))
    document["days"] = {**document["days"], "warmup": 2}
    with pytest.raises(ag.AgendaError, match="warmup_too_short"):
        ag.parse_agenda(_agenda(document))


def test_el_peor_caso_nunca_baja_con_mas_dias() -> None:
    for symbol in ag.MARKET_HOURS:
        values = [ag.worst_market_ms(symbol, days) for days in range(1, ag.MAX_DAYS + 1)]
        assert values == sorted(values)


def test_un_arranque_justo_carga_y_uno_por_debajo_no() -> None:
    """La frontera de `warmup_too_short` (`hours < 3 * (n + 1) * interval`): 3 días de R_100 son
    72 horas, las que piden 15 minutos con n = 95; con n = 96 faltan."""
    for n, loads in ((95, True), (96, False)):
        grammar = copy.deepcopy(_entry()["grammar"])
        grammar["timeframes"] = ["1m", "15m"]
        grammar["indicators"] = [
            {**item, "n": {"min": 2, "max": n}} if item["n"] is not None else item
            for item in grammar["indicators"]
        ]
        assert ag.warmup_needed_ms(grammar) == 3 * (n + 1) * 900_000
        entry = _entry(grammar=grammar, days={"train": 4, "validation": 3, "warmup": 3})
        if loads:
            ag.parse_agenda(_agenda(entry))
        else:
            with pytest.raises(ag.AgendaError, match="warmup_too_short"):
                ag.parse_agenda(_agenda(entry))


def test_la_validacion_del_oro_en_ticks_tiene_la_muestra_minima_de_dias() -> None:
    """La muestra mínima de ADR-0025 §4 pide al menos 30 días UTC con horario en validación
    (`evidence.MIN_DAYS`): sin ellos, ninguna finalista pasa sus filtros y el motor solo congela una
    de demostración. Del 2026-11-05 al 2026-12-20 el oro cotiza cada día de lunes a viernes, con
    los cierres tempranos del 2026-11-26 y el 2026-11-27, que tienen horario (decisiones vigentes,
    «Cinco búsquedas del oro en ticks»)."""
    for entry in ag.load_agenda().entries[:5]:
        end = entry.end_ms
        assert end is not None
        start = end - entry.document["days"]["validation"] * DAY
        weekdays = sum(
            1
            for day in range(start, end, DAY)
            if datetime.fromtimestamp(day / 1000, UTC).weekday() < 5
        )
        assert weekdays == 32
        assert weekdays >= ev.MIN_DAYS


# -- Lo que tardaría cada búsqueda (precisión del PR que avisa antes de una entrada que no cabe)

#: Los costos de antes del PR que arma cada grupo más barato y del que hace caber los grupos en la
#: carpeta de trabajo: unos 143 µs por evento al armar un grupo y 272 bytes por evento, 304 con
#: `tick` (descripción del PR #296, «Dónde va el tiempo» y «El modelo»).
BEFORE: Final[dict[str, Any]] = {
    "group_ns": 143_000,
    "bytes_per_event": {
        key: 304 if value == ag.GROUP_BYTES_PER_EVENT["tick"] else 272
        for key, value in ag.GROUP_BYTES_PER_EVENT.items()
    },
}


def _probe(entry: ag.AgendaEntry) -> dict[str, Any]:
    end = ag._PROBE_END_MS if entry.end_ms is None else entry.end_ms
    return ag._spec(entry, end - entry.total_days * DAY, end)


def test_los_grupos_y_los_eventos_son_los_de_cada_gramatica() -> None:
    """Los grupos de entrenamiento de cada serie del mercado, como los contó la descripción del PR
    #296 («Dónde va el tiempo»): 96 en la del oro en curso, con 4 niveles de la antigüedad, y en
    las demás, con uno solo, 40, 50, 40, 24, 12 y 12. Un grupo del oro tiene los 2,6 millones de
    ticks de 46 días de arranque y entrenamiento, y uno de R_100, los de 93 días, de 43 200."""
    estimates = {
        entry.name: ag.estimate_search(_probe(entry)) for entry in ag.load_agenda().entries
    }
    assert [item.series[0].groups for item in estimates.values()] == [96, 40, 50, 40, 24, 12, 12]
    gold = estimates["oro-ticks-sube-baja-hasta-2026-12-21"].series
    assert [item.role for item in gold] == ["market", "shuffled", "r_100"]
    assert gold[0].train_events == 46 * 56_500 == 2_599_000
    assert gold[0].validation_events == 92 * 56_500
    assert gold[2].train_events == 46 * 43_200
    r100 = estimates["r100-ticks-multiplicadores"].series[0]
    assert r100.train_events == 93 * 43_200
    # El control de R_100 de una gramática con multiplicadores toma los más cercanos de R_100: dos
    # de los cinco de la de ruptura coinciden, y quedan 4 contratos por lado, 40 grupos.
    assert [item.groups for item in estimates[GOLD_TICKS[2]].series] == [50, 50, 40]


def test_con_los_costos_de_antes_el_azar_de_la_busqueda_del_oro_tarda_lo_medido() -> None:
    """Calibración con producción: las 46 000 al azar de la serie del mercado de
    `sha256:01587b8d…` tardaron 20,6 horas, con 96 grupos que no cabían en la carpeta y unos 49
    vueltos a armar en cada uno de los 11 lotes después del primero (descripción del PR #296, «La
    búsqueda en curso, en sus notas» y «Dónde va el tiempo»). Con los costos de antes, el modelo
    las da en el peor caso de la validación, un grupo por finalista, sin pasar de un 20 % más."""
    (entry,) = (item for item in ag.load_agenda().entries if item.name == GOLD_TICKS[0])
    spec = _probe(entry)
    spec["methods"]["evolutionary"]["generations"] = 0
    spec["methods"]["optuna"]["structures"] = 0
    market = ag.estimate_search(spec, **BEFORE).series[0]
    assert market.builds == 96 + 11 * (96 - 47)
    assert 20.6 <= market.duration_ms / 3_600_000 <= 20.6 * 1.2
    # Con los costos de hoy, sus grupos caben, y cada uno se arma una vez.
    assert ag.estimate_search(spec).series[0].builds == 96


def test_cada_entrada_de_la_agenda_cabe_en_su_tope() -> None:
    for entry in ag.load_agenda().entries:
        assert ag.estimate_search(_probe(entry)).duration_ms <= se.MAX_SEARCH_MS


def test_una_entrada_que_no_cabe_en_48_horas_no_carga() -> None:
    """La de sube/baja con 400 000 al azar en cada serie, en lugar de 14 000, no cabe, y el error
    dice sus grupos, sus eventos y sus horas."""
    (entry,) = (
        item
        for item in ag.load_agenda().entries
        if item.name == "oro-ticks-sube-baja-hasta-2026-12-21"
    )
    document = copy.deepcopy(dict(entry.document))
    document["methods"]["random"]["candidates"] = 400_000
    with pytest.raises(ag.AgendaError, match=r"search_too_long") as error:
        ag.parse_agenda(_agenda(document))
    assert "market: 40 grupos de 2599000 eventos en entrenamiento y 5198000 en validación" in str(
        error.value
    )


def test_la_frontera_del_tope_es_la_de_la_busqueda(monkeypatch: pytest.MonkeyPatch) -> None:
    """Una búsqueda que tardaría justo su tope cabe, como una que llega a su tope en el motor
    (`search.MAX_SEARCH_MS`); un milisegundo más, no."""
    for duration, loads in ((se.MAX_SEARCH_MS, True), (se.MAX_SEARCH_MS + 1, False)):
        monkeypatch.setattr(
            ag, "estimate_search", lambda spec, d=duration: ag.SearchEstimate((), d)
        )
        if loads:
            ag.parse_agenda(_agenda(_entry()))
        else:
            with pytest.raises(ag.AgendaError, match="search_too_long"):
                ag.parse_agenda(_agenda(_entry()))


def test_los_ticks_por_dia_son_los_de_medir_oro_para_cada_simbolo_con_horario() -> None:
    assert set(ag.TICKS_PER_DAY) == set(ag.MARKET_HOURS)
    assert dict(ag.TICKS_PER_DAY) == dict(mo.PRODUCTION_TICKS_PER_DAY)
    assert set(ag.CANDIDATE_NS_PER_EVENT) == set(ag.WARMUP_INTERVAL_MS)
    assert set(ag.GROUP_BYTES_PER_EVENT) == set(ag.WARMUP_INTERVAL_MS)


def test_la_evolucion_y_optuna_cuentan_con_la_temporalidad_mas_cara() -> None:
    """Las candidatas al azar se reparten entre las temporalidades, y las de la evolución y de
    Optuna se concentran en las mejores, que pueden ser de cualquiera: en el peor caso cuentan con
    la más cara. Pasar 1000 del azar a la evolución alarga la búsqueda si sus temporalidades cuestan
    distinto, y no la cambia si cuestan igual, con los grupos en la carpeta."""
    (entry,) = (
        item
        for item in ag.load_agenda().entries
        if item.name == "oro-ticks-sube-baja-hasta-2026-12-21"
    )

    def duration(timeframes: list[str], random: int, generations: int) -> int:
        spec = _probe(entry)
        spec["grammar"]["timeframes"] = timeframes
        spec["methods"]["random"]["candidates"] = random
        spec["methods"]["evolutionary"]["generations"] = generations
        spec["methods"]["evolutionary"]["population"] = 500
        return ag.estimate_search(spec).duration_ms

    for timeframes, longer in ((["tick", "1m"], True), (["1m", "5m"], False)):
        before = duration(timeframes, 5096, 0)
        after = duration(timeframes, 4096, 2)
        assert (after > before) is longer
        assert after >= before


def test_con_velas_cada_dia_cuenta_una_vela_por_minuto() -> None:
    """Una búsqueda en velas de Deriv cuenta 1440 velas por día de calendario, como mucho, en lugar
    de los ticks de su símbolo."""
    (entry,) = (
        item
        for item in ag.load_agenda().entries
        if item.name == "oro-ticks-sube-baja-hasta-2026-12-21"
    )
    spec = _probe(entry)
    spec["market"]["data"] = "deriv_candles"
    spec["grammar"]["timeframes"] = ["1m", "5m"]
    spec["series"] = [item for item in spec["series"] if item["role"] != "r_100"]
    assert ag.spec_errors(spec) == []
    market = ag.estimate_search(spec).series[0]
    assert market.train_events == 46 * ag.CANDLES_PER_DAY
    assert market.validation_events == 92 * ag.CANDLES_PER_DAY
