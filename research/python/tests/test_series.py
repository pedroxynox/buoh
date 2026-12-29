"""Las series de una búsqueda desde la caché del motor (PR 5b de ADR-0023 §14): con los datasets
del conjunto ya verificados, la historia, la vista de la captura, las velas, los horarios, los
contratos y las cotizaciones se unen como las tres fuentes de `apps/backtest`
(`apps/backtest/src/inputs.ts`; ADR-0024 §4), con sus comprobaciones de la serie.

Los datasets son sintéticos, con la forma de sus contratos (cada manifiesto y cada registro pasan
su JSON Schema), sobre el manifiesto del vector `market-data/v1`. Lo que espera cada prueba se
escribe a mano desde ADR-0024 §4 y la precisión del PR 4c en su §12, sin `buoh_research.batch`.
"""

import copy
import gzip
import hashlib
import json
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import Any, Final

import pytest

from buoh_research import evaluator as ev
from buoh_research import host as hs
from buoh_research import series as sr
from buoh_research import view_jobs as vj
from buoh_research.cache import CachedSeries
from buoh_research.contracts import canonical_json, load_validator
from buoh_research.datasets import (
    DatasetExclusion,
    DatasetRef,
    ExclusionCode,
    ObjectCache,
    VerifiedDataset,
)
from buoh_research.view import instant_ms
from scripts import datos_sinteticos as ds
from tests.vectors import VECTORS, read_json

VECTOR: Final = VECTORS / "market-data" / "v1"
VERSION: Final = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678"
SECOND: Final = 1000
T0: Final = ds.START
LIVE_PROFILE: Final = ev.EvaluatorProfile(id="sintetico-r_100", sha256=ds.PROFILE_SHA)
RAW: Final = "a" * 64
QUOTES: Final = "lotes_cotizaciones"
SCHEDULES: Final = "lotes_horarios"
HISTORY: Final = "lotes_historia_r_100"
LIVE_ROLES: Final = (
    "source_events",
    "normalized_ticks",
    "quality_incidents",
    "operational_conditions",
)
BATCH_ROLES: Final = (
    "source_events",
    "normalized_ticks",
    "market_candles",
    "trading_sessions",
    "contract_offers",
    "contract_quotes",
    "quality_incidents",
    "operational_conditions",
)

_counter = [0]


def _next() -> int:
    _counter[0] += 1
    return _counter[0]


def _observation() -> str:
    return ds.observation(10_000 + _next())


def _at(seconds: float) -> str:
    return ds.iso(T0 + round(seconds * SECOND))


def _provenance(received: float) -> dict[str, Any]:
    return {
        "observation_id": _observation(),
        "source": "deriv_options",
        "connector_version": "deriv-options-lotes-1.0.0",
        "received_at_utc": _at(received),
        "raw_payload_sha256": RAW,
    }


def tick(second: float, price: str, symbol: str = "R_100") -> dict[str, Any]:
    return {
        "schema_version": "1.1.0",
        **_provenance(second + 60),
        "symbol": symbol,
        "event_time_utc": _at(second),
        "quote_decimal": price,
        "pip_size": 2,
        "origin": "history_download",
        "tick_fingerprint_sha256": hashlib.sha256(f"{symbol}{second}".encode()).hexdigest(),
        "quality_flags": [],
    }


def _incident(kind: str, observed: float, symbol: str, evidence: dict[str, Any]) -> dict[str, Any]:
    return {
        "schema_version": "3.1.0",
        "incident_id": "sha256:" + hashlib.sha256(str(_next()).encode()).hexdigest(),
        "severity": "warning",
        "quality_rule_version": "4.1.0",
        "source": "deriv_options",
        "observed_at_utc": _at(observed),
        "observed_ref": _observation(),
        "related_refs": [],
        "incident_type": kind,
        "symbol": symbol,
        "evidence": evidence,
    }


def gap(from_second: float, to_second: float, symbol: str = "R_100") -> dict[str, Any]:
    return _incident(
        "tick_gap",
        to_second + 60,
        symbol,
        {
            "from_event_time_utc": _at(from_second),
            "to_event_time_utc": _at(to_second),
            "maximum_tick_gap_ms": 2000,
        },
    )


def rejection(received: float, multiplier: str = "100", symbol: str = "R_100") -> dict[str, Any]:
    return _incident(
        "contract_rejected",
        received,
        symbol,
        {
            "raw_payload_sha256": RAW,
            "error_code": "ContractBuyValidationError",
            "contract_type": "MULTUP",
            "multiplier_decimal": multiplier,
        },
    )


def session(received: float, symbol: str = "R_100", day: int = 0) -> dict[str, Any]:
    start = T0 + day * ds.DAY
    return {
        "schema_version": "1.0.0",
        **_provenance(received),
        "symbol": symbol,
        "trading_date": ds.iso(start)[:10],
        "intervals": [{"opens_at_utc": ds.iso(start), "closes_at_utc": ds.iso(start + ds.DAY)}],
    }


def offer(received: float, symbol: str = "R_100") -> dict[str, Any]:
    return {
        "schema_version": "1.0.0",
        **_provenance(received),
        "symbol": symbol,
        "offers": [
            {
                "contract_category": "multiplier",
                "contract_type": "MULTDOWN",
                "expiry_type": "no_expiry",
            },
            {
                "contract_category": "multiplier",
                "contract_type": "MULTUP",
                "expiry_type": "no_expiry",
            },
        ],
    }


def quote(
    received: float, commission: str, multiplier: str = "100", symbol: str = "R_100"
) -> dict[str, Any]:
    return {
        "schema_version": "1.0.0",
        **_provenance(received),
        "symbol": symbol,
        "currency": "USD",
        "stake_decimal": "10",
        "quoted_at_utc": _at(received),
        "ask_price_decimal": "10.00",
        "contract_category": "multiplier",
        "contract_type": "MULTUP",
        "multiplier_decimal": multiplier,
        "commission_decimal": commission,
    }


def callput_quote(received: float, payout: str, symbol: str = "R_100") -> dict[str, Any]:
    return {
        "schema_version": "1.0.0",
        **_provenance(received),
        "symbol": symbol,
        "currency": "USD",
        "stake_decimal": "10",
        "quoted_at_utc": _at(received),
        "ask_price_decimal": "10.00",
        "contract_category": "callput",
        "contract_type": "CALL",
        "duration": {"duration": 15, "duration_unit": "m"},
        "payout_decimal": payout,
    }


def candle(minute: int, close: str, symbol: str = "R_100") -> dict[str, Any]:
    opening = T0 + minute * 60 * SECOND
    return {
        "schema_version": "1.0.0",
        **_provenance(minute * 60 + 120),
        "symbol": symbol,
        "open_time_utc": ds.iso(opening),
        "granularity_seconds": 60,
        "open_decimal": "100.00",
        "high_decimal": "101.00",
        "low_decimal": "99.00",
        "close_decimal": close,
        "pip_size": 2,
        "candle_fingerprint_sha256": hashlib.sha256(f"{symbol}{minute}".encode()).hexdigest(),
        "quality_flags": [],
    }


class Publisher:
    """Datasets publicados en la caché de objetos, como los deja `fetch_datasets`."""

    def __init__(self, objects: ObjectCache) -> None:
        self.objects = objects
        self.base = json.loads((VECTOR / "expected-dataset.canonical.json").read_bytes())
        self.schema = (VECTOR / "source-schema.json").read_bytes()
        self.validator = load_validator("dataset-manifest")
        self.views: dict[str, list[dict[str, Any]]] = {}

    def _object(
        self, artifact_id: str, role: str, logical: bytes, *, gzipped: bool
    ) -> dict[str, Any]:
        data = gzip.compress(logical, mtime=0) if gzipped else logical
        digest = hashlib.sha256(data).hexdigest()
        self.objects.add(f"datasets/sha256/{digest}", data)
        return {
            "artifact_id": artifact_id,
            "role": role,
            "uri": f"s3://buoh-captura/datasets/sha256/{digest}",
            "media_type": "application/x-ndjson"
            if role not in ("quality_profile", "source_schema")
            else "application/json",
            "compression": "gzip" if gzipped else "none",
            "size_bytes": len(data),
            "object_bytes_sha256": digest,
            "logical_content_sha256": hashlib.sha256(logical).hexdigest(),
        }

    def dataset(
        self,
        sequence: str,
        log: int,
        first: int,
        last: int | None = None,
        *,
        roles: dict[str, list[list[dict[str, Any]]]] | None = None,
        profile: dict[str, Any] | None = None,
        profile_ref: ev.EvaluatorProfile | None = None,
        symbols: Iterable[str] = ("R_100",),
        batch: bool = True,
        event_from: float | None = None,
        event_to: float | None = None,
        edit: Callable[[dict[str, Any]], None] | None = None,
    ) -> DatasetRef:
        manifest = copy.deepcopy(self.base)
        number = _next()
        manifest["dataset_id"] = (
            "sha256:" + hashlib.sha256(f"{sequence}{number}".encode()).hexdigest()
        )
        core = manifest["manifest_core"]
        document = profile or {"profile_id": f"perfil-{sequence}", "symbol": "R_100"}
        profile_logical = canonical_json(document)
        objects = [
            self._object(
                "quality_profile:000000", "quality_profile", profile_logical, gzipped=False
            ),
            self._object("source_schema:000000", "source_schema", self.schema, gzipped=False),
        ]
        objects[1]["logical_content_sha256"] = self.base["storage_objects"][-1][
            "logical_content_sha256"
        ]
        artifacts = []
        # Como una publicación: cada rol de su core, vacío si no tiene registros.
        standard = BATCH_ROLES if batch else LIVE_ROLES
        given = roles or {}
        every = {role: given.get(role, [[]]) for role in standard} | given
        for role, parts in every.items():
            for index, records in enumerate(parts):
                logical = b"".join(canonical_json(record) + b"\n" for record in records)
                artifact_id = f"{role}:{index:06d}"
                objects.append(self._object(artifact_id, role, logical, gzipped=True))
                artifacts.append(
                    {
                        "artifact_id": artifact_id,
                        "role": role,
                        "segment_index": index,
                        "record_count": len(records),
                        "logical_content_sha256": hashlib.sha256(logical).hexdigest(),
                    }
                )
        reference = profile_ref or ev.EvaluatorProfile(
            id=document["profile_id"], sha256=hashlib.sha256(profile_logical).hexdigest()
        )
        core.update(
            schema_version="1.1.0" if batch else "1.0.0",
            market_tick_schema_version="1.1.0" if batch else "1.0.0",
            quality_profile_id=reference.id,
            quality_profile_sha256=reference.sha256,
            symbols=sorted(symbols),
            event_time_from_utc=None if event_from is None else _at(event_from),
            event_time_to_utc=None if event_to is None else _at(event_to),
            logical_artifacts=artifacts,
        )
        manifest["storage_objects"] = sorted(objects, key=lambda item: item["artifact_id"])
        if edit is not None:
            edit(manifest)
        assert self.validator.is_valid(manifest), self.validator.errors(manifest)
        data = canonical_json(manifest)
        digest = hashlib.sha256(data).hexdigest()
        key = f"datasets/manifests/{digest}.json"
        self.objects.add(key, data)
        return DatasetRef(
            dataset_id=manifest["dataset_id"],
            sequence=sequence,
            log_number=log,
            first_segment=first,
            last_segment=first if last is None else last,
            manifest_key=key,
            manifest_document_sha256=digest,
            manifest_object_bytes_sha256=digest,
        )

    def live(
        self,
        log: int,
        first: int,
        inputs: list[hs.HostInput],
        *,
        sequence: str = "R_100",
        profile: ev.EvaluatorProfile = LIVE_PROFILE,
    ) -> DatasetRef:
        """Un dataset de la captura y los eventos de su vista, que escribe `FakeBacktest`."""
        first_tick = next(item for item in inputs if isinstance(item, hs.ViewTickInput))
        ref = self.dataset(
            sequence,
            log,
            first,
            batch=False,
            profile_ref=profile,
            symbols=(first_tick.symbol,),
            event_from=(first_tick.source_time_ms - T0) / SECOND,
            event_to=(first_tick.source_time_ms - T0) / SECOND,
        )
        self.views[ref.dataset_id] = list(ds.view_events(inputs))
        return ref


class FakeBacktest:
    """`buoh-backtest`, que escribe la vista que el test le dio a cada dataset."""

    def __init__(self, folder: Path, publisher: Publisher, clock: Any) -> None:
        self.folder, self.publisher, self.clock = folder, publisher, clock
        self.failure: str | None = None
        self.jobs = 0
        for name in (vj.JOBS, vj.RUNNING, vj.RESULTS):
            (folder / name).mkdir(parents=True, exist_ok=True)

    def _write(self, events: list[dict[str, Any]]) -> list[dict[str, Any]]:
        if not events:
            return []
        parts = []
        for index, (data, ref) in enumerate(ds.view_parts(events)):
            (self.folder / vj.RESULTS / f"{ref.object_sha256}.ndjson.gz").write_bytes(data)
            parts.append(
                {
                    "part_index": index,
                    "row_count": ref.row_count,
                    "object_sha256": ref.object_sha256,
                    "object_bytes": len(data),
                    "logical_sha256": ref.logical_sha256,
                    "logical_bytes": len(gzip.decompress(data)),
                }
            )
        return parts

    def sleep(self, seconds: float) -> None:
        self.clock.now += int(seconds * 1000)
        for path in sorted((self.folder / vj.JOBS).iterdir()):
            job = json.loads(path.read_bytes())
            path.unlink()
            self.jobs += 1
            base: dict[str, Any] = {
                "schema_version": "1.0.0",
                "job_sha256": path.name.removesuffix(".json"),
            }
            if self.failure is not None:
                result: dict[str, Any] = {**base, "status": "failed", "error_code": self.failure}
                result.update(datasets=[], end_parts=None)
            else:
                datasets = []
                for dataset in job["datasets"]:
                    state = canonical_json({"after": dataset["dataset_id"]})
                    sha = hashlib.sha256(state).hexdigest()
                    (self.folder / vj.RESULTS / f"{sha}.estado.json").write_bytes(state)
                    datasets.append(
                        {
                            "dataset_id": dataset["dataset_id"],
                            "parts": self._write(self.publisher.views[dataset["dataset_id"]]),
                            "saved_sha256": sha,
                            "saved_bytes": len(state),
                        }
                    )
                end: list[Any] | None = None if job["next_log_first"] is None else []
                result = {**base, "status": "completed", "error_code": None}
                result.update(datasets=datasets, end_parts=end)
            (self.folder / vj.RESULTS / path.name).write_bytes(canonical_json(result))


class Clock:
    def __init__(self) -> None:
        self.now = 1_796_000_000_000

    def now_ms(self) -> int:
        return self.now


class Harness:
    def __init__(self, root: Path) -> None:
        self.cache = root / "cache"
        self.objects = ObjectCache(self.cache)
        self.publisher = Publisher(self.objects)
        self.clock = Clock()
        self.backtest = FakeBacktest(root / "encargos-vista", self.publisher, self.clock)
        self.waits = 0

    def loader(self) -> sr.SeriesLoader:
        return sr.SeriesLoader(
            cache_root=self.cache,
            jobs_folder=self.backtest.folder,
            version=VERSION,
            clock=self.clock,
            sleep=self.backtest.sleep,
        )

    def load(self, spec: dict[str, Any], *refs: DatasetRef) -> dict[str, Any]:
        def waited() -> None:
            self.waits += 1

        verified = tuple(VerifiedDataset(ref, ()) for ref in refs)
        return self.loader()(spec, {"search_id": "sha256:" + "0" * 64}, verified, waited)


@pytest.fixture
def harness(tmp_path: Path) -> Harness:
    return Harness(tmp_path)


def _spec(
    sequences: Iterable[str], *, symbol: str = "R_100", data: str = "ticks"
) -> dict[str, Any]:
    spec = ds.spec(days=2, train_days=1, symbol=symbol)
    spec["market"]["data"] = data
    for item in spec["series"]:
        if item["role"] != "r_100":
            item["sequences"] = sorted(sequences)
    return spec


def _view_tick(second: float, price: str, symbol: str = "R_100") -> hs.ViewTickInput:
    return hs.ViewTickInput(
        instant_ms=T0 + round(second * SECOND) + 40,
        symbol=symbol,
        price=price,
        source_time_ms=T0 + round(second * SECOND),
        origin="stream",
        place=ev.ObservationRef(symbol, 1, _observation()),
        after_unrecorded=False,
        profile=LIVE_PROFILE,
    )


def _health(second: float) -> hs.HealthInput:
    return hs.HealthInput(
        T0 + round(second * SECOND), ev.EvaluatorHealth("healthy", (), False, None)
    )


def _history_profile(end_second: int, symbol: str = "R_100") -> dict[str, Any]:
    return {
        "end_epoch": T0 // SECOND + end_second,
        "maximum_tick_gap_ms": 2000,
        "profile_id": "deriv_options-lotes-v1-historia-r_100",
        "symbol": symbol,
    }


def _place(ref: DatasetRef, record: dict[str, Any]) -> ev.ObservationRef:
    return ev.ObservationRef(ref.sequence, ref.log_number, record["observation_id"])


def _profile_of(harness: Harness, ref: DatasetRef) -> ev.EvaluatorProfile:
    core = json.loads(harness.objects.get(ref.manifest_key, 1 << 24))["manifest_core"]
    return ev.EvaluatorProfile(core["quality_profile_id"], core["quality_profile_sha256"])


def test_une_la_historia_la_vista_los_horarios_y_las_cotizaciones_como_apps_backtest(
    harness: Harness,
) -> None:
    ticks = [tick(0, "100.10"), tick(1, "100.20"), tick(4, "100.40"), tick(5, "100.50")]
    # Un tramo que termina justo en un tick llega después de él.
    hole, edge = gap(1, 3.5), gap(4, 5)
    history = harness.publisher.dataset(
        HISTORY,
        1,
        0,
        roles={"normalized_ticks": [ticks[:2], ticks[2:]], "quality_incidents": [[edge, hole]]},
        profile=_history_profile(6),
        event_from=0,
        event_to=5,
    )
    live_inputs: list[hs.HostInput] = [_health(7), _view_tick(7, "100.70"), _view_tick(8, "100.80")]
    live = harness.publisher.live(1, 0, live_inputs)
    # Los registros van por su recepción, aunque su observación vaya antes, y dos con la misma
    # recepción, por su observación.
    later_session = session(9, day=1)
    first_session, first_offer = session(0.5), offer(0.5)
    schedules = harness.publisher.dataset(
        SCHEDULES,
        1,
        0,
        roles={
            "trading_sessions": [[first_session, later_session]],
            "contract_offers": [[first_offer]],
        },
    )
    early, same, late = quote(2, "0.30"), quote(7, "0.31"), quote(9, "0.32")
    callput = callput_quote(8, "19.50")
    refused_early, refused_same = rejection(1.5), rejection(7)
    quotes = harness.publisher.dataset(
        QUOTES,
        1,
        0,
        roles={
            "contract_quotes": [[early, same], [callput, late]],
            "quality_incidents": [[refused_same, refused_early]],
        },
    )
    spec = _spec(["R_100", QUOTES, HISTORY, SCHEDULES])
    data = harness.load(spec, live, quotes, history, schedules)

    assert set(data) == {"market"}
    market = data["market"]
    history_profile = _profile_of(harness, history)
    assert (market.symbol, market.quality_profile_id, market.quality_profile_sha256) == (
        "R_100",
        spec["market"]["quality_profile_id"],
        spec["market"]["quality_profile_sha256"],
    )
    assert market.history_profile == history_profile
    assert isinstance(market.items, CachedSeries)

    def history_tick(record: dict[str, Any]) -> hs.HistoryTickInput:
        return hs.HistoryTickInput(
            "R_100",
            record["quote_decimal"],
            instant_ms(record["event_time_utc"]),
            _place(history, record),
            history_profile,
        )

    # La historia, con su tramo sin ticks antes del tick que lo sigue, y después la vista.
    expected_data: list[hs.HostInput] = [
        history_tick(ticks[0]),
        history_tick(ticks[1]),
        hs.UnrecordedInput("R_100", T0 + 1000, T0 + 3500),
        history_tick(ticks[2]),
        history_tick(ticks[3]),
        hs.UnrecordedInput("R_100", T0 + 4000, T0 + 5000),
        *live_inputs,
    ]
    expected_records: list[hs.HostInput] = [
        hs.SessionInput("R_100", T0 + 500, ds.iso(T0)[:10], ((T0, T0 + ds.DAY),)),
        hs.OfferInput("R_100", T0 + 500, tuple(first_offer["offers"])),
        hs.SessionInput(
            "R_100", T0 + 9000, ds.iso(T0 + ds.DAY)[:10], ((T0 + ds.DAY, T0 + 2 * ds.DAY),)
        ),
    ]
    # El primer horario y el primer contrato tienen la misma recepción: van por su observación.
    if first_offer["observation_id"] < first_session["observation_id"]:
        expected_records[0], expected_records[1] = expected_records[1], expected_records[0]

    def quoted(record: dict[str, Any]) -> hs.QuoteInput:
        return hs.QuoteInput(
            "R_100",
            instant_ms(record["received_at_utc"]),
            _place(quotes, record),
            hs.MultiplierQuoted("MULTUP", "100"),
            "10",
            record["commission_decimal"],
        )

    # Un rechazo va antes de la cotización recibida después que él; con la misma recepción, la
    # cotización va antes.
    expected_quotes: list[hs.HostInput] = [
        hs.RejectionInput("R_100", T0 + 1500, "MULTUP", "100"),
        quoted(early),
        quoted(same),
        hs.RejectionInput("R_100", T0 + 7000, "MULTUP", "100"),
        hs.QuoteInput(
            "R_100",
            instant_ms(callput["received_at_utc"]),
            _place(quotes, callput),
            hs.CallPutQuoted("CALL", 15, "m"),
            "10",
            "19.50",
        ),
        quoted(late),
    ]
    expected = list(hs.merge_host_inputs([expected_data, expected_records, expected_quotes]))
    assert list(market.items) == expected
    assert list(market.items) == expected
    assert list(market.items.records()) == [
        item.input for item in hs.merge_host_inputs([expected_records, expected_quotes])
    ]
    assert harness.backtest.jobs == 1
    assert harness.waits >= 1


def _records(harness: Harness) -> tuple[DatasetRef, DatasetRef]:
    """Los horarios y las cotizaciones de una serie, con lo mínimo."""
    schedules = harness.publisher.dataset(
        SCHEDULES, 1, 0, roles={"trading_sessions": [[session(0.5)]]}
    )
    quotes = harness.publisher.dataset(QUOTES, 1, 0, roles={"contract_quotes": [[quote(2, "0.3")]]})
    return schedules, quotes


def _history(harness: Harness, **overrides: Any) -> DatasetRef:
    options: dict[str, Any] = {
        "roles": {"normalized_ticks": [[tick(0, "100.10"), tick(5, "100.50")]]},
        "profile": _history_profile(6),
        "event_from": 0,
        "event_to": 5,
    }
    options.update(overrides)
    return harness.publisher.dataset(HISTORY, 1, 0, **options)


def _live(harness: Harness, second: float = 7, **options: Any) -> DatasetRef:
    return harness.publisher.live(1, 0, [_view_tick(second, "100.70")], **options)


TICK_SEQUENCES: Final = ["R_100", QUOTES, HISTORY, SCHEDULES]


def test_una_serie_de_ticks_solo_con_la_historia_no_pide_la_vista(harness: Harness) -> None:
    """La de una entrada de la agenda con final fijo dentro de la historia (ADR-0023 §14,
    precisión de la búsqueda con final fijo): sin la captura en vivo, la serie son los ticks de la
    historia y los registros de los lotes, y no hay encargo de la vista."""
    schedules, quotes = _records(harness)
    history = _history(harness)
    data = harness.load(_spec([QUOTES, HISTORY, SCHEDULES]), quotes, history, schedules)

    assert set(data) == {"market"}
    market = data["market"]
    assert market.history_profile == _profile_of(harness, history)
    items = [item.input for item in market.items]
    ticks = [item for item in items if isinstance(item, hs.HistoryTickInput)]
    assert [(item.price, item.source_time_ms) for item in ticks] == [
        ("100.10", T0),
        ("100.50", T0 + 5 * SECOND),
    ]
    assert not any(isinstance(item, hs.ViewTickInput) for item in items)
    assert [item.kind for item in market.items.records()] == ["session", "quote"]
    assert harness.backtest.jobs == 0


def test_los_horarios_con_el_perfil_v2_y_las_reglas_6_0_0_se_leen_como_los_del_v1(
    harness: Harness,
) -> None:
    """Precisión del PR del catálogo de los horarios en ADR-0012 §7: los datasets de los horarios de
    un log nuevo llevan el perfil v2 y las reglas 6.0.0, con sus incidencias en el esquema 3.0.0. El
    motor no mira la versión de las reglas de los lotes: da sus horarios como los del log anterior,
    con el v1, en la misma serie, y cada manifiesto y cada incidencia pasan su JSON Schema."""
    symbols = ["R_100", "frxXAUUSD"]
    v1 = {
        "days_ahead": 1,
        "profile_id": "deriv_options-lotes-v1-horarios",
        "quality_rule_version": "4.0.0",
        "source": "deriv_options",
        "symbols": symbols,
    }
    v2 = v1 | {"profile_id": "deriv_options-lotes-v2-horarios", "quality_rule_version": "6.0.0"}

    def rules(version: str) -> Callable[[dict[str, Any]], None]:
        def edit(manifest: dict[str, Any]) -> None:
            manifest["manifest_core"].update(
                incident_schema_version="3.0.0",
                normalizer_version=version,
                quality_rule_version=version,
            )

        return edit

    def unknown_day(observed: float, version: str) -> dict[str, Any]:
        return {
            "schema_version": "3.0.0",
            "incident_id": "sha256:" + hashlib.sha256(str(_next()).encode()).hexdigest(),
            "severity": "error",
            "quality_rule_version": version,
            "source": "deriv_options",
            "observed_at_utc": _at(observed),
            "observed_ref": _observation(),
            "related_refs": [],
            "incident_type": "invalid_source_frame",
            "symbol": None,
            "evidence": {"raw_payload_sha256": RAW, "reason": "trading_date_unknown"},
        }

    before = harness.publisher.dataset(
        SCHEDULES,
        1,
        0,
        roles={
            "trading_sessions": [[session(0.5)]],
            "quality_incidents": [[unknown_day(0.6, "4.0.0")]],
        },
        profile=v1,
        edit=rules("4.0.0"),
    )
    after = harness.publisher.dataset(
        SCHEDULES,
        2,
        0,
        roles={
            "trading_sessions": [[session(1.5, day=1)]],
            "quality_incidents": [[unknown_day(1.6, "6.0.0")]],
        },
        profile=v2,
        edit=rules("6.0.0"),
    )
    quotes = harness.publisher.dataset(QUOTES, 1, 0, roles={"contract_quotes": [[quote(2, "0.3")]]})
    history = _history(harness)
    market = harness.load(_spec([QUOTES, HISTORY, SCHEDULES]), quotes, history, before, after)[
        "market"
    ]
    sessions = [item for item in market.items.records() if isinstance(item, hs.SessionInput)]
    # Una sesión de cada dataset: la del día 0, del v1, y la del día 1, del v2.
    assert [(item.date, item.received_at_ms) for item in sessions] == [
        (ds.iso(T0)[:10], T0 + SECOND // 2),
        (ds.iso(T0 + ds.DAY)[:10], T0 + 3 * SECOND // 2),
    ]


def test_lo_ya_leido_de_los_lotes_y_la_vista_sale_de_la_cache(harness: Harness) -> None:
    schedules, quotes = _records(harness)
    history, live = _history(harness), _live(harness)
    spec = _spec(TICK_SEQUENCES)
    first = list(harness.load(spec, live, quotes, history, schedules)["market"].items)
    # Sin los objetos de las partes de los lotes, que ya están en sus arrays, ni otro encargo.
    for ref in (history, quotes):
        manifest = json.loads(harness.objects.get(ref.manifest_key, 1 << 24))
        for entry in manifest["storage_objects"]:
            if entry["role"] in ("normalized_ticks", "contract_quotes"):
                harness.objects.path(entry["uri"].split("/", 3)[3]).unlink(missing_ok=True)
    again = list(harness.load(spec, live, quotes, history, schedules)["market"].items)
    assert again == first
    assert harness.backtest.jobs == 1
    assert any(isinstance(item.input, hs.HistoryTickInput) for item in again)
    assert any(isinstance(item.input, hs.QuoteInput) for item in again)


def _wrong_count(manifest: dict[str, Any]) -> None:
    for artifact in manifest["manifest_core"]["logical_artifacts"]:
        if artifact["role"] == "contract_quotes":
            artifact["record_count"] += 1


def _wrong_logical(manifest: dict[str, Any]) -> None:
    for entry in manifest["storage_objects"]:
        if entry["role"] == "trading_sessions":
            entry["logical_content_sha256"] = "f" * 64


def test_un_dataset_de_los_lotes_que_no_se_lee_queda_fuera_con_su_codigo(harness: Harness) -> None:
    history, live = _history(harness), _live(harness)
    schedules = harness.publisher.dataset(
        SCHEDULES, 1, 0, roles={"trading_sessions": [[session(0.5)]]}, edit=_wrong_logical
    )
    quotes = harness.publisher.dataset(
        QUOTES, 1, 0, roles={"contract_quotes": [[quote(2, "0.3")]]}, edit=_wrong_count
    )
    # Un objeto que ya no está en la caché.
    manifest = json.loads(harness.objects.get(history.manifest_key, 1 << 24))
    (ticks,) = (item for item in manifest["storage_objects"] if item["role"] == "normalized_ticks")
    harness.objects.path(ticks["uri"].split("/", 3)[3]).unlink()
    # Primero lo que se lee antes de comprobar la serie: los horarios.
    with pytest.raises(sr.SeriesExclusionError) as raised:
        harness.load(_spec(TICK_SEQUENCES), live, quotes, history, schedules)
    assert raised.value.exclusions == (DatasetExclusion(schedules.dataset_id, "record_invalid"),)
    # Después, las partes de muchas filas, todas juntas.
    good, _quotes = _records(harness)
    with pytest.raises(sr.SeriesExclusionError) as raised:
        harness.load(_spec(TICK_SEQUENCES), live, quotes, history, good)
    assert sorted(raised.value.exclusions, key=lambda item: item.dataset_id) == sorted(
        [
            DatasetExclusion(quotes.dataset_id, "record_invalid"),
            DatasetExclusion(history.dataset_id, "object_missing"),
        ],
        key=lambda item: item.dataset_id,
    )
    # No pidió la vista.
    assert harness.backtest.jobs == 0


def test_una_parte_ya_en_la_cache_vale_solo_para_el_manifiesto_que_la_describe(
    harness: Harness,
) -> None:
    schedules, quotes = _records(harness)
    live = _live(harness)
    spec = _spec(["R_100", QUOTES, SCHEDULES])
    harness.load(spec, live, quotes, schedules)
    # Otro manifiesto que apunta al mismo objeto con otro número de registros.
    manifest = json.loads(harness.objects.get(quotes.manifest_key, 1 << 24))
    (entry,) = (item for item in manifest["storage_objects"] if item["role"] == "contract_quotes")

    def same_object(other: dict[str, Any]) -> None:
        for item in other["storage_objects"]:
            if item["role"] == "contract_quotes":
                item.update(
                    {key: entry[key] for key in ("uri", "size_bytes", "object_bytes_sha256")}
                )
                item["logical_content_sha256"] = entry["logical_content_sha256"]
        for artifact in other["manifest_core"]["logical_artifacts"]:
            if artifact["role"] == "contract_quotes":
                artifact.update(
                    record_count=2, logical_content_sha256=entry["logical_content_sha256"]
                )

    other = harness.publisher.dataset(
        QUOTES, 1, 0, roles={"contract_quotes": [[quote(5, "0.9")]]}, edit=same_object
    )
    with pytest.raises(sr.SeriesExclusionError) as raised:
        harness.load(spec, live, other, schedules)
    assert raised.value.exclusions == (DatasetExclusion(other.dataset_id, "record_invalid"),)


def test_un_perfil_de_la_historia_que_no_se_lee_deja_fuera_su_dataset(harness: Harness) -> None:
    schedules, quotes = _records(harness)
    history, live = _history(harness), _live(harness)
    manifest = json.loads(harness.objects.get(history.manifest_key, 1 << 24))
    (entry,) = (item for item in manifest["storage_objects"] if item["role"] == "quality_profile")
    harness.objects.path(entry["uri"].split("/", 3)[3]).unlink()
    with pytest.raises(sr.SeriesExclusionError) as raised:
        harness.load(_spec(TICK_SEQUENCES), live, quotes, history, schedules)
    assert raised.value.exclusions == (DatasetExclusion(history.dataset_id, "object_missing"),)


@pytest.mark.parametrize(
    "line",
    [
        b'{"not":"a contract"}\n',
        # Una cotización válida, pero no en JCS.
        json.dumps(quote(3, "0.3")).encode() + b"\n",
        b"\xff\n",
    ],
    ids=["otro-contrato", "no-jcs", "no-utf8"],
)
def test_una_linea_que_no_es_su_contrato_en_jcs_deja_fuera_su_dataset(
    harness: Harness, line: bytes
) -> None:
    history, live = _history(harness), _live(harness)
    schedules, _quotes = _records(harness)
    logical = canonical_json(quote(2, "0.3")) + b"\n" + line

    def broken(manifest: dict[str, Any]) -> None:
        data = gzip.compress(logical, mtime=0)
        digest = hashlib.sha256(data).hexdigest()
        harness.objects.add(f"datasets/sha256/{digest}", data)
        for entry in manifest["storage_objects"]:
            if entry["role"] == "contract_quotes":
                entry.update(
                    uri=f"s3://buoh-captura/datasets/sha256/{digest}",
                    size_bytes=len(data),
                    object_bytes_sha256=digest,
                    logical_content_sha256=hashlib.sha256(logical).hexdigest(),
                )
        for artifact in manifest["manifest_core"]["logical_artifacts"]:
            if artifact["role"] == "contract_quotes":
                artifact.update(
                    record_count=2, logical_content_sha256=hashlib.sha256(logical).hexdigest()
                )

    quotes = harness.publisher.dataset(
        QUOTES, 1, 0, roles={"contract_quotes": [[quote(2, "0.3")]]}, edit=broken
    )
    with pytest.raises(sr.SeriesExclusionError) as raised:
        harness.load(_spec(TICK_SEQUENCES), live, quotes, history, schedules)
    assert raised.value.exclusions == (DatasetExclusion(quotes.dataset_id, "record_invalid"),)


def _artifact_logical(manifest: dict[str, Any]) -> None:
    for artifact in manifest["manifest_core"]["logical_artifacts"]:
        if artifact["role"] == "contract_quotes":
            artifact["logical_content_sha256"] = "f" * 64


def _object_logical(manifest: dict[str, Any]) -> None:
    for entry in manifest["storage_objects"]:
        if entry["role"] == "contract_quotes":
            entry["logical_content_sha256"] = "f" * 64


def _size(manifest: dict[str, Any]) -> None:
    for entry in manifest["storage_objects"]:
        if entry["role"] == "contract_quotes":
            entry["size_bytes"] += 1


def _object_sha(manifest: dict[str, Any]) -> None:
    for entry in manifest["storage_objects"]:
        if entry["role"] == "contract_quotes":
            entry["object_bytes_sha256"] = "f" * 64
            entry["uri"] = "s3://buoh-captura/datasets/sha256/" + "f" * 64


@pytest.mark.parametrize(
    ("edit", "code"),
    [
        (_wrong_count, "record_invalid"),
        (_artifact_logical, "record_invalid"),
        (_object_logical, "record_invalid"),
        (_size, "object_hash_mismatch"),
        (_object_sha, "object_missing"),
    ],
    ids=["filas", "hash-del-artefacto", "hash-del-objeto", "tamano", "otro-objeto"],
)
def test_una_parte_que_no_es_la_de_su_manifiesto_deja_fuera_su_dataset(
    harness: Harness, edit: Callable[[dict[str, Any]], None], code: ExclusionCode
) -> None:
    schedules, _quotes = _records(harness)
    live = _live(harness)
    quotes = harness.publisher.dataset(
        QUOTES, 1, 0, roles={"contract_quotes": [[quote(2, "0.3")]]}, edit=edit
    )
    with pytest.raises(sr.SeriesExclusionError) as raised:
        harness.load(_spec(["R_100", QUOTES, SCHEDULES]), live, quotes, schedules)
    assert raised.value.exclusions == (DatasetExclusion(quotes.dataset_id, code),)


def test_un_perfil_que_no_es_el_de_la_serie_no_se_soporta(harness: Harness) -> None:
    schedules, quotes = _records(harness)
    # Ningún dataset de datos tiene el símbolo de la serie.
    elsewhere = harness.publisher.live(1, 0, [_view_tick(7, "100.70", "R_50")])
    with pytest.raises(sr.SeriesError) as raised:
        harness.load(_spec(["R_100", QUOTES, SCHEDULES]), elsewhere, quotes, schedules)
    assert raised.value.code == "profile_not_supported"
    history = _history(harness)
    other = _live(harness, profile=ev.EvaluatorProfile("otro", ds.PROFILE_SHA))
    with pytest.raises(sr.SeriesError) as raised:
        harness.load(_spec(TICK_SEQUENCES), other, quotes, history, schedules)
    assert raised.value.code == "profile_not_supported"
    # Dos datasets de la historia con perfiles distintos.
    first = _history(harness, profile=_history_profile(6) | {"profile_id": "a"}, event_to=0)
    second = harness.publisher.dataset(
        HISTORY,
        1,
        1,
        roles={"normalized_ticks": [[tick(5, "100.50")]]},
        profile=_history_profile(6) | {"profile_id": "b"},
        event_from=5,
        event_to=5,
    )
    with pytest.raises(sr.SeriesError) as raised:
        harness.load(_spec(TICK_SEQUENCES), _live(harness), quotes, first, second, schedules)
    assert raised.value.code == "profile_not_supported"
    assert harness.backtest.jobs == 0


@pytest.mark.parametrize(
    ("live_second", "ticks", "gaps", "joined"),
    [
        (7, [0, 5], [], True),
        (8, [0, 5], [], False),
        (7, [0, 7], [], False),
        (7, [0, 2], [], False),
        (7, [0, 4], [], False),
        (7, [0, 4, 5], [], True),
        (7, [0, 2], [(2, 6)], True),
        (7, [0, 2], [(2, 5)], False),
    ],
    ids=[
        "sigue",
        "no-en-el-segundo-siguiente",
        "ticks-despues-del-final",
        "cola-sin-publicar",
        "cola-del-umbral",
        "cola-bajo-el-umbral",
        "tramo-sin-ticks-hasta-el-final",
        "tramo-que-no-llega",
    ],
)
def test_la_historia_llega_hasta_el_primer_tick_en_vivo(
    harness: Harness,
    live_second: int,
    ticks: list[int],
    gaps: list[tuple[int, int]],
    joined: bool,
) -> None:
    schedules, quotes = _records(harness)
    history = _history(
        harness,
        roles={
            "normalized_ticks": [[tick(second, "100.10") for second in ticks]],
            "quality_incidents": [[gap(start, end) for start, end in gaps]],
        },
        event_to=ticks[-1],
    )
    live = _live(harness, live_second)
    if joined:
        harness.load(_spec(TICK_SEQUENCES), live, quotes, history, schedules)
        return
    with pytest.raises(sr.SeriesError) as raised:
        harness.load(_spec(TICK_SEQUENCES), live, quotes, history, schedules)
    assert raised.value.code == "series_not_contiguous"


def test_la_forma_de_la_serie_es_la_de_apps_backtest(harness: Harness) -> None:
    schedules, quotes = _records(harness)
    live = _live(harness)
    spec = _spec(["R_100", QUOTES, SCHEDULES])
    harness.load(spec, live, quotes, schedules)
    # Un dataset que no sigue al anterior en su log.
    after = harness.publisher.live(1, 2, [_view_tick(9, "100.90")])
    # Los registros que no empiezan en su log 1.
    later_quotes = harness.publisher.dataset(
        QUOTES, 2, 0, roles={"contract_quotes": [[quote(2, "0.3")]]}
    )
    # Lo que sigue a la historia en otro log que el 1.
    second_log = harness.publisher.live(2, 0, [_view_tick(7, "100.70")])
    cases: list[tuple[dict[str, Any], tuple[DatasetRef, ...]]] = [
        (spec, (live, after, quotes, schedules)),
        (_spec(["R_100", QUOTES]), (live, quotes)),
        (spec, (live, later_quotes, schedules)),
        (_spec(TICK_SEQUENCES), (second_log, quotes, _history(harness), schedules)),
        (_spec(["R_100", QUOTES, "lotes_otros", SCHEDULES]), (live, quotes, schedules)),
    ]
    for case_spec, refs in cases:
        with pytest.raises(sr.SeriesError) as raised:
            harness.load(case_spec, *refs)
        assert raised.value.code == "series_not_contiguous"


@pytest.mark.parametrize("code", ["out_of_memory", "timeout", "log_not_derivable"])
def test_un_encargo_de_la_vista_que_falla_da_su_codigo(harness: Harness, code: str) -> None:
    schedules, quotes = _records(harness)
    live = _live(harness)
    harness.backtest.failure = code
    with pytest.raises(sr.SeriesError) as raised:
        harness.load(_spec(["R_100", QUOTES, SCHEDULES]), live, quotes, schedules)
    assert raised.value.code == code


def test_con_el_oro_arma_tambien_la_serie_de_r_100_con_su_perfil(harness: Harness) -> None:
    gold = ev.EvaluatorProfile("sintetico-frxxauusd", ds.PROFILE_SHA)
    r100 = ev.EvaluatorProfile("deriv_options-publication-v1-R_100", "cd" * 32)
    schedules = harness.publisher.dataset(
        SCHEDULES,
        1,
        0,
        roles={"trading_sessions": [[session(0.5), session(0.5, symbol="frxXAUUSD")]]},
        symbols=("R_100", "frxXAUUSD"),
    )
    quotes = harness.publisher.dataset(
        QUOTES,
        1,
        0,
        roles={"contract_quotes": [[quote(2, "0.3"), quote(2, "0.4", symbol="frxXAUUSD")]]},
        symbols=("R_100", "frxXAUUSD"),
    )
    gold_live = harness.publisher.live(
        1, 0, [_view_tick(7, "2650.10", "frxXAUUSD")], sequence="frxXAUUSD", profile=gold
    )
    r100_live = harness.publisher.live(1, 0, [_view_tick(8, "100.80")], profile=r100)
    spec = ds.spec(days=2, train_days=1, symbol="frxXAUUSD")
    data = harness.load(spec, gold_live, r100_live, quotes, schedules)
    assert set(data) == {"market", "r_100"}
    market, control = data["market"], data["r_100"]
    assert (market.symbol, market.quality_profile_id) == ("frxXAUUSD", "sintetico-frxxauusd")
    assert (control.symbol, control.quality_profile_id, control.quality_profile_sha256) == (
        "R_100",
        r100.id,
        r100.sha256,
    )
    ticks = [item.input for item in control.items if isinstance(item.input, hs.ViewTickInput)]
    assert [item.symbol for item in ticks] == ["R_100"]
    # Los registros de los lotes son los mismos en las dos: los de todos sus mercados.
    assert list(market.items.records()) == list(control.items.records())
    assert harness.backtest.jobs == 2


def test_con_velas_une_las_de_la_historia_y_despues_las_de_lotes_velas(harness: Harness) -> None:
    schedules, quotes = _records(harness)
    velas = ev.EvaluatorProfile("deriv_options-lotes-v1-velas", "ef" * 32)
    later = harness.publisher.dataset(
        "lotes_velas",
        1,
        0,
        roles={"market_candles": [[candle(2, "100.20")]]},
        profile_ref=velas,
    )
    early = harness.publisher.dataset(
        "lotes_historia_velas",
        1,
        0,
        roles={"market_candles": [[candle(0, "100.00"), candle(1, "100.10")]]},
    )
    spec = _spec([QUOTES, "lotes_historia_velas", SCHEDULES, "lotes_velas"], data="deriv_candles")
    spec["market"].update(quality_profile_id=velas.id, quality_profile_sha256=velas.sha256)
    data = harness.load(spec, later, early, quotes, schedules)
    market = data["market"]
    candles = [item.input for item in market.items if isinstance(item.input, hs.DerivCandleInput)]
    assert [(item.close, item.history, item.place.sequence) for item in candles] == [
        ("100.00", True, "lotes_historia_velas"),
        ("100.10", True, "lotes_historia_velas"),
        ("100.20", False, "lotes_velas"),
    ]
    assert market.history_profile == _profile_of(harness, early)
    assert candles[-1].profile == velas
    assert harness.backtest.jobs == 0


def test_la_historia_de_los_horarios_es_una_secuencia_de_registros_desde_su_log_1() -> None:
    """La historia de los horarios que faltan entra en la serie como `lotes_horarios`, con sus
    horarios (precisión del PR de los horarios que faltan de ADR-0021 §9)."""

    def ref(sequence: str, log: int, first: int) -> DatasetRef:
        digest = hashlib.sha256(f"{sequence}/{log}/{first}".encode()).hexdigest()
        return DatasetRef(
            dataset_id="sha256:" + digest,
            sequence=sequence,
            log_number=log,
            first_segment=first,
            last_segment=first,
            manifest_key=f"datasets/manifests/{digest}.json",
            manifest_document_sha256=digest,
            manifest_object_bytes_sha256=digest,
        )

    names = ["R_100", "lotes_cotizaciones", "lotes_historia_horarios", "lotes_horarios"]
    datasets = {name: (ref(name, 1, 0),) for name in names}
    layout = sr.series_layout(names, datasets)
    assert [(item.name, item.data) for item in layout] == [
        ("R_100", "live_ticks"),
        ("lotes_cotizaciones", "records"),
        ("lotes_historia_horarios", "records"),
        ("lotes_horarios", "records"),
    ]
    later = {**datasets, "lotes_historia_horarios": (ref("lotes_historia_horarios", 2, 0),)}
    with pytest.raises(sr.SeriesError, match="series_not_contiguous"):
        sr.series_layout(names, later)


# Los perfiles de publicación v1 y v2 del mismo símbolo, equivalentes (ADR-0031 §6), como
# `apps/backtest/test/profile.test.ts`.
_PROFILE_GROUPS: Final = [
    [ev.EvaluatorProfile(**item) for item in group]
    for group in read_json("strategy-host/v1", "profiles.json")["groups"]
]
_R100_V1, _R100_V2 = _PROFILE_GROUPS[0]
_GOLD_V2 = _PROFILE_GROUPS[1][1]


def _live_layout(
    profiles: tuple[ev.EvaluatorProfile, ...],
) -> tuple[tuple[sr.SeriesSequence, ...], dict[str, Any]]:
    refs = tuple(
        DatasetRef(f"sha256:{index}", "R_100", index + 1, 0, 0, "m", "a" * 64, "b" * 64)
        for index in range(len(profiles))
    )
    layout = (sr.SeriesSequence("R_100", "live_ticks", "R_100", tuple((ref,) for ref in refs)),)
    lives = {
        ref.dataset_id: sr._Live(profile=profile, symbols=("R_100",), first_event_ms=None)
        for ref, profile in zip(refs, profiles, strict=True)
    }
    return layout, lives


def _declaring(profile: ev.EvaluatorProfile) -> dict[str, Any]:
    return {
        "market": {
            "data": "ticks",
            "quality_profile_id": profile.id,
            "quality_profile_sha256": profile.sha256,
        }
    }


def test_una_serie_con_logs_v1_y_v2_del_simbolo_se_soporta() -> None:
    layout, lives = _live_layout((_R100_V1, _R100_V2, _R100_V1))
    for declared in (_R100_V1, _R100_V2):
        assert sr.SeriesLoader._profiles(
            _declaring(declared), "market", "R_100", layout, batches={}, lives=lives
        ) == (declared, None)
    # La serie de R_100 de una búsqueda del oro declara el perfil de su primer dataset en vivo.
    assert sr.SeriesLoader._profiles(
        _declaring(_GOLD_V2), "r_100", "R_100", layout, batches={}, lives=lives
    ) == (_R100_V1, None)


def test_una_serie_con_un_log_de_otro_perfil_no_se_soporta() -> None:
    for other in (_GOLD_V2, ev.EvaluatorProfile(_R100_V2.id, "ef" * 32)):
        layout, lives = _live_layout((_R100_V1, other))
        for role in ("market", "r_100"):
            with pytest.raises(sr.SeriesError) as raised:
                sr.SeriesLoader._profiles(
                    _declaring(_R100_V1), role, "R_100", layout, batches={}, lives=lives
                )
            assert raised.value.code == "profile_not_supported"
