import { RESEARCH_FILTER_THRESHOLDS } from '@buoh/contracts';
import { describe, expect, it } from 'vitest';

import {
  FILTER_DEFLATED_SHARPE_MICROS,
  FILTER_MIN_DAYS,
  FILTER_MIN_TRADES,
  FILTER_SUBWINDOWS,
  fixed6,
  candidateFilters,
  type CandidateFilterInput,
  DailyAccumulator,
  deflatedSharpe,
  type DailyResults,
  familyVariance,
  passesDeflatedSharpe,
  subwindowBounds,
} from '../../src/estadistica/index.js';

// Los filtros de ADR-0025 §4 que dependen de la candidata, cada uno en su borde. Los valores
// esperados salen de la ADR, de la aritmética exacta o, para `V_val` con enteros grandes, de Python
// (`float(Fraction(m·Σx² − (Σx)², m·(m − 1)·10¹²))`), no de este código.

const DAY = 86_400_000;
const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const date = (day: number) => new Date(T0 + day * DAY).toISOString().slice(0, 10);

describe('las subventanas (ADR-0025 §4)', () => {
  it('parten la validación en tres tramos seguidos, el último con los días que sobran', () => {
    expect(subwindowBounds(T0, T0 + 30 * DAY)).toEqual([
      { from_ms: T0, to_ms: T0 + 10 * DAY },
      { from_ms: T0 + 10 * DAY, to_ms: T0 + 20 * DAY },
      { from_ms: T0 + 20 * DAY, to_ms: T0 + 30 * DAY },
    ]);
    expect(
      subwindowBounds(T0, T0 + 32 * DAY + 5)?.map((item) => item.to_ms - item.from_ms),
    ).toEqual([10 * DAY, 10 * DAY, 12 * DAY + 5]);
  });

  it('con menos de 3 días no hay tramos', () => {
    expect(subwindowBounds(T0, T0 + 3 * DAY - 1)).toBeNull();
    expect(subwindowBounds(T0, T0 + 3 * DAY)).not.toBeNull();
  });
});

describe('los resultados diarios (ADR-0025 §2, con la precisión del PR 4c de ADR-0023)', () => {
  it('cuentan cada día con horario, también sin operaciones, y los días sin horario con alguna', () => {
    const daily = new DailyAccumulator(T0, T0 + 6 * DAY);
    // Antes de la ventana, de la ventana y del día siguiente, como los da el anfitrión.
    for (const day of [-1, 0, 1, 2, 4, 5, 6]) daily.schedule(date(day), true);
    daily.schedule(date(3), false);
    // Vale el último horario de cada día que llegó antes del cierre.
    daily.schedule(date(2), false);
    daily.schedule(date(2), true);
    daily.settle(T0 + 3 * DAY + 10, -400);
    daily.settle(T0 + 1 * DAY, 250);
    daily.settle(T0 + 1 * DAY + 5, 50);
    daily.close();
    daily.schedule(date(5), false);
    expect(daily.finish()).toEqual({
      // Días 0, 1, 2, 3 (sin horario, con una liquidada), 4 y 5.
      daily_cents: [0, 300, 0, -400, 0, 0],
      schedule_days: 5,
      subwindows: [
        { from_ms: T0, net_result_cents: 300, to_ms: T0 + 2 * DAY },
        { from_ms: T0 + 2 * DAY, net_result_cents: -400, to_ms: T0 + 4 * DAY },
        { from_ms: T0 + 4 * DAY, net_result_cents: 0, to_ms: T0 + 6 * DAY },
      ],
      trades: 3,
    });
  });

  it('una liquidada al cerrar la ventana cuenta su último día y su último tramo', () => {
    const daily = new DailyAccumulator(T0, T0 + 3 * DAY);
    daily.schedule(date(2), true);
    daily.settle(T0 + 3 * DAY, 700);
    daily.settle(T0 + DAY - 1, 1);
    expect(daily.finish()).toMatchObject({
      daily_cents: [1, 700],
      schedule_days: 1,
      subwindows: [{ net_result_cents: 1 }, { net_result_cents: 0 }, { net_result_cents: 700 }],
    });
  });

  it('rechaza una ventana vacía, centavos no enteros y una fecha que no lo es', () => {
    expect(() => new DailyAccumulator(T0, T0)).toThrow(RangeError);
    expect(() => {
      new DailyAccumulator(T0, T0 + DAY).settle(T0, 1.5);
    }).toThrow(RangeError);
    expect(() => {
      new DailyAccumulator(T0, T0 + DAY).schedule('2026-1-01', true);
    }).toThrow(RangeError);
  });
});

describe('V_val, desde los estadísticos de la familia (ADR-0025 §3)', () => {
  const stats = (count: number, sum: bigint, squares: bigint) => ({
    count,
    sum_micros: String(sum),
    sum_squares_micros: String(squares),
  });

  it('es la varianza muestral de los Sharpe, en unidades', () => {
    // Sharpe de 0,1, 0,2 y 0,3: media 0,2 y varianza muestral 0,01.
    expect(familyVariance(stats(3, 600_000n, 140_000_000_000n))).toBe(0.01);
    expect(familyVariance(stats(5, 0n, 0n))).toBe(0);
  });

  it('con menos de 2 mediciones no está definida', () => {
    expect(familyVariance(stats(0, 0n, 0n))).toBeNull();
    expect(familyVariance(stats(1, 500_000n, 250_000_000_000n))).toBeNull();
  });

  it('es el binario64 más cercano a la fracción exacta', () => {
    // Con el numerador y el denominador por debajo de 2^53, la división de IEEE ya es la más
    // cercana: 400 familias de un generador fijo.
    let seed = 7n;
    const next = () => {
      seed = (seed * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
      return seed >> 33n;
    };
    for (let round = 0; round < 400; round += 1) {
      const count = 2 + Number(next() % 39n);
      let sum = 0n;
      let squares = 0n;
      for (let index = 0; index < count; index += 1) {
        const value = (next() % 2_000_001n) - 1_000_000n;
        sum += value;
        squares += value * value;
      }
      const numerator = BigInt(count) * squares - sum * sum;
      const denominator = BigInt(count) * BigInt(count - 1) * 1_000_000_000_000n;
      expect(numerator < 2n ** 53n && denominator < 2n ** 53n).toBe(true);
      expect(familyVariance(stats(count, sum, squares))).toBe(
        Number(numerator) / Number(denominator),
      );
    }
    // Con enteros grandes, lo que da Python con `Fraction`.
    expect(familyVariance(stats(150, -1_234_567n, 98_765_432_109_876n))).toBe(0.6627870541746717);
    expect(familyVariance(stats(1_000_000, 123_456_789_012n, 3_141_592_653_589_793_238n))).toBe(
      3.126354201190841,
    );
    expect(familyVariance(stats(2, 1n, 1n))).toBe(5e-13);
    expect(familyVariance(stats(50, 0n, 4_823_749_238n))).toBe(9.8443862e-5);
  });

  it('en un empate exacto, redondea al par', () => {
    // Dos Sharpe, d y 0, con d = 5⁶·r: V = r²/2¹³, y r² impar tiene 54 bits, así que cae justo entre
    // dos binario64. `Number` de un BigInt también redondea al par.
    for (const r of [100_000_001n, 100_000_003n]) {
      const d = 15_625n * r;
      expect(familyVariance(stats(2, d, d * d))).toBe(Number(r * r) / 8192);
      expect(Number(r * r) / 8192).not.toBe(Number((r * r) / 2n + 1n) / 4096);
    }
  });

  it('rechaza estadísticos que no salen de unas mediciones', () => {
    expect(() => familyVariance(stats(2, 10n, 1n))).toThrow(RangeError);
  });
});

/** Una validación que pasa la muestra, el Sharpe deflactado con N = 1 y dos tramos de tres. */
function validation(overrides: Partial<DailyResults> = {}): DailyResults {
  const cents = Array.from({ length: 30 }, (_, index) => (index % 3 === 2 ? -100 : 400));
  return {
    daily_cents: cents,
    schedule_days: 30,
    subwindows: [
      { from_ms: T0, net_result_cents: 2000, to_ms: T0 + 10 * DAY },
      { from_ms: T0 + 10 * DAY, net_result_cents: -10, to_ms: T0 + 20 * DAY },
      { from_ms: T0 + 20 * DAY, net_result_cents: 1, to_ms: T0 + 30 * DAY },
    ],
    trades: 30,
    ...overrides,
  };
}

const ONE = {
  n: 1,
  statistics: { count: 1, sum_micros: '200000', sum_squares_micros: '40000000000' },
};
const VALIDATION = validation();
const passing: CandidateFilterInput = {
  family: ONE,
  neighbors: [100, 5, -3],
  validation: VALIDATION,
  variants: { cost_scale_1_5: 1, latency_2000: 1 },
};

describe('los filtros de una finalista (ADR-0025 §4)', () => {
  it('una que los pasa todos', () => {
    const filters = candidateFilters(passing);
    expect(filters.failed).toEqual([]);
    // Con N_val = 1 no hay selección: SR₀ = 0, aunque V_val no esté definida.
    expect(filters.deflated).toMatchObject({ expected_max: 0, n: 1, variance: null });
    expect(filters.deflated.value).toBe(deflatedSharpe(VALIDATION.daily_cents, 1, 0).value);
    expect(filters.moments?.days).toBe(30);
  });

  it('la muestra: 30 días con horario y 30 operaciones', () => {
    const failed = (overrides: Partial<DailyResults>) =>
      candidateFilters({ ...passing, validation: validation(overrides) }).failed;
    expect(failed({ schedule_days: 29 })).toEqual(['min_sample']);
    expect(failed({ trades: 29 })).toEqual(['min_sample']);
  });

  it('las variantes de costos y de latencia, con resultado positivo', () => {
    const failed = (variants: CandidateFilterInput['variants']) =>
      candidateFilters({ ...passing, variants }).failed;
    expect(failed({ cost_scale_1_5: 0, latency_2000: 1 })).toEqual(['costs_and_latency']);
    expect(failed({ cost_scale_1_5: 1, latency_2000: -1 })).toEqual(['costs_and_latency']);
    expect(failed({ cost_scale_1_5: null, latency_2000: 1 })).toEqual(['costs_and_latency']);
  });

  it('las vecinas: alguna, y al menos 2 de cada 3 positivas; una fallida no cuenta como positiva', () => {
    const failed = (neighbors: (number | null)[]) =>
      candidateFilters({ ...passing, neighbors }).failed;
    expect(failed([])).toEqual(['neighbors']);
    expect(failed([1, 1, 0])).toEqual([]);
    expect(failed([1, 0, 0])).toEqual(['neighbors']);
    expect(failed([1, 1, null])).toEqual([]);
    expect(failed([1, null, null])).toEqual(['neighbors']);
    const of24 = (positive: number) =>
      Array.from({ length: 24 }, (_, index) => (index < positive ? 1 : -1));
    expect(failed(of24(16))).toEqual([]);
    expect(failed(of24(15))).toEqual(['neighbors']);
  });

  it('las subventanas: dos de tres con resultado positivo, y sin tramos no pasa', () => {
    const tramos = (cents: number[]) =>
      candidateFilters({
        ...passing,
        validation: validation({
          subwindows: cents.map((net, index) => ({
            from_ms: T0 + index * DAY,
            net_result_cents: net,
            to_ms: T0 + (index + 1) * DAY,
          })),
        }),
      }).failed;
    expect(tramos([1, 0, 1])).toEqual([]);
    expect(tramos([1, 0, 0])).toEqual(['subwindows']);
    expect(
      candidateFilters({ ...passing, validation: validation({ subwindows: null }) }).failed,
    ).toEqual(['subwindows']);
  });

  it('el Sharpe deflactado con N_val y V_val de su familia', () => {
    const family = {
      n: 400,
      // Sharpe de 0, 1 y 2: V_val = 1.
      statistics: { count: 3, sum_micros: '3000000', sum_squares_micros: '5000000000000' },
    };
    const filters = candidateFilters({ ...passing, family });
    const expected = deflatedSharpe(VALIDATION.daily_cents, 400, 1);
    expect(filters.deflated).toEqual({
      expected_max: expected.benchmark,
      n: 400,
      value: expected.value,
      variance: 1,
    });
    // Con 400 pruebas y V = 1, SR₀ ≈ 3: esta validación, con un Sharpe diario cerca de 1, no pasa.
    expect(filters.failed).toEqual(['deflated_sharpe']);
    // Con N_val > 1 y V_val sin definir, no hay SR₀ ni deflactado.
    const undefinedVariance = candidateFilters({
      ...passing,
      family: { n: 2, statistics: ONE.statistics },
    });
    expect(undefinedVariance.deflated).toEqual({
      expected_max: null,
      n: 2,
      value: null,
      variance: null,
    });
    expect(undefinedVariance.failed).toEqual(['deflated_sharpe']);
    // Con el Sharpe indefinido, tampoco.
    const flat = candidateFilters({
      ...passing,
      validation: validation({ daily_cents: Array.from({ length: 30 }, () => 50) }),
    });
    expect(flat.moments).toBeNull();
    expect(flat.failed).toEqual(['deflated_sharpe']);
  });

  it('usa los umbrales del contrato del encargo', () => {
    expect({
      deflated_sharpe: fixed6(Number(FILTER_DEFLATED_SHARPE_MICROS) / 1_000_000),
      min_days: FILTER_MIN_DAYS,
      min_trades: FILTER_MIN_TRADES,
      subwindows: FILTER_SUBWINDOWS,
    }).toEqual(RESEARCH_FILTER_THRESHOLDS);
  });

  it('pasa con 0,950000 o más, redondeado a 6 decimales como se muestra', () => {
    expect(passesDeflatedSharpe(0.95)).toBe(true);
    expect(passesDeflatedSharpe(0.9499996)).toBe(true);
    expect(passesDeflatedSharpe(0.9499994)).toBe(false);
    expect(passesDeflatedSharpe(null)).toBe(false);
  });

  it('sin la validación, no pasa ninguno de los que dependen de ella', () => {
    const filters = candidateFilters({ ...passing, validation: null });
    expect(filters.failed).toEqual(['deflated_sharpe', 'min_sample', 'subwindows']);
    expect(filters.moments).toBeNull();
    expect(filters.deflated.value).toBeNull();
  });

  it('rechaza un N_val que no es un entero positivo', () => {
    expect(() => candidateFilters({ ...passing, family: { ...ONE, n: 0 } })).toThrow(RangeError);
  });
});
