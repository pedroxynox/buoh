"""Las decisiones de cada finalista como `BacktestDecision`, con su hash lógico (PR 5c de ADR-0024
§12), con los vectores compartidos de `test-vectors/backtest/v1`.

Las filas esperadas se escribieron a mano desde ADR-0024 §10 y la precisión del PR 4c en §12, fuera
de `apps/backtest`, y son las mismas que comprueba `apps/backtest/test/vectors.test.ts`. Python
solo comprueba las decisiones: las posiciones, las métricas y los supuestos son de TypeScript.
"""

import dataclasses
import hashlib
import itertools
from pathlib import Path
from typing import Any, Final

import numpy as np
import pytest

from buoh_research import compiled_loop as loop
from buoh_research import decisions as dec
from buoh_research import evaluator as ev
from buoh_research import grammar as gr
from buoh_research import host as hs
from buoh_research import search as se
from buoh_research.contracts import canonical_json, load_validator
from buoh_research.view import instant_ms
from scripts import datos_sinteticos as ds
from tests.test_host import config_of, execution_of, to_input
from tests.vectors import check_manifest, read_json

DIRECTORY: Final = "backtest/v1"
CASES: Final[list[dict[str, Any]]] = read_json(DIRECTORY, "backtest.json")
RESPONSIBLE: Final = "01934f3a-7b2c-7d4e-8f60-0a1b2c3d4e5f"
ENVIRONMENT: Final = {
    "cpu_model": "vector",
    "node_version": "v24.22.0",
    "packages": [{"name": "@buoh/backtest", "version": "0.0.0"}],
    "runner": "vps",
}


def _events(case: dict[str, Any]) -> list[ev.EvaluatorEvent]:
    """Los eventos del anfitrión hasta el cierre de la ventana, como `_group_events`."""
    definition = case["definition"]
    inputs = [[to_input(definition, raw) for raw in source] for source in case["sources"]]
    prelude = hs.prepare_host(definition, [record for source in inputs[1:] for record in source])
    config = config_of(case)
    to_ms = case["config"]["window_to_ms"]
    items = itertools.takewhile(lambda item: item.instant_ms <= to_ms, hs.merge_host_inputs(inputs))
    return list(hs.host_events(definition, config, prelude, items, to_ms))


def _reference(case: dict[str, Any]) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    writer = dec.DecisionRows(case["definition"]["position"]["stake"], rows.append)
    for step in ev.evaluate(case["definition"], execution_of(case), _events(case)):
        for decision in step.decisions:
            writer.add(decision)
    writer.finish()
    return rows


def _compiled_rows(case: dict[str, Any]) -> Any:
    definition = case["definition"]
    events = _events(case)
    series = loop.compile_series(definition, execution_of(case), events)
    assert series is not None
    rows = loop.run_candidate(series, definition, ev._rules(definition, events))
    assert rows is not None
    return rows, events


def _expected_parts(rows: list[dict[str, Any]]) -> tuple[dec.DecisionPart, ...]:
    """Las partes de las filas esperadas, desde su definición en los contratos de dominio
    («Backtest»): una fila en JCS por línea, 50 000 por parte."""
    parts = []
    for index, start in enumerate(range(0, len(rows), dec.PART_ROWS)):
        chunk = rows[start : start + dec.PART_ROWS]
        logical = b"".join(canonical_json(row) + b"\n" for row in chunk)
        parts.append(
            dec.DecisionPart(index, len(chunk), len(logical), hashlib.sha256(logical).hexdigest())
        )
    return tuple(parts)


def test_el_manifiesto_fija_el_tamano_y_el_sha256_de_cada_archivo() -> None:
    manifest = check_manifest(DIRECTORY, ["backtest.json"])
    assert manifest["backtest_version"] == "backtest-1.0.0"
    assert manifest["schema_version"] == dec.BACKTEST_SCHEMA_VERSION


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_vector(case: dict[str, Any]) -> None:
    assert _reference(case) == case["expected"]["decisions"]


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_el_bucle_compilado_da_las_mismas_filas(case: dict[str, Any]) -> None:
    rows, events = _compiled_rows(case)
    written: list[dict[str, Any]] = []
    writer = dec.DecisionRows(case["definition"]["position"]["stake"], written.append)
    for decision in dec.compiled_decisions(rows, case["definition"], lambda: events):
        writer.add(decision)
    parts = writer.finish()
    assert written == case["expected"]["decisions"]
    assert dec.compiled_parts(rows, case["definition"], lambda: events) == parts


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_las_partes_y_el_hash_logico_son_los_de_las_filas(case: dict[str, Any]) -> None:
    expected = case["expected"]["decisions"]
    steps = ev.evaluate(case["definition"], execution_of(case), _events(case))
    parts = dec.decision_parts(
        case["definition"]["position"]["stake"],
        (decision for step in steps for decision in step.decisions),
    )
    assert parts == _expected_parts(expected)
    assert (
        dec.decisions_logical_sha256(parts)
        == hashlib.sha256(
            canonical_json([part.document() for part in _expected_parts(expected)])
        ).hexdigest()
    )


def _result(case: dict[str, Any], parts: tuple[dec.DecisionPart, ...]) -> dict[str, Any]:
    """Un `BacktestResult` con las partes de las decisiones del caso, como lo escribe
    `apps/backtest`, con sus posiciones y un gzip cualquiera."""
    positions = case["expected"]["positions"]
    logical = b"".join(canonical_json(row) + b"\n" for row in positions)
    described = [
        part.document() | {"object_bytes": 100 + part.part_index, "object_sha256": "cd" * 32}
        for part in parts
    ]
    if positions:
        described.append(
            {
                "logical_bytes": len(logical),
                "logical_sha256": hashlib.sha256(logical).hexdigest(),
                "object_bytes": 50,
                "object_sha256": "ef" * 32,
                "part_class": "positions",
                "part_index": 0,
                "row_count": len(positions),
            }
        )
    return {
        "assumptions": case["expected"]["assumptions"],
        "backtest_id": "sha256:" + "0" * 64,
        "environment": ENVIRONMENT,
        "error_code": None,
        "metrics": case["expected"]["metrics"],
        "parts": described,
        "schema_version": "1.0.0",
        "status": "completed",
    }


def test_el_hash_logico_de_un_resultado_de_apps_backtest() -> None:
    case = CASES[0]
    parts = _expected_parts(case["expected"]["decisions"])
    result = _result(case, parts)
    assert dec.result_decisions_logical_sha256(result) == dec.decisions_logical_sha256(parts)
    # El gzip y el entorno no cuentan.
    other = result | {
        "environment": ENVIRONMENT | {"cpu_model": "otra"},
        "parts": [part | {"object_sha256": "12" * 32} for part in result["parts"]],
    }
    assert dec.result_decisions_logical_sha256(other) == dec.decisions_logical_sha256(parts)
    # Uno fallido no tiene decisiones que comparar.
    failed = result | {
        "assumptions": None,
        "error_code": "result_too_large",
        "metrics": None,
        "parts": [],
        "status": "failed",
    }
    assert dec.result_decisions_logical_sha256(failed) is None
    with pytest.raises(ValueError, match="BacktestResult"):
        dec.result_decisions_logical_sha256(result | {"status": "otro"})


def test_cada_rama_del_json_schema_valida_como_el_entero() -> None:
    whole = load_validator("backtest-decision")
    rows = [row for case in CASES for row in case["expected"]["decisions"]]
    assert {row["decision"] for row in rows} == {
        "entrar",
        "salir",
        "liquidar",
        "omitir",
        "detener",
        "reanudar",
    }
    broken = [
        *(row | {"extra": 1} for row in rows),
        *(row | {"cause": "owner_resume"} for row in rows),
        *({key: value for key, value in row.items() if key != "place"} for row in rows),
        rows[0] | {"decision": "otra"},
    ]
    for row in rows:
        assert whole.is_valid(row)
        dec._check_row(row)
    for row in broken:
        assert not whole.is_valid(row)
        with pytest.raises(ValueError, match="BacktestDecision"):
            dec._check_row(row)


def _row(case: str, decision: str) -> dict[str, Any]:
    found = next(case_ for case_ in CASES if case_["name"] == case)
    return next(row for row in found["expected"]["decisions"] if row["decision"] == decision)


@pytest.mark.parametrize(
    ("row", "message"),
    [
        (
            _row("omisiones_agrupadas", "omitir")
            | {"last_instant_utc": "2026-01-05T00:00:02.499Z"},
            "omisión",
        ),
        (
            _row("omisiones_agrupadas", "omitir")
            | {"count": 1, "last_instant_utc": "2026-01-05T00:00:02.501Z"},
            "omisión",
        ),
        (
            _row("omisiones_agrupadas", "entrar") | {"purchase_utc": "2026-01-05T00:00:01.999Z"},
            "entrada",
        ),
        (
            _row("omisiones_agrupadas", "entrar")
            | {"signal_expires_utc": "2026-01-05T00:00:03.000Z"},
            "entrada",
        ),
    ],
    ids=["termina_antes", "una_sola_con_otro_fin", "compra_antes_del_dato", "vence_al_comprar"],
)
def test_las_reglas_entre_campos_de_backtest_decision(row: dict[str, Any], message: str) -> None:
    # La forma es válida: solo las rechazan las reglas de `backtestDecisionSchema`.
    assert load_validator("backtest-decision").is_valid(row)
    with pytest.raises(ValueError, match=message):
        dec._check_row(row)


def test_sin_decisiones_no_hay_partes() -> None:
    assert dec.decision_parts("10", []) == ()
    assert dec.decisions_logical_sha256(()) == hashlib.sha256(b"[]").hexdigest()


# ---------------------------------------------------------------------------------------------
# Las partes, las omisiones y los límites


PROFILE: Final = ev.EvaluatorProfile(id="deriv_options-publication-v1-R_100", sha256="01" * 32)
T0: Final = 1_767_571_200_000


def _stop(instant: int, cause: str = "data_stale") -> ev.EvaluatorDecision:
    return ev.EvaluatorDecision("detener", cause, instant, None, PROFILE)


def _resume(instant: int, cause: str = "data_policy_met") -> ev.EvaluatorDecision:
    return ev.EvaluatorDecision("reanudar", cause, instant, None, PROFILE)


def _omit(instant: int, cause: str = "data_stale", omitted: str = "entrar") -> ev.EvaluatorDecision:
    return ev.EvaluatorDecision(
        "omitir",
        cause,
        instant,
        None,
        PROFILE,
        omitted=omitted,  # type: ignore[arg-type]
    )


def test_una_parte_tiene_50_000_filas_salvo_la_ultima() -> None:
    decisions = [
        _stop(T0 + index) if index % 2 == 0 else _resume(T0 + index)
        for index in range(dec.PART_ROWS + 1)
    ]
    rows: list[dict[str, Any]] = []
    writer = dec.DecisionRows("10", rows.append)
    for decision in decisions:
        writer.add(decision)
    parts = writer.finish()
    assert [part.row_count for part in parts] == [dec.PART_ROWS, 1]
    assert [part.part_index for part in parts] == [0, 1]
    assert [row["decision_number"] for row in rows] == list(range(dec.PART_ROWS + 1))
    assert parts == _expected_parts(rows)


def test_las_omisiones_seguidas_de_la_misma_decision_y_causa_van_en_una_fila() -> None:
    rows: list[dict[str, Any]] = []
    writer = dec.DecisionRows("10", rows.append)
    merged = [
        writer.add(decision)
        for decision in (
            _omit(T0),
            _omit(T0 + 5),
            _omit(T0 + 6, omitted="salir"),
            _omit(T0 + 7, cause="market_closed", omitted="salir"),
            _omit(T0 + 8, cause="market_closed", omitted="salir"),
            _stop(T0 + 9),
            _omit(T0 + 10),
        )
    ]
    writer.finish()
    assert merged == [False, True, False, False, True, False, False]
    assert [
        (row["decision_number"], row["decision"], row.get("count"), row.get("last_instant_utc"))
        for row in rows
    ] == [
        (0, "omitir", 2, "2026-01-05T00:00:00.005Z"),
        (1, "omitir", 1, "2026-01-05T00:00:00.006Z"),
        (2, "omitir", 2, "2026-01-05T00:00:00.008Z"),
        (3, "detener", None, None),
        (4, "omitir", 1, "2026-01-05T00:00:00.010Z"),
    ]


def test_las_omisiones_del_bucle_compilado_se_agrupan_como_en_decision_rows() -> None:
    def omit(instant: int, cause: str, omitted: int) -> list[int]:
        row = [-1] * loop.O_COLUMNS
        row[loop.O_EVENT] = 0
        row[loop.O_KIND] = loop.D_OMIT
        row[loop.O_CAUSE] = loop.CAUSES.index(cause)
        row[loop.O_INSTANT] = instant
        row[loop.O_OMITTED] = omitted
        return row

    rows = np.array(
        [
            omit(T0, "data_stale", 0),
            omit(T0 + 1, "data_stale", 0),
            omit(T0 + 2, "data_stale", 1),
            omit(T0 + 3, "market_closed", 1),
        ],
        dtype=np.int64,
    )
    definition = CASES[0]["definition"]
    written: list[dict[str, Any]] = []
    writer = dec.DecisionRows("10", written.append)
    for decision in dec.compiled_decisions(rows, definition, lambda: []):
        writer.add(decision)
    assert dec.compiled_parts(rows, definition, lambda: []) == writer.finish()
    assert [(row["cause"], row["omitted"], row["count"]) for row in written] == [
        ("data_stale", "entrar", 2),
        ("data_stale", "salir", 1),
        ("market_closed", "salir", 1),
    ]


@pytest.mark.parametrize(
    "decision",
    [
        _resume(T0, "owner_resume"),
        _stop(T0, "owner_pause"),
        _stop(T0, "engine_unavailable"),
        _omit(T0, "engine_unavailable"),
    ],
    ids=["reanudar_a_mano", "detener_a_mano", "detener_sin_motor", "omitir_sin_motor"],
)
def test_una_decision_de_shadow_no_es_de_un_backtest(decision: ev.EvaluatorDecision) -> None:
    writer = dec.DecisionRows("10")
    with pytest.raises(ValueError, match="BacktestDecision"):
        writer.add(decision)
        writer.finish()


def test_el_resultado_cuenta_sus_filas_y_una_posicion_por_liquidar(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    case = CASES[0]
    steps = ev.evaluate(case["definition"], execution_of(case), _events(case))
    decisions = [decision for step in steps for decision in step.decisions]
    assert [decision.decision for decision in decisions].count("liquidar") == 1
    # Las filas de las decisiones y las de las posiciones, como en `apps/backtest`.
    total = len(case["expected"]["decisions"]) + len(case["expected"]["positions"])
    monkeypatch.setattr(dec, "MAX_ROWS", total)
    assert dec.decision_parts("10", decisions) == _expected_parts(case["expected"]["decisions"])
    monkeypatch.setattr(dec, "MAX_ROWS", total - 1)
    with pytest.raises(dec.ResultTooLargeError):
        dec.decision_parts("10", decisions)


def test_una_parte_de_mas_de_64_mib_pasa_de_los_limites(monkeypatch: pytest.MonkeyPatch) -> None:
    decisions = [_stop(T0), _resume(T0 + 1)]
    (part,) = dec.decision_parts("10", decisions)
    monkeypatch.setattr(dec, "PART_MAX_LOGICAL_BYTES", part.logical_bytes)
    assert dec.decision_parts("10", decisions) == (part,)
    with pytest.raises(dec.ResultTooLargeError):
        dec.decision_parts("10", [*decisions, _stop(T0 + 2)])
    # Una línea de más de 64 KiB, sin contar su salto.
    (first,) = dec.decision_parts("10", decisions[:1])
    monkeypatch.setattr(dec, "PART_MAX_LINE_BYTES", first.logical_bytes - 1)
    assert dec.decision_parts("10", decisions[:1]) == (first,)
    monkeypatch.setattr(dec, "PART_MAX_LINE_BYTES", first.logical_bytes - 2)
    with pytest.raises(dec.ResultTooLargeError):
        dec.decision_parts("10", decisions[:1])


# ---------------------------------------------------------------------------------------------
# Las decisiones de cada finalista de una búsqueda


DAYS: Final = 8
TRAIN_DAYS: Final = 5


@pytest.fixture(scope="module")
def patterned() -> se.SeriesData:
    return ds.series("R_100", DAYS, seed=1, pattern=True)


@pytest.fixture(scope="module")
def spec() -> dict[str, Any]:
    return ds.spec(
        days=DAYS, train_days=TRAIN_DAYS, random=8, generations=0, structures=0, finalists=3
    )


@pytest.fixture(scope="module")
def result(spec: dict[str, Any], patterned: se.SeriesData) -> se.SearchResult:
    return se.run_search(spec, {"market": patterned}, responsible=RESPONSIBLE)


def _window_events(
    spec: dict[str, Any], data: se.SeriesData, definition: dict[str, Any], window: str
) -> list[ev.EvaluatorEvent]:
    """Los eventos de la ventana desde la serie, sin pasar por la búsqueda."""
    assert isinstance(data.items, tuple)
    from_ms = instant_ms(spec["windows"][window]["from_utc"])
    to_ms = instant_ms(spec["windows"][window]["to_utc"])
    config = hs.HostConfig(
        indicators_from_ms=instant_ms(spec["period"]["from_utc"]),
        window_from_ms=from_ms,
        window_to_ms=to_ms,
        history_profile=data.history_profile,
    )
    prelude = hs.prepare_host(definition, se.ItemsSource(data.items).records())
    items = itertools.takewhile(lambda item: item.instant_ms <= to_ms, data.items)
    return list(hs.host_events(definition, config, prelude, items, to_ms))


def _definitions(spec: dict[str, Any], result: se.SearchResult) -> list[dict[str, Any]]:
    grammar = gr.Grammar(spec)
    role = se._market_role(spec, grammar)
    return [
        grammar.definition(
            gr.from_genome(result.series[0].rows[number].genome),
            role,
            search_id=result.search_id,
            candidate_number=number,
            responsible=RESPONSIBLE,
        )
        for number, _version in result.finalists
    ]


def test_las_decisiones_de_cada_finalista_en_sus_dos_ventanas(
    spec: dict[str, Any], patterned: se.SeriesData, result: se.SearchResult
) -> None:
    found = se.finalist_decisions(spec, {"market": patterned}, result, responsible=RESPONSIBLE)
    assert [(item.candidate_number, item.strategy_version_id, item.window) for item in found] == [
        (number, version, window)
        for number, version in result.finalists
        for window in ("train", "validation")
    ]
    execution = ev.EvaluatorExecution(latency_ms=spec["execution"]["latency_ms"], cost_scale="1")
    traded = 0
    for item, (definition, window) in zip(
        found,
        itertools.product(_definitions(spec, result), ("train", "validation")),
        strict=True,
    ):
        events = _window_events(spec, patterned, definition, window)
        steps = ev.evaluate(definition, execution, events)
        decisions = [decision for step in steps for decision in step.decisions]
        traded += sum(decision.decision == "liquidar" for decision in decisions)
        assert item.compiled
        assert item.parts == dec.decision_parts(definition["position"]["stake"], decisions)
        assert item.logical_sha256 == dec.decisions_logical_sha256(item.parts)
    assert traded > 0


def test_las_mismas_decisiones_con_la_referencia_y_con_los_grupos_en_archivos(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    spec: dict[str, Any],
    patterned: se.SeriesData,
    result: se.SearchResult,
) -> None:
    expected = se.finalist_decisions(spec, {"market": patterned}, result, responsible=RESPONSIBLE)
    for work_bytes in (se.WORK_BYTES, 0):
        # Cada grupo se borra cuando terminan sus finalistas, con espacio o sin él.
        in_files = se.finalist_decisions(
            spec,
            {"market": patterned},
            result,
            responsible=RESPONSIBLE,
            work_dir=tmp_path,
            work_bytes=work_bytes,
        )
        assert in_files == expected
        assert list(tmp_path.iterdir()) == []
    monkeypatch.setattr(loop, "run_candidate", lambda *_args: None)
    by_reference = se.finalist_decisions(
        spec, {"market": patterned}, result, responsible=RESPONSIBLE
    )
    assert by_reference == tuple(dataclasses.replace(item, compiled=False) for item in expected)


def test_las_mismas_decisiones_con_varios_procesos_y_una_pasada_por_finalista(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    spec: dict[str, Any],
    patterned: se.SeriesData,
    result: se.SearchResult,
) -> None:
    data = {"market": patterned}
    expected = se.finalist_decisions(spec, data, result, responsible=RESPONSIBLE)
    for work_dir in (None, tmp_path):
        found = se.finalist_decisions(
            spec, data, result, responsible=RESPONSIBLE, processes=2, work_dir=work_dir
        )
        assert found == expected
    assert list(tmp_path.iterdir()) == []
    passes: list[int] = []
    event_refs = dec.event_refs

    def counted(*args: Any) -> dec.EventRefs:
        passes.append(1)
        return event_refs(*args)

    monkeypatch.setattr(dec, "event_refs", counted)
    assert se.finalist_decisions(spec, data, result, responsible=RESPONSIBLE) == expected
    compiled = sum(item.compiled for item in expected)
    assert compiled > len({item.window for item in expected})
    # Una pasada por grupo y ventana; sin sitio para los eventos de dos, una por finalista.
    assert len(passes) == len({item.window for item in expected})
    passes.clear()
    monkeypatch.setattr(se, "FINALIST_REFS", 0)
    assert se.finalist_decisions(spec, data, result, responsible=RESPONSIBLE) == expected
    assert len(passes) == compiled
    for processes in (0, True, 1.0):
        with pytest.raises(ValueError, match="processes"):
            se.finalist_decisions(
                spec,
                data,
                result,
                responsible=RESPONSIBLE,
                processes=processes,  # type: ignore[arg-type]
            )


def test_una_finalista_con_demasiadas_filas_no_tiene_hash(
    monkeypatch: pytest.MonkeyPatch,
    spec: dict[str, Any],
    patterned: se.SeriesData,
    result: se.SearchResult,
) -> None:
    expected = se.finalist_decisions(spec, {"market": patterned}, result, responsible=RESPONSIBLE)
    assert any(item.parts for item in expected)
    # Sin filas posibles, cada finalista con alguna decisión pasa del límite, con el bucle
    # compilado y con la referencia.
    monkeypatch.setattr(dec, "MAX_ROWS", 0)
    for compiled in (True, False):
        if not compiled:
            monkeypatch.setattr(loop, "run_candidate", lambda *_args: None)
        found = se.finalist_decisions(spec, {"market": patterned}, result, responsible=RESPONSIBLE)
        assert [item.parts is None for item in found] == [bool(item.parts) for item in expected]
        assert all(item.logical_sha256 is None for item in found if item.parts is None)
        assert all(item.compiled == compiled for item in found)


def test_el_resultado_de_una_busqueda_cortada_y_lo_que_se_rechaza(
    spec: dict[str, Any], patterned: se.SeriesData, result: se.SearchResult
) -> None:
    data = {"market": patterned}
    with pytest.raises(ValueError, match="de esta búsqueda"):
        se.finalist_decisions(spec | {"seed": "1"}, data, result, responsible=RESPONSIBLE)
    with pytest.raises(ValueError, match="finalistas"):
        se.finalist_decisions(
            spec, data, result, responsible="01934f3a-7b2c-7d4e-8f60-0a1b2c3d4e60"
        )
    with pytest.raises(ValueError, match="finalistas"):
        se.finalist_decisions(
            spec,
            data,
            dataclasses.replace(result, finalists=result.finalists[:1]),
            responsible=RESPONSIBLE,
        )
    # Una búsqueda cortada antes de sus finalistas no tiene decisiones.
    empty = se.SearchResult(
        result.search_id,
        tuple(dataclasses.replace(item, finalists=()) for item in result.series),
        (),
        None,
    )
    assert se.finalist_decisions(spec, data, empty, responsible=RESPONSIBLE) == ()


def test_las_decisiones_no_corren_dentro_de_una_busqueda(
    spec: dict[str, Any], patterned: se.SeriesData, result: se.SearchResult
) -> None:
    calls: list[BaseException] = []

    def nested(_progress: se.SearchProgress) -> None:
        if not calls:
            try:
                se.finalist_decisions(spec, {"market": patterned}, result, responsible=RESPONSIBLE)
            except RuntimeError as error:
                calls.append(error)

    se.run_search(spec, {"market": patterned}, responsible=RESPONSIBLE, on_batch=nested)
    assert len(calls) == 1


# ---------------------------------------------------------------------------------------------
# La huella de las decisiones (ADR-0023 §6, precisión del PR de la búsqueda y la agenda)


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_la_huella_del_bucle_compilado_es_la_de_la_referencia(case: dict[str, Any]) -> None:
    rows, _events_of_case = _compiled_rows(case)
    definition = case["definition"]
    reference = [
        decision
        for step in ev.evaluate(definition, execution_of(case), _events(case))
        for decision in step.decisions
    ]
    assert dec.rows_fingerprint(rows, definition) == dec.decisions_fingerprint(
        reference, definition
    )


def _traded() -> tuple[dict[str, Any], list[ev.EvaluatorDecision]]:
    """Un vector con alguna posición liquidada y las decisiones de la referencia."""
    for case in CASES:
        decisions = [
            decision
            for step in ev.evaluate(case["definition"], execution_of(case), _events(case))
            for decision in step.decisions
        ]
        if any(decision.decision == "liquidar" for decision in decisions):
            return case["definition"], decisions
    raise AssertionError("Ningún vector liquida una posición.")


def test_la_huella_es_la_de_sus_filas_sin_su_lugar_ni_su_perfil() -> None:
    """Las decisiones con las mismas filas de `DecisionRows`, que dan el mismo hash lógico, tienen
    la misma huella, y también con otro lugar o con otro perfil, que no cambian la operación; con
    otro resultado, otra."""
    definition, decisions = _traded()
    stake = definition["position"]["stake"]
    found = dec.decisions_fingerprint(decisions, definition)
    assert found == dec.decisions_fingerprint(list(decisions), definition)
    other = ev.EvaluatorProfile(id="otro-perfil", sha256="02" * 32)
    moved = [
        dataclasses.replace(
            decision,
            place=None
            if decision.place is None
            else dataclasses.replace(decision.place, observation_id=ds.observation(987_654)),
            profile=other,
        )
        for decision in decisions
    ]
    assert any(decision.place is not None for decision in moved)
    assert dec.decisions_fingerprint(moved, definition) == found
    assert dec.decision_parts(stake, moved) != dec.decision_parts(stake, decisions)
    settled = next(
        index for index, decision in enumerate(decisions) if decision.decision == "liquidar"
    )
    changed = list(decisions)
    result = changed[settled].result_cents
    assert result is not None
    changed[settled] = dataclasses.replace(changed[settled], result_cents=result + 1)
    assert dec.decisions_fingerprint(changed, definition) != found
    assert dec.decision_parts(stake, changed) != dec.decision_parts(stake, decisions)
    # El contrato y la apuesta van en las filas de `entrar` y de `liquidar`: con otros, otra huella.
    other_stake = {**definition, "position": {**definition["position"], "stake": "11"}}
    assert dec.decisions_fingerprint(decisions, other_stake) != found
    other_contract = {**definition, "contract": {**definition["contract"], "contract_type": "otro"}}
    assert dec.decisions_fingerprint(decisions, other_contract) != found
    # Sin entradas ni liquidadas, el contrato no va en ninguna fila, y no cambia la huella.
    omissions = [_omit(T0), _omit(T0 + 5)]
    assert dec.decisions_fingerprint(omissions, other_contract) == dec.decisions_fingerprint(
        omissions, definition
    )


def test_las_omisiones_agrupadas_dan_la_misma_huella_si_dan_las_mismas_filas() -> None:
    """Tres omisiones seguidas con la misma causa son una fila con su número y su último instante:
    con otro instante en medio, el hash lógico y la huella son los mismos; con dos, otros."""
    definition = CASES[0]["definition"]

    def fingerprint(*instants: int) -> str:
        return dec.decisions_fingerprint([_omit(instant) for instant in instants], definition)

    def logical(*instants: int) -> str:
        return dec.decisions_logical_sha256(
            dec.decision_parts("10", [_omit(instant) for instant in instants])
        )

    assert logical(T0, T0 + 2, T0 + 5) == logical(T0, T0 + 3, T0 + 5)
    assert fingerprint(T0, T0 + 2, T0 + 5) == fingerprint(T0, T0 + 3, T0 + 5)
    assert fingerprint(T0, T0 + 5) != fingerprint(T0, T0 + 2, T0 + 5)
    assert fingerprint(T0) != dec.decisions_fingerprint([_omit(T0, omitted="salir")], definition)


def test_la_huella_de_las_omisiones_del_bucle_es_la_de_sus_decisiones() -> None:
    def omit(instant: int, cause: str, omitted: int) -> list[int]:
        row = [-1] * loop.O_COLUMNS
        row[loop.O_EVENT] = 0
        row[loop.O_KIND] = loop.D_OMIT
        row[loop.O_CAUSE] = loop.CAUSES.index(cause)
        row[loop.O_INSTANT] = instant
        row[loop.O_OMITTED] = omitted
        return row

    rows = np.array(
        [
            omit(T0, "data_stale", 0),
            omit(T0 + 1, "data_stale", 0),
            omit(T0 + 2, "data_stale", 1),
            omit(T0 + 3, "market_closed", 1),
        ],
        dtype=np.int64,
    )
    definition = CASES[0]["definition"]
    decisions = list(dec.compiled_decisions(rows, definition, lambda: []))
    assert dec.rows_fingerprint(rows, definition) == dec.decisions_fingerprint(
        decisions, definition
    )
    assert dec.rows_fingerprint(rows[:2], definition) != dec.rows_fingerprint(rows, definition)
    empty = np.empty((0, loop.O_COLUMNS), dtype=np.int64)
    assert dec.rows_fingerprint(empty, definition) == dec.decisions_fingerprint([], definition)


def test_el_contrato_y_la_apuesta_van_en_la_huella_si_una_fila_entra_o_liquida() -> None:
    definition = CASES[0]["definition"]
    stake = "12" if definition["position"]["stake"] == "11" else "11"
    other = {**definition, "position": {**definition["position"], "stake": stake}}
    for kind in (loop.D_ENTER, loop.D_SETTLE):
        row = [-1] * loop.O_COLUMNS
        row[loop.O_EVENT] = 0
        row[loop.O_KIND] = kind
        row[loop.O_INSTANT] = T0
        rows = np.array([row], dtype=np.int64)
        assert dec.rows_fingerprint(rows, definition) != dec.rows_fingerprint(rows, other)
        decisions = list(dec.compiled_decisions(rows, definition, lambda: []))
        assert dec.decisions_fingerprint(decisions, definition) != dec.decisions_fingerprint(
            decisions, other
        )


def test_la_huella_del_bucle_por_partes_es_la_de_todas_sus_filas_de_una_vez(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Las filas de la huella se arman de `_FINGERPRINT_ROWS` en `_FINGERPRINT_ROWS`, para que su
    memoria no crezca con las de la candidata, y dan la misma huella que de una vez: también con
    un grupo de omisiones que pasa de una parte a la siguiente."""
    case = max(CASES, key=lambda item: len(_compiled_rows(item)[0]))
    rows, _events_of_case = _compiled_rows(case)
    kinds = set(rows[:, loop.O_KIND].tolist())
    assert {loop.D_ENTER, loop.D_SETTLE, loop.D_OMIT} <= kinds
    merged = dec._merged(rows)
    assert merged.any()
    definition = case["definition"]
    whole = dec.rows_fingerprint(rows, definition)
    for size in (1, 2, 3):
        monkeypatch.setattr(dec, "_FINGERPRINT_ROWS", size)
        assert dec.rows_fingerprint(rows, definition) == whole
