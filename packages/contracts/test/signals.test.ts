import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  apiErrorSchema,
  SHADOW_MANUAL_STOP_CAUSES,
  SHADOW_STOP_CAUSES,
  SIGNALS_ENGINE_EVENT_KINDS,
  SIGNALS_ENGINE_EVENTS_MAX,
  SIGNALS_MAX,
  STRATEGY_ACTION_REJECTIONS,
  STRATEGY_ENGINE_LOG_MAX,
  shadowRegistryEntrySchema,
  signalsEngineEventsSchema,
  signalsEngineSchema,
  signalsSchema,
  strategyActionRequestSchema,
  strategyActionSchema,
  strategyEngineLogSchema,
  strategyShadowReportSchema,
  type StrategyShadowReport,
} from '../src/index.js';

// Los mensajes de las rutas de las señales (ADR-0026 §4 y §6; PR 5 de su §13): el estado del motor,
// las señales, el registro de una versión, los eventos de la Auditoría y las acciones del
// propietario, y desde el PR 7c, lo que liquidó una versión en shadow y su deriva. Las señales y el
// estado son los del fixture de los contratos del motor.

type Json = Record<string, unknown>;

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/shadow-contracts.json', import.meta.url), 'utf8'),
) as { chain: Json[]; signals: Json[]; status: Json };

const clone = <T>(value: T): T => structuredClone(value);

/** El elemento `index` de una lista del fixture, que tiene que estar. */
function at<T>(list: readonly T[], index: number): T {
  const item = list[index];
  if (item === undefined) {
    throw new TypeError(`Falta el elemento ${String(index)} del fixture.`);
  }
  return item;
}

const VERSION = at(fixture.status['versions'] as Json[], 0);
const VERSION_ID = VERSION['strategy_version_id'] as string;
const OTHER_VERSION = `sha256:${'9'.repeat(64)}`;
const READ_AT = '2027-01-20T00:01:20.000Z';
const EVENT = '01947a00-0000-7000-8000-000000000099';
const AUDIT = '01947a00-0000-7000-8000-000000000098';

const paths = (result: { success: boolean; error?: { issues: { path: PropertyKey[] }[] } }) =>
  result.success ? [] : (result.error?.issues ?? []).map((issue) => issue.path.join('.'));

/** La proyección de una fila del fixture, como la da la API. */
function entryOf(index: number): Json {
  const row = at(fixture.chain, index);
  const common = {
    strategy_version_id: row['strategy_version_id'],
    chain_number: row['chain_number'],
    row_sha256: row['row_sha256'],
    instant_utc: row['instant_utc'],
  };
  switch (row['input'] ?? row['decision']) {
    case 'activation':
      return {
        ...common,
        kind: 'activation',
        lifecycle_event_id: row['lifecycle_event_id'],
        indicators_from_utc: (row['start'] as Json)['indicators_from_utc'],
      };
    case 'entrar':
      return {
        ...common,
        kind: 'entrar',
        purchase_utc: row['purchase_utc'],
        signal_expires_utc: row['signal_expires_utc'],
      };
    case 'detener':
      return { ...common, kind: 'detener', cause: row['cause'] };
    case 'omitir':
      return {
        ...common,
        kind: 'omitir',
        cause: row['cause'],
        omitted: row['omitted'],
        count: row['count'],
        last_instant_utc: row['last_instant_utc'],
      };
    default:
      throw new TypeError('Esa fila no sale en el registro.');
  }
}

const ACTIVATION = 0;
const ENTRY = 2;
const STOP = 4;
const OMISSION = 5;

describe('SignalsEngine', () => {
  it('lleva el último estado del motor, o ninguno, con la hora de la lectura', () => {
    expect(
      signalsEngineSchema.safeParse({ read_at_utc: READ_AT, status: clone(fixture.status) })
        .success,
    ).toBe(true);
    expect(signalsEngineSchema.safeParse({ read_at_utc: READ_AT, status: null }).success).toBe(
      true,
    );
    // El estado se comprueba con sus reglas: una versión en marcha no tiene causas abiertas.
    const status = clone(fixture.status);
    (status['versions'] as Json[])[0] = { ...VERSION, running: true };
    expect(paths(signalsEngineSchema.safeParse({ read_at_utc: READ_AT, status }))).toEqual([
      'status.versions.0.running',
    ]);
    expect(signalsEngineSchema.safeParse({ status: null }).success).toBe(false);
  });
});

describe('Signals', () => {
  const emitted = (): Json => clone(at(fixture.signals, 0));
  const omitted = (): Json => clone(at(fixture.signals, 1));
  const list = (signals: Json[], truncated = false): Json => ({
    read_at_utc: READ_AT,
    signals,
    truncated,
  });

  it('van de la más nueva a la más vieja, y la omisión de una pendiente, antes que su señal', () => {
    expect(signalsSchema.safeParse(list([omitted(), emitted()])).success).toBe(true);
    expect(signalsSchema.safeParse(list([])).success).toBe(true);
    expect(paths(signalsSchema.safeParse(list([emitted(), omitted()])))).toEqual(['signals.1']);
    expect(paths(signalsSchema.safeParse(list([emitted(), emitted()])))).toEqual(['signals.1']);
  });

  it('cada señal se comprueba con su contrato, también su identidad', () => {
    const changed = { ...emitted(), count: 2 };
    expect(paths(signalsSchema.safeParse(list([changed])))).toContain('signals.0.signal_id');
  });

  it('solo una lista llena está cortada', () => {
    expect(paths(signalsSchema.safeParse(list([emitted()], true)))).toEqual(['truncated']);
    expect(SIGNALS_MAX).toBe(100);
  });
});

describe('ShadowRegistryEntry y StrategyEngineLog', () => {
  const log = (rows: Json[], truncated = false): Json => ({
    version_id: VERSION_ID,
    read_at_utc: READ_AT,
    rows,
    truncated,
  });

  it('acepta las filas del fixture, de la más nueva a la más vieja', () => {
    const rows = [entryOf(OMISSION), entryOf(STOP), entryOf(ENTRY), entryOf(ACTIVATION)];
    for (const row of rows) {
      expect(shadowRegistryEntrySchema.safeParse(row).success, String(row['kind'])).toBe(true);
    }
    expect(strategyEngineLogSchema.safeParse(log(rows)).success).toBe(true);
    expect(strategyEngineLogSchema.safeParse(log([])).success).toBe(true);
    expect(paths(strategyEngineLogSchema.safeParse(log(rows.toReversed())))).toEqual([
      'rows.1',
      'rows.2',
      'rows.3',
    ]);
  });

  it('cada fila es de la versión, y solo una lista llena está cortada', () => {
    const other = { ...entryOf(STOP), strategy_version_id: OTHER_VERSION };
    expect(paths(strategyEngineLogSchema.safeParse(log([other])))).toEqual([
      'rows.0.strategy_version_id',
    ]);
    expect(paths(strategyEngineLogSchema.safeParse(log([entryOf(STOP)], true)))).toEqual([
      'truncated',
    ]);
    expect(STRATEGY_ENGINE_LOG_MAX).toBe(200);
  });

  it('la activación es la fila 0 y solo ella, con sus indicadores antes de ella', () => {
    const late = { ...entryOf(ACTIVATION), chain_number: 1 };
    expect(paths(strategyEngineLogSchema.safeParse(log([late])))).toEqual(['rows.0.chain_number']);
    const stopAtZero = { ...entryOf(STOP), chain_number: 0 };
    expect(paths(strategyEngineLogSchema.safeParse(log([stopAtZero])))).toEqual([
      'rows.0.chain_number',
    ]);
    const warmup = { ...entryOf(ACTIVATION), indicators_from_utc: '2027-01-20T00:00:00.000Z' };
    expect(paths(strategyEngineLogSchema.safeParse(log([warmup])))).toEqual([
      'rows.0.indicators_from_utc',
    ]);
  });

  it('las reglas de cada clase', () => {
    const base = {
      strategy_version_id: VERSION_ID,
      chain_number: 7,
      row_sha256: 'a'.repeat(64),
      instant_utc: '2027-01-20T00:00:30.000Z',
    };
    const one = (row: Json): string[] => paths(strategyEngineLogSchema.safeParse(log([row])));
    expect(
      one({ ...base, kind: 'integrity', cause: 'integrity_incident', failed_check: null }),
    ).toEqual(['rows.0.failed_check']);
    expect(
      one({
        ...base,
        kind: 'integrity',
        cause: 'log_not_derivable',
        failed_check: 'live_checkpoint',
      }),
    ).toEqual(['rows.0.failed_check']);
    expect(
      one({
        ...base,
        kind: 'integrity',
        cause: 'integrity_incident',
        failed_check: 'event_object_sha256',
      }),
    ).toEqual([]);
    expect(
      one({
        ...base,
        kind: 'engine_unavailable',
        unavailable_from_utc: base.instant_utc,
        unavailable_until_utc: base.instant_utc,
      }),
    ).toEqual(['rows.0.unavailable_until_utc']);
    expect(
      one({
        ...entryOf(ENTRY),
        signal_expires_utc: entryOf(ENTRY)['purchase_utc'],
      }),
    ).toEqual(['rows.0.signal_expires_utc']);
    expect(one({ ...entryOf(OMISSION), count: 1 })).toEqual(['rows.0.last_instant_utc']);
    expect(
      one({ ...base, kind: 'pause', lifecycle_event_id: EVENT, cause: 'owner_pause' }),
    ).toEqual([]);
    expect(one({ ...base, kind: 'reanudar', cause: 'owner_resume' })).toEqual([]);
    expect(one({ ...base, kind: 'time', deadlines: ['data_age'] })).toEqual(['rows.0.kind']);
  });
});

describe('SignalsEngineEvents', () => {
  const events = (items: Json[], truncated = false): Json => ({ events: items, truncated });

  it('solo las clases de la Auditoría, del evento más nuevo al más viejo', () => {
    expect(SIGNALS_ENGINE_EVENT_KINDS).toEqual([
      'activation',
      'detener',
      'engine_unavailable',
      'integrity',
      'reanudar',
      'retirement',
    ]);
    expect(
      signalsEngineEventsSchema.safeParse(events([entryOf(STOP), entryOf(ACTIVATION)])).success,
    ).toBe(true);
    expect(paths(signalsEngineEventsSchema.safeParse(events([entryOf(ENTRY)])))).toEqual([
      'events.0.kind',
    ]);
    expect(
      paths(signalsEngineEventsSchema.safeParse(events([entryOf(ACTIVATION), entryOf(STOP)]))),
    ).toEqual(['events.1']);
  });

  it('a igual instante, por la versión y después por el número en la cadena', () => {
    const at = '2027-01-20T00:00:06.001Z';
    const stop = (version: string, chain: number): Json => ({
      ...entryOf(STOP),
      strategy_version_id: version,
      chain_number: chain,
      instant_utc: at,
    });
    const low = `sha256:${'1'.repeat(64)}`;
    expect(
      signalsEngineEventsSchema.safeParse(events([stop(low, 3), stop(OTHER_VERSION, 9)])).success,
    ).toBe(true);
    expect(
      paths(signalsEngineEventsSchema.safeParse(events([stop(OTHER_VERSION, 9), stop(low, 3)]))),
    ).toEqual(['events.1']);
    expect(
      paths(signalsEngineEventsSchema.safeParse(events([stop(low, 3), stop(low, 4)]))),
    ).toEqual(['events.1']);
  });

  it('solo una lista llena está cortada', () => {
    expect(paths(signalsEngineEventsSchema.safeParse(events([entryOf(STOP)], true)))).toEqual([
      'truncated',
    ]);
    expect(SIGNALS_ENGINE_EVENTS_MAX).toBe(200);
  });
});

describe('las acciones del propietario', () => {
  it('reanudar lleva el análisis y retirar su motivo; pausar, el texto si lo escribe', () => {
    expect(strategyActionRequestSchema.safeParse({ action: 'pause', text: null }).success).toBe(
      true,
    );
    for (const action of ['resume', 'retire']) {
      expect(strategyActionRequestSchema.safeParse({ action, text: null }).success, action).toBe(
        false,
      );
      expect(
        strategyActionRequestSchema.safeParse({ action, text: 'Volvió a pasar.' }).success,
        action,
      ).toBe(true);
    }
    for (const text of ['', 'a'.repeat(1001), 'con \u202E dirección']) {
      expect(
        strategyActionRequestSchema.safeParse({ action: 'resume', text }).success,
        JSON.stringify(text),
      ).toBe(false);
    }
    expect(strategyActionRequestSchema.safeParse({ action: 'approve', text: null }).success).toBe(
      false,
    );
  });

  it('la respuesta es el evento de la acción, de la cuenta', () => {
    const event = (state: string, reason: string, actor = 'account'): Json => ({
      event_id: EVENT,
      state,
      actor,
      reason,
      recorded_at_utc: READ_AT,
      audit_event_id: AUDIT,
    });
    const action = (name: string, value: Json): boolean =>
      strategyActionSchema.safeParse({ version_id: VERSION_ID, action: name, event: value })
        .success;
    expect(action('pause', event('paused', 'paused'))).toBe(true);
    expect(action('resume', event('active', 'resumed'))).toBe(true);
    expect(action('retire', event('retired', 'retired'))).toBe(true);
    expect(action('pause', event('active', 'paused'))).toBe(false);
    expect(action('resume', event('active', 'approved'))).toBe(false);
    expect(action('retire', event('retired', 'retired', 'system'))).toBe(false);
  });

  it('los motivos del rechazo, en su orden, y su error', () => {
    expect(STRATEGY_ACTION_REJECTIONS).toEqual([
      'not_shadow',
      'retired',
      'already_paused',
      'engine_status_unavailable',
      'integrity_pending',
      'not_stopped',
    ]);
    const request = '00000000-0000-4000-8000-000000000001';
    for (const reason of STRATEGY_ACTION_REJECTIONS) {
      expect(
        apiErrorSchema.safeParse({
          error: { code: 'action_rejected', request_id: request, reason },
        }).success,
        reason,
      ).toBe(true);
    }
    expect(
      apiErrorSchema.safeParse({
        error: { code: 'action_rejected', request_id: request, reason: 'already_decided' },
      }).success,
    ).toBe(false);
    expect(
      apiErrorSchema.safeParse({ error: { code: 'action_rejected', request_id: request } }).success,
    ).toBe(false);
  });

  it('las causas que vuelven a mano son de SHADOW_STOP_CAUSES, y las demás, de datos', () => {
    const stops: readonly string[] = SHADOW_STOP_CAUSES;
    expect(SHADOW_MANUAL_STOP_CAUSES.every((cause) => stops.includes(cause))).toBe(true);
    const manual: readonly string[] = SHADOW_MANUAL_STOP_CAUSES;
    expect(stops.filter((cause) => !manual.includes(cause))).toEqual([
      'connection_lost',
      'data_stale',
      'event_gap_unresolved',
      'health_not_healthy',
      'pending_continuity',
    ]);
  });
});

describe('StrategyShadowReport (PR 7c de ADR-0026 §13)', () => {
  const report: StrategyShadowReport = {
    version_id: `sha256:${'5'.repeat(64)}`,
    read_at_utc: '2027-01-24T00:01:00.000Z',
    engine_version: 'shadow-engine-1.0.0',
    last_row_utc: '2027-01-24T00:00:05.000Z',
    results: {
      from_utc: '2027-01-20T10:00:00.000Z',
      to_utc: '2027-01-24T00:00:00.000Z',
      execution: { latency_ms: 300, cost_scale: '1' },
      trade_count: 2,
      trades_by_close_cause: [
        { cause: 'stop_out', count: 1 },
        { cause: 'take_profit', count: 1 },
      ],
      net_result_cents: -286,
      net_result_percent: '-0.286000',
      commissions_paid_cents: 72,
      mean_quoted_payout_cents: null,
      max_drawdown: {
        percent: '1.000000',
        peak_utc: '2027-01-20T12:00:00.000Z',
        trough_utc: '2027-01-21T15:00:00.000Z',
        recovery_ms: null,
      },
      wins: { count: 1, sum_cents: 714, mean_cents: 714, median_cents: 714, largest_cents: 714 },
      losses: {
        count: 1,
        sum_cents: -1000,
        mean_cents: -1000,
        median_cents: -1000,
        largest_cents: -1000,
      },
      hit_rate_percent: '50.000000',
      daily_sharpe: { days: 2, sharpe: '-1.000000', skewness: '0.000000', kurtosis: '1.000000' },
      omitted_by_cause: [{ cause: 'engine_unavailable', count: 4 }],
      stopped_ms_by_cause: [{ cause: 'drift', ms: 3_600_000 }],
      engine_unavailable_ms: 600_000,
      estimated_positions: 0,
      stale_quote_positions: 0,
      cost_assumption_positions: 0,
      offer_assumption_positions: 0,
    },
    drift: {
      basis: {
        outcome: 'computed',
        code: null,
        computed_at_utc: '2027-01-21T00:10:00.000Z',
        reference: { trades: 5, decidable_ms: 5_400_000, net_result_cents: -625 },
      },
      latest_test: {
        test_date: '2027-01-24',
        outcome: 'drift',
        reason: 'frequency',
        code: null,
        completed_at_utc: '2027-01-24T00:20:00.000Z',
        statistics: {
          sample_from_utc: '2027-01-21T00:05:00.000Z',
          cutoff_utc: '2027-01-24T00:00:00.000Z',
          reference: { trades: 5, decidable_ms: 5_400_000 },
          shadow: { trades: 2, decidable_ms: 259_200_000, net_result_cents: -286 },
          frequency: { p_value: '0.000001', drift: true },
          result: null,
          levels: { frequency: '0.00001', result: '0.001' },
        },
      },
      tests: 3,
      drift_pauses: 2,
    },
  };
  const results = report.results ?? never();
  const drift = report.drift;
  const test = drift.latest_test ?? never();
  const accepts = (value: unknown) => strategyShadowReportSchema.safeParse(value).success;

  it('acepta lo liquidado con las causas de shadow y su deriva, y sin cifras ni deriva', () => {
    expect(strategyShadowReportSchema.parse(report)).toEqual(report);
    expect(
      accepts({
        ...report,
        last_row_utc: null,
        results: null,
        drift: { basis: null, latest_test: null, tests: 0, drift_pauses: 0 },
      }),
    ).toBe(true);
  });

  it('el período corta a las 00:00 UTC del día de la última fila, después de la activación', () => {
    expect(accepts({ ...report, last_row_utc: '2027-01-23T23:59:59.999Z' })).toBe(false);
    expect(accepts({ ...report, last_row_utc: null })).toBe(false);
    expect(
      accepts({
        ...report,
        last_row_utc: '2027-01-20T11:00:00.000Z',
        results: { ...results, to_utc: '2027-01-20T00:00:00.000Z' },
      }),
    ).toBe(false);
    // Un período vacío, sin tiempo detenida ni faltas del motor que lo delaten.
    expect(
      accepts({
        ...report,
        results: {
          ...results,
          from_utc: '2027-01-24T00:00:00.000Z',
          stopped_ms_by_cause: [],
          engine_unavailable_ms: 0,
        },
      }),
    ).toBe(false);
  });

  it('las cifras cuadran como las de BacktestResult, sin el cierre de la ventana', () => {
    const changed = (changes: Record<string, unknown>) =>
      accepts({ ...report, results: { ...results, ...changes } });
    expect(changed({ net_result_cents: -285, net_result_percent: '-0.285000' })).toBe(false);
    expect(changed({ net_result_percent: '-0.285000' })).toBe(false);
    expect(changed({ trade_count: 3 })).toBe(false);
    expect(changed({ hit_rate_percent: null })).toBe(false);
    expect(changed({ hit_rate_percent: '100.000001' })).toBe(false);
    expect(changed({ stale_quote_positions: 3 })).toBe(false);
    expect(changed({ trades_by_close_cause: [{ cause: 'window_close', count: 2 }] })).toBe(false);
    expect(changed({ stopped_ms_by_cause: [{ cause: 'drift', ms: 400_000_000 }] })).toBe(false);
    expect(changed({ execution: { latency_ms: 300, cost_scale: '1.5' } })).toBe(false);
    expect(
      changed({ daily_sharpe: { days: 1, sharpe: null, skewness: null, kurtosis: '3.000000' } }),
    ).toBe(false);
    expect(changed({ max_drawdown: { ...results.max_drawdown, peak_utc: null } })).toBe(false);
    expect(
      changed({
        max_drawdown: { ...results.max_drawdown, trough_utc: '2027-01-20T11:00:00.000Z' },
      }),
    ).toBe(false);
    // Sin caída, ni máximo, ni valle, ni recuperación.
    expect(changed({ max_drawdown: { ...results.max_drawdown, percent: '0.000000' } })).toBe(false);
    expect(
      changed({
        max_drawdown: {
          percent: '0.000000',
          peak_utc: null,
          trough_utc: null,
          recovery_ms: 60_000,
        },
      }),
    ).toBe(false);
    // Las ganancias y las pérdidas no pasan de trade_count, y cada una va con su signo: sin
    // operaciones, sin cifras.
    expect(
      changed({
        wins: { count: 2, sum_cents: 714, mean_cents: 357, median_cents: 357, largest_cents: 400 },
      }),
    ).toBe(false);
    expect(
      changed({
        wins: {
          count: 0,
          sum_cents: 714,
          mean_cents: null,
          median_cents: null,
          largest_cents: null,
        },
      }),
    ).toBe(false);
    expect(
      changed({
        wins: { count: 1, sum_cents: 714, mean_cents: 714, median_cents: 714, largest_cents: -1 },
      }),
    ).toBe(false);
    expect(
      changed({
        net_result_cents: 1714,
        net_result_percent: '1.714000',
        losses: {
          count: 1,
          sum_cents: 1000,
          mean_cents: 1000,
          median_cents: 1000,
          largest_cents: 1000,
        },
      }),
    ).toBe(false);
    // Sin operaciones no hay comisiones ni pago medio.
    const none = {
      trade_count: 0,
      trades_by_close_cause: [],
      net_result_cents: 0,
      net_result_percent: '0.000000',
      commissions_paid_cents: 0,
      max_drawdown: { percent: '0.000000', peak_utc: null, trough_utc: null, recovery_ms: null },
      wins: { count: 0, sum_cents: 0, mean_cents: null, median_cents: null, largest_cents: null },
      losses: { count: 0, sum_cents: 0, mean_cents: null, median_cents: null, largest_cents: null },
      hit_rate_percent: null,
      daily_sharpe: { days: 0, sharpe: null, skewness: null, kurtosis: null },
    };
    expect(changed(none)).toBe(true);
    expect(changed({ ...none, commissions_paid_cents: 36 })).toBe(false);
    expect(changed({ ...none, mean_quoted_payout_cents: 850 })).toBe(false);
  });

  it('la deriva: cada código, motivo y estadístico con el resultado que le toca', () => {
    const withDrift = (changes: Record<string, unknown>) =>
      accepts({ ...report, drift: { ...drift, ...changes } });
    const withTest = (changes: Record<string, unknown>) =>
      withDrift({ latest_test: { ...test, ...changes } });
    expect(withDrift({ tests: 0 })).toBe(false);
    // Cada pausa por deriva viene de una prueba diaria: nunca hay más pausas que pruebas.
    expect(withDrift({ drift_pauses: 4 })).toBe(false);
    expect(withDrift({ drift_pauses: 3 })).toBe(true);
    expect(withDrift({ basis: { ...drift.basis, code: 'timeout' } })).toBe(false);
    expect(withDrift({ basis: { ...drift.basis, outcome: 'failed', code: 'timeout' } })).toBe(
      false,
    );
    expect(
      withDrift({
        basis: { ...drift.basis, outcome: 'failed', code: 'timeout', reference: null },
      }),
    ).toBe(true);
    expect(withTest({ reason: 'result' })).toBe(false);
    expect(withTest({ outcome: 'no_drift', reason: null })).toBe(false);
    expect(withTest({ outcome: 'failed', reason: null, code: 'timeout' })).toBe(false);
    expect(withTest({ outcome: 'failed', reason: null, code: 'timeout', statistics: null })).toBe(
      true,
    );
    expect(
      withTest({ statistics: { ...test.statistics, cutoff_utc: '2027-01-23T00:00:00.000Z' } }),
    ).toBe(false);
    // La muestra no empieza después del corte, que sí es el del día de la prueba.
    expect(
      withTest({ statistics: { ...test.statistics, sample_from_utc: '2027-01-24T00:05:00.000Z' } }),
    ).toBe(false);
    // Una prueba fallida no tiene motivo.
    expect(
      withTest({ outcome: 'failed', reason: 'frequency', code: 'timeout', statistics: null }),
    ).toBe(false);
  });
});

function never(): never {
  throw new TypeError('Falta lo que la prueba sabe que existe.');
}
