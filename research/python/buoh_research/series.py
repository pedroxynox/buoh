"""Las series de una búsqueda desde la caché del motor (ADR-0023 §3 y §4; ADR-0024 §4 y §9; PR 5b
de ADR-0023 §14).

`SeriesLoader` es el `view_loader` del ciclo (`buoh_research.cycle`): con los datasets del conjunto
de la búsqueda ya verificados en la caché de los objetos (`buoh_research.datasets`), arma la serie
del mercado y, en una búsqueda de ticks del oro, la de R_100, como `apps/backtest` arma la de un
backtest con el mismo conjunto (`checkSeries`, `readSeriesPrelude` y sus tres fuentes):

1. la forma de cada serie, sin leer nada (`seriesLayout`): sus secuencias son de buoh, cada dataset
   sigue al anterior, en su log desde el segmento 0 o en el log siguiente, los registros empiezan
   en su log 1, hay datos de una sola clase y un solo símbolo, con las cotizaciones y los horarios,
   y lo que sigue a la historia empieza en su log 1. Lo demás es `series_not_contiguous`;
2. los datasets de los lotes, de uno en uno (`buoh_research.batch`): los ticks de la historia, las
   velas y las cotizaciones pasan, comprobados, a los arrays de la caché (`SeriesCache`), una sola
   vez por objeto; los horarios, los contratos, los tramos sin ticks y los rechazos quedan en
   memoria, que son pocos. Un dataset que no se puede leer queda fuera, con su código
   (`SeriesExclusionError`), como uno que no pasa `fetch_datasets`;
3. el perfil de cada serie (`checkProfile`): los datasets de la historia, todos con el mismo, que es
   equivalente; los demás, el que declara la serie o uno de publicación equivalente, el v1 o el v2
   del mismo símbolo (ADR-0031 §6), y el que declara, en la del mercado, es el de la
   especificación y en la de R_100 el de sus datasets de la captura; y la historia de ticks llega
   hasta el primer tick en vivo (`checkHistoryJoin`). Lo demás es `profile_not_supported` o
   `series_not_contiguous`;
4. la vista de cada secuencia de la captura, con el encargo de la vista (`buoh_research.view_jobs`,
   PR 5a), que puede esperar horas: `on_wait` deja que el ciclo escriba su estado.

Lo que impide armar una serie, salvo un dataset que queda fuera, es `SeriesError` con su código: el
de un encargo que falló o uno de las comprobaciones de `apps/backtest`. La búsqueda no corre con
una serie que la réplica rechazaría.
"""

import itertools
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Final, Literal, TypeGuard

from buoh_research import batch as bt
from buoh_research import evaluator as ev
from buoh_research import host as hs
from buoh_research import search as se
from buoh_research.cache import BatchDataset, BatchInput, CachedSeries, DatasetView, SeriesCache
from buoh_research.datasets import DatasetExclusion, DatasetRef, ObjectCache, VerifiedDataset
from buoh_research.service import Clock
from buoh_research.view import instant_ms
from buoh_research.view_jobs import ViewJobError, ViewJobs

type SequenceData = Literal["candles", "history_ticks", "live_ticks", "records"]

#: Las secuencias de buoh que puede usar una serie, con su clase y, en las de ticks, su símbolo,
#: como `BACKTEST_SEQUENCES` de `apps/backtest/src/series.ts`.
SEQUENCES: Final[Mapping[str, tuple[SequenceData, str | None]]] = {
    "R_100": ("live_ticks", "R_100"),
    "frxXAUUSD": ("live_ticks", "frxXAUUSD"),
    "lotes_cotizaciones": ("records", None),
    "lotes_historia_frxxauusd": ("history_ticks", "frxXAUUSD"),
    "lotes_historia_horarios": ("records", None),
    "lotes_historia_horarios_b": ("records", None),
    "lotes_historia_r_100": ("history_ticks", "R_100"),
    "lotes_historia_velas": ("candles", None),
    "lotes_horarios": ("records", None),
    "lotes_velas": ("candles", None),
}
RECORD_SEQUENCES: Final = ("lotes_cotizaciones", "lotes_horarios")
QUOTES_SEQUENCE: Final = "lotes_cotizaciones"
CANDLE_HISTORY: Final = "lotes_historia_velas"
_SECOND_MS: Final = 1000


class SeriesError(Exception):
    """Una serie que no se puede armar, con su código: el de `apps/backtest` o el del encargo de la
    vista que falló (`RESEARCH_VIEW_JOB_ERRORS`)."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code: Final = code


class SeriesExclusionError(Exception):
    """Unos datasets de los lotes que no se pueden leer: quedan fuera, con su código."""

    def __init__(self, exclusions: tuple[DatasetExclusion, ...]) -> None:
        super().__init__(", ".join(item.code for item in exclusions))
        self.exclusions: Final = exclusions


@dataclass(frozen=True, slots=True)
class SeriesSequence:
    """Una secuencia de una serie, con su clase, su símbolo y sus logs, cada uno con sus datasets
    en orden."""

    name: str
    data: SequenceData
    symbol: str | None
    logs: tuple[tuple[DatasetRef, ...], ...]

    def datasets(self) -> Iterable[DatasetRef]:
        return itertools.chain.from_iterable(self.logs)


def _logs(name: str, refs: Sequence[DatasetRef]) -> tuple[tuple[DatasetRef, ...], ...]:
    """Los logs de una secuencia: cada uno desde su segmento 0, seguidos y sin repetir ninguno."""
    logs: list[list[DatasetRef]] = []
    previous: DatasetRef | None = None
    for ref in refs:
        if ref.sequence != name or ref.log_number < 1 or ref.first_segment < 0:
            raise SeriesError("series_not_contiguous")
        if ref.last_segment < ref.first_segment:
            raise SeriesError("series_not_contiguous")
        same_log = (
            previous is not None
            and ref.log_number == previous.log_number
            and ref.first_segment == previous.last_segment + 1
        )
        next_log = ref.first_segment == 0 and (
            previous is None or ref.log_number == previous.log_number + 1
        )
        if not same_log and not next_log:
            raise SeriesError("series_not_contiguous")
        if next_log:
            logs.append([ref])
        else:
            logs[-1].append(ref)
        previous = ref
    return tuple(tuple(log) for log in logs)


def series_layout(
    sequences: Sequence[str], datasets: Mapping[str, Sequence[DatasetRef]]
) -> tuple[SeriesSequence, ...]:
    """La forma de una serie con sus secuencias, en su orden, y los datasets de cada una en el del
    conjunto, como `seriesLayout` de `apps/backtest`."""
    layout: list[SeriesSequence] = []
    for name in sequences:
        known = SEQUENCES.get(name)
        if known is None:
            raise SeriesError("series_not_contiguous")
        data, symbol = known
        logs = _logs(name, datasets.get(name, ()))
        if data == "records" and (not logs or logs[0][0].log_number != 1):
            raise SeriesError("series_not_contiguous")
        layout.append(SeriesSequence(name, data, symbol, logs))
    data_sequences = [item for item in layout if item.data != "records"]
    names = {item.name for item in layout}
    # Las velas no tienen símbolo en la tabla: con ticks, la serie tendría dos.
    if (
        not data_sequences
        or len({item.symbol for item in data_sequences}) != 1
        or any(name not in names for name in RECORD_SEQUENCES)
    ):
        raise SeriesError("series_not_contiguous")
    history = next(
        (
            item
            for item in data_sequences
            if item.data == "history_ticks" or item.name == CANDLE_HISTORY
        ),
        None,
    )
    after = next((item for item in data_sequences if item is not history), None)
    if (
        history is not None
        and after is not None
        and (not after.logs or after.logs[0][0].log_number != 1)
    ):
        raise SeriesError("series_not_contiguous")
    return tuple(layout)


@dataclass(slots=True)
class _Batch:
    """Lo que el motor guarda de un dataset de los lotes al leerlo: poco, nunca su manifiesto."""

    profile: ev.EvaluatorProfile
    symbols: tuple[str, ...]
    last_event_ms: int | None
    parts: tuple[str, ...]
    between: tuple[hs.UnrecordedInput | hs.RejectionInput, ...]
    records: tuple[tuple[tuple[str, str, str], hs.HostInput], ...]


@dataclass(frozen=True, slots=True)
class _Live:
    profile: ev.EvaluatorProfile
    symbols: tuple[str, ...]
    first_event_ms: int | None


def _manifest_time(core: Mapping[str, Any], name: str) -> int | None:
    value = core.get(name)
    return None if value is None else instant_ms(value)


def _record_key(record: Mapping[str, Any]) -> tuple[str, str, str]:
    """El orden de los registros de los lotes: su recepción, su observación y su símbolo."""
    return record["received_at_utc"], record["observation_id"], record["symbol"]


@dataclass
class SeriesLoader:
    """El `view_loader` del ciclo: la caché del motor en `cache_root`, la de `ObjectCache` y
    `SeriesCache`, y los encargos de la vista en `jobs_folder`, con `version`, el commit de la
    versión del motor que corre (`ViewJobs`)."""

    cache_root: Path
    jobs_folder: Path
    version: str
    clock: Clock
    sleep: Callable[[float], None]

    objects: ObjectCache = field(init=False)
    series: SeriesCache = field(init=False)

    def __post_init__(self) -> None:
        self.objects = ObjectCache(self.cache_root)
        self.series = SeriesCache(self.cache_root)

    def __call__(
        self,
        spec: Mapping[str, Any],
        registration: Mapping[str, Any],
        verified: tuple[VerifiedDataset, ...],
        on_wait: Callable[[], None] | None = None,
    ) -> dict[str, se.SeriesData]:
        """Las series de la búsqueda de `spec`, con los datasets de su registro ya verificados:
        la del mercado y, si la tiene, la de R_100. `on_wait` se llama mientras espera la vista."""
        by_sequence: dict[str, list[DatasetRef]] = {}
        for item in verified:
            by_sequence.setdefault(item.ref.sequence, []).append(item.ref)
        roles = [item for item in spec["series"] if item["role"] != "shuffled"]
        layouts = {item["role"]: series_layout(item["sequences"], by_sequence) for item in roles}

        batches = self._batches(layouts.values())
        lives = self._lives(layouts.values())
        checked: dict[str, tuple[ev.EvaluatorProfile, ev.EvaluatorProfile | None]] = {}
        for item in roles:
            role = item["role"]
            symbol = "R_100" if role == "r_100" else spec["market"]["symbol"]
            checked[role] = self._profiles(
                spec, role, symbol, layouts[role], batches=batches, lives=lives
            )
            self._check_history_join(layouts[role], batches, lives)
        # Lo que cuesta, después de lo que no: comprobar cada registro de los lotes con su contrato.
        self._fill(layouts.values(), batches)

        jobs = ViewJobs(
            folder=self.jobs_folder,
            cache_root=self.cache_root,
            version=self.version,
            clock=self.clock,
            sleep=self.sleep,
            on_wait=on_wait,
        )
        views: dict[str, tuple[DatasetView, ...]] = {}
        for layout in layouts.values():
            for sequence in layout:
                if sequence.data == "live_ticks" and sequence.name not in views:
                    try:
                        views[sequence.name] = jobs.views(tuple(sequence.datasets()))
                    except ViewJobError as error:
                        raise SeriesError(error.code) from None

        data: dict[str, se.SeriesData] = {}
        for item in roles:
            role = item["role"]
            declared, history = checked[role]
            data["r_100" if role == "r_100" else "market"] = se.SeriesData(
                symbol=item["symbol"],
                quality_profile_id=declared.id,
                quality_profile_sha256=declared.sha256,
                history_profile=history,
                items=self._source(layouts[role], batches, views),
            )
        return data

    # -- Los datasets

    def _batches(self, layouts: Iterable[tuple[SeriesSequence, ...]]) -> dict[str, _Batch]:
        """Cada dataset de los lotes de las series, una vez, sin sus partes de muchas filas. Los que
        no se pueden leer quedan fuera, todos juntos."""
        batches: dict[str, _Batch] = {}
        excluded: dict[str, DatasetExclusion] = {}
        for sequence in itertools.chain.from_iterable(layouts):
            if sequence.data == "live_ticks":
                continue
            for ref in sequence.datasets():
                if ref.dataset_id in batches or ref.dataset_id in excluded:
                    continue
                try:
                    batches[ref.dataset_id] = self._batch(sequence, ref)
                except bt.BatchDatasetError as error:
                    excluded[ref.dataset_id] = DatasetExclusion(ref.dataset_id, error.code)
        if excluded:
            raise SeriesExclusionError(tuple(excluded.values()))
        return batches

    def _batch(self, sequence: SeriesSequence, ref: DatasetRef) -> _Batch:
        manifest = bt.read_manifest(self.objects, ref)
        if not bt.is_batch(manifest):
            raise bt.BatchDatasetError("record_invalid")
        core = manifest["manifest_core"]
        profile = bt.profile_of(manifest)
        between: list[hs.UnrecordedInput | hs.RejectionInput] = []
        for incident in bt.role_records(self.objects, manifest, "quality_incidents"):
            found = bt.incident_input(incident)
            # Los tramos sin ticks de la historia y los rechazos de las cotizaciones.
            gap = isinstance(found, hs.UnrecordedInput) and sequence.data == "history_ticks"
            rejection = isinstance(found, hs.RejectionInput) and sequence.name == QUOTES_SEQUENCE
            if (gap or rejection) and found is not None:
                between.append(found)
        between.sort(key=hs.host_input_instant)
        records: list[tuple[tuple[str, str, str], hs.HostInput]] = [
            (_record_key(session), bt.session_input(session))
            for session in bt.role_records(self.objects, manifest, "trading_sessions")
        ]
        records.extend(
            (_record_key(offer), bt.offer_input(offer))
            for offer in bt.role_records(self.objects, manifest, "contract_offers")
        )
        return _Batch(
            profile=profile,
            symbols=tuple(core["symbols"]),
            last_event_ms=_manifest_time(core, "event_time_to_utc"),
            parts=(),
            between=tuple(between),
            records=tuple(records),
        )

    def _fill(
        self, layouts: Iterable[tuple[SeriesSequence, ...]], batches: Mapping[str, _Batch]
    ) -> None:
        """Las partes de muchas filas de cada dataset de los lotes, en la caché. Los que no se
        pueden leer quedan fuera, todos juntos."""
        done: set[str] = set()
        excluded: dict[str, DatasetExclusion] = {}
        for sequence in itertools.chain.from_iterable(layouts):
            if sequence.data == "live_ticks":
                continue
            for ref in sequence.datasets():
                if ref.dataset_id in done or ref.dataset_id in excluded:
                    continue
                batch = batches[ref.dataset_id]
                try:
                    manifest = bt.read_manifest(self.objects, ref)
                    batch.parts = self._parts(sequence, ref, manifest, batch.profile)
                except bt.BatchDatasetError as error:
                    excluded[ref.dataset_id] = DatasetExclusion(ref.dataset_id, error.code)
                done.add(ref.dataset_id)
        if excluded:
            raise SeriesExclusionError(tuple(excluded.values()))

    def _cached(self, manifest: Mapping[str, Any], role: bt.BatchRole) -> tuple[str, ...] | None:
        """Las partes del rol, si todas están ya en la caché y son las de su artefacto en el
        manifiesto: el mismo objeto, su hash lógico y su número de registros. Si no, `None`."""
        entries = {item["artifact_id"]: item for item in manifest["storage_objects"]}
        parts: list[str] = []
        for artifact in manifest["manifest_core"]["logical_artifacts"]:
            if artifact["role"] != role:
                continue
            entry = entries.get(artifact["artifact_id"])
            if entry is None or entry["role"] != role or not bt.is_object_key(entry):
                return None
            logical = artifact["logical_content_sha256"]
            stored = self.series.batch_part_meta(entry["object_bytes_sha256"])
            if entry["logical_content_sha256"] != logical or stored != (
                logical,
                artifact["record_count"],
            ):
                return None
            parts.append(entry["object_bytes_sha256"])
        return tuple(parts)

    def _parts(
        self,
        sequence: SeriesSequence,
        ref: DatasetRef,
        manifest: Mapping[str, Any],
        profile: ev.EvaluatorProfile,
    ) -> tuple[str, ...]:
        """Las partes del rol de muchas filas del dataset, en la caché: los ticks de la historia,
        las velas o las cotizaciones. Las que ya están, y son las de su manifiesto, no se vuelven
        a leer."""
        role: bt.BatchRole
        if sequence.data == "history_ticks":
            role = "normalized_ticks"
        elif sequence.data == "candles":
            role = "market_candles"
        elif sequence.name == QUOTES_SEQUENCE:
            role = "contract_quotes"
        else:
            return ()
        if not bt.has_records(manifest, role):
            return ()
        cached = self._cached(manifest, role)
        if cached is not None:
            return cached
        parts: list[str] = []
        for object_sha256, logical_sha256, records in bt.role_parts(self.objects, manifest, role):
            if self.series.batch_part_meta(object_sha256) != (logical_sha256, len(records)):
                inputs: list[BatchInput] = [
                    self._input(role, record, ref, profile) for record in records
                ]
                self.series.add_batch_part(object_sha256, inputs, logical_sha256=logical_sha256)
            parts.append(object_sha256)
        return tuple(parts)

    @staticmethod
    def _input(
        role: bt.BatchRole,
        record: Mapping[str, Any],
        ref: DatasetRef,
        profile: ev.EvaluatorProfile,
    ) -> BatchInput:
        if role == "normalized_ticks":
            return bt.tick_input(record, ref.sequence, ref.log_number, profile)
        if role == "market_candles":
            return bt.candle_input(record, ref.sequence, ref.log_number, profile, history=False)
        return bt.quote_input(record, ref.sequence, ref.log_number)

    def _lives(self, layouts: Iterable[tuple[SeriesSequence, ...]]) -> dict[str, _Live]:
        """El perfil, los símbolos y el primer tick de cada dataset de la captura."""
        lives: dict[str, _Live] = {}
        for sequence in itertools.chain.from_iterable(layouts):
            if sequence.data != "live_ticks":
                continue
            for ref in sequence.datasets():
                if ref.dataset_id in lives:
                    continue
                try:
                    manifest = bt.read_manifest(self.objects, ref)
                except bt.BatchDatasetError as error:
                    exclusion = DatasetExclusion(ref.dataset_id, error.code)
                    raise SeriesExclusionError((exclusion,)) from None
                core = manifest["manifest_core"]
                lives[ref.dataset_id] = _Live(
                    profile=bt.profile_of(manifest),
                    symbols=tuple(core["symbols"]),
                    first_event_ms=_manifest_time(core, "event_time_from_utc"),
                )
        return lives

    # -- Las comprobaciones de la serie

    @staticmethod
    def _profiles(
        spec: Mapping[str, Any],
        role: str,
        symbol: str,
        layout: tuple[SeriesSequence, ...],
        *,
        batches: Mapping[str, _Batch],
        lives: Mapping[str, _Live],
    ) -> tuple[ev.EvaluatorProfile, ev.EvaluatorProfile | None]:
        """El perfil que declara la serie y el de su historia, como `checkProfile` de
        `apps/backtest`: los datos en vivo llevan el declarado o uno de publicación equivalente, el
        v1 o el v2 del mismo símbolo (ADR-0031 §6). En la serie de R_100, el declarado es el del
        primer dataset en vivo."""
        market = spec["market"]
        candles = market["data"] == "deriv_candles"
        data = [item for item in layout if item.data != "records"]
        if role == "r_100":
            first = next(
                (
                    lives[ref.dataset_id].profile
                    for item in data
                    for ref in item.datasets()
                    if item.data == "live_ticks"
                ),
                None,
            )
            if first is None:
                raise SeriesError("profile_not_supported")
            declared = first
        else:
            declared = ev.EvaluatorProfile(
                id=market["quality_profile_id"], sha256=market["quality_profile_sha256"]
            )
        history: ev.EvaluatorProfile | None = None
        has_symbol = False
        for sequence in data:
            if (sequence.data == "candles") != candles or (
                not candles and sequence.symbol != symbol
            ):
                raise SeriesError("profile_not_supported")
            is_history = sequence.data == "history_ticks" or sequence.name == CANDLE_HISTORY
            for ref in sequence.datasets():
                summary = (
                    lives[ref.dataset_id]
                    if sequence.data == "live_ticks"
                    else batches[ref.dataset_id]
                )
                has_symbol = has_symbol or symbol in summary.symbols
                if is_history:
                    history = summary.profile if history is None else history
                    if summary.profile != history:
                        raise SeriesError("profile_not_supported")
                elif summary.profile != declared and not hs.equivalent_publication_profile(
                    summary.profile, declared
                ):
                    raise SeriesError("profile_not_supported")
        if not has_symbol:
            raise SeriesError("profile_not_supported")
        return declared, history

    def _check_history_join(
        self,
        layout: tuple[SeriesSequence, ...],
        batches: Mapping[str, _Batch],
        lives: Mapping[str, _Live],
    ) -> None:
        """La historia descargada llega hasta el primer tick en vivo (ADR-0021 §4), como
        `checkHistoryJoin` de `apps/backtest`: el primer tick del log 1 en vivo es de su símbolo y
        del segundo siguiente a `end_epoch` de su perfil, la historia no tiene ticks después, y
        un `tick_gap` de su símbolo termina en `end_epoch` o, desde su último tick, quedan menos
        segundos sin ticks que su umbral."""
        history = next((item for item in layout if item.data == "history_ticks"), None)
        live = next((item for item in layout if item.data == "live_ticks"), None)
        if history is None or live is None or not history.logs or not live.logs:
            return
        last_ref = history.logs[-1][-1]
        first_ref = live.logs[0][0]
        try:
            manifest = bt.read_manifest(self.objects, last_ref)
            profile = bt.read_document(self.objects, manifest, "quality_profile")
        except bt.BatchDatasetError as error:
            exclusion = DatasetExclusion(last_ref.dataset_id, error.code)
            raise SeriesExclusionError((exclusion,)) from None
        values: Mapping[str, object] = profile if isinstance(profile, dict) else {}
        end = values.get("end_epoch")
        gap = values.get("maximum_tick_gap_ms")
        symbol = values.get("symbol")
        if not _safe_integer(end) or not _safe_integer(gap) or gap <= 0:
            raise SeriesError("series_not_contiguous")
        if not isinstance(symbol, str):
            raise SeriesError("series_not_contiguous")
        first = lives[first_ref.dataset_id]
        if (
            symbol not in first.symbols
            or first.first_event_ms is None
            or first.first_event_ms // _SECOND_MS != end + 1
        ):
            raise SeriesError("series_not_contiguous")
        summary = batches[last_ref.dataset_id]
        last_second = None if summary.last_event_ms is None else summary.last_event_ms // _SECOND_MS
        if last_second is not None and last_second > end:
            raise SeriesError("series_not_contiguous")
        if last_second is not None and (end - last_second) * _SECOND_MS < gap:
            return
        if any(
            isinstance(item, hs.UnrecordedInput)
            and item.symbol == symbol
            and item.to_ms == end * _SECOND_MS
            for item in summary.between
        ):
            return
        raise SeriesError("series_not_contiguous")

    # -- La serie

    def _source(
        self,
        layout: tuple[SeriesSequence, ...],
        batches: Mapping[str, _Batch],
        views: Mapping[str, tuple[DatasetView, ...]],
    ) -> CachedSeries:
        def datasets(sequence: SeriesSequence) -> list[BatchDataset]:
            return [
                BatchDataset(
                    sequence=ref.sequence,
                    log_number=ref.log_number,
                    profile=batches[ref.dataset_id].profile,
                    parts=batches[ref.dataset_id].parts,
                    between=batches[ref.dataset_id].between,
                    history=ref.sequence == CANDLE_HISTORY,
                )
                for ref in sequence.datasets()
            ]

        history = [
            dataset
            for sequence in layout
            if sequence.data == "history_ticks"
            for dataset in datasets(sequence)
        ]
        # La historia de las velas llega hasta el primer día de `lotes_velas` (ADR-0021 §4).
        candle_sequences = sorted(
            (item for item in layout if item.data == "candles"),
            key=lambda item: item.name != CANDLE_HISTORY,
        )
        candles = [dataset for sequence in candle_sequences for dataset in datasets(sequence)]
        quotes = [
            dataset
            for sequence in layout
            if sequence.name == QUOTES_SEQUENCE
            for dataset in datasets(sequence)
        ]
        live = [
            view
            for sequence in layout
            if sequence.data == "live_ticks"
            for view in views[sequence.name]
        ]
        keyed = [
            record
            for sequence in layout
            if sequence.data != "live_ticks"
            for ref in sequence.datasets()
            for record in batches[ref.dataset_id].records
        ]
        keyed.sort(key=lambda item: item[0])
        return CachedSeries(
            self.series,
            live,
            [[item for _key, item in keyed]],
            history=history,
            candles=candles,
            quotes=quotes,
        )


def _safe_integer(value: object) -> TypeGuard[int]:
    return (
        isinstance(value, int)
        and not isinstance(value, bool)
        and -(2**53 - 1) <= value <= 2**53 - 1
    )
