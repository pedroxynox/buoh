import { canonicalJson, deriveBacktestId, type BacktestSpec } from '@buoh/contracts';
import { describe, expect, it } from 'vitest';

import {
  driftBasisSchema,
  driftDay,
  driftJobSchema,
  driftResultTestName,
  driftSampleFrom,
  driftStatisticsSchema,
  driftTestOf,
  validationJob,
  type DriftJob,
  type DriftRow,
} from '../src/research/drift.js';
import type { ReplicaJob } from '../src/research/replica.js';

// La prueba diaria de la deriva (ADR-0025 §9; ADR-0026 §7; precisión del PR 7b de su §13), pura:
// el principio de su muestra, las horas de shadow con el horario, las detenciones y las faltas del
// motor de su cadena, sus operaciones, cada prueba con su mínimo y el motivo de la deriva. Lo
// esperado se cuenta a mano; las cifras de cada prueba las fijan los vectores
// (`test-vectors/evaluation-drift/v1`, `drift-vectors.test.ts`).

const HOUR = 3_600_000;
const DAY = 86_400_000;
const VERSION = `sha256:${'b'.repeat(64)}`;
/** El martes 2027-01-19, día de la activación. */
const ACTIVATION = Date.parse('2027-01-19T15:00:00.000Z');
const DAY_0 = Date.parse('2027-01-19T00:00:00.000Z');
const dateOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** El horario de R_100 de un día, aplicado por el motor a los 5 minutos de empezar. */
function schedule(day: number): DriftRow {
  return {
    kind: 'schedule',
    instant_ms: day + 5 * 60_000,
    date: dateOf(day),
    intervals: [[day, day + DAY]],
  };
}

/** Una prueba: la activación del martes y el horario de cada día hasta el corte. */
function jobFor(changes: Partial<DriftJob> & { readonly days: number }): DriftJob {
  const { days, ...rest } = changes;
  const cutoff = DAY_0 + days * DAY;
  const rows: DriftRow[] = [];
  for (let day = DAY_0 + DAY; day < cutoff; day += DAY) rows.push(schedule(day));
  return driftJobSchema.parse({
    version_id: VERSION,
    test_date: dateOf(cutoff),
    cutoff_ms: cutoff,
    activation_ms: ACTIVATION,
    resumed_ms: null,
    entry: { hours_utc: null, weekdays_utc: null },
    reference: { trades: 0, decidable_ms: 1000 * HOUR, trade_cents: [] },
    rows,
    trades: [],
    ...rest,
  });
}

describe('el día de la prueba', () => {
  it('es el día UTC de su hora, y mira hasta sus 00:00', () => {
    expect(driftDay(Date.parse('2027-01-23T00:00:00.000Z'))).toEqual({
      testDate: '2027-01-23',
      cutoffMs: Date.parse('2027-01-23T00:00:00.000Z'),
    });
    expect(driftDay(Date.parse('2027-01-23T23:59:59.999Z')).testDate).toBe('2027-01-23');
    expect(driftResultTestName('2027-01-23')).toBe('drift_result_2027-01-23');
  });
});

describe('el principio de la muestra de shadow', () => {
  it('empieza con el primer horario del día de su propio instante en la cadena, no en la activación', () => {
    // El horario del día de la activación lo tenía el motor de su arranque: no está en su cadena.
    const job = jobFor({ days: 3 });
    expect(driftSampleFrom(job)).toBe(DAY_0 + DAY + 5 * 60_000);
  });

  it('un horario de otro día no cuenta como conocido', () => {
    const job = jobFor({
      days: 2,
      rows: [
        { kind: 'schedule', instant_ms: ACTIVATION + HOUR, date: '2027-01-18', intervals: [] },
        schedule(DAY_0 + DAY),
      ],
    });
    expect(driftSampleFrom(job)).toBe(DAY_0 + DAY + 5 * 60_000);
  });

  it('tras una pausa por deriva, empieza de nuevo en la reanudación del propietario', () => {
    const resumed = DAY_0 + 2 * DAY + 10 * HOUR;
    expect(driftSampleFrom(jobFor({ days: 4, resumed_ms: resumed }))).toBe(resumed);
  });

  it('reanudada después del corte, como el mismo día de su prueba, la muestra empieza en el corte, vacía', () => {
    const job = jobFor({ days: 4, resumed_ms: DAY_0 + 4 * DAY + 10 * HOUR });
    expect(driftSampleFrom(job)).toBe(job.cutoff_ms);
    const statistics = driftTestOf(job);
    expect(statistics.sample_from_utc).toBe(new Date(job.cutoff_ms).toISOString());
    expect(statistics.shadow).toEqual({ trades: 0, decidable_ms: 0, net_result_cents: 0 });
    expect(statistics.drift).toBeNull();
  });

  it('sin ningún horario conocido, la muestra está vacía, y ninguna prueba tiene lo mínimo', () => {
    const job = jobFor({ days: 4, rows: [] });
    expect(driftSampleFrom(job)).toBe(job.cutoff_ms);
    const statistics = driftTestOf(job);
    expect(statistics.shadow).toEqual({ trades: 0, decidable_ms: 0, net_result_cents: 0 });
    expect(statistics.frequency).toBeNull();
    expect(statistics.result).toBeNull();
    expect(statistics.drift).toBeNull();
  });
});

describe('la prueba diaria', () => {
  it('cuenta las horas de shadow con sus detenciones y las faltas del motor, y solo sus operaciones', () => {
    const start = DAY_0 + DAY + 5 * 60_000;
    const job = jobFor({
      days: 4,
      rows: [
        schedule(DAY_0 + DAY),
        { kind: 'stop', instant_ms: DAY_0 + DAY + 6 * HOUR },
        { kind: 'resume', instant_ms: DAY_0 + DAY + 8 * HOUR },
        schedule(DAY_0 + 2 * DAY),
        { kind: 'unavailable', from_ms: DAY_0 + 2 * DAY + HOUR, to_ms: DAY_0 + 2 * DAY + 4 * HOUR },
        schedule(DAY_0 + 3 * DAY),
      ],
      trades: [
        // La del día de la activación no cuenta: es de antes de la muestra.
        { settled_ms: ACTIVATION + HOUR, cents: 500 },
        // La liquidada en el principio de la muestra cuenta; la del corte, no.
        { settled_ms: start, cents: 1 },
        { settled_ms: start + HOUR, cents: 300 },
        { settled_ms: DAY_0 + 3 * DAY + HOUR, cents: -200 },
        { settled_ms: DAY_0 + 4 * DAY, cents: 1000 },
      ],
    });
    const statistics = driftTestOf(job);
    // Tres días con su horario desde las 00:05, menos 2 horas detenida y 3 sin motor.
    expect(statistics.shadow).toEqual({
      trades: 3,
      decidable_ms: 3 * (DAY - 5 * 60_000) - 2 * HOUR - 3 * HOUR,
      net_result_cents: 101,
    });
    expect(statistics.sample_from_utc).toBe(new Date(start).toISOString());
    expect(driftStatisticsSchema.parse(statistics)).toEqual(statistics);
  });

  it('la frecuencia pide 72 horas en que podía decidir, y el resultado 10 operaciones', () => {
    const settled = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        settled_ms: DAY_0 + DAY + HOUR + index * 60_000,
        cents: 10,
      }));
    // Tres días de 24 horas menos 5 minutos cada uno no llegan a 72 horas.
    const short = driftTestOf(jobFor({ days: 4, trades: settled(9) }));
    expect(short.shadow.decidable_ms).toBeLessThan(72 * HOUR);
    expect(short.frequency).toBeNull();
    expect(short.result).toBeNull();
    const long = driftTestOf(jobFor({ days: 5, trades: settled(10) }));
    expect(long.shadow.decidable_ms).toBeGreaterThanOrEqual(72 * HOUR);
    expect(long.frequency).not.toBeNull();
    expect(long.result).not.toBeNull();
    // Con 72 horas justas, con el horario de cada día desde sus 00:00, ya la prueba.
    const rows: DriftRow[] = [1, 2, 3].map((offset) => {
      const day = DAY_0 + offset * DAY;
      return {
        kind: 'schedule',
        instant_ms: day,
        date: dateOf(day),
        intervals: [[day, day + DAY]],
      };
    });
    const exact = driftTestOf(jobFor({ days: 4, rows }));
    expect(exact.shadow.decidable_ms).toBe(72 * HOUR);
    expect(exact.frequency).not.toBeNull();
  });

  it('con la frecuencia y el resultado en deriva, el motivo es la frecuencia', () => {
    // 20 operaciones de referencia que ganan, en 1000 horas; en shadow, 300 que pierden en unas
    // 96 horas: mucho más que su ritmo y todas peor. Con solo 20 de referencia, cada permutación
    // sortea esas 20, y la prueba es corta.
    const job = jobFor({
      days: 5,
      reference: {
        trades: 20,
        decidable_ms: 1000 * HOUR,
        trade_cents: Array<number>(20).fill(100),
      },
      trades: Array.from({ length: 300 }, (_, index) => ({
        settled_ms: DAY_0 + DAY + HOUR + index * 60_000,
        cents: -100,
      })),
    });
    const statistics = driftTestOf(job);
    expect(statistics.frequency?.drift).toBe(true);
    expect(statistics.result?.drift).toBe(true);
    expect(statistics.drift).toBe('frequency');
    expect(statistics.levels).toEqual({ frequency: '0.00001', result: '0.001' });
  });

  it('con solo el resultado en deriva, el motivo es el resultado', () => {
    // El mismo ritmo que en shadow, 10 operaciones en sus 4 días de 24 horas menos 5 minutos, y en
    // shadow todas pierden.
    const trades = Array.from({ length: 10 }, (_, index) => ({
      settled_ms: DAY_0 + DAY + HOUR + index * HOUR,
      cents: -1000,
    }));
    const statistics = driftTestOf(
      jobFor({
        days: 5,
        reference: {
          trades: 1000,
          decidable_ms: 100 * 4 * (DAY - 5 * 60_000),
          trade_cents: Array.from({ length: 1000 }, (_, index) => (index % 2 === 0 ? 950 : 900)),
        },
        trades,
      }),
    );
    expect(statistics.frequency?.drift).toBe(false);
    expect(statistics.result).toEqual({ permutations: 10_000, at_or_below: 0, drift: true });
    expect(statistics.drift).toBe('result');
  });

  it('la misma prueba da los mismos bytes', () => {
    const job = jobFor({
      days: 6,
      reference: {
        trades: 50,
        decidable_ms: 500 * HOUR,
        trade_cents: Array.from({ length: 50 }, (_, index) => (index % 3 === 0 ? -1000 : 950)),
      },
      trades: Array.from({ length: 12 }, (_, index) => ({
        settled_ms: DAY_0 + DAY + HOUR + index * 3 * HOUR,
        cents: index % 2 === 0 ? -1000 : 950,
      })),
    });
    expect(canonicalJson(driftTestOf(job))).toBe(canonicalJson(driftTestOf(job)));
  });
});

describe('la base de la deriva', () => {
  it('repite solo la validación de la réplica, sin sus operaciones', () => {
    const spec = (latency: number): BacktestSpec => ({
      schema_version: '1.0.0',
      strategy_version_id: VERSION,
      series: [{ sequence: 'R_100', dataset_ids: [`sha256:${'c'.repeat(64)}`] }],
      indicators_from_utc: '2026-12-01T00:00:00.000Z',
      window_from_utc: '2026-12-02T00:00:00.000Z',
      window_to_utc: '2026-12-03T00:00:00.000Z',
      execution: { latency_ms: latency, cost_scale: '1' },
      versions: {
        backtest: 'backtest-1.0.0',
        data_view: 'data-view-1.0.0',
        strategy_evaluator: 'strategy-evaluator-1.0.0',
        strategy_host: 'strategy-host-1.0.0',
      },
    });
    const datasets = [] as unknown as ReplicaJob['groups'][number]['datasets'];
    const job: ReplicaJob = {
      groups: [
        {
          datasets,
          backtests: [
            { spec: spec(0), definition: {}, trades: false },
            { spec: spec(1000), definition: {}, trades: true },
          ],
        },
      ],
    };
    const validation = deriveBacktestId(spec(1000));
    expect(validationJob(job, validation)).toEqual({
      groups: [{ datasets, backtests: [{ spec: spec(1000), definition: {}, trades: false }] }],
    });
    expect(validationJob(job, `sha256:${'d'.repeat(64)}`)).toBeNull();
  });

  it('su documento nombra la versión y lleva las operaciones de las dos ventanas', () => {
    const window = {
      backtest_id: `sha256:${'e'.repeat(64)}`,
      logical_sha256: 'f'.repeat(64),
      trades: 1,
      decidable_ms: HOUR,
    };
    const basis = {
      schema_version: '1.0.0',
      version_id: VERSION,
      frozen_version_id: `sha256:${'a'.repeat(64)}`,
      validation: window,
      out_of_sample: window,
      trade_cents: [10, -20],
    };
    expect(driftBasisSchema.parse(basis)).toEqual(basis);
    expect(driftBasisSchema.safeParse({ ...basis, extra: 1 }).success).toBe(false);
    expect(
      driftBasisSchema.safeParse({ ...basis, validation: { ...window, decidable_ms: -1 } }).success,
    ).toBe(false);
  });
});
