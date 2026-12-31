"""La búsqueda: sus etapas, sus controles, sus listas y su resumen (PR 4c de ADR-0023 §14;
ADR-0023 §6 y §13; ADR-0025 §2 a §4)."""

import dataclasses
import gc
import gzip
import hashlib
import inspect
import itertools
import json
import os
import shutil
import tracemalloc
from collections import Counter, OrderedDict
from fractions import Fraction
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Final

import numpy as np
import pytest

from buoh_research import compiled_loop as loop
from buoh_research import evaluator as ev
from buoh_research import grammar as gr
from buoh_research import host as hs
from buoh_research import search as se
from buoh_research import statistics as st
from buoh_research.cache import SeriesCache
from buoh_research.contracts import canonical_json, load_validator
from buoh_research.indicators import IndicatorSeries
from scripts import datos_sinteticos as ds

RESPONSIBLE: Final = "01934f3a-7b2c-7d4e-8f60-0a1b2c3d4e5f"
ENVIRONMENT: Final = {
    "cpu_model": "sintetica",
    "engine_version": gr.ENGINE_VERSION,
    "packages": [{"name": "numba", "version": "0.68.1"}, {"name": "optuna", "version": "5.1.0"}],
    "python_version": "3.14.10",
}
DAYS: Final = 8
TRAIN_DAYS: Final = 5


@pytest.fixture(scope="module")
def patterned() -> se.SeriesData:
    return ds.series("R_100", DAYS, seed=1, pattern=True)


@pytest.fixture(scope="module")
def spec() -> dict[str, Any]:
    return ds.spec(days=DAYS, train_days=TRAIN_DAYS)


@pytest.fixture(scope="module")
def result(spec: dict[str, Any], patterned: se.SeriesData) -> se.SearchResult:
    return se.run_search(spec, {"market": patterned}, responsible=RESPONSIBLE)


def test_la_lista_sale_igual_con_uno_y_con_cuatro_procesos(
    spec: dict[str, Any], patterned: se.SeriesData, result: se.SearchResult
) -> None:
    again = se.run_search(spec, {"market": patterned}, responsible=RESPONSIBLE, processes=4)
    assert again == result
    for first, second in zip(result.series, again.series, strict=True):
        assert se.candidate_list(result.search_id, first) == se.candidate_list(
            again.search_id, second
        )


def test_los_procesos_heredan_congelados_los_objetos_del_que_reparte() -> None:
    """Cada proceso nace con los objetos del que reparte fuera de su recolector de basura, que así
    no copia sus páginas, y el que reparte los descongela en cuanto los crea."""
    pool = se._fork_pool(1)
    try:
        assert pool.apply(gc.get_freeze_count) > 0
    finally:
        pool.terminate()
        pool.join()
    assert gc.get_freeze_count() == 0


def test_la_busqueda_y_las_decisiones_de_las_finalistas_crean_sus_procesos_con_fork_pool() -> None:
    source = inspect.getsource(se)
    assert source.count("Pool(") == 1
    assert "Pool(" in inspect.getsource(se._fork_pool)
    assert "_fork_pool(" in inspect.getsource(se._Runner.start)
    assert "_fork_pool(" in inspect.getsource(se.finalist_decisions)


def test_cada_etapa_gasta_su_presupuesto(spec: dict[str, Any], result: se.SearchResult) -> None:
    methods = spec["methods"]
    for series in result.series:
        stages = Counter(row.stage for row in series.rows)
        assert stages["random"] == methods["random"]["candidates"]
        evolutionary = methods["evolutionary"]
        assert stages["evolutionary"] == evolutionary["generations"] * evolutionary["population"]
        optuna = methods["optuna"]
        # Las pruebas de Optuna que no dan una definición válida no son candidatas.
        assert 0 < stages["optuna"] <= optuna["structures"] * optuna["trials_per_structure"]
        assert [row.candidate_number for row in series.rows] == list(range(len(series.rows)))
        # Los números siguen el orden de las etapas.
        order = ["random", "evolutionary", "optuna"]
        assert [order.index(row.stage) for row in series.rows] == sorted(
            order.index(row.stage) for row in series.rows
        )


def test_una_repetida_no_se_vuelve_a_evaluar(result: se.SearchResult) -> None:
    for series in result.series:
        first: dict[tuple[int, ...], int] = {}
        for row in series.rows:
            if row.duplicate_of is None:
                assert row.genome not in first
                assert row.train is not None
                first[row.genome] = row.candidate_number
            else:
                assert first[row.genome] == row.duplicate_of < row.candidate_number
                assert row.train is None and row.validation is None
        assert series.duplicates() > 0


def test_las_finalistas_son_las_mejores_en_entrenamiento_que_pueden_serlo(
    spec: dict[str, Any], result: se.SearchResult
) -> None:
    """Las mejores en entrenamiento con al menos 2 operaciones por día con horario de su ventana,
    como mucho 3 de cada estructura y sin dos con las mismas decisiones, en cada serie, como
    decidió el propietario el 2026-12-22 y el 2026-12-30 (decisiones vigentes, «Finalistas por
    idea» y «La búsqueda y la agenda del motor»; ADR-0023 §6)."""
    grammar = gr.Grammar(spec)
    assert se.FINALISTS_PER_STRUCTURE == 3
    assert se.MIN_TRADES_PER_MARKET_DAY == 2
    changed: set[tuple[str, str]] = set()
    for item, series in zip(spec["series"], result.series, strict=True):
        evaluated = [row for row in series.rows if row.duplicate_of is None]
        count = item["validation_finalists"]
        expected = row_numbers(evaluated, count, grammar)
        assert expected == list(series.finalists)
        assert len(series.finalists) == count
        finalists = [_train(series.rows[number]) for number in series.finalists]
        # El entrenamiento va del martes al viernes, y R_100 tiene horario cada día.
        assert {value.market_days for value in finalists} == {4}
        assert all(value.trade_count >= 8 for value in finalists)
        assert len({value.fingerprint for value in finalists}) == count
        structures = Counter(
            grammar.structure(gr.from_genome(series.rows[number].genome))
            for number in series.finalists
        )
        assert max(structures.values()) <= 3
        for rule in ("active", "unique"):
            if row_numbers(evaluated, count, grammar, **{rule: False}) != expected:
                changed.add((series.role, rule))
        for row in series.rows:
            assert (row.validation is not None) == (row.candidate_number in series.finalists)
    # Las dos reglas nuevas cambian las finalistas de esta búsqueda, así que la prueba las
    # comprueba de verdad: la de las operaciones, en las dos series, y la de las copias, en la
    # barajada.
    assert changed == {("market", "active"), ("shuffled", "active"), ("shuffled", "unique")}


def _train(row: se.CandidateRow) -> se.Measurement:
    assert row.train is not None
    return row.train


def row_numbers(
    rows: list[se.CandidateRow],
    count: int,
    grammar: gr.Grammar,
    *,
    active: bool = True,
    per_structure: int | None = 3,
    unique: bool = True,
) -> list[int]:
    """Los números de las `count` mejores de `rows` en entrenamiento, por su métrica y, con un
    empate, por su número: con `active`, solo las que tienen 2 operaciones por cada día con horario
    de su ventana, que van delante en el orden; como mucho `per_structure` de cada estructura; y,
    con `unique`, sin dos con la misma huella de sus decisiones."""

    def enough(row: se.CandidateRow) -> bool:
        value = _train(row)
        return value.trade_count >= 2 * value.market_days

    ranked = sorted(
        rows,
        key=lambda row: (
            active and not enough(row),
            -_train(row).metric_micros,
            row.candidate_number,
        ),
    )
    chosen: list[int] = []
    taken: Counter[str] = Counter()
    seen: set[str | None] = set()
    for row in ranked:
        if len(chosen) >= count:
            break
        key = grammar.structure(gr.from_genome(row.genome))
        if active and not enough(row):
            continue
        if per_structure is not None and taken[key] >= per_structure:
            continue
        if unique and _train(row).fingerprint in seen:
            continue
        seen.add(_train(row).fingerprint)
        taken[key] += 1
        chosen.append(row.candidate_number)
    return sorted(chosen)


def _measured(trades: int, fingerprint: str | None, metric: int = 0) -> se.Measurement:
    return se.Measurement(metric, trades, 0, 2, fingerprint)


def test_la_seleccion_salta_las_que_no_operan_el_tope_y_las_copias_y_rellena_en_orden() -> None:
    """`_select` recorre en el orden de la selección: una sin 2 operaciones por día con horario se
    salta; la cuarta de una estructura, también, sin apartar a sus copias; y una con la huella de
    una finalista anterior, sin ocupar el sitio de su estructura. La siguiente ocupa su lugar, con
    pocas salen menos, y no pide la estructura de las que no pueden ser finalistas ni de las que
    no recorre."""
    measured = {
        1: _measured(4, "a1"),
        2: _measured(4, "a2"),
        3: _measured(3, "x"),
        4: _measured(4, "a3"),
        5: _measured(4, "a4"),
        6: _measured(4, "a2"),
        7: _measured(5, "c1"),
        8: _measured(4, "b1"),
        9: _measured(4, "a4"),
        10: _measured(4, "b2"),
    }
    structure = {1: "a", 2: "a", 3: "b", 4: "a", 5: "a", 6: "b", 7: "c", 8: "b", 9: "d", 10: "b"}
    asked: list[int] = []

    def of(number: int) -> str:
        asked.append(number)
        return structure[number]

    ranked = list(range(1, 11))
    assert se._select(ranked, measured.__getitem__, of, 6) == [1, 2, 4, 7, 8, 9]
    assert asked == [1, 2, 4, 5, 6, 7, 8, 9]
    assert se._select(ranked, measured.__getitem__, structure.__getitem__, 20) == [
        1,
        2,
        4,
        7,
        8,
        9,
        10,
    ]
    assert se._select([3, 6, 2], measured.__getitem__, structure.__getitem__, 2) == [6]
    assert se._select([], measured.__getitem__, structure.__getitem__, 5) == []
    # Sin huella, como una medición de validación, no es copia de ninguna.
    plain = {1: _measured(4, None), 2: _measured(4, None)}
    assert se._select([1, 2], plain.__getitem__, lambda _number: "a", 5) == [1, 2]


def test_el_orden_de_la_seleccion_pone_delante_las_que_pueden_ser_finalistas() -> None:
    """Es el de la evolución, el de las bases de Optuna y el de las estructuras de la PBO, además
    del de las finalistas: primero las que tienen sus operaciones, cada parte por su métrica y, con
    un empate, por su número (ADR-0023 §6, precisión del PR de la búsqueda y la agenda)."""
    measured = {
        1: _measured(3, "a", 900),
        2: _measured(4, "b", 100),
        3: _measured(8, "c", 100),
        4: _measured(0, "d", 2000),
        5: _measured(4, "e", 300),
    }
    ranked = sorted(measured, key=lambda number: se._rank(measured[number], number))
    assert ranked == [5, 2, 3, 4, 1]
    # Sin días con horario, cualquiera tiene sus operaciones.
    assert se._eligible(se.Measurement(0, 0, 0, 0, None))


def test_con_pocas_estructuras_mide_menos_finalistas_de_las_registradas() -> None:
    """Con pocas estructuras, cada serie mide como mucho 3 de cada una de las que pueden ser
    finalistas, sin copias, y el resumen registra lo medido: la familia cuenta el mayor de lo
    registrado y de lo medido (ADR-0025 §3). El afinado de una estructura le da más de 3."""
    spec = ds.spec(
        days=DAYS,
        train_days=TRAIN_DAYS,
        random=6,
        generations=0,
        structures=1,
        trials=8,
        batch=4,
        finalists=50,
    )
    data = ds.series("R_100", DAYS, seed=1, pattern=True)
    result = se.run_search(spec, {"market": data}, responsible=RESPONSIBLE)
    grammar = gr.Grammar(spec)
    for series in result.series:
        evaluated = [row for row in series.rows if row.duplicate_of is None]
        per = Counter(grammar.structure(gr.from_genome(row.genome)) for row in evaluated)
        assert max(per.values()) > 3
        expected = row_numbers(evaluated, 50, grammar)
        assert list(series.finalists) == expected
        assert 0 < len(series.finalists) <= sum(min(3, count) for count in per.values()) < 50
    lists = [se.candidate_list(result.search_id, series) for series in result.series]
    summary = se.summary_document(
        result,
        lists,
        location="temporal",
        started_at_utc="2026-12-02T00:00:00.000Z",
        finished_at_utc="2026-12-02T02:00:00.000Z",
        environment=ENVIRONMENT,
    )
    assert not load_validator("research-search-summary").errors(summary)
    for item, series in zip(summary["series"], result.series, strict=True):
        assert item["validation_measurements"] == len(series.finalists)


def test_un_patron_sembrado_se_encuentra_y_su_serie_barajada_no(result: se.SearchResult) -> None:
    """El precio sube de 08:00 a 16:00 y baja el resto del día: la búsqueda encuentra una
    candidata que gana en validación, y en la serie barajada, con las mismas diferencias en otro
    orden, ninguna que opere gana en entrenamiento (ADR-0023 §13)."""
    market, shuffled = result.series
    best = max(
        (row.validation for row in market.rows if row.validation is not None),
        key=lambda value: value.metric_micros,
    )
    assert best.metric_micros > 1_000_000 and best.trade_count >= 3
    trading = [row.train for row in shuffled.rows if row.train and row.train.trade_count > 0]
    assert trading
    assert max(value.metric_micros for value in trading) <= 0


def test_cada_genoma_da_su_definicion(spec: dict[str, Any], result: se.SearchResult) -> None:
    grammar = gr.Grammar(spec)
    role = grammar.role("market", "R_100", "sintetico-r_100", ds.PROFILE_SHA)
    validator = load_validator("strategy-definition")
    market = result.series[0]
    for row in market.rows[:50]:
        choices = gr.from_genome(row.genome)
        assert grammar.canonical(choices) == choices
        definition = grammar.definition(
            choices,
            role,
            search_id=result.search_id,
            candidate_number=row.candidate_number,
            responsible=RESPONSIBLE,
        )
        assert validator.errors(definition) == []
    assert result.search_id == "sha256:" + hashlib.sha256(canonical_json(spec)).hexdigest()
    assert [number for number, _version in result.finalists] == list(market.finalists)


def _rows(data: bytes) -> list[dict[str, Any]]:
    logical = gzip.decompress(data)
    assert logical.endswith(b"\n")
    lines = logical[:-1].split(b"\n")
    rows = [json.loads(line) for line in lines]
    assert [canonical_json(row) for row in rows] == lines
    return rows


def test_las_listas_son_partes_de_ndjson_en_gzip_con_su_manifiesto(
    result: se.SearchResult,
) -> None:
    validator = load_validator("research-candidate-row")
    for series in result.series:
        listed = se.candidate_list(result.search_id, series)
        manifest = listed.manifest
        assert listed.manifest_sha256 == hashlib.sha256(canonical_json(manifest)).hexdigest()
        assert manifest["role"] == series.role and manifest["row_count"] == len(series.rows)
        (part,) = manifest["parts"]
        (data,) = listed.parts
        assert part["object_sha256"] == hashlib.sha256(data).hexdigest()
        assert part["object_bytes"] == len(data)
        rows = _rows(data)
        assert rows == [row.document() for row in series.rows]
        assert all(validator.errors(row) == [] for row in rows)
        assert part["logical_sha256"] == hashlib.sha256(gzip.decompress(data)).hexdigest()


def test_una_lista_larga_va_en_partes_de_50_000_filas() -> None:
    row = se.CandidateRow(0, "random", (0, 1), None, se.Measurement(5, 1, 0, 1, None), None)
    rows = tuple(
        dataclasses.replace(row, candidate_number=number) for number in range(se.PART_ROWS + 3)
    )
    listed = se.candidate_list("sha256:" + "0" * 64, se.SeriesResult("market", "R_100", rows, ()))
    assert [part["row_count"] for part in listed.manifest["parts"]] == [se.PART_ROWS, 3]
    assert [part["part_index"] for part in listed.manifest["parts"]] == [0, 1]
    assert len(listed.parts) == 2


def test_el_resumen_no_pasa_de_48_horas(result: se.SearchResult) -> None:
    lists = [se.candidate_list(result.search_id, series) for series in result.series]

    def summary(finished: str, outcome: Any = "interrupted") -> dict[str, Any]:
        return se.summary_document(
            result,
            lists,
            location="temporal",
            started_at_utc="2026-12-02T00:00:00.000Z",
            finished_at_utc=finished,
            environment=ENVIRONMENT,
            outcome=outcome,
        )

    assert summary("2026-12-04T00:00:00.000Z")["outcome"] == "interrupted"
    for finished in ("2026-12-04T00:00:00.001Z", "2026-12-01T23:59:59.999Z"):
        with pytest.raises(ValueError, match="48 horas"):
            summary(finished)
    with pytest.raises(ValueError, match="completed o interrupted"):
        summary("2026-12-02T01:00:00.000Z", outcome="failed")


def test_el_resumen_suma_las_listas(spec: dict[str, Any], result: se.SearchResult) -> None:
    lists = [se.candidate_list(result.search_id, series) for series in result.series]
    summary = se.summary_document(
        result,
        lists,
        location="temporal",
        started_at_utc="2026-12-02T00:00:00.000Z",
        finished_at_utc="2026-12-02T02:00:00.000Z",
        environment=ENVIRONMENT,
    )
    assert summary["search_id"] == result.search_id
    assert [item["role"] for item in summary["series"]] == ["market", "shuffled"]
    for item, series, listed in zip(summary["series"], result.series, lists, strict=True):
        evaluated = [row for row in series.rows if row.duplicate_of is None]
        train = [row.train.metric_micros for row in evaluated if row.train]
        validation = [row.validation.metric_micros for row in series.rows if row.validation]
        assert item["statistics"] == {
            "train": {
                "count": len(evaluated),
                "sum_micros": str(sum(train)),
                "sum_squares_micros": str(sum(value * value for value in train)),
            },
            "validation": {
                "count": len(validation),
                "sum_micros": str(sum(validation)),
                "sum_squares_micros": str(sum(value * value for value in validation)),
            },
        }
        assert sum(item["evaluated"].values()) + item["duplicates"] == len(series.rows)
        assert item["list"] == {
            "location": "temporal",
            "manifest_sha256": listed.manifest_sha256,
            "row_count": len(series.rows),
        }
        assert item["filters"] == []
        assert item["control"] == (None if series.role == "market" else "not_computed")
        assert item["validation_measurements"] == len(series.finalists)
    # Con 4 días de entrenamiento no hay 16 bloques: la PBO no se calcula.
    assert summary["pbo"] is None
    assert len(summary["finalists"]) == len(result.series[0].finalists)


def test_la_serie_barajada_conserva_los_retornos_y_cambia_su_orden(
    patterned: se.SeriesData,
) -> None:
    rng = np.random.default_rng(3)
    items = patterned.items
    assert isinstance(items, tuple)
    shuffled = se.shuffled_items(items, "R_100", rng)
    assert len(shuffled) == len(items)
    before = [item for item in items if isinstance(item.input, hs.ViewTickInput)]
    after = [item for item in shuffled if isinstance(item.input, hs.ViewTickInput)]

    def prices(items: list[hs.HostItem]) -> list[Fraction]:
        return [Fraction(item.input.price) for item in items]  # type: ignore[union-attr]

    def ratios(items: list[hs.HostItem]) -> list[float]:
        return [float(b / a) for a, b in itertools.pairwise(prices(items))]

    # Cada retorno es uno de los de la serie, salvo el redondeo a la centésima del precio.
    tolerance = float(2 / (min(prices(after)) * 100))
    for old_ratio, new_ratio in zip(sorted(ratios(before)), sorted(ratios(after)), strict=True):
        assert abs(old_ratio - new_ratio) <= tolerance
    assert ratios(before) != ratios(after)
    assert after[0] == before[0]
    assert prices(after)[-1] == prices(before)[-1]
    assert all(price > 0 for price in prices(after))
    for old, new in zip(items, shuffled, strict=True):
        assert old.instant_ms == new.instant_ms
        if not isinstance(old.input, hs.ViewTickInput):
            assert old == new
        else:
            assert isinstance(new.input, hs.ViewTickInput)
            assert dataclasses.replace(new.input, price=old.input.price) == old.input


def test_un_paseo_con_mucha_caida_sigue_positivo_al_barajarlo() -> None:
    """Con diferencias de precio barajadas, un paseo que sube mucho y vuelve puede bajar de 0;
    con sus retornos, no (ADR-0023 §6)."""
    profile = ev.EvaluatorProfile("perfil", "1" * 64)
    # Sube de 100 a unos 6900 y vuelve: con las diferencias barajadas, las caídas grandes del
    # final, antes que las subidas, bajarían de 0.
    rise = [100.0 * 1.25**step for step in range(20)]
    path = rise + [rise[-1] * 0.8**step for step in range(1, 20)]
    items = [
        hs.HostItem(
            hs.ViewTickInput(
                instant_ms=index * 1000,
                symbol="R_100",
                price=f"{value:.2f}".rstrip("0").rstrip("."),
                source_time_ms=index * 1000,
                origin="stream",
                place=ev.ObservationRef("R_100", 1, f"t{index}"),
                after_unrecorded=False,
                profile=profile,
            ),
            index * 1000,
        )
        for index, value in enumerate(path)
    ]
    for seed in range(50):
        shuffled = se.shuffled_items(items, "R_100", np.random.default_rng(seed))
        assert all(
            Fraction(item.input.price) > 0  # type: ignore[union-attr]
            for item in shuffled
        )


def test_las_velas_de_deriv_barajadas_conservan_su_forma() -> None:
    def candle(minute: int, values: tuple[str, str, str, str]) -> hs.HostItem:
        record = hs.DerivCandleInput(
            symbol="frxEURUSD",
            history=True,
            start_ms=minute * 60_000,
            open=values[0],
            high=values[1],
            low=values[2],
            close=values[3],
            place=ev.ObservationRef("lotes", 1, f"c{minute}"),
            profile=ev.EvaluatorProfile("perfil", "1" * 64),
        )
        return hs.HostItem(record, (minute + 1) * 60_000)

    # Precios de 5 decimales en niveles muy distintos: con las diferencias barajadas, una vela de
    # 4 pasaría a 1 con su ancho, y sus cocientes cambiarían mucho.
    items = [
        candle(0, ("1.10123", "1.12345", "1.09012", "1.11111")),
        candle(1, ("1.11234", "1.2", "1.10001", "1.15432")),
        candle(2, ("2.30864", "2.4", "2.25", "2.35")),
        candle(3, ("4.75", "4.9", "4.61", "4.8")),
        candle(4, ("4.79", "4.81", "4.5", "4.6")),
    ]

    def shapes(values: list[hs.HostItem]) -> list[tuple[float, ...]]:
        out: list[tuple[float, ...]] = []
        for previous, current in itertools.pairwise(values):
            a, b = previous.input, current.input
            assert isinstance(a, hs.DerivCandleInput) and isinstance(b, hs.DerivCandleInput)
            opening = Fraction(b.open)
            assert Fraction(b.low) <= min(opening, Fraction(b.close))
            assert Fraction(b.high) >= max(opening, Fraction(b.close))
            out.append(
                (
                    float(opening / Fraction(a.close)),
                    float(Fraction(b.high) / opening),
                    float(Fraction(b.low) / opening),
                    float(Fraction(b.close) / opening),
                )
            )
        return out

    # Los cocientes de cada vela, salvo el redondeo a la cienmilésima del precio, con varias
    # semillas: la 1 deja las cuatro velas en su orden.
    reordered = 0
    for seed in range(6):
        shuffled = list(se.shuffled_items(items, "frxEURUSD", np.random.default_rng(seed)))
        reordered += shapes(shuffled) != shapes(items)
        for old, new in zip(sorted(shapes(items)), sorted(shapes(shuffled)), strict=True):
            assert all(abs(a - b) <= 1e-4 for a, b in zip(old, new, strict=True)), seed
        assert shuffled[0] == items[0]
    assert reordered == 5


def test_una_busqueda_del_oro_con_sus_dos_controles_y_nsga2() -> None:
    gold = ds.series("frxXAUUSD", 6, seed=4, pattern=True)
    r_100 = ds.series("R_100", 6, seed=5)
    spec = ds.spec(
        days=6,
        train_days=4,
        symbol="frxXAUUSD",
        random=12,
        generations=1,
        population=4,
        structures=1,
        trials=4,
        batch=1,
        sampler="nsga2",
        finalists=2,
    )
    # 100 y 150 dan el multiplicador 100 de R_100: en su control, la misma candidata.
    spec["grammar"]["multiplier"]["multipliers"] = [100, 150]
    result = se.run_search(spec, {"market": gold, "r_100": r_100}, responsible=RESPONSIBLE)
    assert [(item.role, item.symbol) for item in result.series] == [
        ("market", "frxXAUUSD"),
        ("shuffled", "frxXAUUSD"),
        ("r_100", "R_100"),
    ]
    for series in result.series:
        assert len(series.finalists) == 2
        assert Counter(row.stage for row in series.rows)["optuna"] > 0
    # La etapa al azar saca las mismas candidatas en las tres series.
    genomes = [
        [row.genome for row in series.rows if row.stage == "random"] for series in result.series
    ]
    assert genomes[0] == genomes[1] == genomes[2]


def test_en_el_control_de_r_100_dos_multiplicadores_con_el_mismo_son_una_candidata(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Con 100 y 150 en la búsqueda del oro, R_100 da 100 en los dos: una candidata que solo
    cambia de uno al otro es la misma en el control de R_100, y otra en el oro."""
    gold = ds.series("frxXAUUSD", 4, seed=4)
    r_100 = ds.series("R_100", 4, seed=5)
    spec = ds.spec(
        days=4,
        train_days=3,
        symbol="frxXAUUSD",
        random=4,
        generations=0,
        structures=0,
        finalists=1,
    )
    spec["grammar"]["multiplier"]["multipliers"] = [100, 150]
    sampler = gr.Sampler(gr.Grammar(spec))
    rng = np.random.default_rng(11)
    bases = [sampler.random(rng), sampler.random(rng)]
    # La primera compila el bucle antes de la búsqueda; después, las cuatro en cada serie.
    drawn = itertools.chain(
        [bases[0]],
        itertools.cycle(
            [dataclasses.replace(base, option=option) for base in bases for option in (0, 1)]
        ),
    )
    monkeypatch.setattr(gr.Sampler, "random", lambda self, rng: next(drawn))
    result = se.run_search(spec, {"market": gold, "r_100": r_100}, responsible=RESPONSIBLE)
    market, shuffled, control = result.series
    assert [row.duplicate_of for row in market.rows] == [None] * 4
    assert [row.duplicate_of for row in shuffled.rows] == [None] * 4
    assert [row.duplicate_of for row in control.rows] == [None, 0, None, 2]
    assert control.evaluated()["random"] == 2 and control.duplicates() == 2


def test_la_pbo_toma_la_mejor_de_cada_estructura(monkeypatch: pytest.MonkeyPatch) -> None:
    """Con 16 días de entrenamiento, la PBO de la serie del mercado sale de la mejor candidata de
    cada estructura en el orden de la selección, con sus centavos de cada día (ADR-0025 §4)."""
    seen: list[list[list[int]]] = []
    original = st.pbo_micros

    def captured(daily: list[list[int]]) -> int | None:
        seen.append([list(item) for item in daily])
        return original(daily)

    monkeypatch.setattr(st, "pbo_micros", captured)
    data = ds.series("R_100", 19, seed=7, step_ms=120_000, pattern=True)
    spec = ds.spec(days=19, train_days=17, random=30, generations=0, structures=0, finalists=1)
    result = se.run_search(spec, {"market": data}, responsible=RESPONSIBLE)
    assert result.pbo_micros is not None and 0 <= result.pbo_micros <= 1_000_000
    (daily,) = seen
    grammar = gr.Grammar(spec)
    market = result.series[0]
    best: dict[str, se.CandidateRow] = {}
    for row in market.rows:
        if row.duplicate_of is None:
            assert row.train is not None
            key = grammar.structure(gr.from_genome(row.genome))
            current = best.get(key)
            if current is None or (
                current.train is not None
                and se._rank(row.train, row.candidate_number)
                < se._rank(current.train, current.candidate_number)
            ):
                best[key] = row
    assert 2 <= len(daily) == min(len(best), se.PBO_STRUCTURES)
    assert all(len(item) == 16 for item in daily)
    assert result.pbo_micros == original(daily)


def test_la_especificacion_y_los_datos_se_comprueban(
    spec: dict[str, Any], patterned: se.SeriesData
) -> None:
    with pytest.raises(ValueError, match="otra versión del motor"):
        se.run_search(
            {**spec, "versions": {"engine": "2.0.0", "evaluator": "1.0.0"}},
            {"market": patterned},
            responsible=RESPONSIBLE,
        )
    with pytest.raises(ValueError, match="reglas entre campos: grammar/multiplier/stop_loss"):
        broken = json.loads(json.dumps(spec))
        broken["grammar"]["multiplier"]["stop_loss"]["max"] = "10"
        se.run_search(broken, {"market": patterned}, responsible=RESPONSIBLE)
    with pytest.raises(ValueError, match="no es válida: seed"):
        se.run_search({**spec, "seed": "x"}, {"market": patterned}, responsible=RESPONSIBLE)
    with pytest.raises(ValueError, match="la de R_100"):
        se.run_search(spec, {"market": patterned, "r_100": patterned}, responsible=RESPONSIBLE)
    other = dataclasses.replace(patterned, quality_profile_sha256="f" * 64)
    with pytest.raises(ValueError, match="perfil"):
        se.run_search(spec, {"market": other}, responsible=RESPONSIBLE)
    with pytest.raises(ValueError, match="processes"):
        se.run_search(spec, {"market": patterned}, responsible=RESPONSIBLE, processes=0)


def _broken(change: Any) -> dict[str, Any]:
    spec = ds.spec(days=8, train_days=5, symbol="frxXAUUSD")
    change(spec)
    return spec


def _set(path: str, value: Any) -> Any:
    def change(spec: dict[str, Any]) -> None:
        *parents, last = path.split("/")
        node: Any = spec
        for part in parents:
            node = node[int(part)] if part.isdigit() else node[part]
        node[int(last) if last.isdigit() else last] = value

    return change


@pytest.mark.parametrize(
    ("change", "expected"),
    [
        (_set("grammar/timeframes", ["tick", "1m"]), None),
        (_set("grammar/timeframes", ["5m", "1m"]), "grammar/timeframes"),
        (_set("grammar/indicators/1/n", None), "grammar/indicators/1/n"),
        (_set("grammar/indicators/2/n", {"max": 60, "min": 1}), "grammar/indicators/2/n"),
        (_set("grammar/indicators/0/k", ["2"]), "grammar/indicators/0/k"),
        (_set("grammar/operators", ["lt", "gt"]), "grammar/operators"),
        (_set("grammar/constants/0/max", "24"), "grammar/constants/0"),
        (_set("grammar/sides", ["up", "down"]), "grammar/sides"),
        (_set("grammar/multiplier/multipliers", [40]), "grammar/multiplier/multipliers"),
        (
            _set("grammar/multiplier/stop_loss", {"max": "1", "min": "2"}),
            "grammar/multiplier/stop_loss",
        ),
        (
            _set("grammar/callput", {"durations": [{"duration": 5, "duration_unit": "t"}]}),
            "grammar/callput/durations",
        ),
        (_set("grammar/max_drawdown_percent", "50.01"), "grammar/max_drawdown_percent"),
        (_set("grammar/signal_expiry_ms", {"max": 1000, "min": 2000}), "grammar/signal_expiry_ms"),
        (_set("windows/train/from_utc", "2025-01-01T00:00:00.000Z"), "windows"),
        (_set("series/2/symbol", "frxXAUUSD"), "series/2/symbol"),
        (_set("series/1/sequences", ["R_100"]), "series/1/sequences"),
        (
            _set("methods/optuna/objectives", ["daily_sharpe", "max_drawdown"]),
            "methods/optuna/objectives",
        ),
        (_set("seed", "18446744073709551616"), "seed"),
    ],
)
def test_las_reglas_entre_campos_de_la_especificacion(change: Any, expected: str | None) -> None:
    """Como `researchSearchSpecSchema`: la especificación de partida las cumple, y cada cambio
    rompe la suya."""
    assert gr.spec_rule_errors(ds.spec(days=8, train_days=5, symbol="frxXAUUSD")) == []
    spec = _broken(change)
    if expected is None:
        # Con ticks, `tick` vale; con velas de Deriv, las temporalidades empiezan en 1 minuto.
        assert gr.spec_rule_errors(spec) == []
        spec["market"]["data"] = "deriv_candles"
        assert "grammar/timeframes" in gr.spec_rule_errors(spec)
        return
    assert expected in gr.spec_rule_errors(spec)


# ---------------------------------------------------------------------------------------------
# La serie desde la caché y los grupos en archivos (PR 4d1 de ADR-0023 §14)


def test_desde_la_cache_y_con_los_grupos_en_archivos_sale_lo_mismo(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    spec: dict[str, Any],
    result: se.SearchResult,
) -> None:
    cached = ds.cached_series(SeriesCache(tmp_path / "cache"), "R_100", DAYS, seed=1, pattern=True)
    work_dir = tmp_path / "grupos"
    for processes in (1, 4):
        again = se.run_search(
            spec,
            {"market": cached},
            responsible=RESPONSIBLE,
            processes=processes,
            work_dir=work_dir,
        )
        assert again == result
        # La carpeta de la búsqueda se borra al terminar.
        assert list(work_dir.iterdir()) == []
    # Sin espacio para los grupos, con uno o con varios procesos, sale lo mismo.
    for processes in (1, 4):
        again = se.run_search(
            spec,
            {"market": cached},
            responsible=RESPONSIBLE,
            processes=processes,
            work_dir=work_dir,
            work_bytes=0,
        )
        assert again == result
        assert list(work_dir.iterdir()) == []
    # El tope vale también dentro del lote: al armar cada grupo, en `work_dir` solo quedan grupos
    # del lote en curso que todavía no midió. Los que mide se borran antes de armar el siguiente,
    # y si otro lote los usa después se vuelven a armar. Los que el lote usa y ya estaban no se
    # borran al empezarlo (`test_el_tope_de_work_dir_no_borra_los_grupos_del_lote_que_empieza`).
    built: list[tuple[int, tuple[str, str, str]]] = []
    batches: list[set[tuple[str, str, str]]] = []
    measured: list[set[str]] = []
    stray: list[set[str]] = []
    build, run, chunk = se._build_group, se._Runner.run, se._measure_chunk

    def key_of(task: Any) -> tuple[str, str, str]:
        definition = se._context().grammar.definition(
            gr.from_genome(task.genome),
            se._context().series[task.role].role,
            search_id=se._context().search_id,
            candidate_number=0,
            responsible=RESPONSIBLE,
        )
        return (task.role, task.window, se._group_key(definition))

    def counted(role: str, window: Any, definition: Any, directory: Any) -> se._Group:
        built.append((len(batches) - 1, (role, window, se._group_key(definition))))
        folder = se._context().work_dir
        assert folder is not None
        present = {
            path.name
            for path in folder.iterdir()
            if path.suffix != ".parcial" and (path / se._GROUP_FILE).is_file()
        }
        if batches:
            allowed = {se._store_name(key) for key in batches[-1]} - measured[-1]
            stray.append(present - allowed)
        return build(role, window, definition, directory)

    def recorded(self: se._Runner, tasks: Any) -> dict[int, Any]:
        keys = {key_of(task) for task in tasks}
        if keys:
            batches.append(keys)
            measured.append(set())
        return run(self, tasks)

    def measuring(tasks: Any) -> Any:
        answers = chunk(tasks)
        if measured:
            measured[-1].update(se._store_name(key_of(task)) for task in tasks)
        return answers

    monkeypatch.setattr(se, "_build_group", counted)
    monkeypatch.setattr(se._Runner, "run", recorded)
    monkeypatch.setattr(se, "_measure_chunk", measuring)
    # Sin grupos abiertos en el proceso, cada uno sale de `work_dir` o se arma.
    monkeypatch.setattr(se, "GROUP_CACHE", 0)
    squeezed = se.run_search(
        spec, {"market": cached}, responsible=RESPONSIBLE, work_dir=work_dir, work_bytes=0
    )
    assert squeezed == result
    keys = [key for _batch, key in built]
    assert len(keys) > len(set(keys))
    assert any(len(batch) > 1 for batch in batches)
    assert stray and all(not names for names in stray)


def test_con_varios_procesos_el_lote_no_guarda_los_grupos_que_ya_midio(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, spec: dict[str, Any]
) -> None:
    """Sin espacio para los grupos, con 2 procesos: al armar cada grupo, en `work_dir` solo
    quedan los que los procesos están armando o midiendo, o acaban de medir, y algún lote tiene más
    grupos que eso. Cada proceso deja en un archivo cuántos había. Con tres multiplicadores y dos
    temporalidades, un lote tiene hasta 6 grupos por ventana."""
    grammar = {
        **spec["grammar"],
        "multiplier": {**spec["grammar"]["multiplier"], "multipliers": [40, 100, 200]},
        "timeframes": ["1m", "5m"],
    }
    spec = {**spec, "grammar": grammar}
    cached = ds.cached_series(SeriesCache(tmp_path / "cache"), "R_100", DAYS, seed=1, pattern=True)
    result = se.run_search(spec, {"market": cached}, responsible=RESPONSIBLE)
    work_dir = tmp_path / "grupos"
    counts = tmp_path / "cuentas"
    groups = [len(keys) for keys in _batch_groups(spec, cached)]
    build = se._build_group

    def counted(role: str, window: Any, definition: Any, directory: Any) -> se._Group:
        folder = se._context().work_dir
        assert folder is not None
        present = [
            path
            for path in folder.iterdir()
            if path.suffix != ".parcial" and (path / se._GROUP_FILE).is_file()
        ]
        with counts.open("a", encoding="utf-8") as out:
            out.write(f"{len(present)}\n")
        return build(role, window, definition, directory)

    monkeypatch.setattr(se, "_build_group", counted)
    processes = 2
    again = se.run_search(
        spec,
        {"market": cached},
        responsible=RESPONSIBLE,
        processes=processes,
        work_dir=work_dir,
        work_bytes=0,
    )
    assert again == result
    found = [int(line) for line in counts.read_text(encoding="utf-8").split()]
    # Los que los procesos arman o miden, y los que acaban de medir mientras el que reparte recoge
    # sus resultados: en esta prueba, con resultados que se recogen en milisegundos, como mucho dos
    # por proceso. Sin el tope al terminar cada grupo, llegan a los 12 de un lote.
    assert found and max(found) <= 2 * processes
    assert max(groups) > 2 * processes


def _batch_groups(spec: dict[str, Any], data: se.SeriesData) -> list[set[str]]:
    """Los grupos de cada lote de la búsqueda de `spec`, sin procesos ni `work_dir`."""
    batches: list[set[str]] = []
    run = se._Runner.run

    def recorded(self: se._Runner, tasks: Any) -> dict[int, Any]:
        keys = set()
        for task in tasks:
            definition = se._context().grammar.definition(
                gr.from_genome(task.genome),
                se._context().series[task.role].role,
                search_id=se._context().search_id,
                candidate_number=0,
                responsible=RESPONSIBLE,
            )
            keys.add(se._group_key(definition) + task.window)
        batches.append(keys)
        return run(self, tasks)

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(se._Runner, "run", recorded)
        se.run_search(spec, {"market": data}, responsible=RESPONSIBLE)
    return batches


def test_un_proceso_cierra_los_grupos_que_ya_no_estan_en_work_dir(tmp_path: Path) -> None:
    """El disco no libera un archivo abierto: antes de medir cada candidata, cada proceso cierra
    los grupos que se borraron de `work_dir` y los que se volvieron a armar."""
    seen: list[set[tuple[str, str, str]]] = []

    def watched(context: Any) -> None:
        se._prune(context)
        seen.append(set(se._GROUPS))

    folder = tmp_path / "grupos"
    folder.mkdir()
    context = SimpleNamespace(work_dir=folder)
    names = {"a": ("market", "train", "a"), "b": ("market", "train", "b")}
    try:
        for key in names.values():
            directory = folder / se._store_name(key)
            directory.mkdir()
            (directory / se._GROUP_FILE).write_text("{}", "utf-8")
            se._GROUPS[key] = se._Group(
                compiled=None,
                points=None,  # type: ignore[arg-type]
                days=frozenset(),
                indicators=OrderedDict(),
                identity=se._identity(directory / se._GROUP_FILE),
            )
        watched(context)
        assert seen[-1] == set(names.values())
        shutil.rmtree(folder / se._store_name(names["a"]))
        # Vuelto a armar con el mismo inodo, como puede pasar en ext4: lo distingue su hora.
        replaced = folder / se._store_name(names["b"]) / se._GROUP_FILE
        inode, written = se._identity(replaced)
        os.utime(replaced, ns=(written + 1, written + 1))
        assert se._identity(replaced)[0] == inode
        watched(context)
        assert seen[-1] == set()
    finally:
        se._GROUPS.clear()


def test_el_tope_de_work_dir_no_borra_los_grupos_del_lote_que_empieza(tmp_path: Path) -> None:
    """Los grupos del lote cuentan en el tope pero no se borran; los demás se borran del menos
    al más usado hasta caber, y los que no están en `_RECENT`, primero."""
    for name, size in (("a", 30), ("b", 20), ("c", 10), ("d", 40), ("e", 5), ("f", 5)):
        (tmp_path / name).mkdir()
        (tmp_path / name / se._GROUP_FILE).write_text(json.dumps({"bytes": size}), "utf-8")
    (tmp_path / "x.candado").write_text("", "utf-8")
    # Un grupo que otro proceso está armando no cuenta ni se borra.
    (tmp_path / "g.123.parcial").mkdir()
    (tmp_path / "g.123.parcial" / se._GROUP_FILE).write_text(json.dumps({"bytes": 99}), "utf-8")
    se._RECENT.clear()
    se._RECENT.update(dict.fromkeys(["b", "c", "a", "d"]))

    def left() -> list[str]:
        return sorted(path.name for path in tmp_path.iterdir())

    try:
        # De 110 bytes a 85: «e», que no está en `_RECENT`, sale antes que «b», el menos usado;
        # «f», que tampoco está, y «a», menos usado que «c», se quedan porque son del lote.
        se._evict(SimpleNamespace(work_dir=tmp_path, work_bytes=85), {"a", "f"})  # type: ignore[arg-type]
        assert left() == ["a", "c", "d", "f", "g.123.parcial", "x.candado"]
        assert list(se._RECENT) == ["c", "a", "d"]
        # Los del lote se quedan aunque solos pasan del tope.
        se._evict(SimpleNamespace(work_dir=tmp_path, work_bytes=45), {"a", "d", "f"})  # type: ignore[arg-type]
        assert left() == ["a", "d", "f", "g.123.parcial", "x.candado"]
        # Sin grupos del lote, se borran por orden hasta caber en el tope.
        se._evict(SimpleNamespace(work_dir=tmp_path, work_bytes=45), frozenset())  # type: ignore[arg-type]
        assert left() == ["d", "g.123.parcial", "x.candado"]
    finally:
        se._RECENT.clear()


def test_un_grupo_en_archivos_se_abre_de_solo_lectura_sin_sus_eventos(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, spec: dict[str, Any], patterned: se.SeriesData
) -> None:
    opened: list[se._Group] = []
    original = se._open_group

    def kept(*args: Any) -> se._Group:
        group = original(*args)
        opened.append(group)
        return group

    monkeypatch.setattr(se, "_open_group", kept)
    se.run_search(
        {**spec, "methods": {**spec["methods"], "random": {"candidates": 3}}},
        {"market": patterned},
        responsible=RESPONSIBLE,
        work_dir=tmp_path,
    )
    assert opened
    for group in opened:
        compiled = group.compiled
        assert compiled is not None and compiled.events is None
        for values in (
            compiled.integers,
            compiled.numbers,
            compiled.exact,
            compiled.data,
            compiled.block,
            group.points.close,
            group.points.instant_ms,
        ):
            assert not values.flags.writeable
            assert isinstance(values.base, np.memmap) or values.size == 0


def test_el_tope_cuenta_lo_que_ocupa_cada_grupo_en_el_disco(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, spec: dict[str, Any], patterned: se.SeriesData
) -> None:
    """Lo que suma el tope de `work_dir` de cada grupo (`bytes` de su `grupo.json`, `_evict`) son
    los bloques que ocupan en el disco sus archivos, sin sus huecos: menos que su tamaño, porque
    las columnas que un tick no usa quedan como huecos (`compiled_loop._Sink`)."""
    sizes: list[tuple[int, int, int]] = []
    build = se._build_group

    def measured(role: str, window: Any, definition: Any, directory: Any) -> se._Group:
        group = build(role, window, definition, directory)
        if directory is not None:
            layout = json.loads((directory / se._GROUP_FILE).read_text("utf-8"))
            files = [path.stat() for path in directory.iterdir() if path.name != se._GROUP_FILE]
            allocated = sum(found.st_blocks * 512 for found in files)
            sizes.append((layout["bytes"], allocated, sum(found.st_size for found in files)))
        return group

    monkeypatch.setattr(se, "_build_group", measured)
    se.run_search(
        {**spec, "methods": {**spec["methods"], "random": {"candidates": 3}}},
        {"market": patterned},
        responsible=RESPONSIBLE,
        work_dir=tmp_path,
    )
    assert sizes
    for counted, allocated, apparent in sizes:
        assert counted == allocated
        assert allocated < apparent


def _peak_bytes(days: int, folder: Path | None, cache: Path) -> int:
    data = ds.cached_series(SeriesCache(cache), "R_100", days, seed=1, pattern=True, rows=1000)
    spec = ds.spec(
        days=days, train_days=days - 1, random=3, generations=0, structures=0, finalists=1
    )
    tracemalloc.start()
    try:
        se.run_search(spec, {"market": data}, responsible=RESPONSIBLE, work_dir=folder)
        return tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()


def test_la_memoria_de_la_busqueda_no_crece_con_la_serie(tmp_path: Path) -> None:
    # Con los grupos en archivos, el pico de memoria de Python y de NumPy casi no depende de los
    # días: medido, menos de 1 MiB más con 7 días que con 3, de un tick cada 30 s. En memoria crece
    # con los eventos y los arrays de cada grupo: unos 12 MiB más. Con 1,5 MiB de margen para los
    # 11 520 ticks de más, la prueba ve cualquier cosa que guarde más de unos 140 bytes por tick.
    # La primera búsqueda compila antes el bucle, que también pide memoria.
    _peak_bytes(3, tmp_path / "w", tmp_path / "cw")
    files = [_peak_bytes(days, tmp_path / f"g{days}", tmp_path / f"f{days}") for days in (3, 7)]
    memory = [_peak_bytes(days, None, tmp_path / f"m{days}") for days in (3, 7)]
    assert memory[1] - memory[0] > 8 * 2**20
    assert abs(files[1] - files[0]) < 3 * 2**19


def test_lo_que_el_bucle_no_cubre_lo_decide_la_referencia_sin_guardar_los_eventos(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, patterned: se.SeriesData
) -> None:
    small = ds.spec(
        days=DAYS, train_days=TRAIN_DAYS, random=6, generations=0, structures=0, finalists=2
    )
    expected = se.run_search(small, {"market": patterned}, responsible=RESPONSIBLE)
    monkeypatch.setattr(loop, "run_candidate", lambda *_args: None)
    again = se.run_search(small, {"market": patterned}, responsible=RESPONSIBLE, work_dir=tmp_path)
    assert again == expected


def test_el_precio_de_la_serie_barajada_se_escribe_como_un_decimal_canonico() -> None:
    rng = np.random.default_rng(11)
    for _ in range(3000):
        scale = int(rng.integers(0, 9))
        units = int(rng.integers(1, 10 ** int(rng.integers(1, 15))))
        assert se._price(units, scale) == gr._decimal_text(Fraction(units, 10**scale))
    for units in (0, -5):
        with pytest.raises(ValueError, match="no es positivo"):
            se._price(units, 2)


def test_los_indicadores_de_un_grupo_caben_en_su_tope(monkeypatch: pytest.MonkeyPatch) -> None:
    count = 1000
    prices = np.linspace(100.0, 101.0, count)
    points = IndicatorSeries(
        close=prices, high=prices, low=prices, instant_ms=np.arange(count, dtype=np.int64)
    )
    group = se._Group(compiled=None, points=points, days=frozenset(), indicators=OrderedDict())
    # Cada indicador ocupa 9 bytes por punto: caben dos en el tope.
    monkeypatch.setattr(se, "INDICATOR_BYTES", 2 * 9 * count)
    for n in (2, 3, 4):
        values = se._indicator(group, {"indicator": "sma", "n": n})
        assert values.values.size == count
    assert list(group.indicators) == ["sma(3)", "sma(4)"]
    assert group.indicator_bytes == 2 * 9 * count
    # Uno más grande que el tope se calcula sin guardarlo.
    monkeypatch.setattr(se, "INDICATOR_BYTES", 9 * count - 1)
    se._indicator(group, {"indicator": "sma", "n": 5})
    assert list(group.indicators) == ["sma(3)", "sma(4)"]


def test_la_carpeta_de_la_busqueda_se_vacia_al_empezar(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, patterned: se.SeriesData
) -> None:
    """Lo que dejó una búsqueda cortada, quizá de otra versión del código, no se reutiliza, y lo
    que dejó otra búsqueda que el motor cortó sin terminar, como la del oro de `2b7af29`, se
    borra (`_fresh_dir`)."""
    small = ds.spec(days=DAYS, train_days=TRAIN_DAYS, random=3, generations=0, structures=0)
    stale = tmp_path / hashlib.sha256(canonical_json(small)).hexdigest()
    stale.mkdir()
    (stale / "sobra").write_text("de otra búsqueda", encoding="utf-8")
    other = tmp_path / ("0" * 64)
    other.mkdir()
    (other / "grupo").write_text("de otra búsqueda cortada", encoding="utf-8")
    (tmp_path / "suelto.candado").write_text("", encoding="utf-8")
    seen: list[bool] = []
    original = se._stored_group

    def checked(work_dir: Path, *args: Any) -> se._Group:
        seen.append((work_dir / "sobra").exists())
        return original(work_dir, *args)

    monkeypatch.setattr(se, "_stored_group", checked)
    se.run_search(small, {"market": patterned}, responsible=RESPONSIBLE, work_dir=tmp_path)
    assert seen and not any(seen)
    assert not stale.exists()
    assert list(tmp_path.iterdir()) == []
