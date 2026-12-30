import { readFileSync } from 'node:fs';

import {
  deriveShadowRowSha256,
  shadowResultsSchema,
  strategyShadowReportSchema,
  type ShadowChainRow,
  type ShadowPosition,
  type StrategyShadowReport,
} from '@buoh/contracts';
import { describe, expect, it } from 'vitest';

import { dailySharpeOf } from '../src/research/evidence.js';
import { parseChainRow } from '../src/signals/reader.js';
import {
  shadowCutoffMs,
  shadowDriftOf,
  shadowReportRowOf,
  shadowResultsOf,
  type ShadowReportRow,
  type StoredDrift,
} from '../src/signals/shadow-report.js';

// Lo que liquidó una versión en shadow y su deriva, para su informe (F2-POSITION-001; PR 7c de
// ADR-0026 §13), sin PostgreSQL: las cifras de un período, calculadas a mano, con el acumulador del
// backtest; el Sharpe diario con los días con horario en la cadena o con alguna liquidada; la fila
// que mira el informe de cada clase de la cadena; el corte; la deriva que guardó la cola; y las reglas
// del contrato de la ruta. Las lecturas contra PostgreSQL están en integration/signals.test.ts.

type Json = Record<string, unknown>;

const fixture = JSON.parse(
  readFileSync(
    new URL('../../../packages/contracts/test/fixtures/shadow-contracts.json', import.meta.url),
    'utf8',
  ),
) as { chain: Json[] };

const VERSION = `sha256:${'5'.repeat(64)}`;
const ms = (utc: string): number => Date.parse(utc);
const EXECUTION = { latency_ms: 300, cost_scale: '1' } as const;

/** El elemento `index` de una lista del fixture, que tiene que estar. */
function at<T>(list: readonly T[], index: number): T {
  const item = list[index];
  if (item === undefined) {
    throw new TypeError(`Falta el elemento ${String(index)} del fixture.`);
  }
  return item;
}

/** Una posición de un multiplicador, con su resultado y su causa de cierre. */
function position(
  number: number,
  cents: number,
  cause: ShadowPosition['exit']['cause'],
  overrides: Partial<ShadowPosition> = {},
): ShadowPosition {
  const place = (observation: string, time: string) => ({
    log_number: 7,
    observation_id: `01947a00-0000-7000-8000-0000000000${observation}`,
    sequence: 'R_100',
    source_time_utc: time,
  });
  return {
    schema_version: '1.0.0',
    position_number: number,
    entry_decision_number: 10 * number + 2,
    close_decision_number: 10 * number + 5,
    contract: {
      contract_type: 'MULTUP',
      max_duration_ms: 60_000,
      multiplier: 100,
      stop_loss: null,
      take_profit: null,
    },
    stake: '10',
    purchase_utc: '2027-01-20T10:00:01.400Z',
    entry: { place: place('11', '2027-01-20T10:00:01.400Z'), price: '1234.56' },
    exit: {
      cause,
      place: place('12', '2027-01-20T10:05:00.000Z'),
      price: cause === 'stop_out' ? null : '1240.00',
    },
    result_cents: cents,
    won: null,
    costs: {
      kind: 'commission',
      quoted: '0.36',
      applied: '0.36',
      basis: 'quote',
      quote: {
        sequence: 'lotes_cotizaciones',
        log_number: 3,
        observation_id: '01947a00-0000-7000-8000-000000000020',
        received_at_utc: '2027-01-20T09:30:00.000Z',
      },
    },
    offer_basis: 'offer',
    estimated: false,
    liquidated_at_window_close: false,
    stale_quote: false,
    strategy_version_id: VERSION,
    entry_row_sha256: 'a'.repeat(64),
    close_row_sha256: 'b'.repeat(64),
    signal_id: `sha256:${'c'.repeat(64)}`,
    ...overrides,
  };
}

/** El informe de la ruta con unas cifras, su última fila el 2027-01-24 y sin deriva. */
function report(results: StrategyShadowReport['results']): StrategyShadowReport {
  return {
    version_id: VERSION,
    read_at_utc: '2027-01-24T00:01:00.000Z',
    engine_version: 'shadow-engine-1.0.0',
    last_row_utc: '2027-01-24T00:00:05.000Z',
    results,
    drift: { basis: null, latest_test: null, tests: 0, drift_pauses: 0 },
  };
}

const FROM = ms('2027-01-20T10:00:00.000Z');
const TO = ms('2027-01-24T00:00:00.000Z');

/**
 * Cuatro días: el de la activación, sin su horario en la cadena; dos abiertos; y uno cerrado, sin
 * operaciones. Una detención por datos de media hora, otra del propietario hasta el corte, tres
 * filas de omisiones, dos faltas del motor, la última cortada en el corte, y tres posiciones.
 */
const ROWS: readonly ShadowReportRow[] = [
  { kind: 'schedule', date: '2027-01-21', open: true },
  { kind: 'stop', instantMs: ms('2027-01-21T01:00:00.000Z'), cause: 'data_stale' },
  { kind: 'omit', cause: 'data_stale', count: 5 },
  { kind: 'resume', instantMs: ms('2027-01-21T01:30:00.000Z') },
  {
    kind: 'unavailable',
    fromMs: ms('2027-01-21T12:00:00.000Z'),
    toMs: ms('2027-01-21T12:10:00.000Z'),
  },
  { kind: 'schedule', date: '2027-01-22', open: true },
  { kind: 'omit', cause: 'signal_pending', count: 2 },
  { kind: 'schedule', date: '2027-01-23', open: false },
  { kind: 'stop', instantMs: ms('2027-01-23T20:00:00.000Z'), cause: 'owner_pause' },
  { kind: 'omit', cause: 'owner_pause', count: 1 },
  {
    kind: 'unavailable',
    fromMs: ms('2027-01-23T23:55:00.000Z'),
    toMs: ms('2027-01-24T00:05:00.000Z'),
  },
];
const POSITIONS = [
  { position: position(0, 714, 'take_profit'), settledMs: ms('2027-01-20T12:00:00.000Z') },
  { position: position(1, -1000, 'stop_out'), settledMs: ms('2027-01-21T15:00:00.000Z') },
  { position: position(2, 300, 'exit_rule'), settledMs: ms('2027-01-22T09:00:00.000Z') },
];

describe('lo que liquidó una versión en su período (PR 7c de ADR-0026 §13)', () => {
  it('las cifras, a mano, con el acumulador del backtest y las causas de shadow', () => {
    const results = shadowResultsOf({
      fromMs: FROM,
      toMs: TO,
      execution: EXECUTION,
      rows: ROWS,
      positions: POSITIONS,
    });
    expect(results).toEqual({
      from_utc: '2027-01-20T10:00:00.000Z',
      to_utc: '2027-01-24T00:00:00.000Z',
      execution: EXECUTION,
      trade_count: 3,
      trades_by_close_cause: [
        { cause: 'exit_rule', count: 1 },
        { cause: 'stop_out', count: 1 },
        { cause: 'take_profit', count: 1 },
      ],
      net_result_cents: 14,
      net_result_percent: '0.014000',
      commissions_paid_cents: 108,
      mean_quoted_payout_cents: null,
      // El resultado liquidado: 0 en la activación, 714, −286 y 14. La peor caída va del máximo de
      // 714, en la primera liquidación, al valle de −286, en la segunda: 1000 centavos, el 1 % del
      // capital, sin recuperar.
      max_drawdown: {
        percent: '1.000000',
        peak_utc: '2027-01-20T12:00:00.000Z',
        trough_utc: '2027-01-21T15:00:00.000Z',
        recovery_ms: null,
      },
      wins: { count: 2, sum_cents: 1014, mean_cents: 507, median_cents: 507, largest_cents: 714 },
      losses: {
        count: 1,
        sum_cents: -1000,
        mean_cents: -1000,
        median_cents: -1000,
        largest_cents: -1000,
      },
      hit_rate_percent: '66.666667',
      // El día de la activación cuenta por su liquidada; el 23, cerrado y sin operaciones, no.
      daily_sharpe: dailySharpeOf([714, -1000, 300]),
      omitted_by_cause: [
        { cause: 'data_stale', count: 5 },
        { cause: 'owner_pause', count: 1 },
        { cause: 'signal_pending', count: 2 },
      ],
      stopped_ms_by_cause: [
        { cause: 'data_stale', ms: 1_800_000 },
        { cause: 'owner_pause', ms: 14_400_000 },
      ],
      engine_unavailable_ms: 900_000,
      estimated_positions: 0,
      stale_quote_positions: 0,
      cost_assumption_positions: 0,
      offer_assumption_positions: 0,
    });
    expect(results.daily_sharpe.days).toBe(3);
    expect(shadowResultsSchema.parse(results)).toEqual(results);
    expect(strategyShadowReportSchema.parse(report(results))).toEqual(report(results));
  });

  it('el Sharpe diario cuenta los días con horario en la cadena o con alguna liquidada, y ninguno más', () => {
    const daysOf = (rows: readonly ShadowReportRow[], settled: readonly [string, number][]) =>
      shadowResultsOf({
        fromMs: FROM,
        toMs: TO,
        execution: EXECUTION,
        rows,
        positions: settled.map(([utc, cents], index) => ({
          position: position(index, cents, cents < 0 ? 'stop_out' : 'exit_rule'),
          settledMs: ms(utc),
        })),
      }).daily_sharpe;
    // Sin liquidadas el día de la activación ni su horario en la cadena, ese día no cuenta: el del
    // arranque no está en ella. Uno abierto sin operaciones cuenta 0, y uno cerrado con una
    // liquidada cuenta también.
    expect(
      daysOf(
        [
          { kind: 'schedule', date: '2027-01-21', open: true },
          { kind: 'schedule', date: '2027-01-22', open: true },
          { kind: 'schedule', date: '2027-01-23', open: false },
        ],
        [
          ['2027-01-22T09:00:00.000Z', 300],
          ['2027-01-23T09:00:00.000Z', -1000],
        ],
      ),
    ).toEqual(dailySharpeOf([0, 300, -1000]));
    // El horario del día de la activación que llega a la cadena después de ella, como el que se lee
    // en los primeros minutos tras las 00:00 UTC, lo cuenta también sin liquidadas: abierto, con 0.
    expect(daysOf([{ kind: 'schedule', date: '2027-01-20', open: true }], [])).toEqual(
      dailySharpeOf([0]),
    );
    // Vale el último horario de un día, y uno fuera del período no cuenta.
    expect(
      daysOf(
        [
          { kind: 'schedule', date: '2027-01-21', open: true },
          { kind: 'schedule', date: '2027-01-21', open: false },
          { kind: 'schedule', date: '2027-01-24', open: true },
        ],
        [],
      ),
    ).toEqual({ days: 0, sharpe: null, skewness: null, kurtosis: null });
  });

  it('sin operaciones: sin caída, sin tasa de acierto ni comisiones, y la detención llega al corte', () => {
    const results = shadowResultsOf({
      fromMs: FROM,
      toMs: TO,
      execution: EXECUTION,
      rows: [{ kind: 'stop', instantMs: FROM, cause: 'health_not_healthy' }],
      positions: [],
    });
    expect(results).toMatchObject({
      trade_count: 0,
      net_result_cents: 0,
      net_result_percent: '0.000000',
      commissions_paid_cents: 0,
      max_drawdown: { percent: '0.000000', peak_utc: null, trough_utc: null, recovery_ms: null },
      hit_rate_percent: null,
      stopped_ms_by_cause: [{ cause: 'health_not_healthy', ms: TO - FROM }],
      engine_unavailable_ms: 0,
    });
    expect(strategyShadowReportSchema.parse(report(results))).toEqual(report(results));
  });

  it('una caída que se recupera, y las posiciones aparte', () => {
    const results = shadowResultsOf({
      fromMs: FROM,
      toMs: TO,
      execution: EXECUTION,
      rows: [],
      positions: [
        {
          position: position(0, -500, 'exit_rule', { estimated: true }),
          settledMs: ms('2027-01-21T00:00:00.000Z'),
        },
        {
          position: position(1, 500, 'exit_rule', {
            stale_quote: true,
            costs: {
              ...position(1, 500, 'exit_rule').costs,
              quote: {
                ...position(1, 500, 'exit_rule').costs.quote,
                received_at_utc: '2027-01-20T08:00:00.000Z',
              },
            },
          }),
          settledMs: ms('2027-01-22T00:00:00.000Z'),
        },
      ],
    });
    expect(results.max_drawdown).toEqual({
      percent: '0.500000',
      peak_utc: '2027-01-20T10:00:00.000Z',
      trough_utc: '2027-01-21T00:00:00.000Z',
      recovery_ms: 86_400_000,
    });
    expect(results.estimated_positions).toBe(1);
    expect(results.stale_quote_positions).toBe(1);
    expect(shadowResultsSchema.parse(results)).toEqual(results);
  });

  it('un corte que no va después de la activación no tiene cifras', () => {
    expect(() =>
      shadowResultsOf({ fromMs: TO, toMs: TO, execution: EXECUTION, rows: [], positions: [] }),
    ).toThrow(RangeError);
  });

  it('el corte son las 00:00 UTC del día de la última fila', () => {
    expect(shadowCutoffMs(ms('2027-01-24T00:00:05.000Z'))).toBe(TO);
    expect(shadowCutoffMs(TO)).toBe(TO);
    expect(shadowCutoffMs(TO - 1)).toBe(TO - 86_400_000);
  });
});

describe('la fila que mira el informe de cada clase de la cadena', () => {
  /** Una fila del fixture con otros campos y su hash calculado. */
  const rehashed = (index: number, changes: Json, drop: readonly string[] = []) => {
    const value: Json = Object.fromEntries(
      Object.entries({ ...at(fixture.chain, index), ...changes }).filter(
        ([key]) => !drop.includes(key),
      ),
    );
    value['row_sha256'] = deriveShadowRowSha256(value as unknown as ShadowChainRow);
    return parseChainRow(JSON.stringify(value));
  };
  const SESSION = {
    schema_version: '1.0.0',
    observation_id: '01947a00-0000-7000-8000-0000000000c1',
    source: 'deriv',
    connector_version: 'deriv-batch-1.0.0',
    symbol: 'R_100',
    trading_date: '2027-01-21',
    intervals: [
      { opens_at_utc: '2027-01-21T00:00:00.000Z', closes_at_utc: '2027-01-21T22:00:00.000Z' },
    ],
    received_at_utc: '2027-01-21T00:04:00.000Z',
    raw_payload_sha256: 'c'.repeat(64),
  };

  it('cada horario, cada detener, reanudar y omitir y cada falta del motor; lo demás, no', () => {
    const session = rehashed(1, {
      record: { ...(at(fixture.chain, 1)['record'] as Json), record_class: 'trading_session' },
    });
    expect(shadowReportRowOf(session, JSON.stringify(SESSION))).toEqual({
      kind: 'schedule',
      date: '2027-01-21',
      open: true,
    });
    expect(shadowReportRowOf(session, JSON.stringify({ ...SESSION, intervals: [] }))).toEqual({
      kind: 'schedule',
      date: '2027-01-21',
      open: false,
    });
    expect(() => shadowReportRowOf(session, null)).toThrow(TypeError);
    const stop = at(fixture.chain, 4);
    expect(shadowReportRowOf(parseChainRow(JSON.stringify(stop)), null)).toEqual({
      kind: 'stop',
      instantMs: ms(String(stop['instant_utc'])),
      cause: 'data_stale',
    });
    const omission = at(fixture.chain, 5);
    expect(shadowReportRowOf(parseChainRow(JSON.stringify(omission)), null)).toEqual({
      kind: 'omit',
      cause: omission['cause'],
      count: omission['count'],
    });
    expect(
      shadowReportRowOf(rehashed(4, { decision: 'reanudar', cause: 'owner_resume' }), null),
    ).toEqual({ kind: 'resume', instantMs: ms(String(stop['instant_utc'])) });
    expect(
      shadowReportRowOf(
        rehashed(
          3,
          {
            input: 'engine_unavailable',
            unavailable_from_utc: '2027-01-20T00:00:06.001Z',
            unavailable_until_utc: '2027-01-20T00:05:00.000Z',
          },
          ['deadlines'],
        ),
        null,
      ),
    ).toEqual({
      kind: 'unavailable',
      fromMs: ms('2027-01-20T00:00:06.001Z'),
      toMs: ms('2027-01-20T00:05:00.000Z'),
    });
    // La activación, una cotización de los lotes, el entrar y el paso del tiempo no cuentan.
    for (const index of [0, 1, 2, 3]) {
      expect(
        shadowReportRowOf(parseChainRow(JSON.stringify(at(fixture.chain, index))), null),
      ).toBeNull();
    }
  });
});

describe('la deriva que guardó la cola, para el informe', () => {
  const BASIS = {
    schema_version: '1.0.0',
    version_id: VERSION,
    frozen_version_id: `sha256:${'f'.repeat(64)}`,
    validation: {
      backtest_id: `sha256:${'1'.repeat(64)}`,
      logical_sha256: '2'.repeat(64),
      trades: 3,
      decidable_ms: 3_600_000,
    },
    out_of_sample: {
      backtest_id: `sha256:${'3'.repeat(64)}`,
      logical_sha256: '4'.repeat(64),
      trades: 2,
      decidable_ms: 1_800_000,
    },
    trade_cents: [100, -50, 25, 300, -1000],
  };
  const STATISTICS = {
    schema_version: '1.0.0',
    version_id: VERSION,
    test_date: '2027-01-24',
    cutoff_utc: '2027-01-24T00:00:00.000Z',
    sample_from_utc: '2027-01-21T00:05:00.000Z',
    reference: { trades: 5, decidable_ms: 5_400_000 },
    shadow: { trades: 12, decidable_ms: 259_200_000, net_result_cents: -400 },
    frequency: {
      lower_tail: '0.9',
      upper_tail: '0.2',
      p_value: '0.4',
      drift: false,
    },
    result: { permutations: 10_000, at_or_below: 3, drift: true },
    levels: { frequency: '0.00001', result: '0.001' },
    drift: 'result',
  };
  const STORED: StoredDrift = {
    basis: {
      outcome: 'computed',
      code: null,
      basis_jcs: JSON.stringify(BASIS),
      computed_at_utc: '2027-01-21T00:10:00.000Z',
    },
    latest: {
      test_date: '2027-01-24',
      outcome: 'drift',
      reason: 'result',
      code: null,
      statistics_jcs: JSON.stringify(STATISTICS),
      completed_at_utc: '2027-01-24T00:20:00.000Z',
    },
    tests: 3,
    driftPauses: 2,
  };

  it('lo que espera la base, la última prueba con lo que comparó y cuántas veces la pausó', () => {
    const drift = shadowDriftOf(STORED);
    expect(drift).toEqual({
      basis: {
        outcome: 'computed',
        code: null,
        computed_at_utc: '2027-01-21T00:10:00.000Z',
        reference: { trades: 5, decidable_ms: 5_400_000, net_result_cents: -625 },
      },
      latest_test: {
        test_date: '2027-01-24',
        outcome: 'drift',
        reason: 'result',
        code: null,
        completed_at_utc: '2027-01-24T00:20:00.000Z',
        statistics: {
          sample_from_utc: '2027-01-21T00:05:00.000Z',
          cutoff_utc: '2027-01-24T00:00:00.000Z',
          reference: { trades: 5, decidable_ms: 5_400_000 },
          shadow: { trades: 12, decidable_ms: 259_200_000, net_result_cents: -400 },
          frequency: { p_value: '0.4', drift: false },
          result: { permutations: 10_000, at_or_below: 3, drift: true },
          levels: { frequency: '0.00001', result: '0.001' },
        },
      },
      tests: 3,
      drift_pauses: 2,
    });
    const parsed = strategyShadowReportSchema.parse({ ...report(null), drift });
    expect(parsed.drift).toEqual(drift);
  });

  it('una base fallida, una prueba fallida y nada guardado', () => {
    const drift = shadowDriftOf({
      basis: {
        outcome: 'failed',
        code: 'out_of_sample_unavailable',
        basis_jcs: null,
        computed_at_utc: '2027-01-21T00:10:00.000Z',
      },
      latest: {
        test_date: '2027-01-24',
        outcome: 'failed',
        reason: null,
        code: 'timeout',
        statistics_jcs: null,
        completed_at_utc: '2027-01-24T00:20:00.000Z',
      },
      tests: 1,
      driftPauses: 0,
    });
    expect(drift.basis).toEqual({
      outcome: 'failed',
      code: 'out_of_sample_unavailable',
      computed_at_utc: '2027-01-21T00:10:00.000Z',
      reference: null,
    });
    expect(drift.latest_test?.statistics).toBeNull();
    expect(strategyShadowReportSchema.parse({ ...report(null), drift }).drift).toEqual(drift);
    expect(shadowDriftOf({ basis: null, latest: null, tests: 0, driftPauses: 0 })).toEqual({
      basis: null,
      latest_test: null,
      tests: 0,
      drift_pauses: 0,
    });
  });

  it('lo guardado que no cumple el esquema de la cola lanza, nunca sale a medias', () => {
    expect(() =>
      shadowDriftOf({
        ...STORED,
        latest: { ...(STORED.latest ?? never()), statistics_jcs: '{"schema_version":"1.0.0"}' },
      }),
    ).toThrow();
    expect(() =>
      shadowDriftOf({
        ...STORED,
        basis: { ...(STORED.basis ?? never()), basis_jcs: JSON.stringify({ ...BASIS, extra: 1 }) },
      }),
    ).toThrow();
  });
});

function never(): never {
  throw new TypeError('Falta lo guardado en esta prueba.');
}

describe('las reglas de StrategyShadowReport', () => {
  const results = shadowResultsOf({
    fromMs: FROM,
    toMs: TO,
    execution: EXECUTION,
    rows: ROWS,
    positions: POSITIONS,
  });
  const valid = report(results);
  const accepts = (value: unknown) => strategyShadowReportSchema.safeParse(value).success;

  it('el período corta a las 00:00 UTC del día de la última fila, después de la activación', () => {
    expect(accepts(valid)).toBe(true);
    expect(accepts({ ...valid, last_row_utc: '2027-01-25T00:00:00.000Z' })).toBe(false);
    expect(accepts({ ...valid, last_row_utc: null })).toBe(false);
    expect(
      accepts({
        ...valid,
        last_row_utc: '2027-01-20T13:00:00.000Z',
        results: { ...results, to_utc: '2027-01-20T00:00:00.000Z' },
      }),
    ).toBe(false);
    expect(accepts({ ...valid, results: null })).toBe(true);
  });

  it('las cifras cuadran entre sí, como las de BacktestResult', () => {
    const changed = (changes: Partial<typeof results>) =>
      accepts({ ...valid, results: { ...results, ...changes } });
    expect(changed({ net_result_cents: 15, net_result_percent: '0.015000' })).toBe(false);
    expect(changed({ net_result_percent: '0.015000' })).toBe(false);
    expect(changed({ trade_count: 4 })).toBe(false);
    expect(changed({ hit_rate_percent: null })).toBe(false);
    expect(changed({ stale_quote_positions: 4 })).toBe(false);
    expect(
      changed({
        stopped_ms_by_cause: [
          { cause: 'owner_pause', ms: 1 },
          { cause: 'data_stale', ms: 1 },
        ],
      }),
    ).toBe(false);
    expect(changed({ engine_unavailable_ms: TO - FROM + 1 })).toBe(false);
    expect(
      changed({
        max_drawdown: { ...results.max_drawdown, trough_utc: '2027-01-20T11:00:00.000Z' },
      }),
    ).toBe(false);
    expect(
      changed({ daily_sharpe: { days: 1, sharpe: '0.100000', skewness: null, kurtosis: null } }),
    ).toBe(false);
    expect(
      accepts({
        ...valid,
        results: {
          ...results,
          trades_by_close_cause: [{ cause: 'window_close', count: 3 }],
        },
      }),
    ).toBe(false);
  });

  it('la deriva: cada código, motivo y estadístico con el resultado que le toca', () => {
    const drift = shadowDriftOf({
      basis: {
        outcome: 'computed',
        code: null,
        basis_jcs: JSON.stringify({
          schema_version: '1.0.0',
          version_id: VERSION,
          frozen_version_id: `sha256:${'f'.repeat(64)}`,
          validation: {
            backtest_id: `sha256:${'1'.repeat(64)}`,
            logical_sha256: '2'.repeat(64),
            trades: 1,
            decidable_ms: 1,
          },
          out_of_sample: {
            backtest_id: `sha256:${'3'.repeat(64)}`,
            logical_sha256: '4'.repeat(64),
            trades: 1,
            decidable_ms: 1,
          },
          trade_cents: [1, 2],
        }),
        computed_at_utc: '2027-01-21T00:10:00.000Z',
      },
      latest: null,
      tests: 0,
      driftPauses: 0,
    });
    const withDrift = (changes: Partial<typeof drift>) =>
      accepts({ ...valid, drift: { ...drift, ...changes } });
    expect(withDrift({})).toBe(true);
    expect(withDrift({ tests: 1 })).toBe(false);
    expect(withDrift({ basis: { ...(drift.basis ?? never()), code: 'timeout' } })).toBe(false);
    expect(withDrift({ basis: { ...(drift.basis ?? never()), reference: null } })).toBe(false);
    const test = {
      test_date: '2027-01-24',
      outcome: 'no_drift' as const,
      reason: null,
      code: null,
      completed_at_utc: '2027-01-24T00:20:00.000Z',
      statistics: {
        sample_from_utc: '2027-01-21T00:05:00.000Z',
        cutoff_utc: '2027-01-24T00:00:00.000Z',
        reference: { trades: 5, decidable_ms: 5_400_000 },
        shadow: { trades: 12, decidable_ms: 259_200_000, net_result_cents: -400 },
        frequency: { p_value: '0.4', drift: false },
        result: null,
        levels: { frequency: '0.00001', result: '0.001' },
      },
    };
    expect(withDrift({ latest_test: test, tests: 1 })).toBe(true);
    expect(withDrift({ latest_test: { ...test, outcome: 'drift' }, tests: 1 })).toBe(false);
    expect(
      withDrift({
        latest_test: {
          ...test,
          statistics: { ...test.statistics, frequency: { p_value: '0', drift: true } },
        },
        tests: 1,
      }),
    ).toBe(false);
    expect(withDrift({ latest_test: { ...test, code: 'timeout' }, tests: 1 })).toBe(false);
    expect(
      withDrift({
        latest_test: {
          ...test,
          statistics: { ...test.statistics, cutoff_utc: '2027-01-23T00:00:00.000Z' },
        },
        tests: 1,
      }),
    ).toBe(false);
  });
});
