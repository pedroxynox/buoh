"""Los tramos de ticks del anfitrión (precisión del PR que arma cada grupo más barato de ADR-0023
§14): con los ticks seguidos en columnas, `merge_host_blocks` da los mismos registros que
`merge_host_inputs`, `host_blocks` los mismos eventos y el mismo estado que `host_events` y `step`
de uno en uno, y `SeriesBuilder` y los puntos de los indicadores, las mismas filas.

La serie es sintética y tiene a propósito lo que saca a un tick de su tramo: la historia y después
la captura, ticks repetidos y fuera de orden, tramos sin datos, ticks de otro símbolo y de otro
perfil, saltos de más de la antigüedad máxima, cambios de día y de horario con sus reaperturas,
contratos que dejan de ofrecerse, cotizaciones y rechazos en el mismo instante que un tick o que
un plazo, salud degradada y la apertura y el cierre de la ventana en medio. Los eventos esperados
son los del anfitrión de uno en uno (`host_events`), que fijan los vectores de
`test-vectors/strategy-host/v1`.
"""

import copy
import dataclasses
import itertools
import random
import shutil
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any, Final

import numpy as np
import pytest

from buoh_research import compiled_loop as loop
from buoh_research import evaluator as ev
from buoh_research import host as hs
from buoh_research import search as se
from buoh_research.cache import BatchDataset, CachedSeries, DatasetView, SeriesCache
from scripts import datos_sinteticos as ds
from tests.test_host import PROFILES, items, prepare, project
from tests.vectors import read_json

CASES: Final[list[dict[str, Any]]] = read_json("strategy-host/v1", "host.json")
RESPONSIBLE: Final = "01934f3a-7b2c-7d4e-8f60-0a1b2c3d4e5f"
MINUTE: Final = 60_000
HOUR: Final = 60 * MINUTE
DAY: Final = 24 * HOUR
# 2026-01-05 a las 23:00 UTC: la serie cruza la medianoche y dos cierres del horario, y termina
# antes de `UNTIL`, hasta donde pasa el tiempo.
T0: Final = ds.START + 23 * HOUR
END: Final = T0 + 3 * HOUR
UNTIL: Final = END + HOUR


def _base(name: str) -> dict[str, Any]:
    return copy.deepcopy(next(case for case in CASES if case["name"] == name)["definition"])


def _definitions() -> list[dict[str, Any]]:
    out = []
    for name in ("velas_de_buoh", "sube_baja_ofrecido"):
        for timeframe in ("tick", "15s", "1m", "5m", "15m"):
            for age in (5000, 60_000):
                definition = _base(name)
                definition["market"]["timeframe"] = timeframe
                definition["data_policy"]["max_data_age_ms"] = age
                ev._check_definition(definition)
                out.append(definition)
    return out


DEFINITIONS: Final = _definitions()
CONFIGS: Final = (
    hs.HostConfig(
        indicators_from_ms=T0,
        window_from_ms=T0 + 50 * MINUTE,
        window_to_ms=T0 + 150 * MINUTE,
        history_profile=PROFILES["history"],
    ),
    hs.HostConfig(
        indicators_from_ms=T0 + 7 * MINUTE + 333,
        window_from_ms=T0 + 70 * MINUTE,
        window_to_ms=None,
        history_profile=None,
    ),
)


def _declared(definition: dict[str, Any]) -> ev.EvaluatorProfile:
    market = definition["market"]
    return ev.EvaluatorProfile(
        id=market["quality_profile_id"], sha256=market["quality_profile_sha256"]
    )


def _session(day: int, received: int, intervals: list[tuple[int, int]]) -> hs.SessionInput:
    start = ds.START + day * DAY
    return hs.SessionInput(
        symbol="R_100",
        received_at_ms=received,
        date=ev._date_of(start // DAY),
        intervals=tuple((start + low, start + high) for low, high in intervals),
    )


def _offer(received: int, offered: bool) -> hs.OfferInput:
    offers: tuple[dict[str, Any], ...] = (
        {"contract_category": "multiplier", "contract_type": "MULTUP"},
        {"contract_category": "multiplier", "contract_type": "MULTDOWN"},
        {
            "contract_category": "callput",
            "contract_type": "CALL",
            "min_contract_duration": {"duration": 15, "duration_unit": "s"},
            "max_contract_duration": {"duration": 1, "duration_unit": "d"},
        },
    )
    return hs.OfferInput(symbol="R_100", received_at_ms=received, offers=offers if offered else ())


def _quote(received: int, number: int, multiplier: bool, amount: str) -> hs.QuoteInput:
    contract: hs.MultiplierQuoted | hs.CallPutQuoted = (
        hs.MultiplierQuoted("MULTUP", "100") if multiplier else hs.CallPutQuoted("CALL", 5, "m")
    )
    return hs.QuoteInput(
        symbol="R_100",
        received_at_ms=received,
        place=ev.ObservationRef("lotes_cotizaciones", 1, ds.observation(ds.QUOTES_FROM + number)),
        contract=contract,
        stake="10",
        amount=amount,
    )


@dataclasses.dataclass(frozen=True)
class Mixed:
    data: list[hs.HostInput]
    records: list[hs.HostInput]
    quotes: list[hs.HostInput]

    def items(self) -> list[hs.HostItem]:
        return list(hs.merge_host_inputs([self.data, self.records, self.quotes]))

    def blocks(self) -> Iterator[hs.HostItem | hs.TickBlock]:
        return hs.merge_host_blocks(hs.tick_columns(self.data), [self.records, self.quotes])


def mixed(
    seed: int, definition: dict[str, Any], *, invalid: bool = False, backwards: bool = True
) -> Mixed:
    """La serie de R_100 de esta prueba, de las 23:00 a las 02:00 UTC; con `invalid`, algunos
    ticks de la vista tienen un precio que no es canónico, que con velas corta la serie, y con
    `backwards`, una hora de la fuente anterior a la del tick anterior, que el bucle compilado no
    compila."""
    rng = random.Random(seed)
    declared = _declared(definition)
    data: list[hs.HostInput] = []
    price = 1_000_000
    number = 0
    source = T0
    instant = T0
    history_until = T0 + 40 * MINUTE
    view = False

    def text() -> str:
        return ds._decimal(price)

    def place(sequence: str) -> ev.ObservationRef:
        return ev.ObservationRef(sequence, 1, ds.observation(number))

    while source < END:
        draw = rng.random()
        step = rng.choice((500, 1000, 1500, 2000, 2500))
        if draw < 0.004:
            step = rng.choice((7000, 61_000, 75_000, 4 * MINUTE, 16 * MINUTE))
        source += step
        price = max(1000, price + rng.randint(-40, 40))
        number += 1
        if source < history_until:
            if draw < 0.01:
                data.append(hs.UnrecordedInput("R_100", source - step + 1, source - 1))
            repeated = source - step if 0.01 <= draw < 0.02 else source
            data.append(
                hs.HistoryTickInput(
                    symbol="R_100" if not 0.02 <= draw < 0.025 else "R_50",
                    price=text(),
                    source_time_ms=repeated,
                    place=place("lotes_historia_r_100"),
                    profile=PROFILES["history"] if draw < 0.95 else declared,
                )
            )
            continue
        if not view:
            # La vista empieza con su salud.
            view = True
            data.append(hs.HealthInput(source, ev.EvaluatorHealth("healthy", (), False, None)))
        if 0.03 <= draw < 0.035:
            data.append(hs.HealthInput(source, ev.EvaluatorHealth("degraded", (), True, None)))
        elif 0.035 <= draw < 0.04:
            data.append(hs.HealthInput(source, ev.EvaluatorHealth("healthy", (), False, None)))
        instant = max(instant, source + rng.choice((0, 3, 40, 900)))
        if 0.04 <= draw < 0.045:
            instant -= 2000
        data.append(
            hs.ViewTickInput(
                instant_ms=instant,
                symbol="R_100",
                price="01.5" if 0.045 <= draw < 0.047 and invalid else text(),
                source_time_ms=source - 3000 if 0.05 <= draw < 0.055 and backwards else source,
                origin="history_recovery" if 0.06 <= draw < 0.07 else "stream",
                place=place("R_100"),
                after_unrecorded=0.07 <= draw < 0.08,
                profile=declared if draw < 0.97 else PROFILES["other"],
            )
        )
    day0, day1 = 0, 1
    records: list[hs.HostInput] = [
        _session(day0, ds.START, [(0, 23 * HOUR + 20 * MINUTE), (23 * HOUR + 25 * MINUTE, DAY)]),
        _session(day1, ds.START + 20 * HOUR, [(0, 30 * MINUTE), (45 * MINUTE, DAY)]),
        _offer(ds.START, True),
        _offer(T0 + 95 * MINUTE + 7, False),
        _offer(T0 + 100 * MINUTE, True),
        _session(day1, T0 + 110 * MINUTE, [(0, 30 * MINUTE), (50 * MINUTE, 22 * HOUR)]),
    ]
    # Un contrato y unas cotizaciones en el mismo instante que un tick de la vista: con el mismo
    # instante, los contratos van antes que los datos, y las cotizaciones, después.
    ticks = [item.instant_ms for item in data if isinstance(item, hs.ViewTickInput)]
    records.append(_offer(rng.choice(ticks), True))
    records.sort(key=hs.host_input_instant)
    quotes: list[hs.HostInput] = []
    times = sorted(
        [ds.START + 12 * HOUR, ds.START + DAY, T0 + 61 * MINUTE + 1]
        + rng.sample(ticks, 6)
        + [rng.randrange(T0, END) for _ in range(6)]
    )
    for index, received in enumerate(times):
        quotes.append(_quote(received, index, index % 2 == 0, "0.36" if index % 2 == 0 else "19.5"))
        if index % 3 == 0:
            quotes.append(_quote(received, 100 + index, index % 2 == 1, "0.5"))
        if index == 4:
            quotes.append(hs.RejectionInput("R_100", received + 1, "MULTUP", "100"))
    quotes.sort(key=hs.host_input_instant)
    return Mixed(data, records, quotes)


def _prelude(definition: dict[str, Any], series: Mixed) -> hs.HostPrelude:
    return hs.prepare_host(definition, [*series.records, *series.quotes])


CASES_OF: Final = [
    (seed, index, config_index)
    for seed in (1, 2)
    for index in range(len(DEFINITIONS))
    for config_index in range(len(CONFIGS))
]


def test_la_serie_tiene_lo_que_saca_a_un_tick_de_su_tramo() -> None:
    series = mixed(1, DEFINITIONS[0])
    kinds = {type(item).__name__ for item in series.data}
    assert kinds == {"HistoryTickInput", "ViewTickInput", "HealthInput", "UnrecordedInput"}
    blocks = list(series.blocks())
    assert sum(isinstance(item, hs.TickBlock) for item in blocks) > 20
    ticks = sum(isinstance(item, hs.ViewTickInput | hs.HistoryTickInput) for item in series.data)
    assert ticks > 3000
    assert sum(len(item) for item in blocks if isinstance(item, hs.TickBlock)) > 0.8 * ticks


@pytest.mark.parametrize("seed", [1, 2, 3])
def test_los_tramos_dan_los_registros_de_merge_host_inputs(seed: int) -> None:
    series = mixed(seed, DEFINITIONS[0])
    blocks = list(series.blocks())
    assert list(hs.block_items(blocks)) == series.items()
    # Ningún tramo tiene en medio un registro de otra fuente ni retrocede.
    for item in blocks:
        if isinstance(item, hs.TickBlock):
            assert bool((np.diff(item.instants) >= 0).all())


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_con_los_vectores_del_anfitrion_dan_sus_mismos_eventos(case: dict[str, Any]) -> None:
    definition = case["definition"]
    host = prepare(case)
    found = [
        event
        for output in hs.host_blocks(
            definition, host.config, host.prelude, hs.group_ticks(items(case)), case["until_ms"]
        )
        for event in (output.events() if isinstance(output, hs.TickEvents) else output)
    ]
    assert [project(definition, event) for event in found] == case["expected"]


def _state(host: hs.StrategyHost) -> dict[str, Any]:
    state = dict(vars(host))
    for name in ("_plan", "_plan_schedules", "_out", "definition", "config", "prelude"):
        state.pop(name)
    return state


def _compare(
    definition: dict[str, Any], config: hs.HostConfig, series: Mixed, until: int
) -> tuple[int, int]:
    """`step_block` con cada tramo y `step` con cada registro, frente a `step` con cada registro
    de uno en uno: los mismos eventos, y el mismo estado después de cada tramo y de cada registro.
    Da cuántos ticks pasaron en columnas y cuántos `TickEvent` hubo."""
    prelude = _prelude(definition, series)
    reference = hs.StrategyHost(definition, config, prelude)
    host = hs.StrategyHost(definition, config, prelude)
    expected: list[ev.EvaluatorEvent] = []
    found: list[ev.EvaluatorEvent] = []
    quiet = 0
    for item in series.blocks():
        if isinstance(item, hs.TickBlock):
            for one in item.items():
                expected.extend(reference.step(one))
            for output in host.step_block(item):
                if isinstance(output, hs.TickEvents):
                    quiet += len(output)
                    found.extend(output.events())
                else:
                    found.extend(output)
        else:
            expected.extend(reference.step(item))
            found.extend(host.step(item))
        assert _state(host) == _state(reference)
    expected.extend(reference.advance(until))
    found.extend(host.advance(until))
    assert found == expected
    assert _state(host) == _state(reference)
    # Lo mismo de una vez, con `host_blocks`.
    events = hs.block_events(hs.host_blocks(definition, config, prelude, series.blocks(), until))
    assert list(events) == list(hs.host_events(definition, config, prelude, series.items(), until))
    return quiet, sum(isinstance(event, ev.TickEvent) for event in expected)


@pytest.mark.parametrize(("seed", "index", "config_index"), CASES_OF)
def test_host_blocks_da_los_eventos_y_el_estado_de_cada_paso(
    seed: int, index: int, config_index: int
) -> None:
    definition, config = DEFINITIONS[index], CONFIGS[config_index]
    # Sin velas, un precio que no es canónico pasa el anfitrión, y el bucle no compila la serie.
    series = mixed(
        seed, definition, invalid=seed == 2 and definition["market"]["timeframe"] == "tick"
    )
    quiet, ticks = _compare(definition, config, series, UNTIL)
    assert quiet > ticks // 2


# Una serie de varios días, del lunes 2026-01-05 al viernes 2026-01-09 (`ds.START`), con el mercado
# abierto todo el día salvo el jueves, sin ticks ese día: un tick justo a la medianoche del
# miércoles, cuando el evaluador todavía guarda el horario del lunes, seguido de una cotización
# que corta su tramo; el primer tick del viernes, tras más de un día sin ticks y después de una
# cotización de ese día, en un tramo de un solo tick; y, en la vela de las 23:55 del martes, el
# mismo precio escrito de dos formas («1000.5» y «1000.50», «999.3» y «999.30») a los dos lados de
# una cotización. Con el mismo valor, la vela se queda con el primer texto (`_higher`).
MONDAY: Final = ds.START
MIDNIGHT: Final = MONDAY + 2 * DAY
FRIDAY: Final = MONDAY + 4 * DAY
TIE: Final = MIDNIGHT - 5 * MINUTE
PAUSE_UNTIL: Final = FRIDAY + 2 * HOUR
PAUSE_CONFIGS: Final = (
    hs.HostConfig(
        indicators_from_ms=MONDAY + HOUR,
        window_from_ms=MONDAY + HOUR + 5 * MINUTE,
        window_to_ms=FRIDAY + HOUR,
        history_profile=None,
    ),
    hs.HostConfig(
        indicators_from_ms=MONDAY + HOUR + 333,
        window_from_ms=MONDAY + 2 * HOUR,
        window_to_ms=None,
        history_profile=None,
    ),
)


def pauses(definition: dict[str, Any]) -> Mixed:
    """La serie de varios días de esta prueba, con su horario de cada día recibido la víspera."""
    declared = _declared(definition)
    numbers = itertools.count()
    data: list[hs.HostInput] = [
        hs.HealthInput(MONDAY + HOUR, ev.EvaluatorHealth("healthy", (), False, None))
    ]

    def tick(at: int, price: str) -> None:
        data.append(
            hs.ViewTickInput(
                instant_ms=at,
                symbol="R_100",
                price=price,
                source_time_ms=at,
                origin="stream",
                place=ev.ObservationRef("R_100", 1, ds.observation(next(numbers))),
                after_unrecorded=False,
                profile=declared,
            )
        )

    for at in range(MONDAY + HOUR, MONDAY + HOUR + 10 * MINUTE, 5000):
        tick(at, "1000")
    ties = {TIE: "1000.5", TIE + 5000: "1000.50", TIE + 10_000: "999.3", TIE + 14_000: "999.30"}
    times = sorted({*range(MIDNIGHT - 10 * MINUTE, MIDNIGHT + 10 * MINUTE + 1, 5000), *ties})
    for at in times:
        tick(at, ties.get(at, "999.9" if at < TIE else "999.8"))
    tick(FRIDAY + 30 * MINUTE + 5000, "1001")
    for at in range(FRIDAY + 30 * MINUTE + 10_000, FRIDAY + 40 * MINUTE, 5000):
        tick(at, "1001.5")
    records: list[hs.HostInput] = [
        _session(0, MONDAY, [(0, DAY)]),
        _session(1, MONDAY + 20 * HOUR, [(0, DAY)]),
        _session(2, MONDAY + DAY + 20 * HOUR, [(0, DAY)]),
        _session(3, MONDAY + 2 * DAY + 20 * HOUR, []),
        _session(4, MONDAY + 3 * DAY + 20 * HOUR, [(0, DAY)]),
        _offer(MONDAY, True),
    ]
    records.sort(key=hs.host_input_instant)
    quotes: list[hs.HostInput] = []
    for number, received in enumerate(
        (
            MONDAY,
            TIE + 2000,
            TIE + 12_000,
            MIDNIGHT + 2000,
            FRIDAY + 30 * MINUTE,
            FRIDAY + 30 * MINUTE + 7000,
        )
    ):
        quotes.append(_quote(received, 2 * number, True, "0.36"))
        quotes.append(_quote(received, 2 * number + 1, False, "19.5"))
    return Mixed(data, records, quotes)


@pytest.mark.parametrize("config_index", range(len(PAUSE_CONFIGS)))
@pytest.mark.parametrize("index", range(len(DEFINITIONS)))
def test_tras_una_pausa_y_a_medianoche_da_los_eventos_y_el_estado_de_cada_paso(
    index: int, config_index: int
) -> None:
    definition = DEFINITIONS[index]
    series = pauses(definition)
    blocks = [item for item in series.blocks() if isinstance(item, hs.TickBlock)]
    # Los tramos que pide la prueba: uno que termina con el tick de la medianoche y otro de un solo
    # tick, el primero del viernes.
    assert any(int(item.instants[-1]) == MIDNIGHT for item in blocks)
    assert any(
        len(item) == 1 and int(item.instants[0]) == FRIDAY + 30 * MINUTE + 5000 for item in blocks
    )
    quiet, ticks = _compare(definition, PAUSE_CONFIGS[config_index], series, PAUSE_UNTIL)
    assert quiet > ticks // 2


def _built(
    definition: dict[str, Any],
    outputs: Iterator[tuple[ev.EvaluatorEvent, ...] | hs.TickEvents],
    directory: Path | None,
) -> tuple[Any, ...]:
    """Las filas del bucle y los puntos, como en `search._build_group`, o el error que corta la
    serie: un precio que no es canónico en un tick que es un punto lo corta en los dos caminos."""
    builder = loop.SeriesBuilder(definition, ev.EvaluatorExecution(1000, "1"), directory)
    points = se._Points(definition)
    try:
        for output in outputs:
            if isinstance(output, hs.TickEvents):
                builder.add_ticks(output)
                points.add_ticks(output)
            else:
                for event in output:
                    builder.add(event)
                    points.add(event)
    except ValueError as error:
        return ("error", str(error))
    return _arrays(builder.finish()), tuple(values.tobytes() for values in points.columns())


def _arrays(series: loop.CompiledSeries | None) -> tuple[Any, ...] | None:
    if series is None:
        return None
    return (
        tuple(
            np.asarray(values).tobytes()
            for values in (
                series.integers,
                series.numbers,
                series.exact,
                series.starts,
                series.ends,
                series.data,
                series.block,
            )
        ),
        np.asarray(series.integers).flags.f_contiguous,
        (series.day_from, series.days, series.points, dict(series.quote_amounts)),
    )


@pytest.mark.parametrize(
    "case",
    [(*case, False, False) for case in CASES_OF[::2]]
    + [(2, 0, 0, True, False), (2, 11, 1, True, False), (1, 4, 0, False, True)],
)
def test_las_filas_del_bucle_y_los_puntos_son_los_de_cada_evento(
    case: tuple[int, int, int, bool, bool], tmp_path: Path
) -> None:
    seed, index, config_index, invalid, backwards = case
    definition, config = DEFINITIONS[index], CONFIGS[config_index]
    assert not invalid or definition["market"]["timeframe"] == "tick"
    series = mixed(seed, definition, invalid=invalid, backwards=backwards)
    prelude = _prelude(definition, series)

    def one_by_one() -> Iterator[tuple[ev.EvaluatorEvent, ...]]:
        yield tuple(hs.host_events(definition, config, prelude, series.items(), UNTIL))

    for directory in (None, tmp_path):
        if directory is not None:
            (directory / "a").mkdir()
            (directory / "b").mkdir()
        expected = _built(definition, one_by_one(), None if directory is None else directory / "a")
        found = _built(
            definition,
            hs.host_blocks(definition, config, prelude, series.blocks(), UNTIL),
            None if directory is None else directory / "b",
        )
        assert found == expected
        assert (expected[0] == "error") == invalid
        # Sin lo que el bucle no compila, la serie se compila y sus filas se comparan.
        assert (expected[0] is None) == (backwards and not invalid)
        if directory is not None and not invalid:
            for path in sorted((directory / "a").iterdir()):
                assert (directory / "b" / path.name).read_bytes() == path.read_bytes(), path.name
        if directory is not None:
            # En el /tmp de buoh-motor-probar, que en Ubuntu 26.04 es por defecto un tmpfs, sus
            # archivos cuentan en su MemoryMax: unos 77 MiB entre los 43 casos. pytest borra la
            # carpeta de cada prueba que pasa (`tmp_path_retention_policy`), y estas, en cuanto se
            # comparan.
            shutil.rmtree(directory / "a")
            shutil.rmtree(directory / "b")


def _tick_events(
    price: str,
    *,
    history: bool = False,
    instants: tuple[int, int] = (10, 20),
    sources: tuple[int, int] = (10, 20),
) -> hs.TickEvents:
    table, codes = hs.price_table([price, "10.5"])
    columns = hs.TickColumns(
        history=history,
        symbol="R_100",
        raw=np.array(instants, dtype=np.int64),
        sources=np.array(sources, dtype=np.int64),
        codes=codes,
        table=table,
        observations=[ds.observation(1), ds.observation(2)],
        sequence="R_100",
        log_number=1,
        profile=PROFILES["other"],
        origins=None if history else np.zeros(2, dtype=np.uint8),
        after=None if history else np.zeros(2, dtype=np.bool_),
    )
    return hs.TickEvents(
        columns, columns.raw, ev.DataProfile(PROFILES["other"].id, PROFILES["other"].sha256, False)
    )


@pytest.mark.parametrize("price", ["10.25", "01.5", "-0", "1e3", "0"])
def test_un_tramo_que_el_bucle_rechazaria_va_de_uno_en_uno(price: str) -> None:
    definition = DEFINITIONS[0]
    events = _tick_events(price)
    expected = loop.SeriesBuilder(definition, ev.EvaluatorExecution(1000, "1"))
    for event in events.events():
        expected.add(event)
    found = loop.SeriesBuilder(definition, ev.EvaluatorExecution(1000, "1"))
    found.add_ticks(events)
    assert found.ok == expected.ok
    assert _arrays(found.finish()) == _arrays(expected.finish())


def test_un_tramo_cuyo_dato_retrocede_va_de_uno_en_uno() -> None:
    """El bucle rechaza un tick cuya hora de la fuente es anterior a la del dato anterior, también
    si llega en un tramo: el anfitrión no da un tramo así, y el bucle lo comprueba igual."""
    definition = DEFINITIONS[0]
    first = _tick_events("10.25", instants=(5, 6), sources=(15, 16))
    later = _tick_events("10.25")
    expected = loop.SeriesBuilder(definition, ev.EvaluatorExecution(1000, "1"))
    for event in [*first.events(), *later.events()]:
        expected.add(event)
    found = loop.SeriesBuilder(definition, ev.EvaluatorExecution(1000, "1"))
    found.add_ticks(first)
    found.add_ticks(later)
    assert not expected.ok
    assert found.ok == expected.ok


def test_los_puntos_de_unos_ticks_que_no_cierran_velas() -> None:
    definition = DEFINITIONS[2]
    assert definition["market"]["timeframe"] == "15s"
    points = se._Points(definition)
    points.add_ticks(_tick_events("10.25"))
    assert all(len(values) == 0 for values in points.columns())


def test_el_tramo_de_la_cache_es_el_de_sus_registros(tmp_path: Path) -> None:
    definition = DEFINITIONS[0]
    series = mixed(4, definition)
    cache = SeriesCache(tmp_path)
    history = [item for item in series.data if isinstance(item, hs.HistoryTickInput)]
    # Con el mismo instante que el tick que lo sigue, un tramo sin datos va después de él.
    exact = [
        hs.UnrecordedInput("R_100", item.source_time_ms - 10, item.source_time_ms)
        for item in history[100::400]
    ]
    gaps = tuple(
        sorted(
            [item for item in series.data if isinstance(item, hs.UnrecordedInput)] + exact,
            key=hs.host_input_instant,
        )
    )
    parts = []
    for start in range(0, len(history), 700):
        sha = f"{start:064x}"
        cache.add_batch_part(sha, history[start : start + 700], logical_sha256="f" * 64)
        parts.append(sha)
    # El perfil y el lugar de cada tick los pone su dataset.
    datasets = [
        BatchDataset(
            sequence="lotes_historia_r_100",
            log_number=1,
            profile=PROFILES["history"],
            parts=tuple(parts),
            between=gaps,
        )
    ]
    live = [
        item
        for item in series.data
        if isinstance(item, hs.ViewTickInput | hs.HealthInput)
        and not (isinstance(item, hs.ViewTickInput) and item.price == "01.5")
    ]
    refs = []
    for content, ref in ds.view_parts(ds.view_events(live), 900):
        cache.add_view_part(content, ref)
        refs.append(ref)
    declared = _declared(definition)
    view = DatasetView(sequence="R_100", log_number=1, profile=declared, parts=tuple(refs))
    quotes = [item for item in series.quotes if isinstance(item, hs.QuoteInput)]
    rejections = tuple(item for item in series.quotes if isinstance(item, hs.RejectionInput))
    cache.add_batch_part("e" * 64, quotes, logical_sha256="d" * 64)
    quote_set = BatchDataset(
        sequence="lotes_cotizaciones",
        log_number=1,
        profile=declared,
        parts=("e" * 64,),
        between=rejections,
    )
    source = CachedSeries(cache, [view], [series.records], history=datasets, quotes=[quote_set])
    blocks = list(source.blocks())
    assert sum(isinstance(item, hs.TickBlock) for item in blocks) > 10
    assert list(hs.block_items(blocks)) == list(source)
    # La serie barajada, desde la caché y desde la memoria.
    for base in (source, se.ItemsSource(tuple(source))):
        rng = np.random.default_rng(5)
        shuffled = se.ShuffledSource(base, "R_100", rng)
        assert list(hs.block_items(shuffled.blocks())) == list(shuffled)
    assert list(hs.block_items(se.source_blocks(se.ItemsSource(tuple(source))))) == list(source)


@pytest.mark.parametrize("index", [2, 3, 12])
def test_con_velas_un_precio_que_no_es_canonico_da_el_mismo_error(index: int) -> None:
    definition, config = DEFINITIONS[index], CONFIGS[0]
    series = mixed(1, definition)
    position = next(
        number
        for number, item in enumerate(series.data)
        if isinstance(item, hs.ViewTickInput) and item.source_time_ms > T0 + 60 * MINUTE
    )
    broken = series.data[position]
    assert isinstance(broken, hs.ViewTickInput)
    series.data[position + 1 : position + 1] = [dataclasses.replace(broken, price="01.5")]
    prelude = _prelude(definition, series)
    with pytest.raises(ValueError, match="decimal canónico") as expected:
        list(hs.host_events(definition, config, prelude, series.items(), UNTIL))
    with pytest.raises(ValueError, match="decimal canónico") as found:
        list(hs.block_events(hs.host_blocks(definition, config, prelude, series.blocks(), UNTIL)))
    assert str(found.value) == str(expected.value)


def lone(definition: dict[str, Any]) -> Mixed:
    """Ticks cada 5 s, y un tick solo, con un precio que no es canónico, al principio de un
    intervalo de 15 s: el siguiente tick llega 15 s después."""
    declared = _declared(definition)
    numbers = itertools.count()
    data: list[hs.HostInput] = [
        hs.HealthInput(MONDAY + HOUR, ev.EvaluatorHealth("healthy", (), False, None))
    ]

    def tick(at: int, price: str) -> None:
        data.append(
            hs.ViewTickInput(
                instant_ms=at,
                symbol="R_100",
                price=price,
                source_time_ms=at,
                origin="stream",
                place=ev.ObservationRef("R_100", 1, ds.observation(next(numbers))),
                after_unrecorded=False,
                profile=declared,
            )
        )

    for at in range(MONDAY + HOUR, MONDAY + HOUR + 10 * MINUTE, 5000):
        tick(at, "1000")
    alone = MONDAY + HOUR + 10 * MINUTE + 15_000
    tick(alone, "01.5")
    for at in range(alone + 15_000, alone + 15_000 + 5 * MINUTE, 5000):
        tick(at, "1000.5")
    records: list[hs.HostInput] = [_session(0, MONDAY, [(0, DAY)]), _offer(MONDAY, True)]
    quotes: list[hs.HostInput] = [
        _quote(MONDAY, 0, True, "0.36"),
        _quote(MONDAY, 1, False, "19.5"),
    ]
    return Mixed(data, records, quotes)


@pytest.mark.parametrize(
    "index",
    [index for index, item in enumerate(DEFINITIONS) if item["market"]["timeframe"] != "tick"],
)
def test_una_vela_abierta_con_un_precio_que_no_es_canonico(index: int) -> None:
    """Con velas de 15 s, el tick siguiente cierra la vela del precio que no es canónico sin
    leerlo, y no hay error; con velas más largas, la alarga y falla. Los tramos dan lo mismo."""
    definition = DEFINITIONS[index]
    series = lone(definition)
    config = PAUSE_CONFIGS[0]
    prelude = _prelude(definition, series)

    def outcome(events: Callable[[], Iterator[ev.EvaluatorEvent]]) -> list[Any] | tuple[str, str]:
        try:
            return list(events())
        except ValueError as error:
            return ("error", str(error))

    expected = outcome(
        lambda: hs.host_events(definition, config, prelude, series.items(), PAUSE_UNTIL)
    )
    found = outcome(
        lambda: hs.block_events(
            hs.host_blocks(definition, config, prelude, series.blocks(), PAUSE_UNTIL)
        )
    )
    assert found == expected
    assert isinstance(expected, list) == (definition["market"]["timeframe"] == "15s")
    if isinstance(expected, list):
        _compare(definition, config, series, PAUSE_UNTIL)


def test_un_tramo_se_corta_en_el_cierre_como_takewhile() -> None:
    series = mixed(5, DEFINITIONS[0])
    items = series.items()
    for until in (T0, T0 + 61 * MINUTE + 1, items[500].instant_ms, END + DAY):
        cut = list(hs.block_items(hs.blocks_until(series.blocks(), until)))

        def before(item: hs.HostItem, at: int = until) -> bool:
            return item.instant_ms <= at

        assert cut == list(itertools.takewhile(before, items))


def _one_by_one(
    role: str, window: Any, definition: dict[str, Any]
) -> Iterator[tuple[ev.EvaluatorEvent, ...]]:
    """`search._group_blocks` sin tramos: los eventos del anfitrión de uno en uno."""
    yield tuple(se._group_events(role, window, definition))


@pytest.mark.parametrize("processes", [1, 4])
def test_la_busqueda_da_lo_mismo_que_sin_tramos(
    processes: int, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cache = SeriesCache(tmp_path / "caché")
    gold = ds.cached_series(cache, "frxXAUUSD", 4, seed=4, step_ms=15_000, pattern=True, rows=3000)
    r_100 = ds.cached_series(cache, "R_100", 4, seed=5, step_ms=20_000, rows=3000)
    spec = ds.spec(
        days=4,
        train_days=3,
        symbol="frxXAUUSD",
        random=12,
        generations=1,
        population=4,
        structures=1,
        trials=4,
        batch=1,
        finalists=3,
    )
    spec["grammar"]["timeframes"] = ["tick", "15s", "1m"]
    data = {"market": gold, "r_100": r_100}
    found = se.run_search(
        spec, data, responsible=RESPONSIBLE, processes=processes, work_dir=tmp_path / "g"
    )
    with monkeypatch.context() as patch:
        patch.setattr(se, "_group_blocks", _one_by_one)
        # La referencia, en un solo proceso: la búsqueda da lo mismo con 1 y con 4 procesos
        # (`test_search.py`). Con 4 procesos que arman los eventos de uno en uno, con la suite
        # entera la prueba pasaba en local de 1 GiB entre la memoria anónima y /tmp, más que el
        # MemoryMax=1G de buoh-motor-probar.
        expected = se.run_search(
            spec, data, responsible=RESPONSIBLE, processes=1, work_dir=tmp_path / "g"
        )
    assert found == expected
    for first, second in zip(found.series, expected.series, strict=True):
        assert se.candidate_list(found.search_id, first) == se.candidate_list(
            expected.search_id, second
        )
    # Las candidatas operan: las listas comparan mediciones, no solo ceros.
    trades = [row.train.trade_count for series in found.series for row in series.rows if row.train]
    assert sum(count > 0 for count in trades) > len(trades) // 4


@pytest.mark.parametrize("seed", range(6))
def test_el_plazo_sale_de_span_mientras_no_cambia_el_dia_ni_el_horario(seed: int) -> None:
    rng = random.Random(seed)
    sessions = [
        hs.DaySession(
            ev._date_of(day),
            (
                (day * DAY + 3 * HOUR, day * DAY + 9 * HOUR),
                (day * DAY + 9 * HOUR + 5 * MINUTE, day * DAY + DAY),
            ),
        )
        for day in (20_458, 20_459)
    ]
    plan = ev.DeadlinePlan(sessions)
    for _ in range(300):
        now = 20_458 * DAY + rng.randrange(2 * DAY)
        best, open_, reopen = plan.span(now)
        later = rng.randrange(now, best)
        assert plan.span(later) == (best, open_, reopen)
        last = rng.choice((None, now - rng.randrange(200_000)))
        age = rng.choice((5001, 60_001, 75_001))
        assert plan.deadline(now, last, age) == ev.policy_deadline(sessions, now, last, age)
