"""Series sintéticas para las pruebas y la medición de la búsqueda (PR 4c de ADR-0023 §14).

No son datos de Deriv: un paseo al azar con su semilla, sin red ni reloj, con lo que el anfitrión
necesita de los lotes (el horario de cada día, la oferta y las cotizaciones). Con `pattern`, el
precio sube de 08:00 a 16:00 UTC y baja el resto del día lo mismo, así que el día no tiene
tendencia y el patrón solo está en el orden: barajar sus diferencias lo destruye.
"""

from typing import Any, Final

import numpy as np

from buoh_research import evaluator as ev
from buoh_research import host as hs
from buoh_research.search import SeriesData

DAY: Final = 86_400_000
HOUR: Final = 3_600_000
# 2026-01-05 00:00 UTC, un lunes.
START: Final = 1_767_571_200_000
PROFILE_SHA: Final = "0123456789abcdef" * 4
MULTIPLIERS: Final = {"R_100": (40, 100, 200, 300, 400), "frxXAUUSD": (50, 100, 150, 250, 500)}


def iso(instant: int) -> str:
    """Un instante en ms como `AAAA-MM-DDTHH:MM:SS.mmmZ`."""
    return str(np.datetime_as_string(np.datetime64(instant, "ms"), unit="ms")) + "Z"


def _decimal(units: int) -> str:
    whole, fraction = divmod(units, 100)
    return f"{whole}.{fraction:02d}".rstrip("0").rstrip(".")


def series(
    symbol: str,
    days: int,
    *,
    seed: int,
    step_ms: int = 30_000,
    pattern: bool = False,
    profile_id: str | None = None,
) -> SeriesData:
    """`days` días desde `START` de ticks de `symbol`, uno cada `step_ms`."""
    profile_id = profile_id or f"sintetico-{symbol.lower()}"
    profile = ev.EvaluatorProfile(id=profile_id, sha256=PROFILE_SHA)
    rng = np.random.default_rng(seed)
    records: list[hs.HostInput] = []
    data: list[hs.HostInput] = [
        hs.HealthInput(START, ev.EvaluatorHealth("healthy", (), False, None))
    ]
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
                        place=ev.ObservationRef(
                            "lotes_cotizaciones", 1, f"m{day}{kind}{multiplier}"
                        ),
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
                        place=ev.ObservationRef(
                            "lotes_cotizaciones", 1, f"c{day}{kind}{count}{unit}"
                        ),
                        contract=hs.CallPutQuoted(kind, count, unit),  # type: ignore[arg-type]
                        stake="10",
                        amount="19.5",
                    )
                )
    steps = days * DAY // step_ms
    noise = rng.integers(-40, 41, size=steps)
    price = 1_000_000
    for index in range(steps):
        instant = START + index * step_ms
        drift = 0
        if pattern:
            hour = instant % DAY // HOUR
            drift = 12 if 8 <= hour < 16 else -6
        price = max(1000, price + int(noise[index]) + drift)
        data.append(
            hs.ViewTickInput(
                instant_ms=instant + 40,
                symbol=symbol,
                price=_decimal(price),
                source_time_ms=instant,
                origin="stream",
                place=ev.ObservationRef(symbol, 1, f"t{index}"),
                after_unrecorded=False,
                profile=profile,
            )
        )
    items = tuple(hs.merge_host_inputs([data, records]))
    return SeriesData(
        symbol=symbol,
        quality_profile_id=profile_id,
        quality_profile_sha256=PROFILE_SHA,
        history_profile=None,
        items=items,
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
        "versions": {"engine": "1.0.0", "evaluator": "1.0.0"},
        "windows": {
            "train": {"from_utc": iso(START + DAY), "to_utc": iso(middle)},
            "validation": {"from_utc": iso(middle), "to_utc": iso(end)},
        },
    }
