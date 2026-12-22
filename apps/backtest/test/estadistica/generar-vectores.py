"""Los vectores de la biblioteca estadística (ADR-0025 §14), calculados sin `apps/backtest`.

Escribe `vectores.json` junto a este archivo. Las referencias salen de mpmath con 60 a 800
cifras, de fracciones exactas o de un cálculo en Python escrito aparte desde ADR-0025, no del
TypeScript que prueban. Se ejecuta a mano, con mpmath instalado (no lo usa CI):

    python3 apps/backtest/test/estadistica/generar-vectores.py
    pnpm exec prettier --write apps/backtest/test/estadistica/vectores.json
"""

import hashlib
import json
import math
from fractions import Fraction
from pathlib import Path
from statistics import NormalDist

import mpmath as mp

HERE = Path(__file__).parent
MASK = (1 << 64) - 1

# Las funciones elementales, también en las colas y en los bordes de sus tramos.
EXP = [0.0, 1e-300, 2**-30, 0.3, 0.34657359027997264, 0.3465735902799727, 0.5, 1.0,
       1.0397186279296875, 1.0397207708399179, 2.0, 10.0, -1.0, -0.5, -20.0, -100.0, -700.0,
       -708.5, -740.0, -745.0, 700.0, 709.7]
LOG = [1.0, 2.0, 0.5, 1e-300, 5e-324, 2.2250738585072014e-308, 1e-10, 0.999999, 1.000001,
       1.0000000001, 10.0, 1e300, 0.1, 0.01, 1e-5, 3.0, 1.5, 0.7, 1.4142135623730951]
CDF = [-37.5, -30.0, -20.0, -10.0, -8.0, -5.7, -5.6568, -5.0, -3.0, -1.0, -0.6744, -0.5, -1e-20,
       0.0, 0.3, 0.67448975, 0.7, 1.0, 2.0, 5.0, 5.66, 6.0, 8.0, 8.29]
QUANTILE = [1e-300, 1e-100, 1e-20, 1e-10, 1e-5, 0.001, 0.01, 0.025, 0.075, 0.08, 0.3, 0.5, 0.6,
            0.9, 0.95, 0.975, 0.99, 0.999, 1 - 1e-10]


def elementary():
    mp.mp.dps = 800
    return {
        "exp": [[x, float(mp.exp(mp.mpf(x)))] for x in EXP],
        "log": [[x, float(mp.log(mp.mpf(x)))] for x in LOG],
        "normal_cdf": [[x, float(mp.ncdf(mp.mpf(x)))] for x in CDF],
        "normal_quantile": [
            [p, float(mp.sqrt(2) * mp.erfinv(2 * mp.mpf(p) - 1))] for p in QUANTILE
        ],
    }


def lcg(seed):
    """Un generador congruencial para datos sintéticos, no para la biblioteca."""
    state = seed
    while True:
        state = (6364136223846793005 * state + 1442695040888963407) & MASK
        yield state >> 33


def sharpe_case(name, cents, trials, variance):
    """El Sharpe, sus momentos y el deflactado de ADR-0025 §2 y §4, en Python."""
    returns = [c / 100_000 for c in cents]
    total = 0.0
    for r in returns:
        total += r
    mean = total / len(returns)
    squares = second = third = fourth = 0.0
    for r in returns:
        d = r - mean
        squares += d * d
        second += d * d
        third += d * d * d
        fourth += d * d * d * d
    sharpe = mean / math.sqrt(squares / (len(returns) - 1))
    sigma = math.sqrt(second / len(returns))
    skew = third / len(returns) / (sigma * sigma * sigma)
    kurt = fourth / len(returns) / (sigma * sigma * sigma * sigma)
    gamma = 0.5772156649015329
    normal = NormalDist()
    sr0 = 0.0 if trials == 1 else math.sqrt(variance) * (
        (1 - gamma) * normal.inv_cdf(1 - 1 / trials)
        + gamma * normal.inv_cdf(1 - 1 / (trials * math.e))
    )
    radicand = 1 - skew * sharpe + (kurt - 1) / 4 * sharpe * sharpe
    deflated = None
    if radicand > 0:
        deflated = normal.cdf((sharpe - sr0) * math.sqrt(len(returns) - 1) / math.sqrt(radicand))
    return {"name": name, "cents": cents, "trials": trials, "variance": variance,
            "sharpe": sharpe, "skewness": skew, "kurtosis": kurt, "benchmark": sr0,
            "deflated": deflated}


def sharpe_cases():
    random = lcg(11)
    long = [(next(random) % 4001) - 1900 for _ in range(90)]
    return [
        sharpe_case("diez días", [1200, -500, 300, 0, 0, 800, -1500, 2500, 100, -50], 1, 0.0),
        sharpe_case("noventa días, familia de 50", long, 50, 0.01),
    ]


def betting(xs_cents, stake=1000, starts=None):
    """La prueba por apuestas de ADR-0025 §7, en Python."""
    wealth, total, squares = 1.0, 0.0, 0.0
    trades = []
    for i, cents in enumerate(xs_cents):
        start = starts[i] if starts else i * 10
        trades.append({"start_utc_ms": start, "settled_utc_ms": i * 10 + 5,
                       "result_cents": cents, "stake_cents": stake})
    previous = None
    for i, t in enumerate(trades):
        if previous is not None and t["start_utc_ms"] < previous:
            return trades, {"status": "invalid", "trade_index": i, "reason": "overlapping_trades"}
        x = t["result_cents"] / t["stake_cents"]
        if x < -1:
            return trades, {"status": "invalid", "trade_index": i, "reason": "loss_exceeds_stake"}
        fraction = 0.0
        if i > 0 and squares > 0:
            fraction = min(0.5, max(0.0, total / i / (squares / i)))
        wealth *= 1 + fraction * x
        total += x
        squares += x * x
        previous = t["settled_utc_ms"]
    return trades, {"status": "valid", "trades": len(trades), "wealth": wealth,
                    "passed": wealth >= 200}


def betting_cases():
    random = lcg(5)
    # Gana 3 de cada 4 veces un 90 % de la apuesta y pierde el resto la apuesta entera.
    winner = [900 if next(random) % 4 else -1000 for _ in range(100)]
    # Sin ventaja: gana o pierde la mitad de la apuesta, al azar.
    flat = [500 if next(random) % 2 else -500 for _ in range(120)]
    # Un multiplicador sin ventaja: gana un 2 % casi siempre y a veces pierde la apuesta entera.
    small = [20] * 49 + [-1000] + [20] * 49 + [-1000]
    small_late = [20] * 98 + [-1000, -1000]
    cases = []
    for name, cents, starts in [
        ("gana", winner, None),
        ("sin ventaja", flat, None),
        ("multiplicador sin ventaja", small, None),
        ("multiplicador sin ventaja, pérdidas al final", small_late, None),
        ("las primeras en 0", [0, 0, 300, -100, 300], None),
        ("dos operaciones solapadas", [300, 300, 300], [0, 10, 14]),
        ("pierde más que la apuesta", [300, -1001], None),
    ]:
        trades, result = betting(cents, starts=starts)
        cases.append({"name": name, "trades": trades, "result": result})
    assert cases[0]["result"]["passed"], "la estrategia que gana tiene que pasar"
    assert not any(c["result"].get("passed") for c in cases[1:4])
    return cases


def rotl(x, k):
    return ((x << k) | (x >> (64 - k))) & MASK


def xoshiro(state, count):
    s = list(state)
    out = []
    for _ in range(count):
        out.append((rotl((s[1] * 5) & MASK, 7) * 9) & MASK)
        t = (s[1] << 17) & MASK
        s[2] ^= s[0]
        s[3] ^= s[1]
        s[1] ^= s[2]
        s[0] ^= s[3]
        s[2] ^= t
        s[3] = rotl(s[3], 45)
    return out, s


def seed_of(version, test):
    text = json.dumps([version, test], ensure_ascii=False, separators=(",", ":"))
    digest = hashlib.sha256(text.encode("utf-8")).digest()
    return [int.from_bytes(digest[i:i + 8], "little") for i in range(0, 32, 8)]


def resample(pool, observed, version, test, resamples):
    s = seed_of(version, test)
    limit = (1 << 64) - ((1 << 64) % len(pool))
    target = sum(observed)
    below = 0
    for _ in range(resamples):
        total = 0
        for _ in range(len(observed)):
            while True:
                values, s = xoshiro(s, 1)
                if values[0] < limit:
                    break
            total += pool[values[0] % len(pool)]
        below += total <= target
    return below


def index_rejection():
    """Índices de `[0, 3·2⁵¹)` desde el estado 1, 2, 3, 4: con ese `n` se rechaza 1 de cada 4096."""
    n = 3 * 2**51
    limit = (1 << 64) - ((1 << 64) % n)
    s = [1, 2, 3, 4]
    indices, rejected = [], 0
    while len(indices) < 20_000:
        values, s = xoshiro(s, 1)
        if values[0] < limit:
            indices.append(values[0] % n)
        else:
            rejected += 1
    text = ",".join(str(i) for i in indices)
    return {"n": n, "draws": len(indices), "rejected": rejected,
            "sha256": hashlib.sha256(text.encode("ascii")).hexdigest()}


def random_cases():
    seeded = seed_of("sha256:versión-de-prueba", "comparación con la validación")
    random = lcg(3)
    pool = [(next(random) % 3001) - 1400 for _ in range(45)]
    observed = [(next(random) % 3001) - 1600 for _ in range(31)]
    return {
        "xoshiro_1234": [str(v) for v in xoshiro([1, 2, 3, 4], 8)[0]],
        "index_rejection": index_rejection(),
        "seed": {"version": "sha256:versión-de-prueba", "test": "comparación con la validación",
                 "state": [str(v) for v in seeded],
                 "first": [str(v) for v in xoshiro(seeded, 4)[0]]},
        "resample": {"pool_cents": pool, "observed_cents": observed,
                     "strategy_version": "sha256:versión-de-prueba",
                     "test_name": "comparación con la validación", "resamples": 10_000,
                     "at_or_below": resample(pool, observed, "sha256:versión-de-prueba",
                                             "comparación con la validación", 10_000)},
    }


def poisson_cases():
    mp.mp.dps = 60
    cases = []
    for k, mu in [(0, 3.5), (10, 3.2), (3, 10.0), (72, 72.0), (150, 100.0), (40, 72.5),
                  (500, 520.5), (0, 0.001), (5, 0.001)]:
        m = mp.mpf(mu)
        lower = mp.fsum(mp.exp(-m) * m**j / mp.factorial(j) for j in range(k + 1))
        upper = 1 - lower + mp.exp(-m) * m**k / mp.factorial(k)
        cases.append({"observed": k, "expected": mu, "lower_tail": float(lower),
                      "upper_tail": float(upper),
                      "p_value": float(min(1, 2 * min(lower, upper)))})
    return cases


def binomial_cases():
    cases = []
    for k, n, p in [(4, 20, 0.05), (0, 20, 0.05), (1, 20, 0.05), (20, 20, 0.05), (21, 20, 0.05),
                    (3, 10, 0.5), (4, 20, 0.0), (4, 20, 1.0)]:
        q = Fraction(p)
        tail = sum(
            Fraction(math.comb(n, j)) * q**j * (1 - q) ** (n - j) for j in range(k, n + 1)
        )
        cases.append({"successes": k, "trials": n, "probability": p, "tail": float(tail)})
    return cases


def main():
    vectors = {
        "elementary": elementary(),
        "sharpe": sharpe_cases(),
        "betting": betting_cases(),
        "random": random_cases(),
        "poisson": poisson_cases(),
        "binomial": binomial_cases(),
    }
    path = HERE / "vectores.json"
    path.write_text(json.dumps(vectors, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
