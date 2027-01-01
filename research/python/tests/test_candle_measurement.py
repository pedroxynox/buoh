"""La medición de las velas de Deriv del oro y las de buoh (ADR-0033 §7; PR 1b de su §9), con
series sintéticas: las velas de Deriv salen de los mismos ticks, así que las dos clases de velas
tienen los mismos precios y la medición lo tiene que decir. No son datos de Deriv."""

import copy
import hashlib
import inspect
import json
from collections.abc import Callable
from pathlib import Path
from typing import Any, Final

import numpy as np
import pytest

from buoh_research import candle_measurement as cm
from buoh_research import evaluator as ev
from buoh_research import grammar as gr
from buoh_research import host as hs
from buoh_research import search as se
from buoh_research import tick_version as tv
from buoh_research.agenda import search_id_of
from buoh_research.api_client import ApiRejectedError
from buoh_research.contracts import canonical_json
from buoh_research.datasets import DatasetExclusion, DatasetRef, ObjectCache, VerifiedDataset
from buoh_research.journal import SearchEntry
from buoh_research.replay import STRATEGIES
from buoh_research.retry import Retrying
from buoh_research.storage import ListedObject, ObjectReadError
from buoh_research.view import instant_ms
from scripts import datos_sinteticos as ds

SYMBOL: Final = "frxXAUUSD"
DAYS: Final = 6
TRAIN_DAYS: Final = 4
CANDLES: Final = ev.EvaluatorProfile(
    "deriv_options-lotes-v1-velas",
    "cfd28f452e86d54ec22e908a761ff6e53163bdbf1bcd14332941ce326dc3bbec",
)
TICKS: Final = tv.TICK_PROFILES[SYMBOL]
RESPONSIBLE: Final = "01934f3a-7b2c-7d4e-8f60-0a1b2c3d4e5f"
CANDLE_SEQUENCES: Final = ["lotes_cotizaciones", "lotes_horarios", "lotes_velas"]
#: Un tick cada 30 s, que llega 40 ms después de su hora en la fuente (`datos_sinteticos`).
STEP_MS: Final = 30_000
ARRIVAL_MS: Final = 40


def _spec() -> dict[str, Any]:
    """Una búsqueda pequeña del oro en velas de Deriv, en 1 y 5 minutos."""
    spec = ds.spec(days=DAYS, train_days=TRAIN_DAYS, symbol=SYMBOL)
    spec["market"].update(
        {
            "data": "deriv_candles",
            "quality_profile_id": CANDLES.id,
            "quality_profile_sha256": CANDLES.sha256,
        }
    )
    spec["series"] = [
        {**item, "sequences": CANDLE_SEQUENCES}
        for item in spec["series"]
        if item["role"] != "r_100"
    ]
    spec["grammar"]["timeframes"] = ["1m", "5m"]
    return spec


SPEC: Final = _spec()
SEARCH_ID: Final = search_id_of(SPEC)


def _definitions(count: int = 6) -> list[dict[str, Any]]:
    grammar = gr.Grammar(SPEC)
    role = grammar.role("market", SYMBOL, CANDLES.id, CANDLES.sha256)
    sampler = gr.Sampler(grammar)
    rng = np.random.default_rng(7)
    return [
        grammar.definition(
            sampler.random(rng),
            role,
            search_id=SEARCH_ID,
            candidate_number=number,
            responsible=RESPONSIBLE,
        )
        for number in range(count)
    ]


def _tick_inputs() -> list[hs.HostInput]:
    return list(ds._data(SYMBOL, DAYS, seed=3, step_ms=STEP_MS, pattern=True, profile=TICKS))


def _deriv_candles(ticks: list[hs.HostInput]) -> list[hs.DerivCandleInput]:
    """Las velas de 1 minuto de los ticks, como las daría Deriv: su apertura, su máximo, su
    mínimo y su cierre."""
    minutes: dict[int, list[str]] = {}
    for item in ticks:
        if isinstance(item, hs.ViewTickInput):
            minutes.setdefault(item.source_time_ms // 60_000 * 60_000, []).append(item.price)
    candles = []
    for index, (start, prices) in enumerate(sorted(minutes.items())):
        values = [float(price) for price in prices]
        candles.append(
            hs.DerivCandleInput(
                symbol=SYMBOL,
                history=False,
                start_ms=start,
                open=prices[0],
                high=prices[values.index(max(values))],
                low=prices[values.index(min(values))],
                close=prices[-1],
                place=ev.ObservationRef("lotes_velas", 1, ds.observation(index)),
                profile=CANDLES,
            )
        )
    return candles


def _series(inputs: list[Any], profile: ev.EvaluatorProfile) -> se.SeriesData:
    items = tuple(hs.merge_host_inputs([inputs, ds._records(SYMBOL, DAYS)]))
    return se.SeriesData(
        symbol=SYMBOL,
        quality_profile_id=profile.id,
        quality_profile_sha256=profile.sha256,
        history_profile=None,
        items=items,
    )


@pytest.fixture(scope="module")
def data() -> tuple[se.SeriesData, se.SeriesData]:
    """La serie de velas de Deriv y la de ticks, con los mismos precios."""
    ticks = _tick_inputs()
    return _series(list(_deriv_candles(ticks)), CANDLES), _series(ticks, TICKS)


PERIOD: Final = (instant_ms(SPEC["period"]["from_utc"]), instant_ms(SPEC["period"]["to_utc"]))
TRAIN: Final = (
    instant_ms(SPEC["windows"]["train"]["from_utc"]),
    instant_ms(SPEC["windows"]["train"]["to_utc"]),
)


def _template(timeframe: str) -> dict[str, Any]:
    first = _definitions(1)[0]
    return {**first, "market": {**first["market"], "timeframe": timeframe}}


# ---------------------------------------------------------------------------------------------
# Las velas


def test_las_velas_de_buoh_son_las_de_los_ticks_y_deciden_con_el_tick_siguiente(
    data: tuple[se.SeriesData, se.SeriesData],
) -> None:
    """Cada vela de buoh es la de los ticks de su intervalo, y la cierra el primer tick del
    intervalo siguiente: el de su fin, que llega 40 ms después. La última no la cierra ninguno."""
    _deriv, ticks = data
    candles = cm.candle_series(tv.tick_version(_template("5m")), ticks, PERIOD)
    expected: dict[int, list[float]] = {}
    for item in _tick_inputs():
        if isinstance(item, hs.ViewTickInput):
            expected.setdefault(item.source_time_ms // 300_000 * 300_000, []).append(
                float(item.price)
            )
    starts = sorted(expected)[:-1]
    assert candles.start_ms.tolist() == starts
    assert candles.decided_ms.tolist() == [start + 300_000 + ARRIVAL_MS for start in starts]
    assert candles.prices["open"].tolist() == [expected[start][0] for start in starts]
    assert candles.prices["high"].tolist() == [max(expected[start]) for start in starts]
    assert candles.prices["low"].tolist() == [min(expected[start]) for start in starts]
    assert candles.prices["close"].tolist() == [expected[start][-1] for start in starts]
    assert not candles.incomplete.any()
    assert candles.ticks == DAYS * 86_400_000 // STEP_MS
    assert len(candles.schedules) == DAYS


def test_las_velas_de_deriv_son_las_de_1_minuto_y_sus_agregados(
    data: tuple[se.SeriesData, se.SeriesData],
) -> None:
    deriv, _ticks = data
    minute = cm.candle_series(_template("1m"), deriv, PERIOD)
    five = cm.candle_series(_template("5m"), deriv, PERIOD)
    # La que termina en el fin del período no llega a la estrategia, como la última de buoh, que
    # no cierra ningún tick.
    assert len(minute) == DAYS * 1440 - 1
    assert (minute.decided_ms == minute.end_ms).all()
    assert len(five) == DAYS * 288 - 1
    whole = len(five) * 5
    assert five.start_ms.tolist() == minute.start_ms[:whole:5].tolist()
    assert five.prices["open"].tolist() == minute.prices["open"][:whole:5].tolist()
    assert five.prices["close"].tolist() == minute.prices["close"][4:whole:5].tolist()
    assert five.prices["high"].tolist() == [
        max(minute.prices["high"][index : index + 5]) for index in range(0, whole, 5)
    ]
    assert minute.ticks == 0


def test_con_los_mismos_precios_cada_vela_tiene_pareja_y_los_mismos_precios(
    data: tuple[se.SeriesData, se.SeriesData],
) -> None:
    deriv, ticks = data
    found = cm.compare_candles(
        cm.candle_series(_template("1m"), deriv, PERIOD),
        cm.candle_series(tv.tick_version(_template("1m")), ticks, PERIOD),
    )
    # Ni la última vela de buoh, que no cierra ningún tick, ni la de Deriv, que termina en el fin
    # del período.
    assert found["deriv"] == {"candles": DAYS * 1440 - 1, "paired": DAYS * 1440 - 1}
    assert found["buoh"] == {"candles": DAYS * 1440 - 1, "paired": DAYS * 1440 - 1, "incomplete": 0}
    assert found["equal"] == dict.fromkeys(("open", "high", "low", "close"), DAYS * 1440 - 1)
    zero = dict.fromkeys(("p50", "p90", "p99", "max"), "0.0000")
    assert found["difference_bps"] == dict.fromkeys(("open", "high", "low", "close"), zero)
    assert found["decision_delay_ms"] == {
        "next_interval": DAYS * 1440 - 1,
        "later": 0,
        "quantiles": dict.fromkeys(("p50", "p90", "p99", "max"), ARRIVAL_MS),
    }


def _candles(
    starts: list[int], closes: list[float], decided: list[int] | None = None
) -> cm.CandleSeries:
    count = len(starts)
    start = np.array(starts, dtype=np.int64)
    prices = np.array(closes, dtype=np.float64)
    return cm.CandleSeries(
        timeframe="1m",
        start_ms=start,
        end_ms=start + 60_000,
        decided_ms=start + 60_000 if decided is None else np.array(decided, dtype=np.int64),
        prices=dict.fromkeys(("open", "high", "low", "close"), prices),
        incomplete=np.zeros(count, dtype=np.bool_),
        schedules={"2026-01-05": ((ds.START + 3_600_000, ds.START + 7_200_000),)},
        ticks=0,
    )


def test_cuenta_las_parejas_las_diferencias_y_lo_que_tarda_en_decidir_dentro_del_horario() -> None:
    """Dentro del horario de Deriv, de 01:00 a 02:00 UTC: una vela de cada clase sin pareja, una
    que está fuera del horario, una diferencia de 10 diezmilésimas y una vela de buoh que decide
    después de un intervalo sin ticks."""
    hour = ds.START + 3_600_000
    # La de las 00:59 y la de las 02:00 están fuera del horario.
    deriv = _candles(
        [hour - 60_000, hour, hour + 60_000, hour + 120_000, hour + 3_600_000],
        [2000.0, 2000.0, 2000.0, 2000.0, 2000.0],
    )
    buoh = _candles(
        [hour - 60_000, hour, hour + 60_000, hour + 180_000],
        [2000.0, 2000.0, 2002.0, 2000.0],
        decided=[hour + 40, hour + 60_040, hour + 125_000, hour + 300_000],
    )
    found = cm.compare_candles(deriv, buoh)
    assert found["deriv"] == {"candles": 3, "paired": 2}
    assert found["buoh"] == {"candles": 3, "paired": 2, "incomplete": 0}
    assert found["equal"]["close"] == 1
    assert found["difference_bps"]["close"] == {
        "p50": "0.0000",
        "p90": "10.0000",
        "p99": "10.0000",
        "max": "10.0000",
    }
    assert found["decision_delay_ms"] == {
        "next_interval": 2,
        "later": 1,
        "quantiles": {"p50": 40, "p90": 5000, "p99": 5000, "max": 5000},
    }


def test_cada_entrada_va_con_la_ultima_vela_que_cerro_y_cuenta_una_vez() -> None:
    candles = _candles([0, 60_000, 120_000], [1.0, 1.0, 1.0], decided=[60_040, 120_040, 180_040])
    assert cm.entry_starts([60_000, 60_040, 130_000, 999_999], candles) == [
        None,
        0,
        60_000,
        120_000,
    ]
    assert cm.matched_entries([0, 0, 60_000, None], [0, 60_000, None], same_side=True) == 2
    assert cm.matched_entries([0], [0], same_side=False) == 0


# ---------------------------------------------------------------------------------------------
# Las decisiones, solo en entrenamiento


def test_mide_solo_el_entrenamiento_sin_forma_de_pedir_la_validacion(
    data: tuple[se.SeriesData, se.SeriesData],
) -> None:
    """ADR-0033 §7: las decisiones en validación no se miran hasta que se registra la
    confirmación. `train_trades` no recibe la ventana, y sus entradas y sus liquidadas son del
    entrenamiento."""
    assert "window" not in inspect.signature(se.train_trades).parameters
    deriv, ticks = data
    definitions = _definitions()
    versions = [tv.tick_version(item) for item in definitions]
    for found in (
        *se.train_trades(SPEC, deriv, definitions),
        *se.train_trades(SPEC, ticks, versions),
    ):
        assert all(TRAIN[0] <= instant < TRAIN[1] for instant in found.entries)
        assert all(TRAIN[0] <= instant <= TRAIN[1] for instant, _ in found.settlements)
    assert any(found.entries for found in se.train_trades(SPEC, deriv, definitions))


def test_las_entradas_son_las_que_mide_la_busqueda_en_entrenamiento() -> None:
    """Con una búsqueda en ticks, lo que da `train_trades` de cada finalista es lo que la búsqueda
    midió en entrenamiento: sus operaciones."""
    spec = ds.spec(days=6, train_days=4, random=30, generations=1, structures=1, trials=3)
    market = ds.series("R_100", 6, seed=1, pattern=True)
    result = se.run_search(spec, {"market": market}, responsible=RESPONSIBLE)
    definitions = se.finalist_definitions(spec, result, responsible=RESPONSIBLE)
    assert definitions
    found = se.train_trades(spec, market, definitions)
    rows = result.series[0].rows
    trained = [rows[number].train for number, _version in result.finalists]
    assert [len(item.settlements) for item in found] == [
        train.trade_count for train in trained if train is not None
    ]
    assert [len(item.entries) for item in found] == [len(item.settlements) for item in found]


def test_las_definiciones_son_del_simbolo_y_del_perfil_de_su_serie(
    data: tuple[se.SeriesData, se.SeriesData],
) -> None:
    deriv, ticks = data
    with pytest.raises(ValueError, match="perfil"):
        se.train_trades(SPEC, ticks, _definitions(1))
    with pytest.raises(ValueError, match="perfil"):
        se.train_trades(SPEC, deriv, [tv.tick_version(_definitions(1)[0])])


# ---------------------------------------------------------------------------------------------
# Qué se mide y de dónde salen las finalistas


def _entry(**changes: Any) -> SearchEntry:
    values: dict[str, Any] = {
        "search_id": SEARCH_ID,
        "engine_version": "1.1.0",
        "symbol": SYMBOL,
        "data": "deriv_candles",
        "started_ms": ds.START,
        "last_ms": ds.START,
        "status": "completed",
        "finished_ms": ds.START + 1,
        "summary_sha256": "a" * 64,
        "finalists": 6,
    }
    values.update(changes)
    return SearchEntry(**values)


def test_mide_las_busquedas_del_oro_en_velas_de_la_110_con_su_resumen() -> None:
    other = "sha256:" + "b" * 64
    entries = [
        _entry(search_id=other, finished_ms=ds.START + 5),
        _entry(),
        _entry(search_id="sha256:" + "1" * 64, engine_version="1.0.0"),
        _entry(search_id="sha256:" + "2" * 64, data="ticks"),
        _entry(search_id="sha256:" + "3" * 64, symbol="R_100"),
        _entry(search_id="sha256:" + "4" * 64, status="running", finished_ms=None),
        _entry(search_id="sha256:" + "5" * 64, summary_sha256=None),
        _entry(search_id="sha256:" + "6" * 64, replaying=True),
        _entry(search_id="sha256:" + "7" * 64, status="elsewhere"),
        _entry(search_id="sha256:" + "8" * 64, engine_version="1.10.0", finished_ms=ds.START + 9),
    ]
    found = cm.measured_searches(entries)
    assert [item.search_id for item in found] == [SEARCH_ID, other, "sha256:" + "8" * 64]


class Bucket:
    """`buoh-investigacion` en memoria."""

    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        # La hora de escritura de cada objeto: su orden, salvo la que se fije.
        self.modified: dict[str, int] = {}

    def put_if_absent(self, key: str, data: bytes) -> bool:
        if key in self.objects:
            return False
        self.objects[key] = data
        self.modified[key] = len(self.modified)
        return True

    def get(self, key: str, max_bytes: int) -> bytes:
        if key not in self.objects:
            raise ObjectReadError("not_found")
        if len(self.objects[key]) > max_bytes:
            raise ObjectReadError("too_large")
        return self.objects[key]

    def list_prefix(self, prefix: str, *, delimiter: bool = False) -> tuple[ListedObject, ...]:
        return tuple(
            ListedObject(key, len(data), self.modified[key])
            for key, data in sorted(self.objects.items())
            if key.startswith(prefix)
        )

    def strategy(self, definition: Any) -> str:
        data = canonical_json(definition)
        key = STRATEGIES + hashlib.sha256(data).hexdigest()
        self.put_if_absent(key, data)
        return key


RETRYING: Final = Retrying(sleep=lambda _seconds: None, on_error=lambda _code: None)


def test_las_finalistas_son_las_definiciones_de_su_busqueda_comprobadas_por_su_hash() -> None:
    bucket = Bucket()
    definitions = _definitions(4)
    for item in definitions:
        bucket.strategy(item)
    # De otra búsqueda, que no es la de su nombre, que no está en JCS o que no cumple su contrato.
    other = copy.deepcopy(definitions[1])
    other["origin"]["search_id"] = "sha256:" + "9" * 64
    bucket.strategy(other)
    bucket.put_if_absent(STRATEGIES + "0" * 64, canonical_json(definitions[2]))
    loose = json.dumps(definitions[2], indent=1).encode()
    bucket.put_if_absent(STRATEGIES + hashlib.sha256(loose).hexdigest(), loose)
    bucket.strategy({**definitions[2], "side": "sideways"})
    found = cm.finalist_definitions(bucket, [SEARCH_ID], RETRYING)
    assert found[SEARCH_ID] == definitions


def test_si_un_numero_tuviera_mas_de_una_definicion_va_la_primera_que_se_escribio() -> None:
    """La repetición solo sube la definición de cada finalista, nunca las de sus vecinas: si un
    número tuviera más de una, con el mismo origen, va la primera que se escribió, y un número
    cuyas dos más viejas tienen la misma hora no se mide."""
    bucket = Bucket()
    definitions = _definitions(3)
    others = [
        {**definitions[number], "description": f"Otra candidata {number}."} for number in (0, 1)
    ]
    keys = [bucket.strategy(item) for item in definitions]
    later = [bucket.strategy(item) for item in others]
    # Escritas antes las otras, ganan ellas: cuenta la hora, no el nombre.
    reversed_bucket = Bucket()
    for item in [*others, *definitions]:
        reversed_bucket.strategy(item)
    assert cm.finalist_definitions(reversed_bucket, [SEARCH_ID], RETRYING)[SEARCH_ID] == [
        *others,
        definitions[2],
    ]
    found = cm.finalist_definitions(bucket, [SEARCH_ID], RETRYING)
    assert found[SEARCH_ID] == definitions
    # La de la candidata 1 y la otra, con la misma hora.
    bucket.modified[later[1]] = bucket.modified[keys[1]]
    found = cm.finalist_definitions(bucket, [SEARCH_ID], RETRYING)
    assert found[SEARCH_ID] == [definitions[0], definitions[2]]


# ---------------------------------------------------------------------------------------------
# La medición entera


class Api:
    def __init__(self) -> None:
        self.queries: list[Any] = []

    def search(self, search_id: str) -> dict[str, Any]:
        if search_id != SEARCH_ID:
            raise ApiRejectedError(404, "not_found")
        return {
            "search_id": SEARCH_ID,
            "spec": SPEC,
            "dataset_set_id": "sha256:" + "d" * 64,
            "datasets": [_dataset("lotes_velas", "d")],
        }

    def dataset_selection(self, query: Any) -> dict[str, Any]:
        self.queries.append(copy.deepcopy(query))
        return {"dataset_set_id": "sha256:" + "e" * 64, "datasets": [_dataset(SYMBOL, "e")]}


def _dataset(sequence: str, digit: str) -> dict[str, Any]:
    return {
        "dataset_id": "sha256:" + digit * 64,
        "sequence": sequence,
        "log_number": 1,
        "first_segment": 0,
        "last_segment": 0,
        "manifest_key": f"datasets/manifests/{digit * 8}.json",
        "manifest_document_sha256": digit * 64,
        "manifest_object_bytes_sha256": digit * 64,
    }


class Clock:
    def __init__(self) -> None:
        self.now = ds.START + 30 * ds.DAY

    def now_ms(self) -> int:
        self.now += 1000
        return self.now


class Memory(cm.PeakMemory):
    def reset(self) -> bool:
        return True

    def peak_bytes(self) -> int | None:
        return 123_456

    def resident_bytes(self) -> int | None:
        return 100_000


def _context(
    bucket: Bucket,
    api: Api,
    data: tuple[se.SeriesData, se.SeriesData],
    pulses: list[int],
    tmp_path: Path,
) -> cm.MeasurementContext:
    def view_loader(
        spec: Any, registration: Any, verified: Any, on_wait: Callable[[], None]
    ) -> dict[str, se.SeriesData]:
        on_wait()
        if spec["market"]["data"] == "deriv_candles":
            assert registration["search_id"] == SEARCH_ID
            return {"market": data[0]}
        assert spec["market"]["quality_profile_id"] == TICKS.id
        assert [item["role"] for item in spec["series"]] == ["market"]
        assert registration["dataset_set_id"] == "sha256:" + "e" * 64
        return {"market": data[1]}

    return cm.MeasurementContext(
        api=api,
        capture=bucket,
        objects=ObjectCache(tmp_path / "cache"),
        bucket=bucket,
        view_loader=view_loader,
        clock=Clock(),
        retrying=RETRYING,
        pulse=lambda: pulses.append(1),
        on_wait=lambda: None,
        engine_commit="c" * 40,
        work_dir=tmp_path / "trabajo",
        memory=Memory(),
    )


@pytest.fixture
def verified(monkeypatch: pytest.MonkeyPatch) -> None:
    def fetch(_source: Any, _cache: Any, refs: Any) -> Any:
        return tuple(VerifiedDataset(ref, ()) for ref in refs), ()

    monkeypatch.setattr(cm, "fetch_datasets", fetch)


@pytest.mark.usefixtures("verified")
def test_mide_y_escribe_cifras_agregadas_en_permanente_sin_precios(
    data: tuple[se.SeriesData, se.SeriesData], tmp_path: Path
) -> None:
    bucket = Bucket()
    definitions = _definitions()
    for item in definitions:
        bucket.strategy(item)
    api, pulses = Api(), list[int]()
    context = _context(bucket, api, data, pulses, tmp_path)
    assert not cm.written(bucket, RETRYING)
    document, key = cm.run_measurement([_entry()], context)
    assert cm.written(bucket, RETRYING)
    assert bucket.objects[key] == canonical_json(document)
    assert key == cm.MEASUREMENTS + hashlib.sha256(bucket.objects[key]).hexdigest()
    assert cm.measurement_errors(document) == []
    assert pulses

    # La serie de ticks del período de la búsqueda, con las secuencias de sus lotes.
    assert api.queries == [
        {
            "market": {"symbol": SYMBOL, "data": "ticks"},
            "period": SPEC["period"],
            "series": [
                {
                    "symbol": SYMBOL,
                    "sequences": [
                        "frxXAUUSD",
                        "lotes_cotizaciones",
                        "lotes_historia_frxxauusd",
                        "lotes_horarios",
                    ],
                }
            ],
        }
    ]

    # Las decisiones de cada finalista, en entrenamiento, en las dos clases de velas.
    decisions = document["decisions"]
    assert decisions["window"] == "train"
    [search] = decisions["searches"]
    assert (search["search_id"], search["finalists"], search["measured"]) == (SEARCH_ID, 6, 6)
    deriv, ticks = data
    theirs = se.train_trades(SPEC, deriv, definitions)
    ours = se.train_trades(SPEC, ticks, [tv.tick_version(item) for item in definitions])
    for row, definition, left, right in zip(search["rows"], definitions, theirs, ours, strict=True):
        assert row["candidate_number"] == definition["origin"]["candidate_number"]
        assert row["timeframe"] == definition["market"]["timeframe"]
        assert row["deriv"] == {
            "entries": len(left.entries),
            "net_cents": sum(cents for _instant, cents in left.settlements),
            "trades": len(left.settlements),
        }
        assert row["buoh"]["entries"] == len(right.entries)
        assert row["matched_entries"] <= row["deriv"]["entries"]
    assert decisions["deriv_entries"] == sum(len(item.entries) for item in theirs) > 0
    # Con los mismos precios, cada entrada cae en la misma vela.
    assert decisions["matched_entries"] == decisions["deriv_entries"]
    assert decisions["below_half"] is False

    # Las velas de la búsqueda más reciente, en 1, 5 y 15 minutos.
    candles = document["candles"]
    assert candles["search_id"] == SEARCH_ID
    assert candles["period"] == SPEC["period"]
    assert [item["timeframe"] for item in candles["timeframes"]] == ["1m", "5m", "15m"]
    for item in candles["timeframes"]:
        assert item["equal"]["close"] == item["deriv"]["paired"] == item["buoh"]["paired"]

    # El costo de armar las velas de 1 minuto de buoh con los ticks del período.
    assert document["cost"] == {
        "days": DAYS,
        "duration_ms": 1000,
        "peak_rss_bytes": 123_456,
        "rss_start_bytes": 100_000,
        "ticks": DAYS * 86_400_000 // STEP_MS,
    }
    assert (document["engine_version"], document["engine_commit"]) == (gr.ENGINE_VERSION, "c" * 40)
    # Sin precios: ningún número con decimales salvo las diferencias, en diezmilésimas.
    text = json.dumps(document)
    assert "price" not in text and "2000" not in text


@pytest.mark.usefixtures("verified")
def test_con_las_velas_de_deriv_un_minuto_antes_menos_de_la_mitad_caen_en_la_misma_vela(
    tmp_path: Path,
) -> None:
    """Lo que decide §7: con las velas de Deriv de cada minuto armadas con los ticks del minuto
    siguiente, las entradas en velas de Deriv caen una vela antes que las de buoh, y menos de la
    mitad tienen pareja."""
    ticks = _tick_inputs()
    early = [
        hs.DerivCandleInput(**{**vars_of(item), "start_ms": item.start_ms - 60_000})
        for item in _deriv_candles(ticks)[1:]
    ]
    data = (_series(early, CANDLES), _series(ticks, TICKS))
    bucket = Bucket()
    for item in _definitions():
        bucket.strategy(item)
    document, _key = cm.run_measurement([_entry()], _context(bucket, Api(), data, [], tmp_path))
    decisions = document["decisions"]
    assert decisions["deriv_entries"] > 0
    assert decisions["matched_entries"] * 2 < decisions["deriv_entries"]
    assert decisions["below_half"] is True
    minute = document["candles"]["timeframes"][0]
    assert minute["equal"]["close"] < minute["deriv"]["paired"]


def vars_of(item: hs.DerivCandleInput) -> dict[str, Any]:
    return {name: getattr(item, name) for name in item.__dataclass_fields__}


@pytest.mark.usefixtures("verified")
def test_un_dataset_que_no_se_comprueba_detiene_la_medicion(
    data: tuple[se.SeriesData, se.SeriesData], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    bucket = Bucket()
    for item in _definitions(2):
        bucket.strategy(item)

    def fetch(_source: Any, _cache: Any, refs: Any) -> Any:
        return (), tuple(DatasetExclusion(ref.dataset_id, "object_hash_mismatch") for ref in refs)

    monkeypatch.setattr(cm, "fetch_datasets", fetch)
    with pytest.raises(cm.MeasurementError) as raised:
        cm.run_measurement([_entry()], _context(bucket, Api(), data, [], tmp_path))
    assert raised.value.code == "dataset_excluded"
    assert not cm.written(bucket, RETRYING)


def test_sin_finalistas_no_hay_medicion(tmp_path: Path) -> None:
    """Sin ninguna definición de finalista, no es un fallo: la medición espera (ADR-0023 §14,
    precisión del PR de las cotizaciones con ceros finales)."""
    bucket = Bucket()
    context = _context(bucket, Api(), (None, None), [], tmp_path)  # type: ignore[arg-type]
    with pytest.raises(cm.MeasurementNotReadyError):
        cm.run_measurement([_entry()], context)
    assert not cm.written(bucket, RETRYING)


def test_con_definiciones_solo_de_otras_busquedas_la_medicion_espera(tmp_path: Path) -> None:
    """Las definiciones de `permanente/estrategias/` de otra búsqueda no sirven: sin ninguna de las
    que mide, la medición espera igual (ADR-0023 §14, precisión del PR de las cotizaciones con
    ceros finales)."""
    bucket = Bucket()
    for item in _definitions(2):
        bucket.strategy(item)
    other = "sha256:" + "9" * 64
    context = _context(bucket, Api(), (None, None), [], tmp_path)  # type: ignore[arg-type]
    with pytest.raises(cm.MeasurementNotReadyError):
        cm.run_measurement([_entry(search_id=other)], context)
    assert not cm.written(bucket, RETRYING)


@pytest.fixture(scope="module")
def measured(
    data: tuple[se.SeriesData, se.SeriesData], tmp_path_factory: pytest.TempPathFactory
) -> dict[str, Any]:
    """Una medición entera, con las series sintéticas."""
    bucket = Bucket()
    for item in _definitions():
        bucket.strategy(item)
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(
            cm,
            "fetch_datasets",
            lambda _source, _cache, refs: (tuple(VerifiedDataset(ref, ()) for ref in refs), ()),
        )
        context = _context(bucket, Api(), data, [], tmp_path_factory.mktemp("medida"))
        document, _key = cm.run_measurement([_entry()], context)
    return document


@pytest.mark.parametrize(
    "edit",
    [
        "validacion",
        "mitad",
        "empate",
        "totales",
        "mas-que-entradas",
        "temporalidades",
        "precio-en-una-vela",
        "precio-en-una-fila",
        "diferencia",
        "precio-como-diferencia",
        "precio-en-el-periodo",
        "commit",
        "contrato",
        "busqueda-de-las-decisiones",
        "busqueda-de-las-velas",
        "version",
        "hora",
        "periodo",
        "mitad-como-entero",
        "formato-como-booleano",
        "medidas-como-booleano",
        "costo",
        "medidas",
        "campo",
        "formato",
    ],
)
def test_la_forma_de_la_medicion_rechaza_lo_que_no_es_suyo(
    measured: dict[str, Any], edit: str
) -> None:
    document = copy.deepcopy(measured)
    assert cm.measurement_errors(document) == []
    decisions = document["decisions"]
    rows = decisions["searches"][0]["rows"]
    match edit:
        case "validacion":
            decisions["window"] = "validation"
        case "mitad":
            decisions["below_half"] = True
        case "empate":
            # La mitad justa no es menos de la mitad.
            for row in rows:
                row["matched_entries"] = 0
            rows[0]["deriv"]["entries"] = decisions["deriv_entries"] = (
                2 * rows[0]["deriv"]["entries"]
            )
            for row in rows[1:]:
                row["deriv"]["entries"] = 0
            rows[0]["matched_entries"] = decisions["matched_entries"] = (
                rows[0]["deriv"]["entries"] // 2
            )
            decisions["below_half"] = True
        case "totales":
            decisions["deriv_entries"] += 1
        case "mas-que-entradas":
            rows[0]["matched_entries"] = rows[0]["deriv"]["entries"] + 1
            decisions["matched_entries"] += 1
        case "temporalidades":
            document["candles"]["timeframes"].pop()
        case "precio-en-una-vela":
            document["candles"]["timeframes"][0]["deriv"]["close"] = 2000
        case "precio-en-una-fila":
            rows[0]["buoh"]["entry_price"] = 2000
        case "diferencia":
            document["candles"]["timeframes"][0]["difference_bps"]["close"]["max"] = 0.5
        case "precio-como-diferencia":
            document["candles"]["timeframes"][0]["difference_bps"]["close"]["max"] = "2034.56"
        case "precio-en-el-periodo":
            document["candles"]["period"]["close"] = 2034.56
        case "commit":
            document["engine_commit"] = {"close": "2034.56"}
        case "contrato":
            rows[0]["contract_type"] = "2034.56"
        case "busqueda-de-las-decisiones":
            decisions["searches"][0]["search_id"] = "otra"
        case "busqueda-de-las-velas":
            document["candles"]["search_id"] = "otra"
        case "version":
            document["engine_version"] = "1.1"
        case "hora":
            document["written_at_utc"] = "ayer"
        case "periodo":
            document["candles"]["period"]["to_utc"] = "2026-13-01"
        case "mitad-como-entero":
            decisions["below_half"] = 0
        case "formato-como-booleano":
            document["format_version"] = True
        case "medidas-como-booleano":
            search = decisions["searches"][0]
            search["rows"] = search["rows"][:1]
            search["measured"] = True
            decisions["deriv_entries"] = search["rows"][0]["deriv"]["entries"]
            decisions["matched_entries"] = search["rows"][0]["matched_entries"]
            decisions["below_half"] = decisions["matched_entries"] * 2 < decisions["deriv_entries"]
        case "costo":
            document["cost"]["peak_rss_bytes"] = -1
        case "medidas":
            decisions["searches"][0]["measured"] += 1
        case "campo":
            document["prices"] = []
        case "formato":
            document["format_version"] = 2
    assert cm.measurement_errors(document) != []


def test_la_memoria_mas_alta_se_lee_de_proc(tmp_path: Path) -> None:
    (tmp_path / "status").write_text("Name:\tpython\nVmHWM:\t  2048 kB\nVmRSS:\t1 kB\n")
    memory = cm.PeakMemory(tmp_path)
    assert memory.reset()
    assert (tmp_path / "clear_refs").read_text() == "5"
    assert memory.peak_bytes() == 2048 * 1024
    assert memory.resident_bytes() == 1024
    missing = cm.PeakMemory(tmp_path / "no-existe")
    assert not missing.reset()
    assert missing.peak_bytes() is None
    assert missing.resident_bytes() is None


def test_los_datasets_de_una_busqueda_en_velas_son_los_de_su_registro() -> None:
    """La serie de velas de Deriv es la del conjunto registrado de la búsqueda; la de ticks, la de
    la selección, con la versión en ticks de la serie del mercado."""
    spec = cm.tick_spec(SPEC)
    assert spec["market"] == {
        **SPEC["market"],
        "data": "ticks",
        "quality_profile_id": TICKS.id,
        "quality_profile_sha256": TICKS.sha256,
    }
    assert spec["series"] == [
        {
            **SPEC["series"][0],
            "sequences": [
                "frxXAUUSD",
                "lotes_cotizaciones",
                "lotes_historia_frxxauusd",
                "lotes_horarios",
            ],
        }
    ]
    assert spec["windows"] == SPEC["windows"] and spec["period"] == SPEC["period"]
    assert [DatasetRef.of(item).sequence for item in Api().search(SEARCH_ID)["datasets"]] == [
        "lotes_velas"
    ]
