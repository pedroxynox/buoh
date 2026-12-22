import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  bettingTest,
  type BettingTestResult,
  type BettingTrade,
  binomialUpperTail,
  dailyMoments,
  dailySharpe,
  deflatedSharpe,
  exp,
  expectedMaxSharpe,
  fixed6,
  log,
  micros,
  normalCdf,
  normalQuantile,
  poissonTest,
  probabilisticSharpe,
  resampleComparison,
  seededGenerator,
  Xoshiro256StarStar,
} from '../../src/estadistica/index.js';

// La biblioteca estadística (ADR-0025 §8 y §14), sin red, reloj real ni azar sin semilla. Lo
// esperado sale de `vectores.json`, que escribe `generar-vectores.py` sin este paquete: mpmath con
// cientos de cifras, fracciones exactas y un cálculo en Python escrito aparte desde ADR-0025; del
// artículo de Bailey y López de Prado; o de cifras escritas a mano.

interface Vectors {
  readonly elementary: Record<
    'exp' | 'log' | 'normal_cdf' | 'normal_quantile',
    readonly (readonly [number, number])[]
  >;
  readonly sharpe: readonly {
    readonly name: string;
    readonly cents: readonly number[];
    readonly trials: number;
    readonly variance: number;
    readonly sharpe: number;
    readonly skewness: number;
    readonly kurtosis: number;
    readonly benchmark: number;
    readonly deflated: number | null;
  }[];
  readonly betting: readonly {
    readonly name: string;
    readonly trades: readonly BettingTrade[];
    readonly result: BettingTestResult;
  }[];
  readonly random: {
    readonly xoshiro_1234: readonly string[];
    readonly index_rejection: {
      readonly n: number;
      readonly draws: number;
      readonly rejected: number;
      readonly sha256: string;
    };
    readonly seed: {
      readonly version: string;
      readonly test: string;
      readonly state: readonly string[];
      readonly first: readonly string[];
    };
    readonly resample: {
      readonly pool_cents: readonly number[];
      readonly observed_cents: readonly number[];
      readonly strategy_version: string;
      readonly test_name: string;
      readonly resamples: number;
      readonly at_or_below: number;
    };
  };
  readonly poisson: readonly {
    readonly observed: number;
    readonly expected: number;
    readonly lower_tail: number;
    readonly upper_tail: number;
    readonly p_value: number;
  }[];
  readonly binomial: readonly {
    readonly successes: number;
    readonly trials: number;
    readonly probability: number;
    readonly tail: number;
  }[];
}

const vectors = JSON.parse(
  readFileSync(new URL('vectores.json', import.meta.url), 'utf8'),
) as Vectors;

const view = new DataView(new ArrayBuffer(8));

function bitsOf(value: number): string {
  view.setFloat64(0, value);
  return view.getBigUint64(0).toString(16).padStart(16, '0');
}

/** La distancia en ulps entre dos binario64 del mismo signo. */
function ulps(a: number, b: number): number {
  if (a === b) return 0;
  view.setFloat64(0, a);
  const x = view.getBigInt64(0);
  view.setFloat64(0, b);
  const y = view.getBigInt64(0);
  return Number(x > y ? x - y : y - x);
}

function relative(actual: number, expected: number): number {
  return expected === 0 ? Math.abs(actual) : Math.abs(actual - expected) / Math.abs(expected);
}

describe('las funciones propias (ADR-0025 §8)', () => {
  // La cota de cada una frente al valor correctamente redondeado de mpmath: fdlibm, menos de 1 ulp;
  // Cody y AS 241, unas pocas ulps (la revisión del PR midió 6 como mucho).
  const cases = [
    ['exp', exp, 1],
    ['log', log, 1],
    ['normal_cdf', normalCdf, 8],
    ['normal_quantile', normalQuantile, 8],
  ] as const;

  it.each(cases)('%s, cerca del valor exacto, también en las colas', (name, fn, bound) => {
    for (const [x, expected] of vectors.elementary[name]) {
      expect(ulps(fn(x), expected), `${name}(${String(x)})`).toBeLessThanOrEqual(bound);
    }
  });

  it('dan siempre los mismos bits', () => {
    // Fijados con esta versión: si cambian, cambian los informes ya publicados.
    const fixed: readonly [string, number, number][] = [
      ['exp', 1, exp(1)],
      ['exp', 0.5, exp(0.5)],
      ['exp', -740, exp(-740)],
      ['log', 10, log(10)],
      ['log', 1e-300, log(1e-300)],
      ['normal_cdf', -1, normalCdf(-1)],
      ['normal_cdf', -30, normalCdf(-30)],
      ['normal_quantile', 0.975, normalQuantile(0.975)],
      ['normal_quantile', 1e-20, normalQuantile(1e-20)],
    ];
    expect(fixed.map(([name, x, value]) => [name, x, bitsOf(value)])).toEqual([
      // e redondeado es …769: fdlibm da 1 ulp más, dentro de su cota.
      ['exp', 1, '4005bf0a8b14576a'],
      ['exp', 0.5, '3ffa61298e1e069c'],
      // Un subnormal.
      ['exp', -740, '0000000000000055'],
      ['log', 10, '40026bb1bbb55516'],
      ['log', 1e-300, 'c085963447f87fb5'],
      ['normal_cdf', -1, '3fc44ed0bb7cb20b'],
      ['normal_cdf', -30, '16f7795ad05ea397'],
      ['normal_quantile', 0.975, '3fff5c0331eeff82'],
      ['normal_quantile', 1e-20, 'c022865170b43a4b'],
    ]);
  });

  it('dan los mismos bits en 5000 puntos de cada tramo', () => {
    // Las entradas salen de `xoshiro256**` y de operaciones exactas; el SHA-256 de los bits de las
    // salidas está fijado con esta versión.
    const generator = new Xoshiro256StarStar([1n, 2n, 3n, 4n]);
    const uniform = (): number => Number(generator.next() >> 11n) / 2 ** 53;
    const bitsBelow = (mask: bigint): number => {
      view.setBigUint64(0, generator.next() & mask);
      return view.getFloat64(0);
    };
    const digest = (fn: (x: number) => number, input: () => number): string => {
      const hash = createHash('sha256');
      const bytes = new DataView(new ArrayBuffer(8));
      for (let i = 0; i < 5000; i += 1) {
        bytes.setFloat64(0, fn(input()));
        hash.update(new Uint8Array(bytes.buffer));
      }
      return hash.digest('hex').slice(0, 16);
    };
    expect({
      exp: digest(exp, () => -745 + uniform() * 1454.7),
      exp_small: digest(exp, () => -3 + uniform() * 6),
      log: digest(log, () => bitsBelow(0x7fefffffffffffffn)),
      log_near_1: digest(log, () => 0.5 + uniform() * 1.5),
      normal_cdf: digest(normalCdf, () => -38 + uniform() * 47),
      normal_quantile: digest(normalQuantile, () => bitsBelow(0x3fefffffffffffffn)),
      normal_quantile_center: digest(normalQuantile, () => uniform()),
    }).toEqual({
      exp: '75efce57c2da94f0',
      exp_small: '2d0cee6d37882d1a',
      log: 'c001ee41ccbe334f',
      log_near_1: '2dfa4b2e0bae0cb2',
      normal_cdf: 'ef544ae3b00e0525',
      normal_quantile: '5e055a3e49412241',
      normal_quantile_center: 'f19318ce57282215',
    });
  });

  it('en los bordes', () => {
    expect(exp(Number.NaN)).toBeNaN();
    expect(exp(710)).toBe(Infinity);
    expect(exp(-746)).toBe(0);
    expect(exp(0)).toBe(1);
    expect(log(0)).toBe(-Infinity);
    expect(log(-1)).toBeNaN();
    expect(log(Infinity)).toBe(Infinity);
    expect(log(1)).toBe(0);
    expect(normalCdf(-38)).toBe(0);
    expect(normalCdf(9)).toBe(1);
    expect(normalCdf(0)).toBe(0.5);
    expect(normalQuantile(0)).toBe(-Infinity);
    expect(normalQuantile(1)).toBe(Infinity);
    expect(normalQuantile(0.5)).toBe(0);
    expect(() => normalQuantile(1.5)).toThrow(RangeError);
  });

  it('la inversa deshace la distribución', () => {
    for (const p of [1e-12, 0.001, 0.2, 0.5, 0.8, 0.999]) {
      expect(relative(normalCdf(normalQuantile(p)), p)).toBeLessThan(1e-14);
    }
  });
});

describe('el Sharpe diario, sus momentos y el deflactado (ADR-0025 §2 y §4)', () => {
  it.each(vectors.sharpe)('$name', (vector) => {
    const moments = dailyMoments(vector.cents);
    // Solo sumas, productos y raíces: los mismos bits que el cálculo de Python.
    expect(dailySharpe(vector.cents)).toBe(vector.sharpe);
    expect(moments).toEqual({
      days: vector.cents.length,
      sharpe: vector.sharpe,
      skewness: vector.skewness,
      kurtosis: vector.kurtosis,
    });
    const deflated = deflatedSharpe(vector.cents, vector.trials, vector.variance);
    // Python usa `math.log`, `math.erf` y `NormalDist`: las mismas fórmulas con otras funciones.
    expect(relative(deflated.benchmark, vector.benchmark)).toBeLessThan(1e-14);
    expect(deflated.value).not.toBeNull();
    expect(vector.deflated).not.toBeNull();
    expect(relative(deflated.value ?? NaN, vector.deflated ?? NaN)).toBeLessThan(1e-13);
  });

  it('el ejemplo numérico de Bailey y López de Prado', () => {
    // Sharpe anual 2,5, 1250 días, γ₃ = −3, γ₄ = 10, N = 100 y V = 1/2 anual, con 250 días al
    // año: SR₀ ≈ 0,1132 diario y el Sharpe deflactado ≈ 0,9004 (artículo de 2014, §4 y apéndice).
    const benchmark = expectedMaxSharpe(100, 0.5 / 250);
    expect(benchmark).toBeCloseTo(0.1132, 4);
    const value = probabilisticSharpe(
      { days: 1250, sharpe: 2.5 / Math.sqrt(250), skewness: -3, kurtosis: 10 },
      benchmark,
    );
    expect(value).toBeCloseTo(0.9004, 4);
  });

  it('con N = 1 no hay selección, y SR₀ = 0', () => {
    expect(expectedMaxSharpe(1, 0.5)).toBe(0);
    expect(() => expectedMaxSharpe(0, 0.5)).toThrow(RangeError);
    expect(() => expectedMaxSharpe(2, -1)).toThrow(RangeError);
  });

  it('con el radicando en 0 o negativo, no está definido', () => {
    // 1 − γ₃·SR + (γ₄ − 1)/4·SR² con γ₃ = 2, SR = 1 y γ₄ = 5 es 0 exacto.
    expect(probabilisticSharpe({ days: 40, sharpe: 1, skewness: 2, kurtosis: 5 })).toBeNull();
    expect(probabilisticSharpe({ days: 40, sharpe: 1, skewness: 2, kurtosis: 2 })).toBeNull();
  });

  it('con el Sharpe indefinido, ni el Sharpe ni el deflactado', () => {
    for (const cents of [[], [500], [300, 300, 300], [0, 0]]) {
      expect(dailySharpe(cents)).toBeNull();
      expect(dailyMoments(cents)).toBeNull();
      expect(deflatedSharpe(cents, 10, 0.01).value).toBeNull();
    }
    expect(() => dailySharpe([1.5, 2])).toThrow(RangeError);
  });

  it('dos valores simétricos tienen γ₃ = 0 y γ₄ = 1', () => {
    const symmetric = dailyMoments([100, -100, 100, -100]);
    expect(symmetric?.skewness).toBe(0);
    expect(symmetric?.kurtosis).toBeCloseTo(1, 12);
  });
});

describe('la prueba por apuestas (ADR-0025 §7)', () => {
  it.each(vectors.betting)('$name', ({ trades, result }) => {
    // Solo sumas, productos y cocientes: la misma riqueza, bit a bit, que el cálculo de Python.
    expect(bettingTest(trades)).toEqual(result);
  });

  it('el multiplicador sin ventaja no pasa, aunque los primeros 30 días ganen todos', () => {
    const vector = vectors.betting.find(({ name }) => name === 'multiplicador sin ventaja');
    if (vector === undefined) throw new Error('falta el vector del multiplicador sin ventaja');
    const first = vector.trades.slice(0, 30).map(({ result_cents }) => result_cents);
    expect(first.every((cents) => cents > 0)).toBe(true);
    expect(bettingTest(vector.trades)).toMatchObject({ status: 'valid', passed: false });
  });

  it('pasa al llegar a 200 y no por debajo', () => {
    // Con λ = 0,5 desde la segunda, cada operación que gana la apuesta entera multiplica por 1,5.
    const trades = (count: number): BettingTrade[] =>
      Array.from({ length: count }, (_, i) => ({
        start_utc_ms: i * 10,
        settled_utc_ms: i * 10 + 5,
        result_cents: 1000,
        stake_cents: 1000,
      }));
    // 1,5^13 ≈ 194,6 y 1,5^14 ≈ 291,9.
    expect(bettingTest(trades(14))).toMatchObject({ passed: false, wealth: 1.5 ** 13 });
    expect(bettingTest(trades(15))).toMatchObject({ passed: true, wealth: 1.5 ** 14 });
  });

  it('pasa con la riqueza en 200 exactos', () => {
    // λ = 0,5 desde la segunda: 7 operaciones con X = 2 multiplican por 2^7 y 2 con X = 0,5, por
    // 1,25²: 128 · 1,5625 = 200, exacto. Con la última en X = 0,4, 192.
    const trade = (i: number, cents: number): BettingTrade => ({
      start_utc_ms: i * 10,
      settled_utc_ms: i * 10 + 5,
      result_cents: cents,
      stake_cents: 1000,
    });
    const cents = [2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 500];
    const exact = [...cents, 500].map((value, i) => trade(i, value));
    const below = [...cents, 400].map((value, i) => trade(i, value));
    expect(bettingTest(exact)).toEqual({ status: 'valid', trades: 10, wealth: 200, passed: true });
    expect(bettingTest(below)).toEqual({ status: 'valid', trades: 10, wealth: 192, passed: false });
  });

  it('una operación que empieza justo al liquidarse la anterior vale', () => {
    const result = bettingTest([
      { start_utc_ms: 0, settled_utc_ms: 10, result_cents: 100, stake_cents: 1000 },
      { start_utc_ms: 10, settled_utc_ms: 20, result_cents: 100, stake_cents: 1000 },
    ]);
    expect(result.status).toBe('valid');
  });

  it('rechaza una operación mal formada', () => {
    const trade = { start_utc_ms: 0, settled_utc_ms: 10, result_cents: 1, stake_cents: 1000 };
    expect(() => bettingTest([{ ...trade, settled_utc_ms: -1 }])).toThrow(RangeError);
    expect(() => bettingTest([{ ...trade, stake_cents: 0 }])).toThrow(RangeError);
    expect(() => bettingTest([{ ...trade, result_cents: 0.5 }])).toThrow(RangeError);
    expect(bettingTest([])).toEqual({ status: 'valid', trades: 0, wealth: 1, passed: false });
  });
});

describe('el azar con su semilla (ADR-0025 §8)', () => {
  it('xoshiro256** da la secuencia de referencia', () => {
    const generator = new Xoshiro256StarStar([1n, 2n, 3n, 4n]);
    const values = vectors.random.xoshiro_1234.map(() => generator.next().toString());
    expect(values).toEqual(vectors.random.xoshiro_1234);
    expect(values.slice(0, 2)).toEqual(['11520', '0']);
    expect(() => new Xoshiro256StarStar([0n, 0n, 0n, 0n])).toThrow(RangeError);
  });

  it('la semilla sale del SHA-256 de la versión y de la prueba', () => {
    const { version, test, first } = vectors.random.seed;
    const generator = seededGenerator(version, test);
    expect(first.map(() => generator.next().toString())).toEqual(first);
    const other = seededGenerator(version, `${test} `);
    expect(other.next().toString()).not.toBe(first[0]);
  });

  it('el remuestreo se repite y da lo del cálculo aparte', () => {
    const { at_or_below, ...input } = vectors.random.resample;
    const result = resampleComparison(input);
    expect(result).toEqual({
      resamples: 10_000,
      at_or_below,
      fraction: at_or_below / 10_000,
    });
    expect(resampleComparison(input)).toEqual(result);
  });

  it('un remuestreo que suma lo mismo cuenta', () => {
    const result = resampleComparison({
      pool_cents: [5],
      observed_cents: [5, 5],
      strategy_version: 'v',
      test_name: 't',
      resamples: 10,
    });
    expect(result).toEqual({ resamples: 10, at_or_below: 10, fraction: 1 });
  });

  it('un índice rechaza los enteros que darían sesgo', () => {
    const { n, draws, sha256 } = vectors.random.index_rejection;
    const generator = new Xoshiro256StarStar([1n, 2n, 3n, 4n]);
    const indices = Array.from({ length: draws }, () => generator.index(n));
    expect(createHash('sha256').update(indices.join(','), 'ascii').digest('hex')).toBe(sha256);
  });

  it('un índice no tiene sesgo ni se sale del rango', () => {
    const generator = new Xoshiro256StarStar([1n, 2n, 3n, 4n]);
    const counts = new Map<number, number>();
    for (let i = 0; i < 3000; i += 1) {
      const index = generator.index(3);
      counts.set(index, (counts.get(index) ?? 0) + 1);
    }
    expect([...counts.keys()].sort()).toEqual([0, 1, 2]);
    expect([...counts.values()].every((count) => count > 900 && count < 1100)).toBe(true);
    expect(() => generator.index(0)).toThrow(RangeError);
  });

  it('rechaza un remuestreo sin operaciones', () => {
    const base = { observed_cents: [1], strategy_version: 'v', test_name: 't' };
    expect(() => resampleComparison({ ...base, pool_cents: [] })).toThrow(RangeError);
    expect(() => resampleComparison({ ...base, pool_cents: [1], resamples: 0 })).toThrow(
      RangeError,
    );
  });
});

describe('la prueba de Poisson y la binomial (ADR-0025 §4, §8 y §9)', () => {
  it.each(vectors.poisson)('Poisson de $observed frente a $expected', (vector) => {
    // `ln k!` suma `k` logaritmos, y su error crece con `k`: con 500, un 3,5·10⁻¹² medido.
    const result = poissonTest(vector.observed, vector.expected);
    expect(relative(result.lower_tail, vector.lower_tail)).toBeLessThan(1e-11);
    expect(relative(result.upper_tail, vector.upper_tail)).toBeLessThan(1e-11);
    expect(relative(result.p_value, vector.p_value)).toBeLessThan(1e-11);
  });

  it('el p de dos colas es el doble de la menor, con un máximo de 1', () => {
    const result = poissonTest(3, 10);
    expect(result.p_value).toBe(2 * result.lower_tail);
    expect(poissonTest(72, 72).p_value).toBe(1);
    expect(poissonTest(0, 0)).toEqual({ lower_tail: 1, upper_tail: 1, p_value: 1 });
    expect(poissonTest(2, 0).p_value).toBe(0);
    // Con `P(X = k)` desbordado por abajo, la cola de su lado es 0 y la otra 1.
    expect(poissonTest(0, 1e6)).toEqual({ lower_tail: 0, upper_tail: 1, p_value: 0 });
    expect(poissonTest(2_000_000, 1e6)).toEqual({ lower_tail: 1, upper_tail: 0, p_value: 0 });
    expect(() => poissonTest(-1, 3)).toThrow(RangeError);
    expect(() => poissonTest(1, Number.NaN)).toThrow(RangeError);
  });

  it.each(vectors.binomial)('binomial P(X ≥ $successes) de $trials con $probability', (vector) => {
    const tail = binomialUpperTail(vector.successes, vector.trials, vector.probability);
    expect(relative(tail, vector.tail)).toBeLessThan(1e-14);
  });

  it('la de los controles: 4 de 20 con un 5 % pasa menos de un 2 % de las veces', () => {
    expect(binomialUpperTail(4, 20, 0.05)).toBeCloseTo(0.0159, 4);
    // Con `(1 − p)^n` subnormal la recurrencia perdería sus cifras.
    expect(() => binomialUpperTail(1100, 20_000, 0.05)).toThrow(RangeError);
  });
});

describe('lo que se muestra, en millonésimas (ADR-0025 §2 y §8)', () => {
  it('redondea el binario64 exacto, con los empates al par', () => {
    // 0,0000005 en binario64 queda en la mitad o debajo, y 0,0000015, en la mitad o encima, como
    // dice `round(Fraction(x) * 10**6)` de Python.
    expect(micros(0.0000005)).toBe(0n);
    expect(micros(0.0000015)).toBe(2n);
    expect(micros(2 ** -20)).toBe(1n);
    expect(micros(0.5)).toBe(500_000n);
    expect(micros(-1.2345675)).toBe(-1_234_568n);
    // 1/128 · 10⁶ = 7812,5 y 3/128 · 10⁶ = 23 437,5: empates exactos.
    expect(micros(1 / 128)).toBe(7_812n);
    expect(micros(3 / 128)).toBe(23_438n);
    expect(micros(-1 / 128)).toBe(-7_812n);
    expect(micros(1e15)).toBe(1_000_000_000_000_000_000_000n);
    expect(micros(5e-324)).toBe(0n);
    expect(() => micros(Number.NaN)).toThrow(RangeError);
  });

  it('con 6 decimales', () => {
    expect(fixed6(0.26876362756663913)).toBe('0.268764');
    expect(fixed6(-0.0000004)).toBe('0.000000');
    expect(fixed6(-1.5)).toBe('-1.500000');
    expect(fixed6(3)).toBe('3.000000');
  });
});
