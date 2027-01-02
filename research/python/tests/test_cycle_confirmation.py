"""La confirmación en ticks en el ciclo del motor (ADR-0033 §1, §4 y §8; PR 4b de su §9), con la
búsqueda pequeña del oro en velas de `test_confirmation` y sus series sintéticas. No son datos de
Deriv. La API, la familia y `buoh-investigacion` son falsos, sin red."""

import copy
import hashlib
import json
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any, Final

import pytest

from buoh_research import confirmation as cf
from buoh_research import cycle as cy
from buoh_research import note as nt
from buoh_research import search as se
from buoh_research.api_client import ApiRejectedError
from buoh_research.contracts import canonical_json, load_validator
from buoh_research.datasets import ObjectCache, VerifiedDataset
from buoh_research.journal import SearchEntry
from buoh_research.series import SeriesError
from buoh_research.view import instant_ms
from tests.test_candle_measurement import RESPONSIBLE, SEARCH_ID, SPEC, SYMBOL, TICKS
from tests.test_confirmation import FINALISTS, _stored, _summary
from tests.test_confirmation import data as data  # noqa: PLC0414 - la fixture de las series.
from tests.test_cycle import ENVIRONMENT, Bucket, Clock, Probe, _agenda

COMMIT: Final = "c" * 40
OTHER_COMMIT: Final = "d" * 40
NOW: Final = instant_ms("2027-01-02T00:00:00.000Z")
#: Una búsqueda más vieja, que no existe en la API: va antes por la hora de su resumen, aunque su
#: identidad va después.
OLDER: Final = "sha256:" + "f" * 64


def _entry(summary: Mapping[str, Any], **changes: Any) -> SearchEntry:
    values: dict[str, Any] = {
        "search_id": SEARCH_ID,
        "engine_version": "1.1.0",
        "symbol": SYMBOL,
        "data": "deriv_candles",
        "started_ms": instant_ms(summary["started_at_utc"]),
        "last_ms": instant_ms(summary["finished_at_utc"]),
        "status": "completed",
        "finished_ms": instant_ms(summary["finished_at_utc"]),
        "summary_sha256": hashlib.sha256(canonical_json(summary)).hexdigest(),
        "finalists": len(summary["finalists"]),
        "controls": (("shuffled", "not_approved"),),
        "engine_commit": "e" * 40,
    }
    values.update(changes)
    return SearchEntry(**values)


class Api:
    """La API del motor para la confirmación: la búsqueda, su resumen, y los dos registros."""

    def __init__(self, summary: dict[str, Any], bucket: Bucket) -> None:
        self.summary = summary
        self.bucket = bucket
        self.calls: list[str] = []
        self.specs: list[dict[str, Any]] = []
        self.summaries: list[dict[str, Any]] = []
        self.reject: ApiRejectedError | None = None

    def datasets(self) -> dict[str, Any]:
        raise AssertionError("No hay agenda.")

    def register_search(self, spec: Any) -> tuple[dict[str, Any], bool]:
        raise AssertionError("No hay agenda.")

    def search(self, search_id: str) -> dict[str, Any]:
        self.calls.append(f"search {search_id[7:11]}")
        if search_id != SEARCH_ID:
            raise ApiRejectedError(404, "not_found")
        return {"search_id": search_id, "spec": SPEC}

    def register_summary(self, search_id: str, summary: Any) -> tuple[dict[str, Any], bool]:
        raise AssertionError("No hay agenda.")

    def register_backtest(self, body: Any) -> tuple[dict[str, Any], bool]:
        raise AssertionError("El PR 4b no repite en ticks.")

    def dataset_selection(self, query: Any) -> dict[str, Any]:
        raise AssertionError("No mide las velas.")

    def search_summary(self, search_id: str) -> dict[str, Any]:
        self.calls.append("summary")
        return self.summary

    def register_confirmation(self, spec: Any) -> tuple[dict[str, Any], bool]:
        self.calls.append("register")
        if self.reject is not None:
            raise self.reject
        self.specs.append(copy.deepcopy(spec))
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
        return {"confirmation_id": identity, "datasets": [dataset]}, len(self.specs) == 1

    def register_confirmation_summary(
        self, confirmation_id: str, summary: Any
    ) -> tuple[dict[str, Any], bool]:
        self.calls.append("confirmation summary")
        self.summaries.append(copy.deepcopy(summary))
        return {"confirmation_id": confirmation_id, "statistics": "consistent"}, True


class Family:
    """Las rutas de la familia y de la congelación."""

    def __init__(self, **state: bool) -> None:
        self.state = {"pending": False, "blocked": False, **state}
        self.asked: list[str] = []

    def family(self, search_id: str) -> Mapping[str, Any]:
        self.asked.append(search_id)
        return {"search_id": search_id, **self.state}

    def freeze(self, body: Mapping[str, Any]) -> tuple[Mapping[str, Any], bool]:
        raise AssertionError("El PR 4b no congela.")


@pytest.fixture
def verified(monkeypatch: pytest.MonkeyPatch) -> None:
    def fetch(_source: Any, _cache: Any, refs: Any) -> Any:
        return tuple(VerifiedDataset(ref, ()) for ref in refs), ()

    monkeypatch.setattr(cf, "fetch_datasets", fetch)


class Setup:
    def __init__(
        self,
        tmp_path: Path,
        series: tuple[se.SeriesData, se.SeriesData],
        *,
        family: Family | None = None,
    ) -> None:
        self.tmp_path = tmp_path
        self.summary = _summary()
        self.bucket = Bucket()
        stored = _stored()
        for key, value in stored.objects.items():
            self.bucket.put_if_absent(key, value)
        self.api = Api(self.summary, self.bucket)
        self.family = family or Family()
        self.clock = Clock(NOW)
        self.series = series
        self.loads = 0
        self.current: Callable[[], str | None] = lambda: COMMIT
        # Lo que lanza `view_loader` en lugar de dar la serie, como una vista que falla.
        self.load_failure: Exception | None = None

    def engine(self, commit: str = COMMIT, *, entries: tuple[SearchEntry, ...] = ()) -> cy.Engine:
        def view_loader(
            spec: Any, registration: Any, verified: Any, on_wait: Callable[[], None]
        ) -> dict[str, se.SeriesData]:
            assert spec["market"]["quality_profile_id"] == TICKS.id
            self.loads += 1
            if self.load_failure is not None:
                raise self.load_failure
            return {"market": self.series[1]}

        engine = cy.Engine(
            _agenda("sin-correr"),
            cy.CycleContext(
                api=self.api,
                capture=self.bucket,
                objects=ObjectCache(self.tmp_path / "cache"),
                bucket=self.bucket,
                clock=self.clock,
                sleep=self.clock.sleep,
                state_dir=self.tmp_path / "estado",
                probe=Probe(),
                environment=ENVIRONMENT,
                responsible=RESPONSIBLE,
                view_loader=view_loader,
                commit=commit,
                current_version=self.current,
                notes_dir=self.tmp_path / "estado" / nt.NOTES_DIR,
                work_dir=self.tmp_path / "trabajo",
                evaluation=self.family,
            ),
        )
        for entry in entries or (_entry(self.summary),):
            engine.journal.searches[entry.search_id] = entry
        return engine

    def parte(self) -> dict[str, Any]:
        data = (self.tmp_path / "estado" / nt.NOTES_DIR / nt.PARTE_FILE).read_bytes()
        return json.loads(data)  # type: ignore[no-any-return]


@pytest.mark.usefixtures("verified")
def test_confirma_una_busqueda_ya_resumida_una_vez_y_con_su_fase_en_la_nota(
    tmp_path: Path, data: tuple[se.SeriesData, se.SeriesData]
) -> None:
    setup = Setup(tmp_path, data)
    engine = setup.engine()
    phases: list[list[str]] = []

    def loader(*args: Any) -> Mapping[str, se.SeriesData]:
        # Mientras mide, la nota tiene la búsqueda con su registro, su resumen y su confirmación.
        search = setup.parte()["search"]
        phases.append([item["phase"] for item in search["phases"]])
        assert search["search_id"] == SEARCH_ID
        return original(*args)

    original = engine.context.view_loader
    object.__setattr__(engine.context, "view_loader", loader)
    assert engine.confirm()
    assert phases == [["registration", "summary", "confirmation"]]
    assert setup.api.calls == [
        f"search {SEARCH_ID[7:11]}",
        "summary",
        "register",
        "confirmation summary",
    ]
    assert setup.family.asked == [SEARCH_ID]
    assert setup.api.specs[0]["engine_commit"] == COMMIT
    summary = setup.api.summaries[0]
    assert summary["outcome"] == "completed"
    assert [row["candidate_number"] for row in summary["finalists"]] == list(FINALISTS)
    saved = engine.confirmations.load(SEARCH_ID)
    assert saved is not None and saved.state == "summarized"
    assert saved.confirmation_id == summary["confirmation_id"]
    # Al terminar, la nota ya no tiene búsqueda, y no la vuelve a confirmar.
    assert setup.parte()["search"] is None
    assert not engine.confirm()
    assert not setup.engine().confirm()
    assert setup.api.calls.count("register") == 1


@pytest.mark.usefixtures("verified")
def test_las_fases_de_la_nota_cumplen_sus_reglas(
    tmp_path: Path, data: tuple[se.SeriesData, se.SeriesData]
) -> None:
    setup = Setup(tmp_path, data)
    engine = setup.engine()
    found: list[dict[str, Any]] = []

    def loader(*args: Any) -> Mapping[str, se.SeriesData]:
        found.append(setup.parte()["search"])
        return original(*args)

    original = engine.context.view_loader
    object.__setattr__(engine.context, "view_loader", loader)
    engine.confirm()
    search = found[0]
    written = instant_ms(search["phases"][-1]["started_at_utc"])
    assert nt._search_errors(search, written) == []
    summary = setup.summary
    assert search["started_at_utc"] == summary["started_at_utc"]
    assert search["phases"][1]["started_at_utc"] == summary["finished_at_utc"]
    assert [item["candidates_evaluated"] for item in search["series"]] == [6, 6]
    assert nt.PHASES[-3:] == ("summary", "replay", "confirmation")


@pytest.mark.parametrize(
    ("family", "summary_changes"),
    [
        (Family(blocked=True), {}),
        (Family(), {"pbo": "0.750000"}),
    ],
)
def test_una_busqueda_que_no_cumple_1_no_se_confirma_y_no_se_vuelve_a_intentar(
    tmp_path: Path,
    data: tuple[se.SeriesData, se.SeriesData],
    family: Family,
    summary_changes: dict[str, Any],
) -> None:
    setup = Setup(tmp_path, data, family=family)
    setup.summary.update(summary_changes)
    setup.api.summary = setup.summary
    engine = setup.engine()
    assert not engine.confirm()
    assert "register" not in setup.api.calls
    saved = engine.confirmations.load(SEARCH_ID)
    assert saved is not None and (saved.state, saved.code) == ("skipped", "not_confirmable")
    assert not setup.engine().confirm()
    assert setup.api.calls.count("summary") == 1


def test_sin_la_familia_vuelve_a_intentarla_al_arrancar_otra_vez(
    tmp_path: Path, data: tuple[se.SeriesData, se.SeriesData]
) -> None:
    class Missing(Family):
        def family(self, search_id: str) -> Mapping[str, Any]:
            raise ApiRejectedError(404, "not_found")

    setup = Setup(tmp_path, data, family=Missing())
    engine = setup.engine()
    assert not engine.confirm()
    assert engine.confirmations.load(SEARCH_ID) is None
    # En el mismo proceso, no la vuelve a pedir.
    assert not engine.confirm()
    assert setup.api.calls.count("summary") == 1


@pytest.mark.usefixtures("verified")
def test_sigue_la_que_registro_este_commit_con_su_hora_y_lo_ya_medido(
    tmp_path: Path, data: tuple[se.SeriesData, se.SeriesData]
) -> None:
    setup = Setup(tmp_path, data)
    first = setup.engine()
    saves: list[cf.Saved] = []
    original = first.confirmations.save

    def save(saved: cf.Saved) -> None:
        original(saved)
        saves.append(saved)
        if saved.state == "registered" and saved.measured:
            # Se corta después de medir, antes de registrar su resumen.
            raise KeyboardInterrupt

    first.confirmations.save = save  # type: ignore[method-assign]
    with pytest.raises(KeyboardInterrupt):
        first.confirm()
    cut = saves[-1]
    assert cut.engine_commit == COMMIT and cut.started_ms is not None
    # Se cortó con la primera medición contada: la guarda.
    assert [value for pair in cut.measured.values() for value in pair if value] != []
    # Mientras tanto, la versión no cambia, aunque haya otra lista.
    setup.current = lambda: OTHER_COMMIT
    again = setup.engine()
    assert not again.version_changed()
    loads = setup.loads
    assert again.confirm()
    assert setup.loads == loads + 1
    assert [spec["engine_commit"] for spec in setup.api.specs] == [COMMIT, COMMIT]
    summary = setup.api.summaries[-1]
    assert instant_ms(summary["started_at_utc"]) == cut.started_ms
    assert not load_validator("research-confirmation-summary").errors(summary)
    assert again.version_changed()


def test_deja_la_que_registro_otro_commit(
    tmp_path: Path, data: tuple[se.SeriesData, se.SeriesData]
) -> None:
    setup = Setup(tmp_path, data)
    engine = setup.engine()
    engine.confirmations.save(
        cf.Saved(
            search_id=SEARCH_ID,
            state="registered",
            confirmation_id="sha256:" + "1" * 64,
            engine_commit=OTHER_COMMIT,
            started_ms=NOW,
        )
    )
    assert not engine.confirm()
    assert setup.api.calls == []
    assert not engine._holding()


def test_con_otra_version_lista_no_empieza_ninguna(
    tmp_path: Path, data: tuple[se.SeriesData, se.SeriesData]
) -> None:
    setup = Setup(tmp_path, data)
    setup.current = lambda: OTHER_COMMIT
    engine = setup.engine()
    assert not engine.confirm()
    assert setup.api.calls == []


@pytest.mark.usefixtures("verified")
def test_unas_listas_vencidas_no_se_confirman_sin_contar_un_fallo(
    tmp_path: Path, data: tuple[se.SeriesData, se.SeriesData]
) -> None:
    setup = Setup(tmp_path, data)
    for key in [key for key in setup.bucket.objects if key.startswith("temporal/")]:
        del setup.bucket.objects[key]
    engine = setup.engine()
    assert not engine.confirm()
    saved = engine.confirmations.load(SEARCH_ID)
    assert saved is not None and (saved.state, saved.code) == ("skipped", "lists_expired")
    assert setup.parte()["errors"] == {}


@pytest.mark.usefixtures("verified")
def test_un_rechazo_de_la_confirmacion_la_deja_sin_confirmar(
    tmp_path: Path, data: tuple[se.SeriesData, se.SeriesData]
) -> None:
    setup = Setup(tmp_path, data)
    setup.api.reject = ApiRejectedError(422, "confirmation_rejected", reason="already_confirmed")
    engine = setup.engine()
    assert not engine.confirm()
    saved = engine.confirmations.load(SEARCH_ID)
    assert saved is not None and (saved.state, saved.code) == ("skipped", "already_confirmed")


@pytest.mark.usefixtures("verified")
def test_confirma_de_la_mas_antigua_a_la_mas_nueva_y_solo_las_del_oro_en_velas_de_la_110(
    tmp_path: Path, data: tuple[se.SeriesData, se.SeriesData]
) -> None:
    setup = Setup(tmp_path, data)
    summary = setup.summary
    older = _entry(summary, search_id=OLDER, finished_ms=instant_ms(summary["finished_at_utc"]) - 1)
    others = (
        _entry(summary, search_id="sha256:" + "1" * 64, data="ticks"),
        _entry(summary, search_id="sha256:" + "2" * 64, engine_version="1.0.0"),
        _entry(summary, search_id="sha256:" + "3" * 64, replaying=True),
        _entry(
            summary,
            search_id="sha256:" + "4" * 64,
            status="running",
            finished_ms=None,
            summary_sha256=None,
        ),
    )
    engine = setup.engine(entries=(_entry(summary), older, *others))
    assert [entry.search_id for entry in engine._confirmable_entries()] == [OLDER, SEARCH_ID]
    assert engine.confirm()
    # La más vieja no está en la API: no se confirma, y sigue con la siguiente.
    assert setup.api.calls[0] == f"search {OLDER[7:11]}"
    assert setup.api.calls.count("register") == 1


def test_cada_vuelta_confirma_antes_de_empezar_la_busqueda_siguiente(
    tmp_path: Path, data: tuple[se.SeriesData, se.SeriesData]
) -> None:
    setup = Setup(tmp_path, data)
    engine = setup.engine()
    order: list[str] = []

    def confirm() -> bool:
        order.append("confirm")
        return False

    object.__setattr__(engine, "confirm", confirm)

    def datasets() -> dict[str, Any]:
        order.append("agenda")
        raise ApiRejectedError(400, "invalid_request")

    setup.api.datasets = datasets  # type: ignore[method-assign]
    with pytest.raises(ApiRejectedError):
        engine.run_round()
    assert order[:2] == ["confirm", "agenda"]


@pytest.mark.usefixtures("verified")
def test_un_fallo_despues_del_registro_vuelve_en_la_vuelta_siguiente(
    tmp_path: Path, data: tuple[se.SeriesData, se.SeriesData]
) -> None:
    setup = Setup(tmp_path, data)
    setup.load_failure = SeriesError("out_of_memory")
    engine = setup.engine()
    assert not engine.confirm()
    saved = engine.confirmations.load(SEARCH_ID)
    assert saved is not None and saved.state == "registered" and saved.started_ms is not None
    assert "out_of_memory" in setup.parte()["errors"]
    # En la misma vuelta no la repite; en la siguiente, sí, con la misma hora de inicio.
    assert not engine.confirm()
    assert setup.loads == 1
    engine._confirm_round = set()
    setup.load_failure = None
    assert engine.confirm()
    summary = setup.api.summaries[-1]
    assert instant_ms(summary["started_at_utc"]) == saved.started_ms
    assert summary["outcome"] == "completed"


@pytest.mark.usefixtures("verified")
def test_pasado_su_tope_registra_lo_que_midio_y_suelta_la_version(
    tmp_path: Path, data: tuple[se.SeriesData, se.SeriesData]
) -> None:
    setup = Setup(tmp_path, data)
    setup.load_failure = SeriesError("internal")
    engine = setup.engine()
    assert not engine.confirm()
    setup.current = lambda: OTHER_COMMIT
    engine = setup.engine()
    assert not engine.version_changed()
    saved = engine.confirmations.load(SEARCH_ID)
    assert saved is not None and saved.started_ms is not None
    setup.clock.now = saved.started_ms + cf.CONFIRMATION_MAX_MS + 1
    assert engine.confirm()
    summary = setup.api.summaries[-1]
    assert summary["outcome"] == "interrupted"
    assert all(row["train"] is None for row in summary["finalists"])
    assert instant_ms(summary["finished_at_utc"]) == saved.started_ms + cf.CONFIRMATION_MAX_MS
    assert engine.version_changed()


@pytest.mark.usefixtures("verified")
def test_tras_un_corte_despues_del_resumen_lo_rehace_igual(
    tmp_path: Path, data: tuple[se.SeriesData, se.SeriesData]
) -> None:
    setup = Setup(tmp_path, data)
    engine = setup.engine()
    original = engine.confirmations.save

    def save(saved: cf.Saved) -> None:
        if saved.state == "summarized":
            raise KeyboardInterrupt
        original(saved)

    engine.confirmations.save = save  # type: ignore[method-assign]
    with pytest.raises(KeyboardInterrupt):
        engine.confirm()
    loads = setup.loads
    again = setup.engine()
    assert again.confirm()
    # Sin volver a medir, el mismo resumen: la API devuelve el registrado.
    assert setup.loads == loads
    assert setup.api.summaries[0] == setup.api.summaries[1]
    saved = again.confirmations.load(SEARCH_ID)
    assert saved is not None and saved.state == "summarized"


@pytest.mark.usefixtures("verified")
def test_un_resumen_ya_registrado_queda_registrado(
    tmp_path: Path, data: tuple[se.SeriesData, se.SeriesData]
) -> None:
    setup = Setup(tmp_path, data)

    def rejected(confirmation_id: str, summary: Any) -> tuple[dict[str, Any], bool]:
        raise ApiRejectedError(422, "confirmation_rejected", reason="already_summarized")

    setup.api.register_confirmation_summary = rejected  # type: ignore[method-assign]
    engine = setup.engine()
    assert not engine.confirm()
    saved = engine.confirmations.load(SEARCH_ID)
    assert saved is not None and saved.state == "summarized"


@pytest.mark.usefixtures("verified")
def test_un_fallo_que_no_se_espera_no_detiene_el_ciclo(
    tmp_path: Path, data: tuple[se.SeriesData, se.SeriesData]
) -> None:
    setup = Setup(tmp_path, data)
    setup.load_failure = ValueError("inesperado")
    engine = setup.engine()
    assert not engine.confirm()
    assert "internal" in setup.parte()["errors"]
    assert setup.parte()["search"] is None


@pytest.mark.usefixtures("verified")
def test_la_nota_de_la_confirmacion_cumple_su_contrato(
    tmp_path: Path, data: tuple[se.SeriesData, se.SeriesData]
) -> None:
    setup = Setup(tmp_path, data)
    engine = setup.engine()
    written: list[bool] = []
    notes = tmp_path / "estado" / nt.NOTES_DIR

    def loader(*args: Any) -> Mapping[str, se.SeriesData]:
        writer = nt.NoteWriter(notes, setup.bucket, Probe(), lambda: setup.clock.now)
        written.append(writer.step())
        return original(*args)

    original = engine.context.view_loader
    object.__setattr__(engine.context, "view_loader", loader)
    assert engine.confirm()
    assert written == [True]
    keys = [key for key in setup.bucket.objects if key.startswith(nt.NOTE_PREFIX)]
    note = json.loads(setup.bucket.objects[keys[-1]])
    assert not load_validator("research-engine-note").errors(note)
    assert nt.note_rule_errors(note) == []
    assert [item["phase"] for item in note["search"]["phases"]] == [
        "registration",
        "summary",
        "confirmation",
    ]


def test_despues_de_cada_busqueda_de_la_agenda_confirma_antes_de_la_siguiente(
    tmp_path: Path, data: tuple[se.SeriesData, se.SeriesData]
) -> None:
    setup = Setup(tmp_path, data)
    engine = setup.engine()
    order: list[str] = []

    def confirm() -> bool:
        order.append("confirm")
        return False

    def run_entry(entry: Any, coverage: Any) -> bool:
        order.append("entry")
        return True

    object.__setattr__(engine, "confirm", confirm)
    object.__setattr__(engine, "run_entry", run_entry)
    object.__setattr__(engine, "_entry_state", lambda entry, coverage: ("waiting", "queued", None))
    setup.api.datasets = lambda: {}  # type: ignore[method-assign]
    assert engine.run_round()
    assert order == ["confirm", "entry", "confirm"]
