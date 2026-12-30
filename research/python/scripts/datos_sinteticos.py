"""Series sintéticas para las pruebas y la medición de la búsqueda (PR 4c de ADR-0023 §14).

No son datos de Deriv: un paseo al azar con su semilla, sin red ni reloj, con lo que el anfitrión
necesita de los lotes (el horario de cada día, la oferta y las cotizaciones). Con `pattern`, el
precio sube de 08:00 a 16:00 UTC y baja el resto del día lo mismo, así que el día no tiene
tendencia y el patrón solo está en el orden: barajar sus diferencias lo destruye. Cada tick se
mueve al azar hasta `noise` centavos arriba o abajo: 40 por omisión, y unos 436 con un tick cada
2 segundos para la volatilidad de R_100 (`R100_NOISE`).

La misma serie se puede dar en memoria (`series`) o como la vista de un dataset en la caché del
motor (`cached_series`, PR 4d1 de ADR-0023 §14), escrita de parte en parte como la escribe
`apps/backtest`, sin tener la serie entera en memoria.
"""

import gzip
import hashlib
import itertools
from collections.abc import Iterable, Iterator
from typing import Any, Final

import numpy as np

from buoh_research import evaluator as ev
from buoh_research import grammar as gr
from buoh_research import host as hs
from buoh_research.cache import CachedSeries, DatasetView, SeriesCache, ViewPartRef
from buoh_research.contracts import canonical_json
from buoh_research.search import SeriesData

DAY: Final = 86_400_000
HOUR: Final = 3_600_000
# 2026-01-05 00:00 UTC, un lunes.
START: Final = 1_767_571_200_000
PROFILE_SHA: Final = "0123456789abcdef" * 4
#: El movimiento de cada tick, en centavos, que da a un tick cada 2 segundos desde 10 000 la
#: volatilidad de R_100, el 100 % al año: con ticks uniformes de -a a a, su desviación es a/√3, y
#: 10 000 · 1 / √(365 · 43 200) · √3 ≈ 4,36 unidades.
R100_NOISE: Final = 436
MULTIPLIERS: Final = {"R_100": (40, 100, 200, 300, 400), "frxXAUUSD": (50, 100, 150, 250, 500)}


def iso(instant: int) -> str:
    """Un instante en ms como `AAAA-MM-DDTHH:MM:SS.mmmZ`."""
    return str(np.datetime_as_string(np.datetime64(instant, "ms"), unit="ms")) + "Z"


def _decimal(units: int) -> str:
    whole, fraction = divmod(units, 100)
    return f"{whole}.{fraction:02d}".rstrip("0").rstrip(".")


def observation(index: int) -> str:
    """Un `observation_id` con la forma de un UUIDv7, por su número."""
    return f"00000000-0000-7000-8000-{index:012x}"


#: Los números de las cotizaciones, lejos de los de los ticks, que empiezan en 0: como los de los
#: ticks, tienen la forma de un UUIDv7, que `apps/backtest` exige en una posición.
QUOTES_FROM: Final = 10**11


def _records(symbol: str, days: int) -> list[hs.HostInput]:
    """Los registros de los lotes de cada día: su horario, su oferta y sus cotizaciones."""
    records: list[hs.HostInput] = []
    offers: tuple[dict[str, Any], ...] = (
        {"contract_category": "multiplier", "contract_type": "MULTUP"},
        {"contract_category": "multiplier", "contract_type": "MULTDOWN"},
        *(
            {
                "contract_category": "callput",
                "contract_type": kind,
                "min_contract_duration": low,
                "max_contract_duration": high,
            }
            for kind in ("CALL", "PUT")
            for low, high in (
                ({"duration": 1, "duration_unit": "t"}, {"duration": 10, "duration_unit": "t"}),
                ({"duration": 15, "duration_unit": "s"}, {"duration": 1, "duration_unit": "d"}),
            )
        ),
    )
    quotes = itertools.count(QUOTES_FROM)
    for day in range(days):
        start = START + day * DAY
        date = ev._date_of(start // DAY)
        records.append(hs.SessionInput(symbol, start, date, ((start, start + DAY),)))
        records.append(hs.OfferInput(symbol, start, offers))
        for kind in ("MULTUP", "MULTDOWN"):
            for multiplier in MULTIPLIERS[symbol]:
                records.append(
                    hs.QuoteInput(
                        symbol=symbol,
                        received_at_ms=start,
                        place=ev.ObservationRef("lotes_cotizaciones", 1, observation(next(quotes))),
                        contract=hs.MultiplierQuoted(kind, str(multiplier)),
                        stake="10",
                        amount="0.36",
                    )
                )
        for kind in ("CALL", "PUT"):
            for count, unit in ((5, "t"), (15, "s"), (1, "m"), (5, "m"), (15, "m"), (60, "m")):
                records.append(
                    hs.QuoteInput(
                        symbol=symbol,
                        received_at_ms=start,
                        place=ev.ObservationRef("lotes_cotizaciones", 1, observation(next(quotes))),
                        contract=hs.CallPutQuoted(kind, count, unit),  # type: ignore[arg-type]
                        stake="10",
                        amount="19.5",
                    )
                )
    return records


def _data(
    symbol: str,
    days: int,
    *,
    seed: int,
    step_ms: int,
    pattern: bool,
    profile: ev.EvaluatorProfile,
    noise: int = 40,
) -> Iterator[hs.HostInput]:
    """La salud al principio y un tick cada `step_ms`, de uno en uno."""
    rng = np.random.default_rng(seed)
    yield hs.HealthInput(START, ev.EvaluatorHealth("healthy", (), False, None))
    steps = days * DAY // step_ms
    moves = rng.integers(-noise, noise + 1, size=steps)
    price = 1_000_000
    for index in range(steps):
        instant = START + index * step_ms
        drift = 0
        if pattern:
            hour = instant % DAY // HOUR
            drift = 12 if 8 <= hour < 16 else -6
        price = max(1000, price + int(moves[index]) + drift)
        yield hs.ViewTickInput(
            instant_ms=instant + 40,
            symbol=symbol,
            price=_decimal(price),
            source_time_ms=instant,
            origin="stream",
            place=ev.ObservationRef(symbol, 1, observation(index)),
            after_unrecorded=False,
            profile=profile,
        )


def _profile(symbol: str, profile_id: str | None) -> ev.EvaluatorProfile:
    return ev.EvaluatorProfile(id=profile_id or f"sintetico-{symbol.lower()}", sha256=PROFILE_SHA)


def series(
    symbol: str,
    days: int,
    *,
    seed: int,
    step_ms: int = 30_000,
    pattern: bool = False,
    profile_id: str | None = None,
    noise: int = 40,
) -> SeriesData:
    """`days` días desde `START` de ticks de `symbol`, uno cada `step_ms`, en memoria."""
    profile = _profile(symbol, profile_id)
    data = _data(
        symbol, days, seed=seed, step_ms=step_ms, pattern=pattern, profile=profile, noise=noise
    )
    items = tuple(hs.merge_host_inputs([list(data), _records(symbol, days)]))
    return SeriesData(
        symbol=symbol,
        quality_profile_id=profile.id,
        quality_profile_sha256=PROFILE_SHA,
        history_profile=None,
        items=items,
    )


# El dataset de la vista sintética: no es el de ningún dataset publicado.
DATASET_ID: Final = "sha256:" + "5" * 64


def view_events(inputs: Iterable[hs.HostInput]) -> Iterator[dict[str, Any]]:
    """Los `DataViewEvent` de la vista que dan esas entradas con `view_inputs`, como los escribe
    `apps/backtest`: los campos que el motor no lee, con valores fijos."""
    for item in inputs:
        if isinstance(item, hs.HealthInput):
            yield {
                "connected_in_log": True,
                "dataset_id": DATASET_ID,
                "instant_utc": iso(item.instant_ms),
                "kind": "health",
                "open_conditions": [],
                "pending_continuity_symbols": [],
                "report": {
                    "backlog_bytes": 0,
                    "backlog_count": 0,
                    "connection_state": "connected",
                    "execution_mode": "disabled",
                    "last_event_time_utc": None,
                    "last_observation_id": None,
                    "last_published_dataset_id": None,
                    "last_received_at_utc": None,
                    "open_condition_types": list(item.health.open_condition_types),
                    "schema_version": "1.0.0",
                    "service_health": item.health.service_health,
                    "source": "deriv_options",
                },
                "schema_version": "1.0.0",
                "segment_index": 0,
                "source_event_id": observation(10**12 - 1),
            }
            continue
        assert isinstance(item, hs.ViewTickInput)
        yield {
            "dataset_id": DATASET_ID,
            "event_time_utc": iso(item.source_time_ms),
            "instant_utc": iso(item.instant_ms),
            "kind": "tick",
            "observation_id": item.place.observation_id,
            "origin": item.origin,
            "quality_flags": ["after_unrecorded"] if item.after_unrecorded else [],
            "quote_decimal": item.price,
            "schema_version": "1.0.0",
            "segment_index": 0,
            "symbol": item.symbol,
            "tick_fingerprint_sha256": hashlib.sha256(
                item.place.observation_id.encode()
            ).hexdigest(),
            "unrecorded_since_utc": None,
        }


def view_parts(
    events: Iterable[dict[str, Any]], rows: int = 50_000
) -> Iterator[tuple[bytes, ViewPartRef]]:
    """Las partes de la vista, como `ViewPartWriter` de `apps/backtest`: una línea en JCS por
    evento, en un gzip, de `rows` filas salvo la última."""
    lines: list[bytes] = []

    def part() -> tuple[bytes, ViewPartRef]:
        logical = b"".join(lines)
        data = gzip.compress(logical, compresslevel=9, mtime=0)
        ref = ViewPartRef(
            object_sha256=hashlib.sha256(data).hexdigest(),
            logical_sha256=hashlib.sha256(logical).hexdigest(),
            row_count=len(lines),
        )
        lines.clear()
        return data, ref

    for event in events:
        lines.append(canonical_json(event) + b"\n")
        if len(lines) == rows:
            yield part()
    if lines:
        yield part()


def cached_series(
    cache: SeriesCache,
    symbol: str,
    days: int,
    *,
    seed: int,
    step_ms: int = 30_000,
    pattern: bool = False,
    profile_id: str | None = None,
    rows: int = 50_000,
    noise: int = 40,
) -> SeriesData:
    """La serie de `series`, como la vista de un dataset en `cache`: escribe sus partes de una en
    una, y la serie se lee de ahí."""
    profile = _profile(symbol, profile_id)
    data = _data(
        symbol, days, seed=seed, step_ms=step_ms, pattern=pattern, profile=profile, noise=noise
    )
    parts = []
    for content, ref in view_parts(view_events(data), rows):
        cache.add_view_part(content, ref)
        parts.append(ref)
    view = DatasetView(sequence=symbol, log_number=1, profile=profile, parts=tuple(parts))
    return SeriesData(
        symbol=symbol,
        quality_profile_id=profile.id,
        quality_profile_sha256=PROFILE_SHA,
        history_profile=None,
        items=CachedSeries(cache, [view], [_records(symbol, days)]),
    )


def spec(
    *,
    days: int,
    train_days: int,
    symbol: str = "R_100",
    random: int = 40,
    generations: int = 2,
    population: int = 10,
    structures: int = 2,
    trials: int = 6,
    batch: int = 3,
    sampler: str = "tpe",
    finalists: int = 5,
    seed: str = "20261202",
) -> dict[str, Any]:
    """Una `ResearchSearchSpec` pequeña sobre una serie de `series`."""
    end = START + days * DAY
    middle = START + train_days * DAY
    roles = ["market", "shuffled"] + (["r_100"] if symbol == "frxXAUUSD" else [])
    return {
        "execution": {
            "before_first_quote": "first_quote_backwards",
            "cost_scale": "1",
            "latency_ms": 1000,
        },
        "grammar": {
            "callput": None,
            "constants": [
                {"indicator": "hour_utc", "max": "23", "min": "0"},
                {"indicator": "return", "max": "0.0005", "min": "-0.0005"},
            ],
            "entry_hours": False,
            "entry_weekdays": False,
            "indicator_library_version": "1.0.0",
            "indicators": [
                {"indicator": "hour_utc", "k": None, "n": None},
                {"indicator": "return", "k": None, "n": {"max": 30, "min": 1}},
                {"indicator": "sma", "k": None, "n": {"max": 60, "min": 2}},
            ],
            "max_conditions_per_group": 2,
            "max_data_age_ms": {"max": 60_000, "min": 60_000},
            "max_drawdown_percent": "50",
            "max_entries_per_day": {"max": 20, "min": 1},
            "max_groups": 2,
            "max_indicators": 3,
            "min_seconds_between_entries": {"max": 3600, "min": 0},
            "multiplier": {
                "exit_rules": True,
                "max_duration_ms": {"max": 4 * HOUR, "min": 600_000},
                "multipliers": [100],
                "stop_loss": {"max": "9", "min": "1"},
                "take_profit": None,
            },
            "operators": ["crosses_above", "crosses_below", "gt", "lt"],
            "sides": ["down", "up"],
            "signal_expiry_ms": {"max": 60_000, "min": 30_000},
            "strategy_schema_version": "1.0.0",
            "timeframes": ["1m"],
        },
        "market": {
            "data": "ticks",
            "quality_profile_id": f"sintetico-{symbol.lower()}",
            "quality_profile_sha256": PROFILE_SHA,
            "source": "deriv_options",
            "symbol": symbol,
        },
        "methods": {
            "evolutionary": {
                "crossover_rate": "0.700000",
                "generations": generations,
                "mutation_rate": "0.300000",
                "population": population,
                "tournament_size": 3,
            },
            "optuna": {
                "batch_size": batch,
                "objectives": ["daily_sharpe"]
                if sampler == "tpe"
                else ["daily_sharpe", "max_drawdown"],
                "sampler": sampler,
                "structures": structures,
                "trials_per_structure": trials,
            },
            "random": {"candidates": random},
        },
        "period": {"from_utc": iso(START), "to_utc": iso(end)},
        "primary_metric": "daily_sharpe",
        "schema_version": "1.0.0",
        "seed": seed,
        "series": [
            {
                "role": role,
                "sequences": sorted(
                    ["lotes_cotizaciones", "lotes_horarios", "R_100" if role == "r_100" else symbol]
                ),
                "symbol": "R_100" if role == "r_100" else symbol,
                "validation_finalists": finalists,
            }
            for role in roles
        ],
        "versions": {"engine": gr.ENGINE_VERSION, "evaluator": "1.0.0"},
        "windows": {
            "train": {"from_utc": iso(START + DAY), "to_utc": iso(middle)},
            "validation": {"from_utc": iso(middle), "to_utc": iso(end)},
        },
    }
