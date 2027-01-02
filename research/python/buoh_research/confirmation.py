"""La confirmación en ticks de una búsqueda del oro en velas, del lado del motor (ADR-0033 §1 a §4;
PR 4a de su §9).

Son las piezas que el ciclo usa desde el PR 4b, en este orden:

1. **El resumen** de la búsqueda (`load_summary`), de la API (`GET …/busquedas/{id}/resumen`),
   comprobado por su SHA-256 con el que guardó el registro del ciclo al resumirla: el motor ya no lo
   guarda después de la repetición, y así confirma también las búsquedas resumidas antes (§1).
2. **Si se confirma** (`confirmable`): del oro sobre `deriv_candles`, de la versión 1.1.0 del motor
   o posterior, con finalistas, la PBO hasta 0,5, todos sus controles calculados, la familia de su
   búsqueda lista y sin búsquedas inconsistentes o fallidas, y nada que detenga la versión del motor
   de la búsqueda, como un control que falla: las cuatro condiciones de `_eligible` en `freeze.py`,
   salvo el mercado y los filtros (§1; §9, precisión del PR 3b1).
3. **Las listas** (`copy_lists`): las de la búsqueda, en `permanente/`, comprobadas por su hash. Las
   de una búsqueda resumida antes del PR 4 están en `temporal/`: se leen, se comprueba cada parte
   con su manifiesto y se escriben en `permanente/`, y el manifiesto, después de sus partes. Da
   también las filas de las finalistas de la serie del mercado, con su genoma y lo que midió la
   búsqueda en velas. Una lista que ya venció no se confirma (`lists_expired`).
4. **Las finalistas** (`prepare`): la definición de cada una, armada con su genoma como la arma la
   búsqueda y comprobada con la huella del resumen, y su versión en ticks (`tick_version`, §2).
5. **La especificación** (`confirmation_spec`), que se registra antes de medir nada en ticks (§3).
6. **La medición** (`measure`): cada versión en ticks, con el evaluador de Python, primero todas en
   entrenamiento y después, las medidas ahí, en validación, por grupos y con su techo de memoria,
   como la búsqueda mide sus finalistas (`search.measure_definitions`), con el tope de 12 horas
   desde su inicio: al llegar, lo que falta queda en `null` y la confirmación, `interrupted`. Una
   medición que termina después del tope no cuenta.
7. **El resumen de la confirmación** (`summary_document`) y su registro (`finish`), después de
   guardar la versión en ticks de cada finalista en `permanente/estrategias/`, por su huella, que la
   API lee al registrarlo (§9, precisión del PR 3b1).

No decide cuándo confirmar ni sigue tras un reinicio: eso es del ciclo (PR 4b), que puede pasar a
`measure` lo ya medido (`previous`). La repetición en ticks y la congelación son del PR 4c.
"""

import dataclasses
import functools
import gzip
import hashlib
import json
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path
from typing import Any, Final, Literal, Protocol

from buoh_research import search as se
from buoh_research.agenda import EVALUATOR_VERSION
from buoh_research.candle_measurement import tick_spec
from buoh_research.contracts import canonical_json, load_validator, strategy_version_id
from buoh_research.datasets import ObjectCache, VerifiedDataset, dataset_refs, fetch_datasets
from buoh_research.freeze import Gate
from buoh_research.grammar import ENGINE_VERSION
from buoh_research.replay import STRATEGIES
from buoh_research.retry import Retrying, retry
from buoh_research.service import utc_text
from buoh_research.storage import ObjectReader, ObjectReadError
from buoh_research.tick_version import TICK_PROFILES, tick_sequences, tick_version

SCHEMA_VERSION: Final = "1.0.0"
#: El tope de la medición en ticks (ADR-0033 §4).
CONFIRMATION_MAX_MS: Final = 12 * 3_600_000
#: La versión del motor desde la que se confirma una búsqueda (ADR-0033 §1).
FIRST_VERSION: Final = (1, 1, 0)
#: Los topes de una lista, como los de la API (`RESEARCH_DOCUMENT_MAX_BYTES` y
#: `ResearchCandidateList`).
MANIFEST_MAX_BYTES: Final = 1024 * 1024
PART_MAX_BYTES: Final = 16 * 1024 * 1024
LOGICAL_MAX_BYTES: Final = 64 * 1024 * 1024
#: La PBO más alta de una búsqueda que se confirma.
_PBO_MAX: Final = Fraction(1, 2)
#: Los papeles de las series de una búsqueda en velas, en su orden: no tiene el control de R_100.
ROLES: Final = ("market", "shuffled")


class ConfirmationError(Exception):
    """La búsqueda no se puede confirmar, por su motivo: su resumen no es el del registro
    (`summary_mismatch`), sus listas vencieron o no son las de su resumen (`lists_expired` o
    `list_invalid`), una finalista no es la de su resumen (`finalists_mismatch`), el motor no sabe
    su commit (`commit_missing`) o un dataset de la serie de ticks no se pudo comprobar
    (`dataset_excluded`)."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code: Final = code


class ConfirmationApi(Protocol):
    def search(self, search_id: str) -> Mapping[str, Any]: ...

    def search_summary(self, search_id: str) -> Mapping[str, Any]: ...

    def register_confirmation(self, spec: Mapping[str, Any]) -> tuple[Mapping[str, Any], bool]: ...

    def register_confirmation_summary(
        self, confirmation_id: str, summary: Mapping[str, Any]
    ) -> tuple[Mapping[str, Any], bool]: ...


class ConfirmationBucket(Protocol):
    def get(self, key: str, max_bytes: int) -> bytes: ...

    def put_if_absent(self, key: str, data: bytes) -> bool: ...


class Clock(Protocol):
    def now_ms(self) -> int: ...


type ViewLoader = Callable[
    [
        Mapping[str, Any],
        Mapping[str, Any],
        tuple[VerifiedDataset, ...],
        Callable[[], None],
    ],
    Mapping[str, se.SeriesData],
]


@dataclass(frozen=True, slots=True)
class ConfirmationContext:
    """Lo que necesita la confirmación: la API, `buoh-captura` y su caché, `buoh-investigacion`,
    el `view_loader` del ciclo, el reloj, cómo esperar los fallos pasajeros, qué hacer mientras
    espera la vista, el entorno de los resúmenes, el commit del motor, el responsable de las
    definiciones y la carpeta de trabajo."""

    api: ConfirmationApi
    capture: ObjectReader
    objects: ObjectCache
    bucket: ConfirmationBucket
    view_loader: ViewLoader
    clock: Clock
    retrying: Retrying
    on_wait: Callable[[], None]
    environment: Mapping[str, Any]
    responsible: str
    engine_commit: str | None = None
    work_dir: Path | None = None
    #: Recibe los datasets de la serie de ticks comprobados y los que quedaron fuera, para el
    #: estado y la nota.
    on_checked: Callable[[Sequence[VerifiedDataset], Sequence[Any]], None] | None = None


def _version(text: str) -> tuple[int, ...] | None:
    parts = text.split(".")
    if len(parts) != 3 or not all(part.isdigit() for part in parts):
        return None
    return tuple(int(part) for part in parts)


def is_candle_search(spec: Mapping[str, Any]) -> bool:
    """Si la búsqueda es de las que se confirman por su mercado y su versión: del oro sobre
    `deriv_candles`, de la versión 1.1.0 del motor o posterior (ADR-0033 §1)."""
    market = spec["market"]
    version = _version(spec["versions"]["engine"])
    return (
        market["symbol"] in TICK_PROFILES
        and market["data"] == "deriv_candles"
        and version is not None
        and version >= FIRST_VERSION
    )


def confirmable(
    spec: Mapping[str, Any],
    summary: Mapping[str, Any],
    family: Mapping[str, Any] | None,
    gate: Gate,
) -> bool:
    """Si la búsqueda resumida se confirma (ADR-0033 §1): las de `is_candle_search`, con
    finalistas, la PBO hasta 0,5, todos sus controles calculados, la familia de su búsqueda
    (`ResearchFamilyStats`) sin nada pendiente, inconsistente ni fallido, y la versión del motor de
    la búsqueda sin nada que la detenga (`gate`). Sin la familia, no se confirma: sus finalistas
    no se podrían congelar."""
    pbo = summary["pbo"]
    return (
        is_candle_search(spec)
        and bool(summary["finalists"])
        and (pbo is None or Fraction(pbo) <= _PBO_MAX)
        and all(item["control"] != "not_computed" for item in summary["series"][1:])
        and family is not None
        and not family["pending"]
        and not family["blocked"]
        and not gate.closed
    )


def load_summary(
    api: ConfirmationApi, search_id: str, summary_sha256: str, retrying: Retrying
) -> Mapping[str, Any]:
    """El resumen registrado de la búsqueda, si su JCS tiene el SHA-256 que guardó el registro del
    ciclo al resumirla; si no, `ConfirmationError` con `summary_mismatch`."""
    summary = retry(lambda: api.search_summary(search_id), retrying)
    if hashlib.sha256(canonical_json(summary)).hexdigest() != summary_sha256:
        raise ConfirmationError("summary_mismatch")
    return summary


def _read(bucket: ConfirmationBucket, key: str, max_bytes: int, retrying: Retrying) -> bytes:
    try:
        return retry(lambda: bucket.get(key, max_bytes), retrying)
    except ObjectReadError as error:
        raise ConfirmationError(
            "lists_expired" if error.reason == "not_found" else "list_invalid"
        ) from None


def _rows(part: bytes, entry: Mapping[str, Any]) -> list[Mapping[str, Any]]:
    """Las filas de una parte, comprobadas con su manifiesto: su tamaño lógico, su SHA-256 y su
    número de filas, cada una un `ResearchCandidateRow` en JCS."""
    try:
        logical = gzip.decompress(part)
    except OSError, EOFError:
        raise ConfirmationError("list_invalid") from None
    if (
        len(logical) > LOGICAL_MAX_BYTES
        or len(logical) != entry["logical_bytes"]
        or hashlib.sha256(logical).hexdigest() != entry["logical_sha256"]
    ):
        raise ConfirmationError("list_invalid")
    lines = logical.split(b"\n")
    if lines[-1] != b"" or len(lines) - 1 != entry["row_count"]:
        raise ConfirmationError("list_invalid")
    validator = load_validator("research-candidate-row")
    rows = []
    for line in lines[:-1]:
        row = json.loads(line)
        if validator.errors(row) or canonical_json(row) != line:
            raise ConfirmationError("list_invalid")
        rows.append(row)
    return rows


def copy_lists(
    bucket: ConfirmationBucket,
    search_id: str,
    summary: Mapping[str, Any],
    retrying: Retrying,
) -> dict[int, Mapping[str, Any]]:
    """Las listas de la búsqueda en `permanente/` (ADR-0033 §1): cada manifiesto con el SHA-256
    de su resumen, de `permanente/` si ya está allí y si no, de la ubicación de su resumen, y cada
    parte con su tamaño y su SHA-256, escritas en `permanente/` si estaban en `temporal/`, las
    partes antes de su manifiesto. De una lista que ya está en `permanente/` solo lee las partes con
    finalistas: la API comprueba las demás al registrar la confirmación. Da las filas de la serie
    del mercado de las finalistas del resumen, por su número."""
    if [item["role"] for item in summary["series"]] != list(ROLES):
        raise ConfirmationError("list_invalid")
    numbers = {item["candidate_number"] for item in summary["finalists"]}
    found: dict[int, Mapping[str, Any]] = {}
    manifest_validator = load_validator("research-candidate-list")
    for series in summary["series"]:
        listed = series["list"]
        sha256 = listed["manifest_sha256"]
        # El resumen es append-only y sigue diciendo `temporal`: si la copia ya está, se lee de
        # `permanente/`, que no vence. Un manifiesto allí va después de todas sus partes.
        location = "permanente"
        try:
            manifest_data = retry(
                functools.partial(bucket.get, f"permanente/{sha256}", MANIFEST_MAX_BYTES), retrying
            )
        except ObjectReadError:
            location = listed["location"]
            manifest_data = _read(bucket, f"{location}/{sha256}", MANIFEST_MAX_BYTES, retrying)
        if hashlib.sha256(manifest_data).hexdigest() != sha256:
            raise ConfirmationError("list_invalid")
        manifest = json.loads(manifest_data)
        if (
            manifest_validator.errors(manifest)
            or manifest["search_id"] != search_id
            or manifest["role"] != series["role"]
            or manifest["row_count"] != listed["row_count"]
        ):
            raise ConfirmationError("list_invalid")
        first = 0
        for entry in manifest["parts"]:
            key = entry["object_sha256"]
            count = entry["row_count"]
            wanted = series["role"] == "market" and any(
                first <= number < first + count for number in numbers
            )
            if location == "permanente" and not wanted:
                first += count
                continue
            part = _read(bucket, f"{location}/{key}", PART_MAX_BYTES, retrying)
            if len(part) != entry["object_bytes"] or hashlib.sha256(part).hexdigest() != key:
                raise ConfirmationError("list_invalid")
            if wanted:
                for offset, row in enumerate(_rows(part, entry)):
                    if row["candidate_number"] != first + offset:
                        raise ConfirmationError("list_invalid")
                    if row["candidate_number"] in numbers:
                        found[row["candidate_number"]] = row
            if location != "permanente":
                retry(functools.partial(bucket.put_if_absent, f"permanente/{key}", part), retrying)
            first += count
        if location != "permanente":
            retry(
                functools.partial(bucket.put_if_absent, f"permanente/{sha256}", manifest_data),
                retrying,
            )
    if set(found) != numbers:
        raise ConfirmationError("list_invalid")
    return found


@dataclass(frozen=True, slots=True)
class Finalist:
    """Una finalista de la búsqueda en velas: su número, su definición y su versión en ticks, con
    sus huellas, y lo que midió la búsqueda en su validación en velas (`candle_validation`, que
    envía la congelación desde el PR 4c)."""

    candidate_number: int
    definition: Mapping[str, Any]
    strategy_version_id: str
    version: Mapping[str, Any]
    version_id: str
    candle_validation: Mapping[str, int] | None


@dataclass(frozen=True, slots=True)
class Prepared:
    """Una búsqueda lista para confirmar: su especificación, su resumen, sus finalistas en su
    orden y la especificación de la confirmación."""

    spec: Mapping[str, Any]
    summary: Mapping[str, Any]
    finalists: tuple[Finalist, ...]
    confirmation: Mapping[str, Any]


def finalists_of(
    spec: Mapping[str, Any],
    summary: Mapping[str, Any],
    rows: Mapping[int, Mapping[str, Any]],
    *,
    responsible: str,
) -> tuple[Finalist, ...]:
    """Cada finalista del resumen, en su orden: su definición, armada con el genoma de su fila
    como la arma la búsqueda, con la huella del resumen, y su versión en ticks. Una que no da la
    huella de su resumen es `finalists_mismatch`."""
    out = []
    for item in summary["finalists"]:
        number = item["candidate_number"]
        row = rows[number]
        definition = se.finalist_definition(spec, number, row["genome"], responsible=responsible)
        if strategy_version_id(definition) != item["strategy_version_id"]:
            raise ConfirmationError("finalists_mismatch")
        version = tick_version(definition)
        out.append(
            Finalist(
                candidate_number=number,
                definition=definition,
                strategy_version_id=item["strategy_version_id"],
                version=version,
                version_id=strategy_version_id(version),
                candle_validation=None if row["validation"] is None else dict(row["validation"]),
            )
        )
    return tuple(out)


def confirmation_spec(
    spec: Mapping[str, Any],
    summary: Mapping[str, Any],
    *,
    engine_commit: str,
) -> dict[str, Any]:
    """El `ResearchConfirmationSpec` de la búsqueda (ADR-0033 §3): sus finalistas, el mercado en
    ticks con el perfil de la versión en ticks, su período, sus ventanas y su ejecución, la serie de
    ticks de su serie del mercado, la copia de sus listas en `permanente/` y la versión del motor
    que confirma, con su commit."""
    market = spec["market"]
    profile = TICK_PROFILES[market["symbol"]]
    series = next(item for item in spec["series"] if item["role"] == "market")
    numbers = [item["candidate_number"] for item in summary["finalists"]]
    document = {
        "candidate_numbers": numbers,
        "engine_commit": engine_commit,
        "execution": dict(spec["execution"]),
        "lists": {
            "location": "permanente",
            "manifests": [
                {"manifest_sha256": item["list"]["manifest_sha256"], "role": item["role"]}
                for item in summary["series"]
            ],
        },
        "market": {
            "data": "ticks",
            "quality_profile_id": profile.id,
            "quality_profile_sha256": profile.sha256,
            "source": market["source"],
            "symbol": market["symbol"],
        },
        "period": dict(spec["period"]),
        "schema_version": SCHEMA_VERSION,
        "search_id": summary["search_id"],
        "series": {
            "sequences": tick_sequences(market["symbol"], series["sequences"]),
            "symbol": market["symbol"],
        },
        "validation_finalists": len(numbers),
        "versions": {"engine": ENGINE_VERSION, "evaluator": EVALUATOR_VERSION},
        "windows": {name: dict(spec["windows"][name]) for name in ("train", "validation")},
    }
    if load_validator("research-confirmation-spec").errors(document):
        raise ValueError("El motor armó una confirmación que no cumple su contrato.")
    return document


def prepare(
    search: Mapping[str, Any], summary: Mapping[str, Any], context: ConfirmationContext
) -> Prepared:
    """Con la búsqueda registrada y su resumen, las listas en `permanente/`, las finalistas y la
    especificación de la confirmación."""
    if context.engine_commit is None:
        raise ConfirmationError("commit_missing")
    spec = search["spec"]
    rows = copy_lists(context.bucket, search["search_id"], summary, context.retrying)
    finalists = finalists_of(spec, summary, rows, responsible=context.responsible)
    return Prepared(
        spec=spec,
        summary=summary,
        finalists=finalists,
        confirmation=confirmation_spec(spec, summary, engine_commit=context.engine_commit),
    )


def register(prepared: Prepared, context: ConfirmationContext) -> Mapping[str, Any]:
    """Registra la confirmación antes de medir (ADR-0033 §3): su registro, con el conjunto de
    datasets de su serie de ticks. La misma especificación devuelve la registrada."""
    registration, _new = retry(
        lambda: context.api.register_confirmation(prepared.confirmation), context.retrying
    )
    return registration


def load_ticks(
    prepared: Prepared, registration: Mapping[str, Any], context: ConfirmationContext
) -> se.SeriesData:
    """La serie de ticks del oro del conjunto registrado de la confirmación, con sus datasets
    comprobados por sus hashes y armada como la de una búsqueda."""
    refs = dataset_refs(registration["datasets"])
    verified, excluded = retry(
        lambda: fetch_datasets(context.capture, context.objects, refs), context.retrying
    )
    if context.on_checked is not None:
        context.on_checked(verified, excluded)
    if excluded:
        raise ConfirmationError("dataset_excluded")
    return context.view_loader(tick_spec(prepared.spec), registration, verified, context.on_wait)[
        "market"
    ]


type Measured = tuple[se.Measurement | None, se.Measurement | None]


def measure(
    prepared: Prepared,
    data: se.SeriesData,
    context: ConfirmationContext,
    *,
    started_ms: int,
    previous: Mapping[int, Measured] | None = None,
    on_progress: Callable[[Mapping[int, Measured]], None] | None = None,
) -> tuple[dict[int, Measured], bool]:
    """Lo que mide cada versión en ticks, por su número, en entrenamiento y en validación, con el
    tope de 12 horas desde `started_ms` (ADR-0033 §4), y si llegó a él. Primero todas en
    entrenamiento, y después, las medidas ahí, en validación. `previous` es lo ya medido, que no se
    vuelve a medir: al seguir una confirmación, `started_ms` es la hora en que empezó a medir, no la
    de ahora, para que el tope cuente todo lo medido. Una medición que termina después del tope no
    cuenta. `on_progress`, si se da, recibe lo medido hasta ahora cada vez que cuenta una medición,
    para seguir desde ahí tras un corte."""
    deadline = started_ms + CONFIRMATION_MAX_MS
    found: dict[int, Measured] = {
        item.candidate_number: (previous or {}).get(item.candidate_number, (None, None))
        for item in prepared.finalists
    }
    stopped = False

    def stop() -> bool:
        nonlocal stopped
        stopped = stopped or context.clock.now_ms() >= deadline
        return stopped

    for window in ("train", "validation"):
        index = 0 if window == "train" else 1
        todo = [
            item
            for item in prepared.finalists
            if found[item.candidate_number][index] is None
            and (window == "train" or found[item.candidate_number][0] is not None)
        ]
        if not todo or stop():
            continue

        def counted(
            position: int,
            value: se.Measurement,
            todo: list[Finalist] = todo,
            window: str = window,
        ) -> None:
            number = todo[position].candidate_number
            train, validation = found[number]
            found[number] = (value, validation) if window == "train" else (train, value)
            if on_progress is not None:
                on_progress(dict(found))

        se.measure_definitions(
            prepared.spec,
            data,
            [item.version for item in todo],
            window,
            work_dir=context.work_dir,
            stop=stop,
            on_measured=counted,
        )
    complete = all(train is not None and val is not None for train, val in found.values())
    return found, stopped and not complete


def _statistics(values: Sequence[int]) -> dict[str, Any]:
    return {
        "count": len(values),
        "sum_micros": str(sum(values)),
        "sum_squares_micros": str(sum(value * value for value in values)),
    }


def summary_document(
    prepared: Prepared,
    confirmation_id: str,
    measured: Mapping[int, Measured],
    *,
    started_ms: int,
    finished_ms: int,
    environment: Mapping[str, Any],
) -> dict[str, Any]:
    """El `ResearchConfirmationSummary` de lo medido (ADR-0033 §4): una fila por finalista, en su
    orden, con la huella de su versión en ticks y lo que midió en cada ventana, o `null`;
    `completed` si midió todas en las dos, y si no, `interrupted`, con su fin como mucho en su
    tope; y los estadísticos exactos de sus filas."""
    rows: list[dict[str, Any]] = []
    for item in prepared.finalists:
        train, validation = measured.get(item.candidate_number, (None, None))
        if train is None:
            validation = None
        rows.append(
            {
                "candidate_number": item.candidate_number,
                "strategy_version_id": item.version_id,
                "train": None
                if train is None
                else {
                    "decisions_fingerprint": train.fingerprint,
                    "metric_micros": train.metric_micros,
                    "trade_count": train.trade_count,
                },
                "validation": None
                if validation is None
                else {
                    "metric_micros": validation.metric_micros,
                    "trade_count": validation.trade_count,
                },
            }
        )
    complete = all(row["train"] is not None and row["validation"] is not None for row in rows)
    document = {
        "confirmation_id": confirmation_id,
        "environment": dict(environment),
        "finalists": rows,
        "finished_at_utc": utc_text(min(finished_ms, started_ms + CONFIRMATION_MAX_MS)),
        "outcome": "completed" if complete else "interrupted",
        "schema_version": SCHEMA_VERSION,
        "started_at_utc": utc_text(started_ms),
        "statistics": {
            window: _statistics(
                [row[window]["metric_micros"] for row in rows if row[window] is not None]
            )
            for window in ("train", "validation")
        },
    }
    if load_validator("research-confirmation-summary").errors(document):
        raise ValueError("El motor armó un resumen de la confirmación que no cumple su contrato.")
    return document


def put_versions(prepared: Prepared, context: ConfirmationContext) -> None:
    """Guarda la versión en ticks de cada finalista en `permanente/estrategias/`, en JCS y por el
    SHA-256 de su huella, antes de registrar el resumen: la API la lee al registrarlo (ADR-0033 §9,
    precisión del PR 3b1)."""
    for item in prepared.finalists:
        data = canonical_json(item.version)
        key = STRATEGIES + hashlib.sha256(data).hexdigest()
        retry(functools.partial(context.bucket.put_if_absent, key, data), context.retrying)


def finish(
    prepared: Prepared, summary: Mapping[str, Any], context: ConfirmationContext
) -> Mapping[str, Any]:
    """Guarda las versiones en ticks y registra el resumen de la confirmación: su registro, con
    sus estadísticos `consistent` o `inconsistent`."""
    put_versions(prepared, context)
    registration, _new = retry(
        lambda: context.api.register_confirmation_summary(summary["confirmation_id"], summary),
        context.retrying,
    )
    return registration


@dataclass(frozen=True, slots=True)
class ConfirmationOutcome:
    """Lo que hizo una confirmación: lo preparado, su registro, su resumen y el registro de su
    resumen."""

    prepared: Prepared
    registration: Mapping[str, Any]
    summary: Mapping[str, Any]
    summary_registration: Mapping[str, Any]


def run_confirmation(
    search: Mapping[str, Any],
    summary: Mapping[str, Any],
    context: ConfirmationContext,
    *,
    saved: Saved | None = None,
    on_save: Callable[[Saved], None] | None = None,
) -> ConfirmationOutcome:
    """Confirma en ticks una búsqueda que ya pasó `confirmable`: prepara sus listas y sus
    finalistas, registra la confirmación, lee la serie de ticks, mide con el tope de 12 horas desde
    que empieza a leerla, guarda las versiones en ticks y registra el resumen. Con `saved`, lo que
    guardó un intento anterior con el mismo commit, sigue desde ahí: la misma hora de inicio, lo ya
    medido y, si ya terminó de medir, la misma hora de fin, así que el resumen es el mismo y la API
    devuelve el registrado. `on_save` recibe lo que hay que guardar después de registrarla, con cada
    medición que cuenta, al terminar de medir y con su resumen registrado."""
    prepared = prepare(search, summary, context)
    registration = register(prepared, context)
    confirmation_id = registration["confirmation_id"]
    resumed = saved if saved is not None and saved.confirmation_id == confirmation_id else None
    started_ms = resumed.started_ms if resumed is not None else None
    finished_ms = resumed.finished_ms if resumed is not None else None

    def keep(
        state: ConfirmationState, measured: Mapping[int, Measured], finished: int | None = None
    ) -> None:
        if on_save is not None:
            on_save(
                Saved(
                    search_id=search["search_id"],
                    state=state,
                    confirmation_id=confirmation_id,
                    engine_commit=context.engine_commit,
                    started_ms=started_ms,
                    finished_ms=finished,
                    measured=dict(measured),
                )
            )

    if started_ms is None:
        started_ms = context.clock.now_ms()
    measured: Mapping[int, Measured] = resumed.measured if resumed is not None else {}
    if finished_ms is None and context.clock.now_ms() >= started_ms + CONFIRMATION_MAX_MS:
        # Pasado su tope, como tras cortes que duraron más: registra lo que midió, sin leer la
        # serie otra vez.
        finished_ms = started_ms + CONFIRMATION_MAX_MS
        keep("registered", measured, finished_ms)
    if finished_ms is None:
        keep("registered", measured)
        data = load_ticks(prepared, registration, context)
        measured, _stopped = measure(
            prepared,
            data,
            context,
            started_ms=started_ms,
            previous=measured,
            on_progress=lambda found: keep("registered", found),
        )
        finished_ms = min(context.clock.now_ms(), started_ms + CONFIRMATION_MAX_MS)
        keep("registered", measured, finished_ms)
    document = summary_document(
        prepared,
        confirmation_id,
        measured,
        started_ms=started_ms,
        finished_ms=finished_ms,
        environment=context.environment,
    )
    summary_registration = finish(prepared, document, context)
    keep("summarized", measured, finished_ms)
    return ConfirmationOutcome(prepared, registration, document, summary_registration)


# ---------------------------------------------------------------------------------------------
# Lo que guarda el ciclo de cada confirmación, para seguirla tras un reinicio (PR 4b de su §9)

#: Los estados de una confirmación en el ciclo: registrada y midiendo, con su resumen registrado,
#: o sin confirmar por un motivo que no cambia, como unas listas vencidas o una búsqueda que no
#: cumple §1.
type ConfirmationState = Literal["registered", "summarized", "skipped"]
_STATES: Final = ("registered", "summarized", "skipped")
_STATE_FORMAT: Final = "buoh-research-confirmation"
_STATE_VERSION: Final = 1
_HEX: Final = frozenset("0123456789abcdef")


@dataclass(frozen=True, slots=True)
class Saved:
    """Lo que guarda el ciclo de la confirmación de una búsqueda: su estado, con su motivo si no se
    confirma; su identidad y el commit del motor que la registró; la hora en que empezó a medir; y
    lo medido, por el número de cada finalista."""

    search_id: str
    state: ConfirmationState
    code: str | None = None
    confirmation_id: str | None = None
    engine_commit: str | None = None
    started_ms: int | None = None
    #: La hora en que terminó de medir: con ella, el resumen se rehace igual tras un corte.
    finished_ms: int | None = None
    measured: Mapping[int, Measured] = dataclasses.field(default_factory=dict)


def _measurement_document(value: se.Measurement | None) -> dict[str, Any] | None:
    if value is None:
        return None
    return {
        "drawdown_cents": value.drawdown_cents,
        "fingerprint": value.fingerprint,
        "market_days": value.market_days,
        "metric_micros": value.metric_micros,
        "trade_count": value.trade_count,
    }


def _measurement_of(value: Any) -> se.Measurement | None:
    if value is None:
        return None
    if not isinstance(value, dict) or set(value) != {
        "drawdown_cents",
        "fingerprint",
        "market_days",
        "metric_micros",
        "trade_count",
    }:
        raise ValueError("Una medición guardada no es válida.")
    fingerprint = value["fingerprint"]
    if fingerprint is not None and not isinstance(fingerprint, str):
        raise ValueError("Una medición guardada no es válida.")
    numbers = [value[name] for name in ("drawdown_cents", "market_days", "metric_micros")]
    if not all(type(item) is int for item in [*numbers, value["trade_count"]]):
        raise ValueError("Una medición guardada no es válida.")
    return se.Measurement(
        metric_micros=value["metric_micros"],
        trade_count=value["trade_count"],
        drawdown_cents=value["drawdown_cents"],
        market_days=value["market_days"],
        fingerprint=fingerprint,
    )


def saved_document(saved: Saved) -> bytes:
    """El JCS de lo guardado."""
    return canonical_json(
        {
            "code": saved.code,
            "confirmation_id": saved.confirmation_id,
            "engine_commit": saved.engine_commit,
            "finished_ms": saved.finished_ms,
            "format": _STATE_FORMAT,
            "format_version": _STATE_VERSION,
            "measured": [
                [number, _measurement_document(train), _measurement_document(validation)]
                for number, (train, validation) in sorted(saved.measured.items())
            ],
            "search_id": saved.search_id,
            "started_ms": saved.started_ms,
            "state": saved.state,
        }
    )


def parse_saved(data: bytes) -> Saved:
    """Lo guardado, de su JCS; `ValueError` si no es de este formato."""
    document = json.loads(data)
    keys = {
        "code",
        "confirmation_id",
        "engine_commit",
        "finished_ms",
        "format",
        "format_version",
        "measured",
        "search_id",
        "started_ms",
        "state",
    }
    if (
        not isinstance(document, dict)
        or set(document) != keys
        or document["format"] != _STATE_FORMAT
        or document["format_version"] != _STATE_VERSION
        or document["state"] not in _STATES
        or not isinstance(document["measured"], list)
        or canonical_json(document) != data
    ):
        raise ValueError("Lo guardado de una confirmación no es de este formato.")
    measured: dict[int, Measured] = {}
    for item in document["measured"]:
        if not isinstance(item, list) or len(item) != 3 or type(item[0]) is not int:
            raise ValueError("Una medición guardada no es válida.")
        measured[item[0]] = (_measurement_of(item[1]), _measurement_of(item[2]))
    started, finished = document["started_ms"], document["finished_ms"]
    if any(value is not None and type(value) is not int for value in (started, finished)):
        raise ValueError("La hora guardada no es válida.")
    return Saved(
        search_id=str(document["search_id"]),
        state=document["state"],
        code=document["code"],
        confirmation_id=document["confirmation_id"],
        engine_commit=document["engine_commit"],
        started_ms=started,
        finished_ms=finished,
        measured=measured,
    )


class ConfirmationStore:
    """Lo guardado de cada confirmación, en `<state_dir>/confirmaciones/<SHA-256 de la búsqueda>`,
    escrito entero de una vez. No va a R2: en un VPS reconstruido, registrar otra vez la misma
    especificación devuelve la registrada, y con otro commit, la API la rechaza con
    `already_confirmed`."""

    def __init__(self, state_dir: Path) -> None:
        self._directory: Final = state_dir / "confirmaciones"

    def _path(self, search_id: str) -> Path:
        digest = search_id.removeprefix("sha256:")
        if len(digest) != 64 or not set(digest) <= _HEX:
            raise ValueError("La identidad de una búsqueda es sha256: y 64 cifras hexadecimales.")
        return self._directory / digest

    def load(self, search_id: str) -> Saved | None:
        """Lo guardado de la confirmación de la búsqueda, o `None` si no hay nada o no se puede
        leer."""
        try:
            saved = parse_saved(self._path(search_id).read_bytes())
        except FileNotFoundError:
            return None
        except OSError, ValueError:
            return None
        return saved if saved.search_id == search_id else None

    def save(self, saved: Saved) -> None:
        path = self._path(saved.search_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_suffix(".tmp")
        temporary.write_bytes(saved_document(saved))
        temporary.replace(path)
