"""La búsqueda honesta (ADR-0023 §6; ADR-0025 §2 a §4; PR 4c de ADR-0023 §14).

Recorre la gramática de una `ResearchSearchSpec` en tres etapas, siempre en la ventana de
entrenamiento: al azar, evolutiva y el afinado con Optuna. Mide sus finalistas una vez en la
ventana de validación, y repite la misma búsqueda, con el mismo presupuesto y la misma selección,
sobre sus controles: la serie del mercado con sus retornos barajados y, en una
búsqueda sobre los ticks del oro, los ticks de R_100. Da las listas de cada serie, con la
métrica de cada candidata en millonésimas, sus estadísticos suficientes y la PBO, y lo que el
resumen necesita de ellas. No mira el reloj ni la red: la lectura de los datos, la caché, el
registro en la API, los puntos de control, el tope de 48 horas y el resumen con sus horas son del
servicio, el PR 4d.

Es determinista: el azar sale de la semilla registrada, con un `Generator` PCG64 por etapa y los
muestreadores de Optuna con su semilla; los lotes y las generaciones tienen el tamaño que fija la
especificación, y los resultados se reúnen por el número de cada candidata. Con uno o con varios
procesos, la lista sale igual. Los procesos se crean con `fork` después de compilar el bucle, así
heredan lo compilado por Numba y las series sin copiarlas.

Las candidatas de un grupo del bucle compilado (`buoh_research.compiled_loop`) comparten sus
eventos y sus arrays, que se arman una vez por proceso, serie, ventana y grupo.
"""

import bisect
import dataclasses
import gzip
import hashlib
import itertools
import multiprocessing
from collections import OrderedDict
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from fractions import Fraction
from typing import Any, Final, Literal

import numpy as np
import optuna

from buoh_research import compiled_loop as loop
from buoh_research import evaluator as ev
from buoh_research import grammar as gr
from buoh_research import host as hs
from buoh_research import statistics as st
from buoh_research.contracts import canonical_json, load_validator, strategy_version_id
from buoh_research.indicators import (
    IndicatorSeries,
    IndicatorValues,
    compute_indicator,
    indicator_key,
)
from buoh_research.rules import compute_rules
from buoh_research.view import instant_ms

optuna.logging.set_verbosity(optuna.logging.WARNING)

type Stage = Literal["random", "evolutionary", "optuna"]
type WindowName = Literal["train", "validation"]

# Las candidatas de cada lote de la etapa al azar: no cambian el resultado, solo cada cuánto se
# reparte el trabajo entre los procesos.
RANDOM_BATCH: Final = 4096
# Las estructuras distintas de la PBO (ADR-0025 §4).
PBO_STRUCTURES: Final = 50
# Las filas de cada parte de una lista (`RESEARCH_PART_ROWS`).
PART_ROWS: Final = 50_000
# Los grupos que guarda cada proceso: sus eventos y sus arrays.
GROUP_CACHE: Final = 8

# Las corrientes de azar de la semilla registrada (`SeedSequence.spawn_key`).
_STREAM_RANDOM: Final = 0
_STREAM_EVOLUTION: Final = 1
_STREAM_OPTUNA: Final = 2
_STREAM_SHUFFLE: Final = 3


@dataclass(frozen=True, slots=True)
class SeriesData:
    """Los registros de una serie para el anfitrión, en el orden de `merge_host_inputs`, desde
    el principio de `period` hasta su fin, con el perfil de calidad que declaran sus candidatas.
    La serie barajada no se da: sale de la del mercado."""

    symbol: str
    quality_profile_id: str
    quality_profile_sha256: str
    history_profile: ev.EvaluatorProfile | None
    items: tuple[hs.HostItem, ...]


@dataclass(frozen=True, slots=True)
class Measurement:
    """Lo que mide una candidata en una ventana: su métrica principal en millonésimas, sus
    operaciones y la caída de su resultado acumulado, en centavos."""

    metric_micros: int
    trade_count: int
    drawdown_cents: int


@dataclass(frozen=True, slots=True)
class CandidateRow:
    candidate_number: int
    stage: Stage
    genome: tuple[int, ...]
    duplicate_of: int | None
    train: Measurement | None
    validation: Measurement | None

    def document(self) -> dict[str, Any]:
        """La fila como `ResearchCandidateRow`."""

        def measured(value: Measurement | None) -> dict[str, int] | None:
            if value is None:
                return None
            return {"metric_micros": value.metric_micros, "trade_count": value.trade_count}

        return {
            "candidate_number": self.candidate_number,
            "duplicate_of": self.duplicate_of,
            "genome": list(self.genome),
            "stage": self.stage,
            "train": measured(self.train),
            "validation": measured(self.validation),
        }


@dataclass(frozen=True, slots=True)
class SeriesResult:
    role: str
    symbol: str
    rows: tuple[CandidateRow, ...]
    # Las finalistas medidas en validación, por su número.
    finalists: tuple[int, ...]

    def evaluated(self) -> dict[str, int]:
        counts = dict.fromkeys(("random", "evolutionary", "optuna"), 0)
        for row in self.rows:
            if row.duplicate_of is None:
                counts[row.stage] += 1
        return counts

    def duplicates(self) -> int:
        return sum(1 for row in self.rows if row.duplicate_of is not None)

    def statistics(self, window: WindowName) -> st.Statistics:
        return st.statistics_of(
            measured.metric_micros
            for row in self.rows
            if (measured := row.train if window == "train" else row.validation) is not None
        )


@dataclass(frozen=True, slots=True)
class SearchResult:
    search_id: str
    series: tuple[SeriesResult, ...]
    # Las finalistas de la serie del mercado, con su versión (`deriveStrategyVersionId`).
    finalists: tuple[tuple[int, str], ...]
    pbo_micros: int | None


# ---------------------------------------------------------------------------------------------
# El contexto que heredan los procesos


@dataclass(frozen=True, slots=True)
class _Series:
    role: gr.Role
    history_profile: ev.EvaluatorProfile | None
    items: tuple[hs.HostItem, ...]
    instants: tuple[int, ...]


@dataclass(frozen=True, slots=True)
class _Context:
    grammar: gr.Grammar
    search_id: str
    responsible: str
    period_from_ms: int
    windows: Mapping[str, tuple[int, int]]
    execution: ev.EvaluatorExecution
    series: Mapping[str, _Series]


@dataclass(slots=True)
class _Group:
    events: list[ev.EvaluatorEvent]
    compiled: loop.CompiledSeries | None
    points: IndicatorSeries
    days: frozenset[int]
    indicators: dict[str, IndicatorValues]


@dataclass(slots=True)
class _State:
    """El contexto de la búsqueda en curso, que los procesos heredan con `fork`."""

    context: _Context | None = None


_STATE: Final = _State()
_GROUPS: OrderedDict[tuple[str, str, str], _Group] = OrderedDict()


def _context() -> _Context:
    if _STATE.context is None:
        raise RuntimeError("La búsqueda no tiene contexto.")
    return _STATE.context


def _group_key(definition: Mapping[str, Any]) -> str:
    return gr._jcs(
        {
            "contract": loop.group_contract(definition["contract"]),
            "data_policy": definition["data_policy"],
            "market": definition["market"],
        }
    )


def _points(definition: Mapping[str, Any], events: Sequence[ev.EvaluatorEvent]) -> IndicatorSeries:
    close: list[float] = []
    high: list[float] = []
    low: list[float] = []
    instants: list[int] = []
    for event in events:
        if isinstance(event, ev.WindowCloseEvent):
            break
        point = ev._point_of(definition, event)
        if point is not None:
            close.append(point[0])
            high.append(point[1])
            low.append(point[2])
            instants.append(event.instant_ms)
    return IndicatorSeries(
        close=np.array(close, dtype=np.float64),
        high=np.array(high, dtype=np.float64),
        low=np.array(low, dtype=np.float64),
        instant_ms=np.array(instants, dtype=np.int64),
    )


def _group(role: str, window: WindowName, definition: Mapping[str, Any]) -> _Group:
    """Los eventos y los arrays del grupo de `definition` en una serie y una ventana."""
    context = _context()
    key = (role, window, _group_key(definition))
    found = _GROUPS.get(key)
    if found is not None:
        _GROUPS.move_to_end(key)
        return found
    series = context.series[role]
    from_ms, to_ms = context.windows[window]
    prelude = hs.prepare_host(definition, (item.input for item in series.items))
    config = hs.HostConfig(
        indicators_from_ms=context.period_from_ms,
        window_from_ms=from_ms,
        window_to_ms=to_ms,
        history_profile=series.history_profile,
    )
    upto = bisect.bisect_right(series.instants, to_ms)
    events = list(
        hs.host_events(definition, config, prelude, itertools.islice(series.items, upto), to_ms)
    )
    group = _Group(
        events=events,
        compiled=loop.compile_series(definition, context.execution, events),
        points=_points(definition, events),
        days=st.schedule_days(events, from_ms, to_ms),
        indicators={},
    )
    _GROUPS[key] = group
    while len(_GROUPS) > GROUP_CACHE:
        _GROUPS.popitem(last=False)
    return group


def _settlements(
    group: _Group, definition: Mapping[str, Any], execution: ev.EvaluatorExecution
) -> list[tuple[int, int]]:
    """El instante y el resultado de cada posición liquidada, en orden."""
    rows = None
    if group.compiled is not None:
        indicators = []
        for item in definition["indicators"]:
            name = indicator_key(item)
            values = group.indicators.get(name)
            if values is None:
                values = compute_indicator(item, group.points)
                group.indicators[name] = values
            indicators.append(values)
        rules = compute_rules(definition, indicators, group.points.instant_ms)
        rows = loop.run_candidate(group.compiled, definition, rules)
    if rows is not None:
        settled = rows[rows[:, loop.O_KIND] == loop.D_SETTLE]
        return list(
            zip(
                settled[:, loop.O_INSTANT].tolist(),
                settled[:, loop.O_RESULT].tolist(),
                strict=True,
            )
        )
    # Lo que el bucle no cubre lo decide la referencia, con el mismo resultado.
    out: list[tuple[int, int]] = []
    for step in ev.evaluate(definition, execution, group.events):
        for decision in step.decisions:
            if decision.decision == "liquidar":
                assert decision.result_cents is not None
                out.append((decision.instant_ms, decision.result_cents))
    return out


@dataclass(frozen=True, slots=True)
class _Task:
    role: str
    window: WindowName
    number: int
    genome: tuple[int, ...]
    # Con los centavos de cada día, para la PBO.
    daily: bool


type _Answer = tuple[int, Measurement, tuple[tuple[int, int], ...] | None]


def _measure(task: _Task) -> _Answer:
    context = _context()
    choices = gr.from_genome(task.genome)
    definition = context.grammar.definition(
        choices,
        context.series[task.role].role,
        search_id=context.search_id,
        candidate_number=task.number,
        responsible=context.responsible,
    )
    group = _group(task.role, task.window, definition)
    settlements = _settlements(group, definition, context.execution)
    to_ms = context.windows[task.window][1]
    days = st.daily_cents(settlements, group.days, to_ms)
    measurement = Measurement(
        metric_micros=st.micros(st.daily_sharpe(days)),
        trade_count=len(settlements),
        drawdown_cents=st.max_drawdown_cents(settlements),
    )
    daily = None
    if task.daily:
        totals = dict.fromkeys(group.days, 0)
        for instant, cents in settlements:
            day = min(instant, to_ms - 1) // st.DAY_MS
            totals[day] = totals.get(day, 0) + cents
        daily = tuple(sorted(totals.items()))
    return task.number, measurement, daily


def _measure_chunk(tasks: Sequence[_Task]) -> list[_Answer]:
    return [_measure(task) for task in tasks]


class _Runner:
    """Reparte las mediciones entre los procesos y las reúne por el número de cada candidata."""

    def __init__(self, processes: int) -> None:
        if not isinstance(processes, int) or processes < 1:
            raise ValueError("processes es un entero positivo.")
        self.processes = processes
        self.pool: Any = None

    def start(self, warm: _Task) -> None:
        # Compila el bucle aquí, antes de crear los procesos, para que lo hereden.
        _measure(warm)
        if self.processes > 1:
            self.pool = multiprocessing.get_context("fork").Pool(self.processes)

    def close(self) -> None:
        if self.pool is not None:
            self.pool.terminate()
            self.pool.join()
            self.pool = None

    def run(self, tasks: Sequence[_Task]) -> dict[int, _Answer]:
        if not tasks:
            return {}
        if self.pool is None:
            return {answer[0]: answer for answer in _measure_chunk(tasks)}
        context = _context()
        by_group: dict[str, list[_Task]] = {}
        for task in tasks:
            choices = gr.from_genome(task.genome)
            definition = context.grammar.definition(
                choices,
                context.series[task.role].role,
                search_id=context.search_id,
                candidate_number=0,
                responsible=context.responsible,
            )
            by_group.setdefault(_group_key(definition), []).append(task)
        size = max(1, -(-len(tasks) // (self.processes * 2)))
        chunks = [
            items[start : start + size]
            for _key, items in sorted(by_group.items())
            for start in range(0, len(items), size)
        ]
        answers: dict[int, _Answer] = {}
        for chunk in self.pool.imap_unordered(_measure_chunk, chunks):
            for answer in chunk:
                answers[answer[0]] = answer
        return answers


# ---------------------------------------------------------------------------------------------
# La serie barajada (ADR-0023 §6)


def _units(price: str, scale: int) -> int:
    value = Fraction(price) * 10**scale
    if value.denominator != 1:
        raise ValueError("Un precio tiene más decimales que la escala.")
    return int(value.numerator)


def _price(units: int, scale: int) -> str:
    if units <= 0:
        raise ValueError("La serie barajada da un precio que no es positivo.")
    text = gr._decimal_text(Fraction(units, 10**scale))
    assert text is not None
    return text


def _scale(prices: Iterable[str]) -> int:
    return max((len(price.partition(".")[2]) for price in prices), default=0)


def _rebuilt(first: int, ratios: Sequence[float], order: Sequence[int]) -> list[int]:
    """Los precios desde `first`, en la menor unidad, con los retornos en el orden de `order`: el
    producto de los cocientes, de izquierda a derecha en binario64, por el primer precio, al
    entero más cercano (al par). Solo usa productos y redondeos de IEEE 754, que dan los mismos
    bits en cualquier máquina; un retorno es un cociente positivo, así que ningún precio deja de
    ser positivo salvo que redondee a 0."""
    out: list[int] = []
    product = 1.0
    for position in order:
        product *= ratios[position]
        out.append(round(first * product))
    return out


def shuffled_items(
    items: Sequence[hs.HostItem], symbol: str, rng: np.random.Generator
) -> tuple[hs.HostItem, ...]:
    """La serie con sus retornos barajados: conserva su distribución y destruye su orden (ADR-0023
    §6). En los ticks, el retorno de cada tick es el cociente de su precio con el anterior; en las
    velas de Deriv, cada vela es el cociente de su apertura con el cierre anterior y los de su
    máximo, su mínimo y su cierre con su apertura. El primer precio no cambia, y los demás se
    rehacen desde él (`_rebuilt`), en la menor unidad de los precios de la serie. Lo demás, como
    los instantes, los horarios y las cotizaciones, queda igual."""
    ticks: list[tuple[int, hs.ViewTickInput | hs.HistoryTickInput]] = []
    candles: list[tuple[int, hs.DerivCandleInput]] = []
    for index, item in enumerate(items):
        record = item.input
        if isinstance(record, hs.ViewTickInput | hs.HistoryTickInput) and record.symbol == symbol:
            ticks.append((index, record))
        elif isinstance(record, hs.DerivCandleInput) and record.symbol == symbol:
            candles.append((index, record))
    out = list(items)
    if ticks:
        scale = _scale(record.price for _index, record in ticks)
        units = [_units(record.price, scale) for _index, record in ticks]
        ratios = [b / a for a, b in itertools.pairwise(units)]
        prices = _rebuilt(units[0], ratios, [int(value) for value in rng.permutation(len(ratios))])
        for (index, tick), price in zip(ticks[1:], prices, strict=True):
            out[index] = dataclasses.replace(
                items[index], input=dataclasses.replace(tick, price=_price(price, scale))
            )
    if candles:
        scale = _scale(
            value
            for _index, record in candles
            for value in (record.open, record.high, record.low, record.close)
        )
        bars = [
            tuple(
                _units(value, scale)
                for value in (record.open, record.high, record.low, record.close)
            )
            for _index, record in candles
        ]
        shapes = [
            (bar[0] / previous[3], bar[1] / bar[0], bar[2] / bar[0], bar[3] / bar[0])
            for previous, bar in itertools.pairwise(bars)
        ]
        order = [int(value) for value in rng.permutation(len(shapes))]
        # Como `_rebuilt`: la apertura es el producto de los cocientes hasta su salto, y el cierre,
        # hasta su cuerpo; el máximo y el mínimo, la apertura por los suyos, sin quedar por
        # dentro de la apertura y el cierre al redondear.
        first = bars[0][3]
        product = 1.0
        for (index, candle), position in zip(candles[1:], order, strict=True):
            gap, high, low, last = shapes[position]
            product *= gap
            opening_value = first * product
            opening = round(opening_value)
            product *= last
            close = round(first * product)
            out[index] = dataclasses.replace(
                items[index],
                input=dataclasses.replace(
                    candle,
                    open=_price(opening, scale),
                    high=_price(max(round(opening_value * high), opening, close), scale),
                    low=_price(min(round(opening_value * low), opening, close), scale),
                    close=_price(close, scale),
                ),
            )
    return tuple(out)


# ---------------------------------------------------------------------------------------------
# La búsqueda de una serie


def _generator(seed: int, *key: int) -> np.random.Generator:
    return np.random.Generator(np.random.PCG64(np.random.SeedSequence(seed, spawn_key=key)))


def _fraction_micros(text: str) -> int:
    value = Fraction(text) * 1_000_000
    assert value.denominator == 1
    return value.numerator


def _rank(measurement: Measurement, number: int) -> tuple[int, int]:
    """El orden de la selección: mayor métrica y, con un empate, menor número."""
    return -measurement.metric_micros, number


class _SeriesSearch:
    def __init__(
        self,
        spec: Mapping[str, Any],
        role: str,
        runner: _Runner,
        seed: int,
    ) -> None:
        self.spec = spec
        self.role = role
        self.runner = runner
        self.seed = seed
        self.grammar = _context().grammar
        self.sampler = gr.Sampler(self.grammar)
        self.stages: list[Stage] = []
        self.genomes: list[tuple[int, ...]] = []
        self.duplicate_of: list[int | None] = []
        self.train: list[Measurement | None] = []
        self.validation: dict[int, Measurement] = {}
        self.by_genome: dict[tuple[int, ...], int] = {}
        self.series_role = _context().series[role].role

    # -- Las candidatas

    def _add(self, candidates: Sequence[gr.Choices], stage: Stage) -> list[int]:
        """Las añade a la lista, mide en entrenamiento las nuevas y da el número de cada una o,
        si repite una anterior, el de esa."""
        numbers: list[int] = []
        tasks: list[_Task] = []
        for choices in candidates:
            genome = gr.genome(choices)
            # Una repetida es la que da la misma definición en esta serie: su genoma con el primer
            # lugar de su multiplicador o su duración en la serie.
            key = gr.genome(
                dataclasses.replace(
                    choices, option=self.grammar.role_option(choices, self.series_role)
                )
            )
            number = len(self.genomes)
            self.stages.append(stage)
            self.genomes.append(genome)
            self.train.append(None)
            earlier = self.by_genome.get(key)
            self.duplicate_of.append(earlier)
            if earlier is None:
                self.by_genome[key] = number
                tasks.append(_Task(self.role, "train", number, genome, daily=False))
                numbers.append(number)
            else:
                numbers.append(earlier)
        for number, measurement, _daily in self.runner.run(tasks).values():
            self.train[number] = measurement
        return numbers

    def _measured(self, number: int) -> Measurement:
        measurement = self.train[number]
        assert measurement is not None
        return measurement

    def _best(self, numbers: Iterable[int], count: int) -> list[int]:
        distinct = sorted(set(numbers), key=lambda number: _rank(self._measured(number), number))
        return distinct[:count]

    def _evaluated(self) -> list[int]:
        return [number for number, earlier in enumerate(self.duplicate_of) if earlier is None]

    # -- Las tres etapas

    def random(self) -> None:
        total = self.spec["methods"]["random"]["candidates"]
        rng = _generator(self.seed, _STREAM_RANDOM)
        for start in range(0, total, RANDOM_BATCH):
            count = min(RANDOM_BATCH, total - start)
            self._add([self.sampler.random(rng) for _ in range(count)], "random")

    def evolutionary(self) -> None:
        method = self.spec["methods"]["evolutionary"]
        population = self._best(self._evaluated(), method["population"])
        crossover = _fraction_micros(method["crossover_rate"])
        mutation = _fraction_micros(method["mutation_rate"])
        rng = _generator(self.seed, _STREAM_EVOLUTION)

        def tournament() -> int:
            drawn = rng.integers(0, len(population), size=method["tournament_size"])
            return min(
                (population[int(index)] for index in drawn),
                key=lambda number: _rank(self._measured(number), number),
            )

        for _generation in range(method["generations"]):
            children = []
            for _ in range(method["population"]):
                child = gr.from_genome(self.genomes[tournament()])
                if int(rng.integers(0, 1_000_000)) < crossover:
                    other = gr.from_genome(self.genomes[tournament()])
                    child = self.sampler.crossover(child, other, rng)
                if int(rng.integers(0, 1_000_000)) < mutation:
                    child = self.sampler.mutate(child, rng)
                children.append(child)
            numbers = self._add(children, "evolutionary")
            population = self._best([*population, *numbers], method["population"])

    def optuna_stage(self) -> None:
        method = self.spec["methods"]["optuna"]
        if method["structures"] == 0:
            return
        best: dict[str, int] = {}
        for number in self._evaluated():
            key = self.grammar.structure(gr.from_genome(self.genomes[number]))
            current = best.get(key)
            if current is None or _rank(self._measured(number), number) < _rank(
                self._measured(current), current
            ):
                best[key] = number
        bases = self._best(best.values(), method["structures"])
        multi = method["sampler"] == "nsga2"
        for rank, base_number in enumerate(bases):
            base = gr.from_genome(self.genomes[base_number])
            sites = self.grammar.sites(base, operators=False)
            distributions: dict[str, optuna.distributions.BaseDistribution] = {
                f"p{index}": optuna.distributions.IntDistribution(0, site.count - 1)
                for index, site in enumerate(sites)
            }
            seed = int(
                np.random.SeedSequence(self.seed, spawn_key=(_STREAM_OPTUNA, rank)).generate_state(
                    1, dtype=np.uint32
                )[0]
            )
            sampler: optuna.samplers.BaseSampler = (
                optuna.samplers.NSGAIISampler(
                    seed=seed, population_size=max(2, method["batch_size"])
                )
                if multi
                else optuna.samplers.TPESampler(seed=seed)
            )
            study = optuna.create_study(
                storage=optuna.storages.InMemoryStorage(),
                sampler=sampler,
                study_name=f"estructura-{rank}",
                directions=["maximize", "minimize"] if multi else ["maximize"],
            )
            asked = 0
            while asked < method["trials_per_structure"]:
                count = min(method["batch_size"], method["trials_per_structure"] - asked)
                asked += count
                trials = [study.ask(distributions) for _ in range(count)]
                candidates: list[gr.Choices | None] = []
                for trial in trials:
                    candidates.append(
                        self.grammar.with_values(
                            base,
                            [(site, trial.params[f"p{index}"]) for index, site in enumerate(sites)],
                        )
                    )
                valid = [choices for choices in candidates if choices is not None]
                numbers = iter(self._add(valid, "optuna"))
                for trial, choices in zip(trials, candidates, strict=True):
                    if choices is None:
                        study.tell(trial, state=optuna.trial.TrialState.FAIL)
                        continue
                    measured = self._measured(next(numbers))
                    values = [measured.metric_micros / 1_000_000]
                    if multi:
                        values.append(float(measured.drawdown_cents))
                    study.tell(trial, values)

    # -- La validación

    def measure_finalists(self, count: int) -> list[int]:
        finalists = sorted(self._best(self._evaluated(), count))
        tasks = [
            _Task(self.role, "validation", number, self.genomes[number], daily=False)
            for number in finalists
        ]
        for number, measurement, _daily in self.runner.run(tasks).values():
            self.validation[number] = measurement
        return finalists

    def pbo(self) -> int | None:
        best: dict[str, int] = {}
        for number in self._evaluated():
            key = self.grammar.structure(gr.from_genome(self.genomes[number]))
            current = best.get(key)
            if current is None or _rank(self._measured(number), number) < _rank(
                self._measured(current), current
            ):
                best[key] = number
        chosen = sorted(self._best(best.values(), PBO_STRUCTURES))
        tasks = [
            _Task(self.role, "train", number, self.genomes[number], daily=True) for number in chosen
        ]
        answers = self.runner.run(tasks)
        series = [dict(answers[number][2] or ()) for number in chosen]
        days = sorted(set().union(*series)) if series else []
        return st.pbo_micros([[item.get(day, 0) for day in days] for item in series])

    def result(self, symbol: str, finalists: Sequence[int]) -> SeriesResult:
        rows = tuple(
            CandidateRow(
                candidate_number=number,
                stage=self.stages[number],
                genome=self.genomes[number],
                duplicate_of=self.duplicate_of[number],
                train=self.train[number],
                validation=self.validation.get(number),
            )
            for number in range(len(self.genomes))
        )
        return SeriesResult(self.role, symbol, rows, tuple(finalists))


# ---------------------------------------------------------------------------------------------
# La búsqueda entera


def _check_spec(spec: Mapping[str, Any], data: Mapping[str, SeriesData]) -> None:
    errors = load_validator("research-search-spec").errors(spec)
    if errors:
        raise ValueError(
            "La especificación no es válida: "
            + ", ".join("/".join(str(part) for part in error.path) for error in errors)
            + "."
        )
    rules = gr.spec_rule_errors(spec)
    if rules:
        raise ValueError(
            "La especificación no cumple sus reglas entre campos: " + ", ".join(rules) + "."
        )
    if spec["versions"]["engine"] != gr.ENGINE_VERSION:
        raise ValueError(
            f"La búsqueda es de otra versión del motor; esta es la {gr.ENGINE_VERSION}."
        )
    roles = [item["role"] for item in spec["series"]]
    if roles not in (["market", "shuffled"], ["market", "shuffled", "r_100"]):
        raise ValueError("Las series son la del mercado y después sus controles, en orden.")
    expected = {"market", "r_100"} & set(roles)
    if set(data) != expected:
        raise ValueError("Los datos son los de la serie del mercado y, si la hay, la de R_100.")
    for role in expected:
        symbol = "R_100" if role == "r_100" else spec["market"]["symbol"]
        if data[role].symbol != symbol:
            raise ValueError("Los datos de una serie son los de su símbolo.")
    if data["market"].quality_profile_id != spec["market"]["quality_profile_id"] or (
        data["market"].quality_profile_sha256 != spec["market"]["quality_profile_sha256"]
    ):
        raise ValueError("Los datos del mercado declaran el perfil de la especificación.")


def run_search(
    spec: Mapping[str, Any],
    data: Mapping[str, SeriesData],
    *,
    responsible: str,
    processes: int = 1,
) -> SearchResult:
    """La búsqueda de `spec` sobre sus datos (`market` y, en una búsqueda sobre los ticks del
    oro, `r_100`), con la serie barajada como control, en `processes` procesos.

    `responsible` es la cuenta de la credencial del motor, el responsable de sus candidatas
    (ADR-0023 §6)."""
    _check_spec(spec, data)
    runner = _Runner(processes)
    grammar = gr.Grammar(spec)
    seed = int(spec["seed"])
    search_id = "sha256:" + hashlib.sha256(canonical_json(spec)).hexdigest()
    market = data["market"]
    shuffled = shuffled_items(market.items, market.symbol, _generator(seed, _STREAM_SHUFFLE))
    series: dict[str, _Series] = {}
    for item in spec["series"]:
        role = item["role"]
        source = data["r_100" if role == "r_100" else "market"]
        items = shuffled if role == "shuffled" else source.items
        series[role] = _Series(
            role=grammar.role(
                role, source.symbol, source.quality_profile_id, source.quality_profile_sha256
            ),
            history_profile=source.history_profile,
            items=items,
            instants=tuple(entry.instant_ms for entry in items),
        )
    windows = spec["windows"]
    _STATE.context = _Context(
        grammar=grammar,
        search_id=search_id,
        responsible=responsible,
        period_from_ms=instant_ms(spec["period"]["from_utc"]),
        windows={
            name: (instant_ms(windows[name]["from_utc"]), instant_ms(windows[name]["to_utc"]))
            for name in ("train", "validation")
        },
        execution=ev.EvaluatorExecution(latency_ms=spec["execution"]["latency_ms"], cost_scale="1"),
        series=series,
    )
    _GROUPS.clear()
    try:
        warm = gr.Sampler(grammar).random(_generator(seed, _STREAM_RANDOM))
        runner.start(_Task("market", "train", 0, gr.genome(warm), daily=False))
        results: list[SeriesResult] = []
        pbo: int | None = None
        for item in spec["series"]:
            search = _SeriesSearch(spec, item["role"], runner, seed)
            search.random()
            search.evolutionary()
            search.optuna_stage()
            finalists = search.measure_finalists(item["validation_finalists"])
            if item["role"] == "market":
                pbo = search.pbo()
            results.append(search.result(item["symbol"], finalists))
    finally:
        runner.close()
        _STATE.context = None
        _GROUPS.clear()
    market_result = results[0]
    market_role = series["market"].role
    versions = []
    for number in market_result.finalists:
        definition = grammar.definition(
            gr.from_genome(market_result.rows[number].genome),
            market_role,
            search_id=search_id,
            candidate_number=number,
            responsible=responsible,
        )
        versions.append((number, strategy_version_id(definition)))
    return SearchResult(search_id, tuple(results), tuple(versions), pbo)


# ---------------------------------------------------------------------------------------------
# Las listas y el resumen (ADR-0023 §6 y §7)


@dataclass(frozen=True, slots=True)
class CandidateList:
    """El manifiesto de una lista (`ResearchCandidateList`), con su SHA-256, que es su nombre, y
    sus partes en gzip, en orden."""

    manifest: Mapping[str, Any]
    manifest_sha256: str
    parts: tuple[bytes, ...]


def candidate_list(search_id: str, series: SeriesResult) -> CandidateList:
    """Las partes de NDJSON en gzip de una lista, de 50 000 filas salvo la última, cada fila en
    JCS en su línea, y su manifiesto. El gzip no lleva fecha (`mtime=0`)."""
    validator = load_validator("research-candidate-row")
    parts: list[bytes] = []
    described: list[dict[str, Any]] = []
    for index, start in enumerate(range(0, len(series.rows), PART_ROWS)):
        rows = series.rows[start : start + PART_ROWS]
        lines = []
        for row in rows:
            document = row.document()
            errors = validator.errors(document)
            if errors:
                raise ValueError("Una fila no es un ResearchCandidateRow.")
            lines.append(canonical_json(document) + b"\n")
        logical = b"".join(lines)
        data = gzip.compress(logical, compresslevel=9, mtime=0)
        parts.append(data)
        described.append(
            {
                "logical_bytes": len(logical),
                "logical_sha256": hashlib.sha256(logical).hexdigest(),
                "object_bytes": len(data),
                "object_sha256": hashlib.sha256(data).hexdigest(),
                "part_index": index,
                "row_count": len(rows),
            }
        )
    manifest = {
        "parts": described,
        "role": series.role,
        "row_count": len(series.rows),
        "schema_version": "1.0.0",
        "search_id": search_id,
        "symbol": series.symbol,
    }
    errors = load_validator("research-candidate-list").errors(manifest)
    if errors:
        raise ValueError("El manifiesto no es un ResearchCandidateList.")
    return CandidateList(
        manifest, hashlib.sha256(canonical_json(manifest)).hexdigest(), tuple(parts)
    )


def summary_document(
    result: SearchResult,
    lists: Sequence[CandidateList],
    *,
    location: Literal["permanente", "temporal"],
    started_at_utc: str,
    finished_at_utc: str,
    environment: Mapping[str, Any],
) -> dict[str, Any]:
    """El `ResearchSearchSummary` de una búsqueda terminada, con sus listas ya escritas en
    `location`. Los filtros y el resultado de los controles llegan con el PR 6 de ADR-0025:
    hasta entonces `filters` va vacía y `control`, `not_computed`."""
    if len(lists) != len(result.series):
        raise ValueError("Hay una lista por serie.")
    series: list[dict[str, Any]] = []
    for item, listed in zip(result.series, lists, strict=True):
        if listed.manifest["role"] != item.role or listed.manifest["row_count"] != len(item.rows):
            raise ValueError("La lista no es la de su serie.")
        series.append(
            {
                "control": None if item.role == "market" else "not_computed",
                "duplicates": item.duplicates(),
                "evaluated": item.evaluated(),
                "filters": [],
                "list": {
                    "location": location,
                    "manifest_sha256": listed.manifest_sha256,
                    "row_count": len(item.rows),
                },
                "role": item.role,
                "statistics": {
                    "train": item.statistics("train").document(),
                    "validation": item.statistics("validation").document(),
                },
                "symbol": item.symbol,
                "validation_measurements": len(item.finalists),
            }
        )
    document = {
        "environment": dict(environment),
        "finalists": [
            {"candidate_number": number, "strategy_version_id": version}
            for number, version in result.finalists
        ],
        "finished_at_utc": finished_at_utc,
        "outcome": "completed",
        "pbo": None if result.pbo_micros is None else st.fixed6(result.pbo_micros),
        "schema_version": "1.0.0",
        "search_id": result.search_id,
        "series": series,
        "started_at_utc": started_at_utc,
    }
    errors = load_validator("research-search-summary").errors(document)
    if errors:
        raise ValueError(
            "El resumen no es un ResearchSearchSummary: "
            + ", ".join("/".join(str(part) for part in error.path) for error in errors)
            + "."
        )
    return document
