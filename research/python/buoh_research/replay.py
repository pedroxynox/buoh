"""La repetición de las finalistas en `apps/backtest`, del lado del motor (ADR-0024 §9 y §10; PR 5d
de su §12; contratos de dominio, «El encargo de la repetición»).

Nada de lo que mide la búsqueda es evidencia: cada finalista del mercado se repite con
`packages/strategy-sdk`, en `apps/backtest`, que corre la unidad `buoh-backtest` sin red ni
credenciales, desde la caché del motor. Después de cada búsqueda con finalistas:

1. `replay_plan`, con los datos y el resultado de la búsqueda, da cada finalista con su definición
   y el hash lógico de sus decisiones en Python, en el entrenamiento y en la validación
   (`search.finalist_decisions`). El servicio lo guarda junto a su punto de control antes de
   escribir el resumen (`buoh_research.service`), así que un motor que se corta no necesita otra
   vez la búsqueda para seguir;
2. `finalist_backtests` da sus `BacktestSpec`: el entrenamiento, la validación y las cuatro
   variantes de la validación (ADR-0024 §6), sobre las secuencias de la serie del mercado con los
   datasets del conjunto de la búsqueda, con el arranque de los indicadores en el principio de su
   período y su latencia, como los midió la búsqueda. Con una búsqueda de 0 o de 2000 ms, la
   variante de esa latencia es la validación misma, y va una sola vez (precisión del PR 5a);
3. `Replayer.replay` los pide en encargos (`ResearchBacktestJob`), uno a la vez, por la carpeta
   del encargo de la vista (`buoh_research.view_jobs`), y espera cada resultado. Lo que deja
   `buoh-backtest` es dato no confiable: comprueba cada `BacktestResult` y cada parte por su
   SHA-256 y su tamaño. Desde el PR de la repetición (precisión de ADR-0023 §14), en dos pasos:
   primero la base, el entrenamiento y la validación de cada finalista; después, las variantes y,
   con los filtros, las vecinas, solo de las que pasan la muestra mínima con un resultado neto
   positivo en su validación repetida (`sample_state`), y de la de demostración que elige
   `demonstration_pick`, que va sin vecinas si no pasa. Cada encargo lleva como mucho
   `FINALISTS_PER_JOB` finalistas, una por hilo de `buoh-backtest`, y 50 backtests;
4. sube a `permanente/` de `buoh-investigacion` las partes, el resultado y el `BacktestSpec`, cada
   uno con su SHA-256 por nombre, y antes del primer registro de cada finalista, su definición en
   JCS, en `permanente/estrategias/`, con el nombre de su `strategy_version_id` (ADR-0027 §6, «Las
   5 finalistas», PR 5a); después registra cada backtest en la API
   (`POST /api/v1/investigacion/backtests`) con su paridad: `match` si el hash lógico de las
   decisiones de `apps/backtest` (`decisions.result_decisions_logical_sha256`) es el de Python,
   `mismatch` si no, también si Python pasó de sus límites y `apps/backtest` no, y `not_compared`
   en las variantes y en los fallidos (ADR-0024 §9 y §10);
5. guarda lo hecho después de cada encargo y borra sus archivos locales.

Un encargo interrumpido se repite una vez. Si falla por systemd (`interrupted` otra vez,
`out_of_memory` o `timeout`, también el plazo de espera del motor), el motor escribe para cada
backtest un `BacktestResult` `failed` con ese código, sin partes y con el entorno de la versión
de `apps/backtest` que lanzó (`backtest_environment`), y lo registra con `not_compared` (ADR-0024
§9, «Fallos»). Con `job_invalid` o `internal`, que no son códigos de `BacktestResult`, o con un
encargo `version_unsupported`, que dice que `buoh-backtest` corrió otra versión que la de la
búsqueda, no escribe ni registra nada, porque hablan de un error del motor o de su versión y no de
la estrategia, y un `failed` registrado no se podría cambiar: cuenta `internal` en el estado, y
esos backtests quedan sin repetición, así que sus finalistas no se pueden congelar (ADR-0025 §5).
Un resultado que no cumple su contrato, o una parte que falta o no es la de su nombre, cuenta
igual.

Desde el PR de la repetición, un encargo de varias finalistas que termina sin un resultado que se
pueda usar, por cualquier código salvo `version_unsupported`, se repite una vez con cada una de
sus finalistas que valen la pena sola en su encargo: en la base, las que pasan la muestra en la
medición de validación de la búsqueda (`measured_passes`) y, si la búsqueda puede congelar, las
que pueden ser la de demostración (`demonstration_candidates`); en las variantes, todas. Así una
finalista que rompe su encargo no deja sin repetición a las que se podrían congelar. Las otras
quedan como antes: con un `failed` del motor si el fallo es de systemd, y sin repetición si no.
"""

import hashlib
import json
import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Final, Literal, Protocol

from buoh_research import evidence as ef
from buoh_research import grammar as gr
from buoh_research import neighbors as nb
from buoh_research import search as se
from buoh_research.api_client import ApiRejectedError
from buoh_research.contracts import (
    SCHEMA_DIRECTORY,
    canonical_json,
    load_validator,
    strategy_version_id,
)
from buoh_research.datasets import DatasetRef
from buoh_research.decisions import result_decisions_logical_sha256
from buoh_research.retry import Retrying, retry
from buoh_research.view_jobs import (
    RESULTS,
    RUNNING,
    Clock,
    _canonical_document,
    _manifest,
    _read_capped,
    _remove,
    wait_for_result,
)

JOB_SCHEMA_VERSION: Final = "1.0.0"
#: La versión del encargo con los filtros de ADR-0025 §4 (precisión del PR 6a en ADR-0024 §12).
FILTERS_JOB_SCHEMA_VERSION: Final = "1.1.0"
#: Los backtests de un encargo, como mucho (`RESEARCH_BACKTEST_JOB_MAX_BACKTESTS`).
MAX_BACKTESTS: Final = 50
#: Un encargo en JCS, como mucho (`RESEARCH_BACKTEST_JOB_DOCUMENT_MAX_BYTES`).
JOB_MAX_BYTES: Final = 16 * 1024 * 1024
#: El resultado de un encargo y el manifiesto de un `BacktestResult`, como mucho.
RESULT_MAX_BYTES: Final = 1024 * 1024
#: Una parte de un resultado, en gzip, como mucho (ADR-0024 §10).
PART_MAX_BYTES: Final = 16 * 1024 * 1024
PERMANENT: Final = "permanente/"
#: La definición de cada finalista, por el SHA-256 de su JCS (ADR-0027 §6, «Las 5 finalistas»).
STRATEGIES: Final = PERMANENT + "estrategias/"
#: Las versiones de `BacktestSpec` 1.0.0 (`BACKTEST_VERSIONS`).
BACKTEST_VERSIONS: Final = {
    "backtest": "backtest-1.0.0",
    "data_view": "data-view-1.0.0",
    "strategy_evaluator": "strategy-evaluator-1.0.0",
    "strategy_host": "strategy-host-1.0.0",
}
#: Los fallos del encargo con los que el motor escribe él mismo el resultado de cada backtest.
SYSTEMD_FAILURES: Final = frozenset({"interrupted", "out_of_memory", "timeout"})
#: Los paquetes del entorno de `apps/backtest` (`backtestEnvironment`), en orden.
BACKTEST_PACKAGES: Final = (
    ("@buoh/backtest", "apps/backtest"),
    ("@buoh/contracts", "packages/contracts"),
    ("@buoh/domain", "packages/domain"),
    ("@buoh/strategy-sdk", "packages/strategy-sdk"),
)
# `packages/contracts/generated/json-schema`: la raíz del repositorio está tres niveles arriba.
REPO_ROOT: Final = SCHEMA_DIRECTORY.parents[3]

FORMAT: Final = "buoh-research-replay"
#: La 2, con las vecinas, la familia y los filtros (PR 6b de ADR-0025 §15); la 3, con la medición
#: de validación de cada finalista en la búsqueda, la muestra de cada validación repetida y las
#: finalistas que van solas en su encargo (PR de la repetición).
FORMAT_VERSION: Final = 3
#: Las finalistas de un encargo, como mucho: una por hilo de `buoh-backtest` (`JOB_WORKERS` de
#: `apps/backtest/src/repeticion.ts`), así que, si no falla ningún hilo, un encargo dura lo que su
#: finalista más larga, y una que rompe su encargo deja sin repetición a como mucho otras dos. Si
#: falla un hilo, `buoh-backtest` repite el encargo entero en un solo recorrido (ADR-0024 §9,
#: «Encargos»).
FINALISTS_PER_JOB: Final = 3
#: Las finalistas que pueden ser la de demostración, como mucho: las de mayor Sharpe diario en
#: validación (`demonstration_candidates`). Cada una que no se puede citar deja paso a la
#: siguiente, así que la de demostración pide las variantes de como mucho 3 finalistas, las de
#: cada una una vez, o dos si su encargo compartido falla y vuelve sola.
DEMONSTRATION_CANDIDATES: Final = 3
#: Las repeticiones que cita la congelación de una finalista (ADR-0025 §5).
CITED: Final = (
    "train",
    "validation",
    "cost_scale_1.5",
    "cost_scale_2",
    "latency_0",
    "latency_2000",
)

type Window = Literal["train", "validation"]
type Parity = Literal["match", "mismatch", "not_compared"]
#: Lo hecho con cada backtest: su paridad, se registrara o no, o que no se repitió.
type Done = Literal["match", "mismatch", "not_compared", "not_replayed"]
#: Si la repetición lleva los filtros: no (`off`), esperando a la familia (`waiting`) o con ella
#: (`ready`).
type FamilyState = Literal["off", "waiting", "ready"]
#: El paso de un encargo: la base (el entrenamiento y la validación) o las variantes, con las
#: vecinas si lleva los filtros.
type Phase = Literal["base", "variants"]
#: Si una finalista pasa la muestra mínima con un resultado neto positivo en su validación
#: repetida, si no la pasa, o si no se sabe, porque su validación no se repitió o su encargo
#: falló por systemd.
type SampleState = Literal["passes", "fails", "unknown"]

_DONE: Final = frozenset({"match", "mismatch", "not_compared", "not_replayed"})
_FAMILY_STATES: Final = frozenset({"off", "waiting", "ready"})
_PHASES: Final = ("base", "variants")
_SHA256: Final = re.compile(r"[0-9a-f]{64}\Z", re.ASCII)
_SHA256_ID: Final = re.compile(r"sha256:[0-9a-f]{64}\Z", re.ASCII)


class BacktestApi(Protocol):
    def register_backtest(self, body: Mapping[str, Any]) -> tuple[Mapping[str, Any], bool]: ...


class ReplayStore(Protocol):
    def put_if_absent(self, key: str, data: bytes) -> bool: ...


class DataUnavailableError(Exception):
    """Los datos de la búsqueda no se pueden leer o comprobar para repetirla, como por un dataset
    que queda fuera: sus finalistas quedan sin repetición."""


class ReplayJobError(Exception):
    """Un encargo de la repetición sin resultado que se pueda usar, con su código."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code: Final = code


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def backtest_environment(
    root: Path = REPO_ROOT, cpu_info: Path = Path("/proc/cpuinfo")
) -> dict[str, Any]:
    """El entorno de un `BacktestResult` que escribe el motor (ADR-0024 §9, «Fallos»): el de la
    versión de `apps/backtest` que lanzó, que es la de su propio árbol, con el Node que fija
    `devEngines` y la CPU, como `backtestEnvironment('vps')`."""
    model = ""
    try:
        for line in cpu_info.read_text(encoding="utf-8", errors="replace").splitlines():
            name, _, value = line.partition(":")
            if name.strip() == "model name":
                model = value
                break
    except OSError:
        pass
    model = "".join(char if " " <= char <= "~" else "?" for char in model).strip()[:256]
    node = json.loads((root / "package.json").read_text(encoding="utf-8"))
    packages = []
    for name, folder in BACKTEST_PACKAGES:
        package = json.loads((root / folder / "package.json").read_text(encoding="utf-8"))
        if package["name"] != name:
            raise ValueError("El árbol de la versión no tiene los paquetes de apps/backtest.")
        packages.append({"name": name, "version": package["version"]})
    return {
        "cpu_model": model or "unknown",
        "node_version": "v" + node["devEngines"]["runtime"]["version"],
        "packages": packages,
        "runner": "vps",
    }


# ---------------------------------------------------------------------------------------------
# Lo que se repite


@dataclass(frozen=True, slots=True)
class Measured:
    """Lo que midió la búsqueda de una finalista en su ventana de validación: los días UTC de la
    ventana con horario (`statistics.schedule_days`, con la regla de `DailyAccumulator` de
    `apps/backtest`), sus operaciones liquidadas y su Sharpe diario en millonésimas, 0 si no está
    definido (`search.Measurement`)."""

    market_days: int
    trade_count: int
    metric_micros: int

    def document(self) -> dict[str, int]:
        return {
            "market_days": self.market_days,
            "metric_micros": self.metric_micros,
            "trade_count": self.trade_count,
        }

    @classmethod
    def of(cls, document: Mapping[str, Any]) -> Measured:
        if set(document) != {"market_days", "metric_micros", "trade_count"} or not all(
            isinstance(value, int) and not isinstance(value, bool) for value in document.values()
        ):
            raise ValueError("La medición de validación del plan no es válida.")
        if document["market_days"] < 0 or document["trade_count"] < 0:
            raise ValueError("La medición de validación del plan no es válida.")
        return cls(document["market_days"], document["trade_count"], document["metric_micros"])


@dataclass(frozen=True, slots=True)
class Sample:
    """Lo que dio la repetición de la validación de una finalista para la muestra mínima: sus
    operaciones y su resultado neto, en centavos (`metrics` de su `BacktestResult`)."""

    trade_count: int
    net_result_cents: int

    def document(self) -> dict[str, int]:
        return {"net_result_cents": self.net_result_cents, "trade_count": self.trade_count}

    @classmethod
    def of(cls, document: Mapping[str, Any]) -> Sample:
        if (
            set(document) != {"net_result_cents", "trade_count"}
            or not all(
                isinstance(value, int) and not isinstance(value, bool)
                for value in document.values()
            )
            or document["trade_count"] < 0
        ):
            raise ValueError("La muestra de una validación del plan no es válida.")
        return cls(document["trade_count"], document["net_result_cents"])


@dataclass(frozen=True, slots=True)
class FinalistPlan:
    """Una finalista del mercado: su definición y el hash lógico de sus decisiones en Python, en
    el entrenamiento y en la validación, o `None` si pasaron de sus límites; si la repetición
    lleva los filtros, sus vecinas (`buoh_research.neighbors`); y lo que midió de ella la búsqueda
    en validación, o `None` si no lo sabe."""

    candidate_number: int
    strategy_version_id: str
    definition: Mapping[str, Any]
    train: str | None
    validation: str | None
    neighbors: tuple[Mapping[str, Any], ...] = ()
    measured: Measured | None = None


def passes_sample(market_days: int, trade_count: int, positive: bool) -> bool:
    """La muestra mínima de ADR-0025 §4, al menos 30 días UTC con horario y 30 operaciones en
    validación, con un resultado neto positivo: sin ella, una finalista no pasa la muestra o el
    Sharpe deflactado, que pide un Sharpe positivo, y no se puede congelar sino como de
    demostración (precisión del PR de la repetición en ADR-0023 §14)."""
    return market_days >= ef.MIN_DAYS and trade_count >= ef.MIN_TRADES and positive


def measured_passes(finalist: FinalistPlan) -> bool:
    """Si pasa la muestra con lo que midió la búsqueda en validación: con un Sharpe diario
    positivo, que pide un resultado neto positivo."""
    measured = finalist.measured
    return measured is not None and passes_sample(
        measured.market_days, measured.trade_count, measured.metric_micros > 0
    )


@dataclass(slots=True)
class ReplayPlan:
    """Lo que repite el motor de una búsqueda y lo que ya hizo, por la identidad de cada
    `BacktestSpec`; con los filtros, la familia de la serie del mercado que dio la API y lo que
    calculó `buoh-backtest` de cada finalista, por la identidad de su validación, o `None` si su
    encargo no los dio; la muestra de cada validación repetida, o `None` si `apps/backtest` la dio
    fallida; y, de cada paso, las finalistas que van solas en su encargo, tras uno compartido que
    falló."""

    search_id: str
    finalists: tuple[FinalistPlan, ...]
    done: dict[str, Done] = field(default_factory=dict)
    family_state: FamilyState = "off"
    family: Mapping[str, Any] | None = None
    filters: dict[str, Mapping[str, Any] | None] = field(default_factory=dict)
    #: Los backtests registrados que no se pueden citar en una congelación: los fallidos y los que
    #: la API no registró (ADR-0025 §5).
    unusable: set[str] = field(default_factory=set)
    samples: dict[str, Sample | None] = field(default_factory=dict)
    alone: dict[Phase, set[int]] = field(
        default_factory=lambda: {"base": set[int](), "variants": set[int]()}
    )

    def document(self) -> bytes:
        """El JCS que guarda el servicio junto al punto de control."""
        return canonical_json(
            {
                "alone": {phase: sorted(self.alone[phase]) for phase in _PHASES},
                "done": dict(sorted(self.done.items())),
                "family": self.family,
                "family_state": self.family_state,
                "filters": dict(sorted(self.filters.items())),
                "finalists": [
                    {
                        "candidate_number": item.candidate_number,
                        "definition": item.definition,
                        "measured": None if item.measured is None else item.measured.document(),
                        "neighbors": list(item.neighbors),
                        "strategy_version_id": item.strategy_version_id,
                        "train": item.train,
                        "validation": item.validation,
                    }
                    for item in self.finalists
                ],
                "format": FORMAT,
                "format_version": FORMAT_VERSION,
                "samples": {
                    key: None if value is None else value.document()
                    for key, value in sorted(self.samples.items())
                },
                "search_id": self.search_id,
                "unusable": sorted(self.unusable),
            }
        )

    @classmethod
    def of(cls, document: Mapping[str, Any]) -> ReplayPlan:
        """El plan de un documento guardado; `ValueError` si no es uno del motor."""
        validator = load_validator("strategy-definition")
        try:
            if (
                set(document)
                != {
                    "alone",
                    "done",
                    "family",
                    "family_state",
                    "filters",
                    "finalists",
                    "format",
                    "format_version",
                    "samples",
                    "search_id",
                    "unusable",
                }
                or document["format"] != FORMAT
                or document["format_version"] != FORMAT_VERSION
                or not _SHA256_ID.match(document["search_id"])
            ):
                raise ValueError("El plan de la repetición no es del motor.")
            finalists = []
            for item in document["finalists"]:
                definition = item["definition"]
                hashes = (item["train"], item["validation"])
                neighbors = item["neighbors"]
                if (
                    set(item)
                    != {
                        "candidate_number",
                        "definition",
                        "measured",
                        "neighbors",
                        "strategy_version_id",
                        "train",
                        "validation",
                    }
                    or not isinstance(definition, dict)
                    or not isinstance(neighbors, list)
                    or any(
                        not isinstance(neighbor, dict) or validator.errors(neighbor)
                        for neighbor in neighbors
                    )
                    or validator.errors(definition)
                    or item["strategy_version_id"]
                    != "sha256:" + _sha256(canonical_json(definition))
                    or not isinstance(item["candidate_number"], int)
                    or any(value is not None and not _SHA256.match(value) for value in hashes)
                ):
                    raise ValueError("Una finalista del plan no es válida.")
                measured = item["measured"]
                finalists.append(
                    FinalistPlan(
                        item["candidate_number"],
                        item["strategy_version_id"],
                        definition,
                        item["train"],
                        item["validation"],
                        tuple(neighbors),
                        None if measured is None else Measured.of(measured),
                    )
                )
            done = dict(document["done"])
            if any(not _SHA256_ID.match(key) or value not in _DONE for key, value in done.items()):
                raise ValueError("Lo hecho del plan no es válido.")
            state, family = document["family_state"], document["family"]
            if state not in _FAMILY_STATES or (family is None) == (state == "ready"):
                raise ValueError("La familia del plan no es válida.")
            if family is not None:
                ef.Family.of(family)
            filters = dict(document["filters"])
            if any(
                not _SHA256_ID.match(key) or not (value is None or isinstance(value, dict))
                for key, value in filters.items()
            ):
                raise ValueError("Los filtros del plan no son válidos.")
            unusable = set(document["unusable"])
            if not isinstance(document["unusable"], list) or any(
                not _SHA256_ID.match(key) for key in unusable
            ):
                raise ValueError("Los backtests que no valen del plan no son válidos.")
            samples: dict[str, Sample | None] = {}
            for key, value in dict(document["samples"]).items():
                if not _SHA256_ID.match(key):
                    raise ValueError("Las muestras del plan no son válidas.")
                samples[key] = None if value is None else Sample.of(value)
            numbers = {item.candidate_number for item in finalists}
            alone_document = document["alone"]
            if set(alone_document) != set(_PHASES) or any(
                not isinstance(alone_document[phase], list)
                or any(number not in numbers for number in alone_document[phase])
                for phase in _PHASES
            ):
                raise ValueError("Las finalistas solas del plan no son válidas.")
            alone: dict[Phase, set[int]] = {
                "base": set(alone_document["base"]),
                "variants": set(alone_document["variants"]),
            }
        except KeyError, TypeError, AttributeError:
            raise ValueError("El plan de la repetición no es del motor.") from None
        return cls(
            document["search_id"],
            tuple(finalists),
            done,
            state,
            family,
            filters,
            unusable,
            samples,
            alone,
        )

    @property
    def mismatch(self) -> bool:
        """Si alguna repetición del entrenamiento o de la validación no dio las decisiones de
        Python."""
        return "mismatch" in self.done.values()


def replay_plan(
    spec: Mapping[str, Any],
    data: Mapping[str, se.SeriesData],
    result: se.SearchResult,
    *,
    responsible: str,
    processes: int = 1,
    work_dir: Path | None = None,
    filters: bool = False,
) -> ReplayPlan:
    """Las finalistas del mercado de `result`, con su definición, el hash lógico de sus
    decisiones en Python, con los datos de la búsqueda (`search.finalist_decisions`), en
    `processes` procesos, y lo que midió de cada una la búsqueda en validación. Con `filters`,
    también sus vecinas, y la repetición espera a la familia para pedir los filtros (ADR-0025
    §4)."""
    if not result.finalists:
        return ReplayPlan(result.search_id, ())
    definitions = se.finalist_definitions(spec, result, responsible=responsible)
    neighbors: list[tuple[Mapping[str, Any], ...]] = [() for _ in definitions]
    if filters:
        grammar = gr.Grammar(spec)
        market = spec["market"]
        role = grammar.role(
            "market",
            market["symbol"],
            market["quality_profile_id"],
            market["quality_profile_sha256"],
        )
        neighbors = [
            nb.neighbor_definitions(
                grammar,
                gr.from_genome(result.series[0].rows[number].genome),
                role,
                search_id=result.search_id,
                candidate_number=number,
                responsible=responsible,
            )
            for number, _version in result.finalists
        ]
    decisions = se.finalist_decisions(
        spec, data, result, responsible=responsible, processes=processes, work_dir=work_dir
    )
    hashes = {(item.candidate_number, item.window): item.logical_sha256 for item in decisions}

    def measured(number: int) -> Measured | None:
        found = result.series[0].rows[number].validation
        if found is None:
            return None
        return Measured(found.market_days, found.trade_count, found.metric_micros)

    return ReplayPlan(
        result.search_id,
        tuple(
            FinalistPlan(
                number,
                version,
                definition,
                hashes[number, "train"],
                hashes[number, "validation"],
                found,
                measured(number),
            )
            for (number, version), definition, found in zip(
                result.finalists, definitions, neighbors, strict=True
            )
        ),
        family_state="waiting" if filters else "off",
    )


@dataclass(frozen=True, slots=True)
class Backtest:
    """Un `BacktestSpec` de una finalista, con su identidad, su ventana, su variante y, en el
    entrenamiento y la validación, el hash lógico de las decisiones de Python. Una vecina es la
    validación con su definición: va en el encargo de su finalista, sin subirse ni registrarse."""

    spec: Mapping[str, Any]
    definition: Mapping[str, Any]
    backtest_id: str
    window: Window
    variant: str | None
    python_sha256: str | None
    candidate_number: int = 0
    neighbor: bool = False


def _market_series(spec: Mapping[str, Any]) -> Mapping[str, Any]:
    return next(item for item in spec["series"] if item["role"] == "market")


def series_of(spec: Mapping[str, Any], registration: Mapping[str, Any]) -> list[dict[str, Any]]:
    """La serie de los backtests de la búsqueda: las secuencias de su serie del mercado, en orden,
    con sus datasets en el orden del conjunto (precisión del PR 5a de ADR-0024 §12)."""
    sequences = set(_market_series(spec)["sequences"])
    return [
        {"sequence": item["sequence"], "dataset_ids": list(item["dataset_ids"])}
        for item in sorted(
            registration["dataset_set"]["series"], key=lambda item: str(item["sequence"])
        )
        if item["sequence"] in sequences and item["dataset_ids"]
    ]


def job_datasets(spec: Mapping[str, Any], registration: Mapping[str, Any]) -> list[DatasetRef]:
    """Los datasets de la serie de los backtests, en su orden, como los lleva el encargo."""
    by_id = {entry["dataset_id"]: DatasetRef.of(entry) for entry in registration["datasets"]}
    return [
        by_id[dataset_id]
        for item in series_of(spec, registration)
        for dataset_id in item["dataset_ids"]
    ]


def finalist_backtests(
    spec: Mapping[str, Any], registration: Mapping[str, Any], plan: ReplayPlan
) -> tuple[Backtest, ...]:
    """Los `BacktestSpec` de cada finalista del plan, en su orden: el entrenamiento, la validación
    y sus variantes (ADR-0024 §6 y §10)."""
    series = series_of(spec, registration)
    latency = spec["execution"]["latency_ms"]
    runs: list[tuple[Window, int, str, str | None]] = [
        ("train", latency, "1", None),
        ("validation", latency, "1", None),
        ("validation", latency, "1.5", "cost_scale_1.5"),
        ("validation", latency, "2", "cost_scale_2"),
    ]
    for other, name in ((0, "latency_0"), (2000, "latency_2000")):
        if other != latency:
            runs.append(("validation", other, "1", name))
    validator = load_validator("backtest-spec")
    out: list[Backtest] = []
    for finalist in plan.finalists:
        for window, latency_ms, cost_scale, variant in runs:
            document = {
                "execution": {"cost_scale": cost_scale, "latency_ms": latency_ms},
                "indicators_from_utc": spec["period"]["from_utc"],
                "schema_version": "1.0.0",
                "series": series,
                "strategy_version_id": finalist.strategy_version_id,
                "versions": dict(BACKTEST_VERSIONS),
                "window_from_utc": spec["windows"][window]["from_utc"],
                "window_to_utc": spec["windows"][window]["to_utc"],
            }
            if validator.errors(document):
                raise ValueError("El motor armó un BacktestSpec que no cumple su contrato.")
            python: str | None = None
            if variant is None:
                python = finalist.train if window == "train" else finalist.validation
            out.append(
                Backtest(
                    spec=document,
                    definition=finalist.definition,
                    backtest_id="sha256:" + _sha256(canonical_json(document)),
                    window=window,
                    variant=variant,
                    python_sha256=python,
                    candidate_number=finalist.candidate_number,
                )
            )
    return tuple(out)


def neighbor_backtests(finalist: FinalistPlan, validation: Backtest) -> tuple[Backtest, ...]:
    """Las vecinas de una finalista, cada una como su validación con su definición."""
    out = []
    for definition in finalist.neighbors:
        spec = {**validation.spec, "strategy_version_id": strategy_version_id(definition)}
        out.append(
            Backtest(
                spec=spec,
                definition=definition,
                backtest_id="sha256:" + _sha256(canonical_json(spec)),
                window="validation",
                variant=None,
                python_sha256=None,
                candidate_number=finalist.candidate_number,
                neighbor=True,
            )
        )
    return tuple(out)


def parity_of(backtest: Backtest, result: Mapping[str, Any]) -> Parity:
    """La paridad del registro: `not_compared` en las variantes y en los fallidos; si no, `match`
    si el hash lógico de las decisiones de `apps/backtest` es el de Python."""
    if backtest.variant is not None or result["status"] != "completed":
        return "not_compared"
    logical = result_decisions_logical_sha256(result)
    if backtest.python_sha256 is not None and logical == backtest.python_sha256:
        return "match"
    return "mismatch"


def job_document(
    version: str,
    datasets: Sequence[DatasetRef],
    backtests: Sequence[Backtest],
    filters: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """El encargo de unos backtests de la misma serie (`ResearchBacktestJob`): 1.0.0 sin
    filtros, y 1.1.0 con ellos."""
    document: dict[str, Any] = {
        "backtests": [
            {
                "definition": item.definition,
                "spec": {key: value for key, value in item.spec.items() if key != "series"},
            }
            for item in backtests
        ],
        "datasets": [_manifest(ref) for ref in datasets],
        "schema_version": JOB_SCHEMA_VERSION,
        "version": version,
    }
    if filters is not None:
        document["schema_version"] = FILTERS_JOB_SCHEMA_VERSION
        document["filters"] = dict(filters)
    return document


@dataclass(frozen=True, slots=True)
class Job:
    """Un encargo por pedir: su paso, sus finalistas, sus backtests en orden y, si lleva los
    filtros (1.1.0), sus filtros y la identidad de la validación de cada finalista; sin ellos,
    1.0.0."""

    phase: Phase
    numbers: tuple[int, ...]
    backtests: tuple[Backtest, ...]
    filters: Mapping[str, Any] | None = None
    validations: tuple[str, ...] = ()


def _own(backtests: Sequence[Backtest]) -> dict[int, list[Backtest]]:
    """Los backtests de cada finalista, sin sus vecinas, por su número y en su orden."""
    out: dict[int, list[Backtest]] = {}
    for item in backtests:
        if not item.neighbor:
            out.setdefault(item.candidate_number, []).append(item)
    return out


def _validation_of(own: Sequence[Backtest]) -> Backtest:
    return next(item for item in own if item.window == "validation" and item.variant is None)


def _is_base_validation(item: Backtest) -> bool:
    return item.window == "validation" and item.variant is None and not item.neighbor


def sample_state(plan: ReplayPlan, finalist: FinalistPlan, validation_id: str) -> SampleState:
    """Si la finalista pasa la muestra mínima con un resultado neto positivo en su validación
    repetida: sus operaciones y su resultado neto, de su `BacktestResult`, y los días con horario
    de la ventana, que son los de todas sus finalistas, de lo que midió la búsqueda. Una validación
    que `apps/backtest` dio fallida no la pasa, como en sus filtros, donde no pasa `min_sample`. De
    una que no se repitió, o cuyo encargo falló por systemd, con el `BacktestResult` del motor, no
    se sabe: el fallo es de la unidad, y no dice nada de la estrategia."""
    if validation_id not in plan.samples:
        return "unknown"
    sample = plan.samples[validation_id]
    if sample is None:
        return "fails"
    days = 0 if finalist.measured is None else finalist.measured.market_days
    positive = sample.net_result_cents > 0
    return "passes" if passes_sample(days, sample.trade_count, positive) else "fails"


def citation(
    plan: ReplayPlan, backtests: Sequence[Backtest], number: int
) -> tuple[dict[str, str], Mapping[str, Any]] | None:
    """Lo que cita la congelación de una finalista, si se puede citar (ADR-0025 §5): sus seis
    repeticiones (`CITED`), registradas como pide la API, el entrenamiento y la validación en
    `match`, las variantes `not_compared` y la variante de la latencia de la búsqueda, la
    validación misma, ninguna fallida ni rechazada por la API (`ReplayPlan.unusable`); y sus
    filtros, con todas sus vecinas con resultado. Si no, `None`."""
    cited: dict[str, str] = {}
    for item in _own(backtests).get(number, ()):
        expected = "match" if item.variant is None else "not_compared"
        if plan.done.get(item.backtest_id) != expected or item.backtest_id in plan.unusable:
            return None
        cited[item.window if item.variant is None else item.variant] = item.backtest_id
    validation = cited.get("validation")
    if validation is None or "train" not in cited:
        return None
    for name in ("latency_0", "latency_2000"):
        cited.setdefault(name, validation)
    filters = plan.filters.get(validation)
    if (
        any(name not in cited for name in CITED)
        or filters is None
        or any(item["validation_net_result_cents"] is None for item in filters["neighbors"])
    ):
        return None
    return {name: cited[name] for name in CITED}, filters


def demonstration_candidates(plan: ReplayPlan) -> tuple[int, ...]:
    """Las finalistas que pueden ser la de demostración, en orden (ADR-0025 §4; precisión del PR
    de la repetición en ADR-0023 §14): las `DEMONSTRATION_CANDIDATES` de mayor Sharpe diario en
    validación, con un empate la de menor número, de las que tienen alguna operación en su
    validación. El Sharpe y las operaciones son los que midió la búsqueda: con la paridad en
    `match`, sus decisiones, y con ellas sus resultados diarios, son los de la repetición."""
    ranked = sorted(
        (-item.measured.metric_micros, item.candidate_number)
        for item in plan.finalists
        if item.measured is not None and item.measured.trade_count > 0
    )
    return tuple(number for _key, number in ranked[:DEMONSTRATION_CANDIDATES])


def demonstration_pick(plan: ReplayPlan, backtests: Sequence[Backtest]) -> int | None:
    """La finalista que se repite con sus variantes para congelarla como de demostración si no pasa
    ninguna: la primera de `demonstration_candidates` con su entrenamiento y su validación
    repetidos con la paridad en `match` y registrados, salvo si ya repitió sus variantes y no se
    puede citar (`citation`), porque falló o la API rechazó alguna: entonces, la siguiente. `None`
    sin ninguna, o si ya no puede haber de demostración (`freeze.freeze_bodies`): si alguna
    repetición dio otras decisiones que Python, que detiene la versión del motor (ADR-0024 §9); si
    alguna pasa todos sus filtros; si alguna pasó la muestra en su validación repetida y se quedó
    sin filtros; o si de alguna no se sabe si pasa la muestra en su validación repetida
    (`sample_state`) y la pasa en lo que midió la búsqueda, porque sin saber si pasa sus filtros no
    hay de demostración."""
    if plan.mismatch:
        return None
    by_number = _own(backtests)
    for finalist in plan.finalists:
        validation_id = _validation_of(by_number[finalist.candidate_number]).backtest_id
        state = sample_state(plan, finalist, validation_id)
        filters = plan.filters.get(validation_id)
        if (
            (filters is not None and not filters["failed"])
            or (state == "passes" and validation_id in plan.filters and filters is None)
            or (state == "unknown" and measured_passes(finalist))
        ):
            return None
    for number in demonstration_candidates(plan):
        own = by_number[number]
        if any(
            plan.done.get(item.backtest_id) != "match" or item.backtest_id in plan.unusable
            for item in own
            if item.variant is None
        ):
            continue
        tried = _validation_of(own).backtest_id in plan.filters
        if tried and citation(plan, backtests, number) is None:
            continue
        return number
    return None


def _pack(
    groups: Sequence[tuple[int, tuple[Backtest, ...]]], alone: set[int]
) -> list[list[tuple[int, tuple[Backtest, ...]]]]:
    """Los grupos de cada encargo, en orden: como mucho `FINALISTS_PER_JOB` finalistas y
    `MAX_BACKTESTS` backtests, y las de `alone`, cada una sola."""
    packed: list[list[tuple[int, tuple[Backtest, ...]]]] = []
    shared = False
    for number, group in groups:
        if number in alone:
            packed.append([(number, group)])
            shared = False
            continue
        if (
            shared
            and len(packed[-1]) < FINALISTS_PER_JOB
            and sum(len(item) for _n, item in packed[-1]) + len(group) <= MAX_BACKTESTS
        ):
            packed[-1].append((number, group))
        else:
            packed.append([(number, group)])
            shared = True
    return packed


def _plain_job(phase: Phase, groups: Sequence[tuple[int, tuple[Backtest, ...]]]) -> Job:
    """Un encargo sin filtros (1.0.0), con los backtests de sus finalistas en orden."""
    return Job(
        phase,
        tuple(number for number, _group in groups),
        tuple(item for _number, group in groups for item in group),
    )


def _filtered_job(plan: ReplayPlan, groups: Sequence[tuple[int, tuple[Backtest, ...]]]) -> Job:
    """Un encargo de las variantes con los filtros: cada finalista con su validación, sus variantes
    y sus vecinas, sin su entrenamiento (ADR-0025 §4, «en el mismo recorrido»), y sus filtros, con
    la familia del plan."""
    if plan.family is None:
        raise ValueError("Los filtros necesitan la familia.")
    chunk = tuple(item for _number, group in groups for item in group)
    index = {item.backtest_id: position for position, item in enumerate(chunk)}
    if len(index) != len(chunk):
        raise ValueError("Un backtest va una sola vez en su encargo.")
    candidates = []
    validations = []
    for _number, group in groups:
        by_variant = {item.variant: item for item in group if not item.neighbor}
        validation = by_variant[None]
        latency = by_variant.get("latency_2000", validation)
        candidates.append(
            {
                "cost_scale_1.5": index[by_variant["cost_scale_1.5"].backtest_id],
                "latency_2000": index[latency.backtest_id],
                "neighbors": [index[item.backtest_id] for item in group if item.neighbor],
                "validation": index[validation.backtest_id],
            }
        )
        validations.append(validation.backtest_id)
    return Job(
        "variants",
        tuple(number for number, _group in groups),
        chunk,
        {"candidates": candidates, "family": dict(plan.family)},
        tuple(validations),
    )


def plan_jobs(
    plan: ReplayPlan, backtests: Sequence[Backtest], *, demonstration: bool = False
) -> list[Job]:
    """Los encargos que faltan del paso en curso, en el orden de las finalistas: la base, el
    entrenamiento y la validación de cada una, hasta que no falte ninguno; después, las variantes
    de las que pasan la muestra (`sample_state`), con su validación y sus vecinas si el plan lleva
    los filtros, y, con `demonstration`, las de la que elige `demonstration_pick`, sin sus
    vecinas si no la pasa. Si la elegida no se puede citar, la siguiente vez elige otra."""
    by_number = _own(backtests)
    base: list[tuple[int, tuple[Backtest, ...]]] = []
    for finalist in plan.finalists:
        pending = tuple(
            item
            for item in by_number[finalist.candidate_number]
            if item.variant is None and item.backtest_id not in plan.done
        )
        if pending:
            base.append((finalist.candidate_number, pending))
    if base:
        return [_plain_job("base", groups) for groups in _pack(base, plan.alone["base"])]
    filtered = plan.family_state == "ready"
    pick = demonstration_pick(plan, backtests) if demonstration and filtered else None
    groups: list[tuple[int, tuple[Backtest, ...]]] = []
    for finalist in plan.finalists:
        own = by_number[finalist.candidate_number]
        validation = _validation_of(own)
        passes = sample_state(plan, finalist, validation.backtest_id) == "passes"
        if not passes and finalist.candidate_number != pick:
            continue
        variants = tuple(item for item in own if item.variant is not None)
        if not filtered:
            pending = tuple(item for item in variants if item.backtest_id not in plan.done)
            if pending:
                groups.append((finalist.candidate_number, pending))
            continue
        if all(item.backtest_id in plan.done for item in variants) and (
            validation.backtest_id in plan.filters
        ):
            continue
        neighbors = neighbor_backtests(finalist, validation) if passes else ()
        groups.append((finalist.candidate_number, (validation, *variants, *neighbors)))
    packed = _pack(groups, plan.alone["variants"])
    if not filtered:
        return [_plain_job("variants", item) for item in packed]
    return [_filtered_job(plan, item) for item in packed]


def filter_entries(
    result: Mapping[str, Any], filters: Mapping[str, Any], chunk: Sequence[Backtest]
) -> list[Mapping[str, Any] | None]:
    """Los filtros de cada finalista del resultado de un encargo 1.1.0, en orden, si son los de
    sus backtests y sus `failed` salen de sus cifras; si no, `None`."""
    found = result.get("filters")
    candidates = filters["candidates"]
    if not isinstance(found, list) or len(found) != len(candidates):
        return [None] * len(candidates)
    out: list[Mapping[str, Any] | None] = []
    for entry, candidate in zip(found, candidates, strict=True):
        neighbors = [chunk[index].spec["strategy_version_id"] for index in candidate["neighbors"]]
        ok = (
            entry["backtest_id"] == chunk[candidate["validation"]].backtest_id
            and [item["strategy_version_id"] for item in entry["neighbors"]] == neighbors
            and entry["failed"] == ef.failed_of(entry)
        )
        out.append(entry if ok else None)
    return out


def job_result_rule_errors(result: Mapping[str, Any]) -> list[str]:
    """Las reglas de `ResearchBacktestJobResult` que no están en su JSON Schema."""
    errors: list[str] = []
    failed = result["status"] == "failed"
    if failed != (result["error_code"] is not None):
        errors.append("Solo un encargo fallido lleva su código.")
    if failed and result["backtests"]:
        errors.append("Un encargo fallido no da backtests.")
    ids = [item["backtest_id"] for item in result["backtests"]]
    if len(set(ids)) != len(ids):
        errors.append("Un backtest va una sola vez.")
    return errors


# ---------------------------------------------------------------------------------------------
# Los encargos, la subida y el registro


class _BrokenResultError(Exception):
    """Lo que dejó `buoh-backtest` de un backtest no cumple su contrato o falta."""


@dataclass
class Replayer:
    """La repetición en `folder`, la carpeta de los encargos que comparten el motor y
    `buoh-backtest`, con `version`, el commit de la versión del motor que corre. `prepare`, si
    está, deja en la caché los objetos de los datasets antes del primer encargo de una búsqueda
    (`datasets.fetch_datasets`); `on_wait` se llama en cada espera, como en el encargo de la
    vista."""

    folder: Path
    version: str
    clock: Clock
    sleep: Callable[[float], None]
    api: BacktestApi
    bucket: ReplayStore
    retrying: Retrying
    environment: Mapping[str, Any]
    prepare: Callable[[Sequence[DatasetRef]], None] | None = None
    on_wait: Callable[[], None] | None = None
    #: Se llama con cada repetición `mismatch`, antes de registrarla: la diferencia es un hecho de
    #: la versión del motor, se registre o no.
    on_mismatch: Callable[[], None] | None = None
    #: Las definiciones ya subidas por esta repetición, por su SHA-256: una vez por finalista.
    _strategies: set[str] = field(default_factory=set, init=False, repr=False)

    def __post_init__(self) -> None:
        self._job_validator = load_validator("research-backtest-job")
        self._job_result_validator = load_validator("research-backtest-job-result")
        self._result_validator = load_validator("backtest-result")

    def replay(
        self,
        spec: Mapping[str, Any],
        registration: Mapping[str, Any],
        plan: ReplayPlan,
        save: Callable[[ReplayPlan], None],
        *,
        demonstration: bool = False,
    ) -> ReplayPlan:
        """Repite lo que falta del plan, encargo a encargo (`plan_jobs`), y guarda lo hecho con
        `save` después de cada uno. Con `demonstration`, la búsqueda puede congelar: repite
        también las variantes de la de demostración, y las que pueden serlo vuelven solas tras una
        base compartida que falla. Da el plan con lo hecho."""
        backtests = finalist_backtests(spec, registration, plan)
        datasets = job_datasets(spec, registration)
        prepared = False
        while jobs := plan_jobs(plan, backtests, demonstration=demonstration):
            if not prepared and self.prepare is not None:
                self.prepare(datasets)
                prepared = True
            self._run(plan, jobs[0], datasets, demonstration=demonstration)
            save(plan)
        return plan

    def _run(
        self,
        plan: ReplayPlan,
        job: Job,
        datasets: Sequence[DatasetRef],
        *,
        demonstration: bool = False,
    ) -> None:
        document = job_document(self.version, datasets, job.backtests, job.filters)
        data = canonical_json(document)
        if self._job_validator.errors(document) or len(data) > JOB_MAX_BYTES:
            raise ValueError("El motor armó un encargo que no cumple su contrato.")
        sha256 = _sha256(data)
        files = [self.folder / RESULTS / f"{sha256}.json"]
        code = self._wait(sha256, data)
        filters = job.filters
        entries: list[Mapping[str, Any] | None] = (
            [] if filters is None else [None] * len(filters["candidates"])
        )
        retried: set[int] = set()
        if isinstance(code, dict):
            self._completed(plan, job.backtests, code, files)
            if filters is not None:
                entries = filter_entries(code, filters, job.backtests)
                if None in entries:
                    self.retrying.on_error("internal")
        else:
            retried = self._retry(plan, job, code, demonstration=demonstration)
            rest = [item for item in job.backtests if item.candidate_number not in retried]
            if code in SYSTEMD_FAILURES:
                for item in rest:
                    if item.backtest_id not in plan.done and not item.neighbor:
                        self._failed(plan, item, code)
            else:
                self._not_replayed(plan, rest)
        if filters is not None:
            for candidate, entry in zip(filters["candidates"], entries, strict=True):
                validation = job.backtests[candidate["validation"]]
                if validation.candidate_number not in retried:
                    plan.filters[validation.backtest_id] = entry
        # Hecho el encargo, se borra lo que dejó, también lo que no se pudo usar: el motor deja un
        # encargo a la vez, así que todo `resultados/` es suyo si no hay ninguno en curso. Con un
        # fallo de R2 o de la API que sale de aquí, se queda: al volver, el mismo encargo usa su
        # resultado sin repetirlo.
        for path in files:
            _remove(path)
        if not any((self.folder / RUNNING).iterdir()):
            for path in (self.folder / RESULTS).iterdir():
                _remove(path)

    def _retry(self, plan: ReplayPlan, job: Job, code: str, *, demonstration: bool) -> set[int]:
        """Las finalistas de un encargo de varias que terminó sin resultado y que se repiten solas
        en su encargo, una vez: en la base, las que pasan la muestra en lo que midió la búsqueda
        y, con `demonstration` y sin una diferencia de paridad, que la deja sin congelar, las que
        pueden ser la de demostración (`demonstration_candidates`); y en las variantes, todas. Con
        `version_unsupported`, ninguna: `buoh-backtest` no tiene la versión de la búsqueda, y sola
        tampoco la tendría."""
        if len(job.numbers) < 2 or code == "version_unsupported":
            return set()
        by_number = {item.candidate_number: item for item in plan.finalists}
        wanted = demonstration and not plan.mismatch
        candidates = set(demonstration_candidates(plan)) if wanted else set()
        found = {
            number
            for number in job.numbers
            if job.phase == "variants" or measured_passes(by_number[number]) or number in candidates
        }
        plan.alone[job.phase] |= found
        return found

    def _wait(self, sha256: str, data: bytes) -> dict[str, Any] | str:
        """El resultado completo del encargo o el código con el que falló, después de repetir
        una vez uno interrumpido."""

        def valid(document: dict[str, Any]) -> bool:
            return not self._job_result_validator.errors(document) and not (
                job_result_rule_errors(document)
            )

        retried = False
        while True:
            try:
                result = wait_for_result(
                    self.folder,
                    sha256,
                    data,
                    clock=self.clock,
                    sleep=self.sleep,
                    on_wait=self.on_wait,
                    valid=valid,
                    error=ReplayJobError,
                )
            except ReplayJobError as error:
                return error.code
            if result["status"] == "completed":
                return result
            _remove(self.folder / RESULTS / f"{sha256}.json")
            if result["error_code"] == "interrupted" and not retried:
                retried = True
                continue
            return str(result["error_code"])

    def _not_replayed(self, plan: ReplayPlan, backtests: Sequence[Backtest]) -> None:
        self.retrying.on_error("internal")
        for item in backtests:
            if not item.neighbor:
                plan.done.setdefault(item.backtest_id, "not_replayed")

    def _completed(
        self,
        plan: ReplayPlan,
        backtests: Sequence[Backtest],
        result: Mapping[str, Any],
        files: list[Path],
    ) -> None:
        if [item["backtest_id"] for item in result["backtests"]] != [
            item.backtest_id for item in backtests
        ]:
            self._not_replayed(plan, backtests)
            return
        for index, (item, entry) in enumerate(zip(backtests, result["backtests"], strict=True)):
            if item.backtest_id in plan.done or item.neighbor:
                continue
            try:
                raw, document = self._result(item, entry, files)
                for part in document["parts"]:
                    self._put(part["object_sha256"], self._part(part, files))
            except _BrokenResultError:
                self._not_replayed(plan, backtests[index:])
                return
            self._put(entry["result_sha256"], raw)
            completed = document["status"] == "completed"
            if _is_base_validation(item):
                metrics = document["metrics"]
                plan.samples[item.backtest_id] = (
                    Sample(int(metrics["trade_count"]), int(metrics["net_result_cents"]))
                    if completed
                    else None
                )
            self._register(
                plan, item, entry["result_sha256"], parity_of(item, document), completed=completed
            )

    def _result(
        self, item: Backtest, entry: Mapping[str, Any], files: list[Path]
    ) -> tuple[bytes, Mapping[str, Any]]:
        path = self.folder / RESULTS / f"{entry['result_sha256']}.resultado.json"
        files.append(path)
        raw = _read_capped(path, RESULT_MAX_BYTES)
        if (
            raw is None
            or len(raw) != entry["result_bytes"]
            or _sha256(raw) != entry["result_sha256"]
        ):
            raise _BrokenResultError
        document = _canonical_document(raw)
        if (
            not isinstance(document, dict)
            or self._result_validator.errors(document)
            or document["backtest_id"] != item.backtest_id
            or document["environment"]["runner"] != "vps"
            or (document["status"] == "failed") != (document["error_code"] is not None)
            or (document["status"] == "failed" and document["parts"])
        ):
            raise _BrokenResultError
        return raw, document

    def _part(self, part: Mapping[str, Any], files: list[Path]) -> bytes:
        path = self.folder / RESULTS / f"{part['object_sha256']}.ndjson.gz"
        files.append(path)
        data = _read_capped(path, PART_MAX_BYTES)
        if (
            data is None
            or len(data) != part["object_bytes"]
            or _sha256(data) != part["object_sha256"]
        ):
            raise _BrokenResultError
        return data

    def _failed(self, plan: ReplayPlan, item: Backtest, code: str) -> None:
        """El `BacktestResult` `failed` que escribe el motor cuando el encargo no dejó el suyo."""
        document: dict[str, Any] = {
            "assumptions": None,
            "backtest_id": item.backtest_id,
            "environment": dict(self.environment),
            "error_code": code,
            "metrics": None,
            "parts": [],
            "schema_version": "1.0.0",
            "status": "failed",
        }
        if self._result_validator.errors(document):
            raise ValueError("El motor armó un BacktestResult que no cumple su contrato.")
        raw = canonical_json(document)
        sha256 = _sha256(raw)
        self._put(sha256, raw)
        # Sin la muestra de su validación: de una finalista cuyo encargo falló por systemd no se
        # sabe si pasa (`sample_state`).
        self._register(plan, item, sha256, "not_compared", completed=False)

    def _put(self, sha256: str, data: bytes) -> None:
        retry(lambda: self.bucket.put_if_absent(PERMANENT + sha256, data), self.retrying)

    def _put_strategy(self, definition: Mapping[str, Any]) -> None:
        """Sube la definición de la finalista en JCS, con su SHA-256 por nombre, el de su
        `strategy_version_id`. La API la lee para dar sus reglas (PR 5b de ADR-0027 §9)."""
        data = canonical_json(definition)
        sha256 = _sha256(data)
        if sha256 in self._strategies:
            return
        retry(lambda: self.bucket.put_if_absent(STRATEGIES + sha256, data), self.retrying)
        self._strategies.add(sha256)

    def _register(
        self,
        plan: ReplayPlan,
        item: Backtest,
        result_sha256: str,
        parity: Parity,
        *,
        completed: bool,
    ) -> None:
        """Sube la definición de la finalista, si esta repetición no la subió ya, y el
        `BacktestSpec`, y registra el backtest. Un rechazo de la API con un 422, como
        `already_registered` u otro que no se arregla repitiendo, ya contado como `api_rejected`,
        deja el backtest sin registrar y sigue con el siguiente."""
        if parity == "mismatch" and self.on_mismatch is not None:
            self.on_mismatch()
        self._put_strategy(item.definition)
        self._put(item.backtest_id.removeprefix("sha256:"), canonical_json(item.spec))
        body = {
            "backtest_id": item.backtest_id,
            "parity": parity,
            "result_sha256": result_sha256,
            "search_id": plan.search_id,
        }
        if not completed:
            plan.unusable.add(item.backtest_id)
        try:
            retry(lambda: self.api.register_backtest(body), self.retrying)
        except ApiRejectedError as error:
            if error.status != 422:
                raise
            plan.unusable.add(item.backtest_id)
        plan.done[item.backtest_id] = parity
