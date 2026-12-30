import { describe, expect, it } from 'vitest';

import {
  binomialTwoTailed,
  DecidableClock,
  DRIFT_LEVELS,
  DRIFT_MINIMUMS,
  DRIFT_PERMUTATIONS,
  driftFrequencyTest,
  driftResultTest,
  frequencyDrifts,
  resultDrifts,
} from '../../src/estadistica/index.js';

// La deriva en shadow (ADR-0025 §9; ADR-0026 §7; precisión del PR 7b de su §13): la base de tiempo,
// las horas en que la estrategia podía decidir, y las dos pruebas de dos muestras. Lo esperado sale
// de fracciones exactas calculadas aquí con BigInt, de cuentas a mano o de la distribución exacta de
// las permutaciones con dos valores, la hipergeométrica, no del código que prueban.

const HOUR = 3_600_000;
const DAY = 86_400_000;
const ALL = { hours_utc: null, weekdays_utc: null };
/** El lunes 2027-01-04 a las 00:00 UTC. */
const MONDAY = Date.parse('2027-01-04T00:00:00.000Z');
const dateOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Un día de R_100: abierto las 24 horas. */
const fullDay = (day: number) => ({
  date: dateOf(day),
  intervals: [{ fromMs: day, toMs: day + DAY }],
});
/** Un día laborable del oro: de 00:00 a 22:00 y de 23:00 a 24:00. */
const goldDay = (day: number) => ({
  date: dateOf(day),
  intervals: [
    { fromMs: day, toMs: day + 22 * HOUR },
    { fromMs: day + 23 * HOUR, toMs: day + DAY },
  ],
});

describe('las horas en que podía decidir (DecidableClock)', () => {
  it('cuenta el horario de cada día desde que llega, y un día sin horario no cuenta', () => {
    const clock = new DecidableClock({ entry: ALL, fromMs: MONDAY, toMs: MONDAY + 3 * DAY });
    const first = fullDay(MONDAY);
    clock.schedule(MONDAY, first.date, first.intervals);
    // El martes, el horario llega a las 00:05: los 5 minutos de antes el evaluador no decide.
    const second = fullDay(MONDAY + DAY);
    clock.schedule(MONDAY + DAY + 5 * 60_000, second.date, second.intervals);
    // El miércoles no llega ninguno.
    expect(clock.finish()).toBe(DAY + DAY - 5 * 60_000);
  });

  it('con el horario del oro, resta su hora de cierre diaria y el fin de semana', () => {
    const friday = MONDAY + 4 * DAY;
    const clock = new DecidableClock({ entry: ALL, fromMs: friday, toMs: friday + 3 * DAY });
    const day = goldDay(friday);
    clock.schedule(friday, day.date, day.intervals);
    // El sábado y el domingo cotiza sin intervalos.
    clock.schedule(friday + DAY, dateOf(friday + DAY), []);
    clock.schedule(friday + 2 * DAY, dateOf(friday + 2 * DAY), []);
    expect(clock.finish()).toBe(23 * HOUR);
  });

  it('resta lo detenido, de su detener a su reanudar, también si cruza un cierre', () => {
    const clock = new DecidableClock({ entry: ALL, fromMs: MONDAY, toMs: MONDAY + DAY });
    const day = goldDay(MONDAY);
    clock.schedule(MONDAY, day.date, day.intervals);
    clock.stop(MONDAY + 21 * HOUR);
    clock.resume(MONDAY + 23 * HOUR + 10 * 60_000);
    // Abierto 23 h; detenido de 21:00 a 22:00 y de 23:00 a 23:10 dentro del horario.
    expect(clock.finish()).toBe(23 * HOUR - HOUR - 10 * 60_000);
  });

  it('un horario nuevo del mismo día sustituye al anterior desde su instante', () => {
    const clock = new DecidableClock({ entry: ALL, fromMs: MONDAY, toMs: MONDAY + DAY });
    const day = fullDay(MONDAY);
    clock.schedule(MONDAY, day.date, day.intervals);
    clock.schedule(MONDAY + 12 * HOUR, day.date, [
      { fromMs: MONDAY + 18 * HOUR, toMs: MONDAY + 20 * HOUR },
    ]);
    expect(clock.finish()).toBe(12 * HOUR + 2 * HOUR);
  });

  it('cuenta solo las horas y los días de la entrada, con el lunes en 0', () => {
    // De lunes a domingo, la entrada solo el martes (1) de 10:00 a 12:00.
    const clock = new DecidableClock({
      entry: { hours_utc: [10, 11], weekdays_utc: [1] },
      fromMs: MONDAY,
      toMs: MONDAY + 7 * DAY,
    });
    for (let i = 0; i < 7; i += 1) {
      const day = fullDay(MONDAY + i * DAY);
      clock.schedule(MONDAY + i * DAY, day.date, day.intervals);
    }
    expect(clock.finish()).toBe(2 * HOUR);
    // Día por día: el martes cuenta sus 2 horas, y el lunes y el miércoles, nada.
    const only = (offset: number) => {
      const single = new DecidableClock({
        entry: { hours_utc: [10, 11], weekdays_utc: [1] },
        fromMs: MONDAY + offset * DAY,
        toMs: MONDAY + (offset + 1) * DAY,
      });
      const day = fullDay(MONDAY + offset * DAY);
      single.schedule(MONDAY + offset * DAY, day.date, day.intervals);
      return single.finish();
    };
    expect([only(0), only(1), only(2)]).toEqual([0, 2 * HOUR, 0]);
  });

  it('resta las faltas del motor y lo de antes del principio o después del fin', () => {
    const clock = new DecidableClock({
      entry: ALL,
      fromMs: MONDAY + 6 * HOUR,
      toMs: MONDAY + 18 * HOUR,
      blocked: [
        { fromMs: MONDAY + 7 * HOUR, toMs: MONDAY + 8 * HOUR },
        // Se solapa con la anterior: no se resta dos veces.
        { fromMs: MONDAY + 7 * HOUR + 30 * 60_000, toMs: MONDAY + 9 * HOUR },
        { fromMs: MONDAY + 17 * HOUR, toMs: MONDAY + 30 * HOUR },
      ],
    });
    const day = fullDay(MONDAY);
    // Llega antes del principio, como en el arranque: vale desde el principio.
    clock.schedule(MONDAY + HOUR, day.date, day.intervals);
    clock.stop(MONDAY + 2 * HOUR);
    clock.resume(MONDAY + 3 * HOUR);
    expect(clock.finish()).toBe(12 * HOUR - 2 * HOUR - HOUR);
    expect(clock.finish()).toBe(9 * HOUR);
  });

  it('una falta del motor dentro de otra se resta una vez, y una hora repetida de la entrada cuenta una vez', () => {
    const day = fullDay(MONDAY);
    const blocked = new DecidableClock({
      entry: ALL,
      fromMs: MONDAY,
      toMs: MONDAY + DAY,
      blocked: [
        { fromMs: MONDAY + 2 * HOUR, toMs: MONDAY + 6 * HOUR },
        // Entera dentro de la anterior.
        { fromMs: MONDAY + 3 * HOUR, toMs: MONDAY + 4 * HOUR },
      ],
    });
    blocked.schedule(MONDAY, day.date, day.intervals);
    expect(blocked.finish()).toBe(DAY - 4 * HOUR);
    const repeated = new DecidableClock({
      entry: { hours_utc: [10, 10, 11], weekdays_utc: null },
      fromMs: MONDAY,
      toMs: MONDAY + DAY,
    });
    repeated.schedule(MONDAY, day.date, day.intervals);
    expect(repeated.finish()).toBe(2 * HOUR);
  });

  it('un detener después del fin, antes de terminar, no suma lo que queda fuera', () => {
    const clock = new DecidableClock({ entry: ALL, fromMs: MONDAY, toMs: MONDAY + 12 * HOUR });
    const day = fullDay(MONDAY);
    clock.schedule(MONDAY, day.date, day.intervals);
    clock.stop(MONDAY + 20 * HOUR);
    expect(clock.finish()).toBe(12 * HOUR);
  });

  it('detenida al principio, no cuenta hasta reanudar', () => {
    const clock = new DecidableClock({ entry: ALL, fromMs: MONDAY + DAY, toMs: MONDAY + 2 * DAY });
    const day = fullDay(MONDAY + DAY);
    clock.stop(MONDAY);
    clock.schedule(MONDAY + DAY - HOUR, day.date, day.intervals);
    clock.resume(MONDAY + DAY + 6 * HOUR);
    expect(clock.finish()).toBe(18 * HOUR);
  });

  it('rechaza un período que termina antes de empezar o un instante después del fin', () => {
    expect(() => new DecidableClock({ entry: ALL, fromMs: 2, toMs: 1 })).toThrow(RangeError);
    const clock = new DecidableClock({ entry: ALL, fromMs: 0, toMs: 1 });
    clock.finish();
    expect(() => {
      clock.stop(2);
    }).toThrow(RangeError);
  });
});

/** `C(n, k)` exacto. */
function choose(n: number, k: number): bigint {
  let value = 1n;
  for (let i = 1; i <= k; i += 1) value = (value * BigInt(n - k + i)) / BigInt(i);
  return value;
}

/**
 * Las colas exactas de una binomial con `p = a/(a+b)`, como fracción, pasadas a binario64 con
 * 18 cifras: el oráculo de la prueba de la frecuencia.
 */
function exactTails(k: number, n: number, a: bigint, b: bigint) {
  const total = (a + b) ** BigInt(n);
  let lower = 0n;
  let upper = 0n;
  for (let j = 0; j <= n; j += 1) {
    const mass = choose(n, j) * a ** BigInt(j) * b ** BigInt(n - j);
    if (j <= k) lower += mass;
    if (j >= k) upper += mass;
  }
  const scale = 10n ** 18n;
  const asNumber = (value: bigint) => Number((value * scale) / total) / 1e18;
  return { lower: asNumber(lower), upper: asNumber(upper) };
}

describe('la prueba de la frecuencia: de Poisson de dos muestras, condicionada a su total', () => {
  it.each([
    [0, 10, 1n, 1n],
    [5, 10, 1n, 1n],
    [9, 10, 1n, 1n],
    [3, 40, 1n, 3n],
    [25, 40, 1n, 3n],
    [12, 60, 2n, 5n],
    [0, 120, 1n, 9n],
  ] as const)('%i de %i con p = %i/(%i + …) da sus colas exactas', (k, n, a, b) => {
    const p = Number(a) / Number(a + b);
    const q = Number(b) / Number(a + b);
    const test = binomialTwoTailed(k, n, p, q);
    const exact = exactTails(k, n, a, b);
    expect(test.lower_tail).toBeCloseTo(exact.lower, 12);
    expect(test.upper_tail).toBeCloseTo(exact.upper, 12);
    expect(test.p_value).toBeCloseTo(Math.min(1, 2 * Math.min(exact.lower, exact.upper)), 12);
  });

  it('con el mismo ritmo en las dos muestras no hay deriva, y con la mitad sí', () => {
    // 100 operaciones en 1000 horas de referencia; en 500 horas de shadow, 50 es el ritmo.
    const same = driftFrequencyTest({
      reference_trades: 100,
      reference_ms: 1000 * HOUR,
      shadow_trades: 50,
      shadow_ms: 500 * HOUR,
    });
    expect(same.p_value).toBe(1);
    expect(frequencyDrifts(same)).toBe(false);
    const half = driftFrequencyTest({
      reference_trades: 1000,
      reference_ms: 1000 * HOUR,
      shadow_trades: 250,
      shadow_ms: 500 * HOUR,
    });
    expect(half.p_value).toBeLessThan(DRIFT_LEVELS.frequency);
    expect(frequencyDrifts(half)).toBe(true);
    // El doble también, por la otra cola.
    const double = driftFrequencyTest({
      reference_trades: 1000,
      reference_ms: 1000 * HOUR,
      shadow_trades: 1000,
      shadow_ms: 500 * HOUR,
    });
    expect(double.upper_tail).toBeLessThan(1e-10);
    expect(frequencyDrifts(double)).toBe(true);
  });

  it('cuenta el azar de la referencia: con pocas operaciones de referencia, la misma diferencia no basta', () => {
    // El mismo ritmo observado en shadow, 20 donde la referencia esperaba 40, con mucha o poca
    // referencia: con poca, el ritmo de referencia es incierto y el p sube.
    const many = driftFrequencyTest({
      reference_trades: 4000,
      reference_ms: 10_000 * HOUR,
      shadow_trades: 20,
      shadow_ms: 100 * HOUR,
    });
    const few = driftFrequencyTest({
      reference_trades: 40,
      reference_ms: 100 * HOUR,
      shadow_trades: 20,
      shadow_ms: 100 * HOUR,
    });
    expect(few.p_value).toBeGreaterThan(many.p_value);
  });

  it('sin operaciones en ninguna muestra, p = 1; con p = 0 o q = 0, la certeza', () => {
    expect(binomialTwoTailed(0, 0, 0.5, 0.5).p_value).toBe(1);
    expect(binomialTwoTailed(0, 5, 0, 1)).toEqual({ lower_tail: 1, upper_tail: 1, p_value: 1 });
    expect(binomialTwoTailed(2, 5, 0, 1).p_value).toBe(0);
    expect(binomialTwoTailed(5, 5, 1, 0).p_value).toBe(1);
  });

  it('una masa que se desborda por abajo da p = 0, con la cola de su lado en 0', () => {
    const test = binomialTwoTailed(0, 100_000, 0.5, 0.5);
    expect(test).toEqual({ lower_tail: 0, upper_tail: 1, p_value: 0 });
  });

  it('hay deriva con p < 10⁻⁵, y no con 10⁻⁵', () => {
    const at = (p: number) => ({ lower_tail: p / 2, upper_tail: 1, p_value: p });
    expect(frequencyDrifts(at(9.99e-6))).toBe(true);
    expect(frequencyDrifts(at(1e-5))).toBe(false);
    expect(frequencyDrifts(at(5e-5))).toBe(false);
  });

  it('rechaza lo que no es una binomial', () => {
    expect(() => binomialTwoTailed(3, 2, 0.5, 0.5)).toThrow(RangeError);
    expect(() => binomialTwoTailed(1, 2, 0.6, 0.6)).toThrow(RangeError);
    expect(() =>
      driftFrequencyTest({ reference_trades: 1, reference_ms: 0, shadow_trades: 0, shadow_ms: 0 }),
    ).toThrow(RangeError);
  });
});

/** `P(Hyp(N, K, n) ≤ w)` exacta, pasada a binario64 con 18 cifras. */
function hypergeometricCdf(w: number, total: number, successes: number, draws: number): number {
  let numerator = 0n;
  for (let j = Math.max(0, draws - (total - successes)); j <= Math.min(w, draws); j += 1) {
    numerator += choose(successes, j) * choose(total - successes, draws - j);
  }
  const scale = 10n ** 18n;
  return Number((numerator * scale) / choose(total, draws)) / 1e18;
}

describe('la prueba del resultado: permutaciones de dos muestras', () => {
  const version = `sha256:${'a'.repeat(64)}`;
  // Con dos valores, la suma de shadow solo depende de cuántas ganan: su distribución en las
  // permutaciones es la hipergeométrica.
  const reference = [...Array<number>(70).fill(950), ...Array<number>(50).fill(-1000)];
  const twoValued = (wins: number, losses: number) => [
    ...Array<number>(wins).fill(950),
    ...Array<number>(losses).fill(-1000),
  ];

  // La última, con más operaciones en shadow que en la referencia: sortea las de la referencia.
  it.each([
    [10, 20, 70, 50],
    [18, 12, 70, 50],
    [42, 18, 21, 9],
  ] as const)(
    'con %i ganadas y %i perdidas en shadow, y %i y %i en la referencia, la fracción es la hipergeométrica',
    (wins, losses, referenceWins, referenceLosses) => {
      const shadow = twoValued(wins, losses);
      const own = twoValued(referenceWins, referenceLosses);
      const result = driftResultTest({
        reference_cents: own,
        shadow_cents: shadow,
        strategy_version: version,
        test_name: 'drift_result_2027-01-20',
      });
      const q = hypergeometricCdf(
        wins,
        own.length + shadow.length,
        referenceWins + wins,
        shadow.length,
      );
      // Dentro de 5 desviaciones de la binomial de 10 000 permutaciones.
      const sd = Math.sqrt(DRIFT_PERMUTATIONS * q * (1 - q));
      expect(result.permutations).toBe(DRIFT_PERMUTATIONS);
      expect(Math.abs(result.at_or_below - DRIFT_PERMUTATIONS * q)).toBeLessThanOrEqual(5 * sd + 1);
    },
  );

  it('se repite con la misma semilla y cambia con otro día', () => {
    const input = {
      reference_cents: reference,
      shadow_cents: twoValued(9, 11),
      strategy_version: version,
      test_name: 'drift_result_2027-01-20',
    };
    const first = driftResultTest(input);
    expect(driftResultTest(input)).toEqual(first);
    expect(driftResultTest({ ...input, test_name: 'drift_result_2027-01-21' })).not.toEqual(first);
  });

  it('una pérdida que no estaba en la referencia no detiene sola: también se permuta', () => {
    // Una referencia sin ninguna pérdida y shadow con una: con el remuestreo de la referencia,
    // ninguna suma bajaría tanto; con las permutaciones, la pérdida cae en shadow solo a veces.
    const result = driftResultTest({
      reference_cents: Array<number>(100).fill(20),
      shadow_cents: [...Array<number>(29).fill(20), -980],
      strategy_version: version,
      test_name: 'drift_result_2027-01-20',
    });
    // La pérdida cae en shadow en 30 de cada 130 permutaciones.
    expect(result.at_or_below / result.permutations).toBeCloseTo(30 / 130, 1);
    expect(resultDrifts(result)).toBe(false);
  });

  it('sin referencia, cada permutación es shadow entera, y no hay deriva', () => {
    const result = driftResultTest({
      reference_cents: [],
      shadow_cents: [5, -3, 7],
      strategy_version: version,
      test_name: 't',
      permutations: 50,
    });
    expect(result).toEqual({ permutations: 50, at_or_below: 50 });
    expect(resultDrifts(result)).toBe(false);
  });

  it('hay deriva con menos de 1/1000 de las permutaciones, y no con 1/1000', () => {
    expect(resultDrifts({ permutations: 10_000, at_or_below: 9 })).toBe(true);
    expect(resultDrifts({ permutations: 10_000, at_or_below: 10 })).toBe(false);
    expect(DRIFT_MINIMUMS).toEqual({ frequency_ms: 72 * HOUR, result_trades: 10 });
  });

  it('rechaza sin operaciones de shadow, centavos que no son enteros o permutaciones de menos', () => {
    const base = { reference_cents: [1], strategy_version: version, test_name: 't' };
    expect(() => driftResultTest({ ...base, shadow_cents: [] })).toThrow(RangeError);
    expect(() => driftResultTest({ ...base, shadow_cents: [0.5] })).toThrow(RangeError);
    expect(() => driftResultTest({ ...base, shadow_cents: [1], permutations: 0 })).toThrow(
      RangeError,
    );
  });
});
