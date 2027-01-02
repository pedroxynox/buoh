"""La confirmación en ticks del lado del motor (ADR-0033 §1 a §4; PR 4a de su §9), con la búsqueda
pequeña del oro en velas de `test_candle_measurement` y sus series sintéticas: las velas de Deriv
salen de los mismos ticks. No son datos de Deriv. La API y `buoh-investigacion` son falsos, sin
red."""

import copy
import gzip
import hashlib
import json
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any, Final

import numpy as np
import pytest

from buoh_research import confirmation as cf
from buoh_research import grammar as gr
from buoh_research import search as se
from buoh_research import tick_version as tv
from buoh_research.agenda import EVALUATOR_VERSION
from buoh_research.contracts import canonical_json, load_validator, strategy_version_id
from buoh_research.datasets import ObjectCache, VerifiedDataset
from buoh_research.freeze import Gate
from buoh_research.replay import STRATEGIES
from buoh_research.service import engine_environment
from buoh_research.storage import ObjectReadError
from buoh_research.view import instant_ms
from scripts import datos_sinteticos as ds
from tests.test_candle_measurement import (
    CANDLES,
    RESPONSIBLE,
    RETRYING,
    SEARCH_ID,
    SPEC,
    SYMBOL,
    TICKS,
    _deriv_candles,
    _series,
    _tick_inputs,
)
from tests.vectors import REPO_ROOT

FIXTURES: Final = REPO_ROOT / "packages" / "contracts" / "test" / "fixtures"
with (FIXTURES / "research-confirmation-contracts.json").open("rb") as _file:
    CONTRACTS: Final[dict[str, Any]] = json.load(_file)
with (FIXTURES / "research-contracts.json").open("rb") as _file:
    SEARCH_CONTRACTS: Final[dict[str, Any]] = json.load(_file)
COMMIT: Final = "c" * 40
#: Las finalistas de la búsqueda de las pruebas, por su número.
FINALISTS: Final = (1, 3, 4)
ROWS: Final = 6


@pytest.fixture(scope="module")
def data() -> tuple[se.SeriesData, se.SeriesData]:
    """La serie de velas de Deriv y la de ticks, con los mismos precios."""
    ticks = _tick_inputs()
    return _series(list(_deriv_candles(ticks)), CANDLES), _series(ticks, TICKS)


def _genomes() -> list[tuple[int, ...]]:
    grammar = gr.Grammar(SPEC)
    sampler = gr.Sampler(grammar)
    rng = np.random.default_rng(11)
    return [gr.genome(sampler.random(rng)) for _ in range(ROWS)]


GENOMES: Final = _genomes()


def _row(number: int, *, validation: bool) -> se.CandidateRow:
    return se.CandidateRow(
        candidate_number=number,
        stage="random",
        genome=GENOMES[number],
        duplicate_of=None,
        train=se.Measurement(1000 * number, 20 + number, 0, 4, "a" * 64),
        validation=se.Measurement(-500 * number, 10 + number, 0, 2, None) if validation else None,
    )


def _lists() -> list[se.CandidateList]:
    market = se.SeriesResult(
        "market",
        SYMBOL,
        tuple(_row(number, validation=number in FINALISTS) for number in range(ROWS)),
        FINALISTS,
    )
    shuffled = se.SeriesResult(
        "shuffled", SYMBOL, tuple(_row(number, validation=False) for number in range(ROWS)), ()
    )
    return [se.candidate_list(SEARCH_ID, market), se.candidate_list(SEARCH_ID, shuffled)]


def _definition(number: int) -> dict[str, Any]:
    return se.finalist_definition(SPEC, number, GENOMES[number], responsible=RESPONSIBLE)


def _summary(location: str = "temporal", **changes: Any) -> dict[str, Any]:
    lists = _lists()
    statistics = {"count": 0, "sum_micros": "0", "sum_squares_micros": "0"}
    summary: dict[str, Any] = {
        "schema_version": "1.0.0",
        "search_id": SEARCH_ID,
        "outcome": "completed",
        "started_at_utc": "2026-12-31T00:00:00.000Z",
        "finished_at_utc": "2026-12-31T02:00:00.000Z",
        "series": [
            {
                "role": role,
                "symbol": SYMBOL,
                "evaluated": {"random": ROWS, "evolutionary": 0, "optuna": 0},
                "duplicates": 0,
                "validation_measurements": len(FINALISTS) if role == "market" else 0,
                "filters": [],
                "control": None if role == "market" else "not_approved",
                "list": {
                    "manifest_sha256": listed.manifest_sha256,
                    "row_count": ROWS,
                    "location": location,
                },
                "statistics": {"train": statistics, "validation": statistics},
            }
            for role, listed in zip(("market", "shuffled"), lists, strict=True)
        ],
        "finalists": [
            {
                "candidate_number": number,
                "strategy_version_id": strategy_version_id(_definition(number)),
            }
            for number in FINALISTS
        ],
        "pbo": "0.250000",
        "environment": engine_environment(),
    }
    summary.update(changes)
    return summary


class Bucket:
    """`buoh-investigacion` en memoria, con el orden de cada escritura."""

    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.writes: list[str] = []
        self.reads: list[str] = []

    def put_if_absent(self, key: str, data: bytes) -> bool:
        if key in self.objects:
            return False
        self.objects[key] = data
        self.writes.append(key)
        return True

    def get(self, key: str, max_bytes: int) -> bytes:
        self.reads.append(key)
        if key not in self.objects:
            raise ObjectReadError("not_found")
        if len(self.objects[key]) > max_bytes:
            raise ObjectReadError("too_large")
        return self.objects[key]


def _stored(location: str = "temporal") -> Bucket:
    """Las listas de la búsqueda escritas como las deja el servicio: las partes en `temporal/`, y
    en `permanente/` si van allí, y cada manifiesto en su prefijo."""
    bucket = Bucket()
    for listed in _lists():
        for entry, part in zip(listed.manifest["parts"], listed.parts, strict=True):
            bucket.put_if_absent(f"temporal/{entry['object_sha256']}", part)
            if location == "permanente":
                bucket.put_if_absent(f"permanente/{entry['object_sha256']}", part)
        bucket.put_if_absent(
            f"{location}/{listed.manifest_sha256}", canonical_json(listed.manifest)
        )
    bucket.writes.clear()
    return bucket


# ---------------------------------------------------------------------------------------------
# Qué búsquedas se confirman


def _family(**changes: Any) -> dict[str, Any]:
    return {"pending": False, "blocked": False, **changes}


OPEN: Final = Gate(considered=3, approved=1, mismatch=False)


def test_se_confirma_una_busqueda_del_oro_en_velas_de_la_110_que_podria_congelar() -> None:
    summary = _summary()
    assert cf.confirmable(SPEC, summary, _family(), OPEN)
    assert cf.confirmable(SPEC, {**summary, "pbo": None}, _family(), OPEN)
    assert cf.confirmable(SPEC, {**summary, "pbo": "0.500000"}, _family(), OPEN)
    later = copy.deepcopy(SPEC)
    later["versions"]["engine"] = "1.10.0"
    assert cf.confirmable(later, summary, _family(), OPEN)


def _edited_spec(path: tuple[str, str], value: Any) -> dict[str, Any]:
    spec = copy.deepcopy(SPEC)
    spec[path[0]][path[1]] = value
    return spec


@pytest.mark.parametrize(
    ("spec", "summary", "family", "gate"),
    [
        (_edited_spec(("market", "data"), "ticks"), _summary(), _family(), OPEN),
        (_edited_spec(("market", "symbol"), "R_100"), _summary(), _family(), OPEN),
        (_edited_spec(("versions", "engine"), "1.0.9"), _summary(), _family(), OPEN),
        (SPEC, _summary(finalists=[]), _family(), OPEN),
        (SPEC, _summary(pbo="0.500001"), _family(), OPEN),
        (SPEC, _summary(), None, OPEN),
        (SPEC, _summary(), _family(pending=True), OPEN),
        (SPEC, _summary(), _family(blocked=True), OPEN),
        (SPEC, _summary(), _family(), Gate(20, 4, False)),
        (SPEC, _summary(), _family(), Gate(3, 0, True)),
        (SPEC, _summary(), _family(), Gate(3, 0, False, failing=True)),
    ],
)
def test_no_se_confirma_una_que_no_podria_congelar_salvo_por_su_mercado_y_sus_filtros(
    spec: dict[str, Any], summary: dict[str, Any], family: dict[str, Any] | None, gate: Gate
) -> None:
    assert not cf.confirmable(spec, summary, family, gate)


def test_un_control_sin_calcular_no_se_confirma() -> None:
    summary = _summary()
    summary["series"][1]["control"] = "not_computed"
    assert not cf.confirmable(SPEC, summary, _family(), OPEN)


class SummaryApi:
    def __init__(self, summary: dict[str, Any]) -> None:
        self.summary = summary

    def search_summary(self, search_id: str) -> dict[str, Any]:
        assert search_id == SEARCH_ID
        return self.summary


def test_el_resumen_es_el_de_la_api_con_el_hash_del_registro_del_ciclo() -> None:
    summary = _summary()
    sha256 = hashlib.sha256(canonical_json(summary)).hexdigest()
    api: Any = SummaryApi(summary)
    assert cf.load_summary(api, SEARCH_ID, sha256, RETRYING) == summary
    with pytest.raises(cf.ConfirmationError) as error:
        cf.load_summary(api, SEARCH_ID, "0" * 64, RETRYING)
    assert error.value.code == "summary_mismatch"


# ---------------------------------------------------------------------------------------------
# Las listas en `permanente/`


def test_copia_las_listas_de_temporal_a_permanente_con_sus_partes_antes_de_su_manifiesto() -> None:
    bucket = _stored()
    summary = _summary()
    rows = cf.copy_lists(bucket, SEARCH_ID, summary, RETRYING)
    assert sorted(rows) == list(FINALISTS)
    assert all(rows[number]["genome"] == list(GENOMES[number]) for number in FINALISTS)
    assert rows[3]["validation"] == {"metric_micros": -1500, "trade_count": 13}
    for listed in _lists():
        keys = [f"permanente/{entry['object_sha256']}" for entry in listed.manifest["parts"]]
        manifest = f"permanente/{listed.manifest_sha256}"
        assert all(bucket.objects[key] == bucket.objects["temporal" + key[10:]] for key in keys)
        assert bucket.objects[manifest] == canonical_json(listed.manifest)
        assert max(bucket.writes.index(key) for key in keys) < bucket.writes.index(manifest)
    # Otra vez, no escribe nada nuevo.
    bucket.writes.clear()
    assert cf.copy_lists(bucket, SEARCH_ID, summary, RETRYING) == rows
    assert bucket.writes == []


def test_unas_listas_en_permanente_no_se_vuelven_a_escribir() -> None:
    bucket = _stored("permanente")
    rows = cf.copy_lists(bucket, SEARCH_ID, _summary("permanente"), RETRYING)
    assert sorted(rows) == list(FINALISTS)
    assert bucket.writes == []
    assert all(key.startswith("permanente/") for key in bucket.reads)


def _corrupted(edit: Callable[[Bucket, list[se.CandidateList]], object]) -> str:
    bucket = _stored()
    edit(bucket, _lists())
    with pytest.raises(cf.ConfirmationError) as error:
        cf.copy_lists(bucket, SEARCH_ID, _summary(), RETRYING)
    return error.value.code


def _part_key(lists: list[se.CandidateList], index: int = 0) -> str:
    return f"temporal/{lists[index].manifest['parts'][0]['object_sha256']}"


def test_una_lista_que_vencio_no_se_confirma() -> None:
    assert (
        _corrupted(lambda bucket, lists: bucket.objects.pop(f"temporal/{lists[1].manifest_sha256}"))
        == "lists_expired"
    )
    assert _corrupted(lambda bucket, lists: bucket.objects.pop(_part_key(lists, 1))) == (
        "lists_expired"
    )


def _rewrite_rows(bucket: Bucket, lists: list[se.CandidateList]) -> None:
    rows = gzip.decompress(lists[0].parts[0]).split(b"\n")
    bucket.objects[_part_key(lists)] = gzip.compress(b"\n".join([*rows[:-2], b""]), mtime=0)


@pytest.mark.parametrize(
    "edit",
    [
        # Una parte que no es la de su manifiesto.
        lambda bucket, lists: bucket.objects.__setitem__(_part_key(lists), b"otra"),
        _rewrite_rows,
        # Un manifiesto que no es el de su nombre.
        lambda bucket, lists: bucket.objects.__setitem__(
            f"temporal/{lists[0].manifest_sha256}", canonical_json(lists[1].manifest)
        ),
    ],
)
def test_una_lista_que_no_es_la_de_su_resumen_no_se_confirma(
    edit: Callable[[Bucket, list[se.CandidateList]], None],
) -> None:
    assert _corrupted(edit) == "list_invalid"


def test_un_manifiesto_de_otra_busqueda_o_sin_las_filas_de_sus_finalistas_no_vale() -> None:
    bucket = _stored()
    other = _lists()[0]
    manifest = {**other.manifest, "search_id": "sha256:" + "9" * 64}
    data = canonical_json(manifest)
    sha256 = hashlib.sha256(data).hexdigest()
    bucket.objects[f"temporal/{sha256}"] = data
    summary = _summary()
    summary["series"][0]["list"]["manifest_sha256"] = sha256
    with pytest.raises(cf.ConfirmationError, match="list_invalid"):
        cf.copy_lists(bucket, SEARCH_ID, summary, RETRYING)
    missing = _summary()
    missing["finalists"].append(
        {"candidate_number": 9, "strategy_version_id": "sha256:" + "1" * 64}
    )
    with pytest.raises(cf.ConfirmationError, match="list_invalid"):
        cf.copy_lists(_stored(), SEARCH_ID, missing, RETRYING)


# ---------------------------------------------------------------------------------------------
# Las finalistas y la especificación


def test_las_finalistas_se_arman_con_su_genoma_y_su_version_en_ticks_es_la_de_2() -> None:
    summary = _summary()
    rows = cf.copy_lists(_stored(), SEARCH_ID, summary, RETRYING)
    finalists = cf.finalists_of(SPEC, summary, rows, responsible=RESPONSIBLE)
    assert [item.candidate_number for item in finalists] == list(FINALISTS)
    for item, expected in zip(finalists, summary["finalists"], strict=True):
        assert item.strategy_version_id == expected["strategy_version_id"]
        assert item.version == tv.tick_version(item.definition)
        assert item.version_id == strategy_version_id(item.version)
        assert item.version["origin"] == item.definition["origin"]
    assert finalists[0].candle_validation == {"metric_micros": -500, "trade_count": 11}
    # Con otro responsable, la definición no es la del resumen.
    with pytest.raises(cf.ConfirmationError, match="finalists_mismatch"):
        cf.finalists_of(SPEC, summary, rows, responsible="01934f3a-7b2c-7d4e-8f60-000000000000")


def _contracts_search() -> dict[str, Any]:
    """La búsqueda del oro en velas de la confirmación de los contratos de `packages/contracts`,
    como la arma `candleSearch` en `research-confirmation.test.ts`."""
    spec: dict[str, Any] = copy.deepcopy(SEARCH_CONTRACTS["spec"])
    sequences = [
        "lotes_cotizaciones",
        "lotes_historia_horarios",
        "lotes_historia_velas",
        "lotes_horarios",
        "lotes_velas",
    ]
    spec["market"] = {
        "source": "deriv_options",
        "symbol": SYMBOL,
        "data": "deriv_candles",
        "quality_profile_id": CANDLES.id,
        "quality_profile_sha256": CANDLES.sha256,
    }
    spec["grammar"]["timeframes"] = ["1m", "5m"]
    spec["period"] = copy.deepcopy(CONTRACTS["spec"]["period"])
    spec["windows"] = copy.deepcopy(CONTRACTS["spec"]["windows"])
    spec["series"] = [
        {"role": role, "symbol": SYMBOL, "sequences": sequences, "validation_finalists": 3}
        for role in ("market", "shuffled")
    ]
    spec["versions"] = {"engine": "1.1.0", "evaluator": "1.0.0"}
    return spec


def test_la_especificacion_es_la_que_acepta_packages_contracts() -> None:
    """Con la búsqueda y el resumen de la confirmación de los contratos, la especificación es la
    de sus ejemplos, que `researchConfirmationMismatches` acepta con esa búsqueda, salvo la versión
    del motor que confirma, que es la de este motor."""
    expected = CONTRACTS["spec"]
    summary = {
        "search_id": expected["search_id"],
        "finalists": [
            {"candidate_number": number, "strategy_version_id": "sha256:" + "1" * 64}
            for number in expected["candidate_numbers"]
        ],
        "series": [
            {"role": item["role"], "list": {"manifest_sha256": item["manifest_sha256"]}}
            for item in expected["lists"]["manifests"]
        ],
    }
    found = cf.confirmation_spec(
        _contracts_search(), summary, engine_commit=expected["engine_commit"]
    )
    assert found == {
        **expected,
        "versions": {"engine": gr.ENGINE_VERSION, "evaluator": EVALUATOR_VERSION},
    }
    assert not load_validator("research-confirmation-spec").errors(found)


# ---------------------------------------------------------------------------------------------
# La medición y el resumen


class Clock:
    def __init__(self, now: int, step: int = 1000) -> None:
        self.now = now
        self.step = step

    def now_ms(self) -> int:
        self.now += self.step
        return self.now


class Api:
    def __init__(self, summary: dict[str, Any], bucket: Bucket | None = None) -> None:
        self.summary = summary
        self.calls: list[tuple[str, Any]] = []
        self.bucket = bucket
        #: Las versiones en ticks que había en `permanente/estrategias/` al registrar el resumen.
        self.stored: list[str] = []

    def search(self, search_id: str) -> Mapping[str, Any]:
        return {"search_id": search_id, "spec": SPEC}

    def search_summary(self, search_id: str) -> Mapping[str, Any]:
        return self.summary

    def register_confirmation(self, spec: Mapping[str, Any]) -> tuple[Mapping[str, Any], bool]:
        self.calls.append(("confirmation", copy.deepcopy(spec)))
        identity = "sha256:" + hashlib.sha256(canonical_json(spec)).hexdigest()
        dataset = {
            "dataset_id": "sha256:" + "e" * 64,
            "sequence": SYMBOL,
            "log_number": 1,
            "first_segment": 0,
            "last_segment": 0,
            "manifest_key": "datasets/manifests/eeee.json",
            "manifest_document_sha256": "e" * 64,
            "manifest_object_bytes_sha256": "e" * 64,
        }
        return {
            "confirmation_id": identity,
            "search_id": spec["search_id"],
            "dataset_set_id": "sha256:" + "d" * 64,
            "datasets": [dataset],
        }, True

    def register_confirmation_summary(
        self, confirmation_id: str, summary: Mapping[str, Any]
    ) -> tuple[Mapping[str, Any], bool]:
        self.calls.append(("summary", copy.deepcopy(summary)))
        if self.bucket is not None:
            self.stored = [key for key in self.bucket.objects if key.startswith(STRATEGIES)]
        return {"confirmation_id": confirmation_id, "statistics": "consistent"}, True


def _context(
    api: Api,
    bucket: Bucket,
    data: tuple[se.SeriesData, se.SeriesData],
    tmp_path: Path,
    clock: Clock,
) -> cf.ConfirmationContext:
    def view_loader(
        spec: Any, registration: Any, verified: Any, on_wait: Callable[[], None]
    ) -> dict[str, se.SeriesData]:
        on_wait()
        # La serie de ticks del oro: la del mercado, con el perfil de la versión en ticks.
        assert spec["market"]["data"] == "ticks"
        assert spec["market"]["quality_profile_id"] == TICKS.id
        assert [item["role"] for item in spec["series"]] == ["market"]
        assert registration["dataset_set_id"] == "sha256:" + "d" * 64
        assert [item.ref.sequence for item in verified] == [SYMBOL]
        return {"market": data[1]}

    return cf.ConfirmationContext(
        api=api,
        capture=bucket,
        objects=ObjectCache(tmp_path / "cache"),
        bucket=bucket,
        view_loader=view_loader,
        clock=clock,
        retrying=RETRYING,
        on_wait=lambda: None,
        environment=engine_environment(),
        responsible=RESPONSIBLE,
        engine_commit=COMMIT,
        work_dir=tmp_path / "trabajo",
    )


@pytest.fixture
def verified(monkeypatch: pytest.MonkeyPatch) -> None:
    def fetch(_source: Any, _cache: Any, refs: Any) -> Any:
        return tuple(VerifiedDataset(ref, ()) for ref in refs), ()

    monkeypatch.setattr(cf, "fetch_datasets", fetch)


def test_mide_como_la_busqueda_mide_sus_finalistas(
    data: tuple[se.SeriesData, se.SeriesData],
) -> None:
    """`measure_definitions` da lo que mide la búsqueda de cada candidata: con una búsqueda en
    ticks, la métrica, las operaciones y la huella de entrenamiento de sus finalistas, y en
    validación, lo que midió ahí."""
    spec = ds.spec(days=6, train_days=4, random=30, generations=1, structures=1, trials=3)
    market = ds.series("R_100", 6, seed=1, pattern=True)
    result = se.run_search(spec, {"market": market}, responsible=RESPONSIBLE)
    definitions = se.finalist_definitions(spec, result, responsible=RESPONSIBLE)
    assert definitions
    rows = result.series[0].rows
    for window in ("train", "validation"):
        found = se.measure_definitions(spec, market, definitions, window)
        expected = [
            rows[number].train if window == "train" else rows[number].validation
            for number, _version in result.finalists
        ]
        assert found == tuple(expected)
    with pytest.raises(ValueError, match="perfil"):
        se.measure_definitions(SPEC, data[0], [tv.tick_version(_definition(1))], "train")
    with pytest.raises(ValueError, match="ventana"):
        se.measure_definitions(spec, market, definitions, "test")  # type: ignore[arg-type]


def test_lo_que_se_mide_despues_de_parar_no_cuenta(
    data: tuple[se.SeriesData, se.SeriesData],
) -> None:
    versions = [tv.tick_version(_definition(number)) for number in FINALISTS]
    asked: list[int] = []

    def stop() -> bool:
        asked.append(1)
        # Para después de medir la primera: la segunda pregunta ya llega tarde.
        return len(asked) >= 2

    found = se.measure_definitions(SPEC, data[1], versions, "train", stop=stop)
    assert sum(item is not None for item in found) == 0
    found = se.measure_definitions(SPEC, data[1], versions, "train", stop=lambda: False)
    assert all(item is not None for item in found)


@pytest.mark.usefixtures("verified")
def test_confirma_de_principio_a_fin_registrando_antes_de_medir(
    data: tuple[se.SeriesData, se.SeriesData], tmp_path: Path
) -> None:
    summary = _summary()
    bucket = _stored()
    api = Api(summary, bucket)
    clock = Clock(ds.START + 30 * ds.DAY)
    outcome = cf.run_confirmation(
        {"search_id": SEARCH_ID, "spec": SPEC},
        summary,
        _context(api, bucket, data, tmp_path, clock),
    )
    assert [name for name, _ in api.calls] == ["confirmation", "summary"]
    spec = api.calls[0][1]
    assert spec == outcome.prepared.confirmation
    assert spec["candidate_numbers"] == list(FINALISTS)
    assert spec["lists"]["manifests"] == [
        {"manifest_sha256": item["list"]["manifest_sha256"], "role": item["role"]}
        for item in summary["series"]
    ]
    assert spec["series"]["sequences"] == tv.tick_sequences(SYMBOL, SPEC["series"][0]["sequences"])
    assert spec["engine_commit"] == COMMIT
    document = outcome.summary
    assert not load_validator("research-confirmation-summary").errors(document)
    assert document["confirmation_id"] == outcome.registration["confirmation_id"]
    assert document["outcome"] == "completed"
    # Cada fila, con la huella de su versión en ticks y lo que mide el evaluador sobre ticks.
    versions = [item.version for item in outcome.prepared.finalists]
    for window in ("train", "validation"):
        expected = se.measure_definitions(SPEC, data[1], versions, window)
        assert [row[window]["metric_micros"] for row in document["finalists"]] == [
            item.metric_micros for item in expected if item is not None
        ]
        assert [row[window]["trade_count"] for row in document["finalists"]] == [
            item.trade_count for item in expected if item is not None
        ]
        if window == "train":
            assert [row["train"]["decisions_fingerprint"] for row in document["finalists"]] == [
                item.fingerprint for item in expected if item is not None
            ]
        values = [row[window]["metric_micros"] for row in document["finalists"]]
        assert document["statistics"][window] == {
            "count": len(values),
            "sum_micros": str(sum(values)),
            "sum_squares_micros": str(sum(value * value for value in values)),
        }
    assert [row["strategy_version_id"] for row in document["finalists"]] == [
        strategy_version_id(item) for item in versions
    ]
    # Las versiones en ticks, en `permanente/estrategias/`, antes del resumen; las listas, en
    # `permanente/`.
    for version in versions:
        data_of = canonical_json(version)
        key = STRATEGIES + hashlib.sha256(data_of).hexdigest()
        assert bucket.objects[key] == data_of
        assert key in api.stored
    assert all(
        f"permanente/{item['list']['manifest_sha256']}" in bucket.objects
        for item in summary["series"]
    )


@pytest.mark.usefixtures("verified")
def test_al_llegar_al_tope_de_12_horas_queda_interrumpida_con_lo_medido(
    data: tuple[se.SeriesData, se.SeriesData], tmp_path: Path
) -> None:
    summary = _summary()
    api = Api(summary)
    bucket = _stored()
    context = _context(api, bucket, data, tmp_path, Clock(ds.START + 30 * ds.DAY))
    prepared = cf.prepare({"search_id": SEARCH_ID, "spec": SPEC}, summary, context)
    registration = cf.register(prepared, context)
    ticks = cf.load_ticks(prepared, registration, context)
    started = ds.START + 30 * ds.DAY
    # Cada pregunta al reloj avanza 3 horas: el tope llega durante el entrenamiento.
    hours = cf.ConfirmationContext(**_fields(context, Clock(started, 3 * 3_600_000)))
    measured, stopped = cf.measure(prepared, ticks, hours, started_ms=started)
    assert stopped
    assert any(train is None for train, _validation in measured.values())
    assert all(validation is None for _train, validation in measured.values())
    document = cf.summary_document(
        prepared,
        registration["confirmation_id"],
        measured,
        started_ms=started,
        finished_ms=started + 13 * 3_600_000,
        environment=engine_environment(),
    )
    assert document["outcome"] == "interrupted"
    assert instant_ms(document["finished_at_utc"]) == started + cf.CONFIRMATION_MAX_MS
    assert not load_validator("research-confirmation-summary").errors(document)
    # Lo ya medido no se vuelve a medir, y con tiempo termina.
    # Al seguir, con la hora en que empezó: el reloj de `context` va unos segundos después.
    again, stopped = cf.measure(prepared, ticks, context, started_ms=started, previous=measured)
    assert not stopped
    assert all(train is not None and val is not None for train, val in again.values())
    assert all(again[number][0] == value[0] for number, value in measured.items() if value[0])


def _fields(context: cf.ConfirmationContext, clock: Clock) -> dict[str, Any]:
    return {name: getattr(context, name) for name in cf.ConfirmationContext.__slots__} | {
        "clock": clock
    }


def test_sin_el_commit_del_motor_no_se_confirma(tmp_path: Path) -> None:
    summary = _summary()
    context = cf.ConfirmationContext(
        **{
            **_fields(
                _context(Api(summary), _stored(), (None, None), tmp_path, Clock(0)),  # type: ignore[arg-type]
                Clock(0),
            ),
            "engine_commit": None,
        }
    )
    with pytest.raises(cf.ConfirmationError, match="commit_missing"):
        cf.prepare({"search_id": SEARCH_ID, "spec": SPEC}, summary, context)


def test_con_la_copia_hecha_lee_de_permanente_aunque_temporal_haya_vencido() -> None:
    """El resumen sigue diciendo `temporal`: con la copia en `permanente/`, un reintento después de
    que venzan las partes de `temporal/` sigue confirmando."""
    bucket = _stored()
    summary = _summary()
    rows = cf.copy_lists(bucket, SEARCH_ID, summary, RETRYING)
    for key in [key for key in bucket.objects if key.startswith("temporal/")]:
        del bucket.objects[key]
    bucket.writes.clear()
    assert cf.copy_lists(bucket, SEARCH_ID, summary, RETRYING) == rows
    assert bucket.writes == []


def test_un_dataset_de_la_serie_de_ticks_que_no_se_comprueba_no_se_mide(
    data: tuple[se.SeriesData, se.SeriesData], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def fetch(_source: Any, _cache: Any, refs: Any) -> Any:
        return (), tuple(refs)

    monkeypatch.setattr(cf, "fetch_datasets", fetch)
    summary = _summary()
    api = Api(summary)
    context = _context(api, _stored(), data, tmp_path, Clock(ds.START))
    with pytest.raises(cf.ConfirmationError, match="dataset_excluded"):
        cf.run_confirmation({"search_id": SEARCH_ID, "spec": SPEC}, summary, context)
    assert [name for name, _ in api.calls] == ["confirmation"]
