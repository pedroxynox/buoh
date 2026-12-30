import { readFileSync } from 'node:fs';

import {
  deriveShadowRowSha256,
  SHADOW_MANUAL_STOP_CAUSES,
  SHADOW_STOP_CAUSES,
  SIGNALS_ENGINE_EVENT_KINDS,
  SIGNALS_ENGINE_STATUS_FRESH_MS,
  shadowRegistryEntrySchema,
  signalsEngineEventsSchema,
  signalsSchema,
  strategyEngineLogSchema,
  type ShadowChainRow,
  type ShadowEngineStatus,
  type SignalEvent,
} from '@buoh/contracts';
import { describe, expect, it } from 'vitest';

import {
  createSignalsReader,
  driftRowOf,
  ENGINE_EVENTS_PREDICATE,
  mergeNewest,
  parseChainRow,
  registryEntryOf,
  statusForAccount,
} from '../src/signals/reader.js';
import {
  actionRejection,
  engineVersionOf,
  incidentAfterStatus,
  type ActionContext,
} from '../src/strategies/actions.js';

// Las lecturas del motor de señales y lo que decide una acción del propietario (ADR-0026 §4 y §6;
// PR 5 de su §13), sin PostgreSQL: la fila que ve la web de cada clase de la cadena, el orden y el
// corte de las listas, el estado con solo las versiones de la cuenta, el esquema que todavía no
// existe, el predicado del índice parcial y el motivo de cada acción que no se aplica, en su orden.
// Las filas salen del fixture de los contratos del motor, y las que no tiene se arman con su hash.
// Las lecturas y las acciones contra PostgreSQL están en integration/signals.test.ts.

type Json = Record<string, unknown>;

const fixture = JSON.parse(
  readFileSync(
    new URL('../../../packages/contracts/test/fixtures/shadow-contracts.json', import.meta.url),
    'utf8',
  ),
) as { chain: Json[]; signals: SignalEvent[]; status: ShadowEngineStatus };

const VERSION = fixture.status.versions[0]?.strategy_version_id ?? '';
const OTHER = `sha256:${'9'.repeat(64)}`;
const LIFECYCLE = '01947a00-0000-7000-8000-000000000003';

/** El elemento `index` de una lista del fixture, que tiene que estar. */
function at<T>(list: readonly T[], index: number): T {
  const item = list[index];
  if (item === undefined) {
    throw new TypeError(`Falta el elemento ${String(index)} del fixture.`);
  }
  return item;
}

const TIME = at(fixture.chain, 3);
const STOP = at(fixture.chain, 4);

/** Una fila de la cadena con su hash calculado: una entrada desde el paso del tiempo, una decisión desde la detención. */
function rehashed(base: Json, changes: Json, drop: readonly string[] = []): string {
  const value: Json = Object.fromEntries(
    Object.entries({ ...base, ...changes }).filter(([key]) => !drop.includes(key)),
  );
  value['row_sha256'] = deriveShadowRowSha256(value as unknown as ShadowChainRow);
  return JSON.stringify(value);
}

const API_ACTION = {
  lifecycle_event_id: LIFECYCLE,
  api_recorded_at_utc: '2027-01-20T00:00:06.000Z',
};

/** Una fila de cada clase que no trae el fixture, en su JCS. */
const MORE: Readonly<Record<string, string>> = {
  pause: rehashed(TIME, { input: 'pause', ...API_ACTION, cause: 'owner_pause' }, ['deadlines']),
  resume: rehashed(TIME, { input: 'resume', ...API_ACTION }, ['deadlines']),
  retirement: rehashed(TIME, { input: 'retirement', ...API_ACTION }, ['deadlines']),
  integrity: rehashed(
    TIME,
    { input: 'integrity', cause: 'integrity_incident', failed_check: 'event_object_sha256' },
    ['deadlines'],
  ),
  engine_unavailable: rehashed(
    TIME,
    {
      input: 'engine_unavailable',
      unavailable_from_utc: '2027-01-20T00:00:06.001Z',
      unavailable_until_utc: '2027-01-20T00:05:00.000Z',
    },
    ['deadlines'],
  ),
  salir: rehashed(STOP, { decision: 'salir', cause: 'exit_rule', position_number: 0 }),
  liquidar: rehashed(STOP, {
    decision: 'liquidar',
    cause: 'stop_loss',
    position_number: 0,
    contract: at(fixture.chain, 2)['contract'],
    result_cents: -500,
  }),
  reanudar: rehashed(STOP, { decision: 'reanudar', cause: 'owner_resume' }),
};

describe('la fila que ve la web de cada clase de la cadena (ADR-0026 §6)', () => {
  it('el paso del tiempo y los registros de los lotes no salen', () => {
    for (const index of [1, 3]) {
      expect(registryEntryOf(parseChainRow(JSON.stringify(fixture.chain[index])))).toBeNull();
    }
  });

  it('las demás salen con su número, su hash, su instante y lo que dicen, y cumplen su contrato', () => {
    const rows = [0, 2, 4, 5].map((index) => JSON.stringify(fixture.chain[index]));
    const kinds = [...rows, ...Object.values(MORE)].map((jcs) => {
      const entry = registryEntryOf(parseChainRow(jcs));
      expect(entry).not.toBeNull();
      expect(shadowRegistryEntrySchema.parse(entry)).toEqual(entry);
      const row = JSON.parse(jcs) as Json;
      expect(entry).toMatchObject({
        strategy_version_id: row['strategy_version_id'],
        chain_number: row['chain_number'],
        row_sha256: row['row_sha256'],
        instant_utc: row['instant_utc'],
      });
      return entry?.kind;
    });
    expect(kinds.sort()).toEqual([
      'activation',
      'detener',
      'engine_unavailable',
      'entrar',
      'integrity',
      'liquidar',
      'omitir',
      'pause',
      'reanudar',
      'resume',
      'retirement',
      'salir',
    ]);
    expect(registryEntryOf(parseChainRow(MORE['liquidar'] ?? ''))).toMatchObject({
      cause: 'stop_loss',
      result_cents: -500,
    });
    expect(registryEntryOf(parseChainRow(JSON.stringify(fixture.chain[0])))).toMatchObject({
      kind: 'activation',
      indicators_from_utc: '2027-01-13T00:00:00.000Z',
    });
  });

  it('una fila guardada que no cumple su contrato lanza, nunca sale a medias', () => {
    const broken = { ...STOP, row_sha256: 'a'.repeat(64) };
    expect(() => parseChainRow(JSON.stringify(broken))).toThrow();
  });
});

describe('el orden y el corte de las listas', () => {
  const key = (item: { at: string; v: string; n: number }) => ({
    instant: item.at,
    version: item.v,
    chain: item.n,
  });
  it('de la más nueva a la más vieja, a igual instante por la versión y después por el número', () => {
    const items = [
      { at: '2027-01-20T00:00:01.000Z', v: VERSION, n: 2 },
      { at: '2027-01-20T00:00:05.000Z', v: OTHER, n: 1 },
      { at: '2027-01-20T00:00:05.000Z', v: VERSION, n: 3 },
      { at: '2027-01-20T00:00:05.000Z', v: VERSION, n: 4 },
    ];
    expect(mergeNewest(items, key, 10)).toEqual({
      items: [items[3], items[2], items[1], items[0]],
      truncated: false,
    });
    expect(mergeNewest(items, key, 3)).toEqual({
      items: [items[3], items[2], items[1]],
      truncated: true,
    });
  });
});

describe('el estado del motor con las versiones de la cuenta (F2-SHADOW-001)', () => {
  it('quita las versiones de otras cuentas, y con ellas el retraso del minuto, que las suma', () => {
    const status = fixture.status;
    expect(statusForAccount(status, new Set([VERSION]))).toEqual(status);
    expect(statusForAccount(status, new Set([OTHER]))).toEqual({
      ...status,
      delay_ms: null,
      versions: [],
    });
  });
});

describe('el predicado de los eventos de la Auditoría', () => {
  it('nombra exactamente las clases de SIGNALS_ENGINE_EVENT_KINDS', () => {
    const named = [...ENGINE_EVENTS_PREDICATE.matchAll(/'([a-z_]+)'/gu)]
      .map((match) => match[1])
      .filter((name) => name !== 'input' && name !== 'decision');
    expect(named.sort()).toEqual([...SIGNALS_ENGINE_EVENT_KINDS].sort());
  });
});

/** Un pool falso que responde por el texto de la consulta y anota sus parámetros. */
function fakePool(answer: (sql: string, values: readonly unknown[]) => unknown[] | Error) {
  const calls: { sql: string; values: readonly unknown[] }[] = [];
  return {
    calls,
    pool: {
      query: (sql: string, values: readonly unknown[] = []) => {
        calls.push({ sql, values });
        const result = answer(sql, values);
        return result instanceof Error
          ? Promise.reject(result)
          : Promise.resolve({ rows: result } as never);
      },
    } as never,
  };
}

const NOW = Date.parse('2027-01-20T00:01:20.000Z');

describe('createSignalsReader', () => {
  /** El registro de estrategias de la cuenta, con una versión en shadow. */
  const apiPool = () =>
    fakePool((sql) =>
      sql.includes("execution_mode = 'shadow'") || sql.includes('version_id = $2')
        ? [{ version_id: VERSION }]
        : [],
    );
  const api = apiPool();

  it('antes de que exista buoh_senales, cada lectura da su estado vacío', async () => {
    for (const code of ['42P01', '3F000']) {
      const reader = fakePool(() => Object.assign(new Error('no existe'), { code }));
      const signals = createSignalsReader({
        pool: api.pool,
        reader: reader.pool,
        clock: () => NOW,
      });
      expect(await signals.engine('a')).toEqual({
        read_at_utc: '2027-01-20T00:01:20.000Z',
        status: null,
      });
      expect(await signals.signals('a')).toEqual({
        read_at_utc: '2027-01-20T00:01:20.000Z',
        signals: [],
        truncated: false,
      });
      expect(await signals.events('a')).toEqual({ events: [], truncated: false });
      expect(await signals.log('a', VERSION)).toEqual({
        version_id: VERSION,
        read_at_utc: '2027-01-20T00:01:20.000Z',
        rows: [],
        truncated: false,
      });
      expect(await signals.latestStatus()).toBeNull();
    }
  });

  it('otro fallo de PostgreSQL no se calla', async () => {
    const reader = fakePool(() => Object.assign(new Error('permiso'), { code: '42501' }));
    const signals = createSignalsReader({ pool: api.pool, reader: reader.pool, clock: () => NOW });
    await expect(signals.engine('a')).rejects.toMatchObject({ code: '42501' });
  });

  it('lee de buoh_senales solo las versiones en shadow de la cuenta, y cumple el contrato de cada ruta', async () => {
    const api = apiPool();
    const reader = fakePool((sql) => {
      if (sql.includes('engine_status')) {
        return [{ status_jcs: JSON.stringify(fixture.status) }];
      }
      if (sql.includes('signal_events')) {
        return fixture.signals.map((signal) => ({ signal_jcs: JSON.stringify(signal) }));
      }
      if (sql.includes("'detener', 'reanudar'")) {
        return [JSON.stringify(fixture.chain[4]), JSON.stringify(fixture.chain[0])].map(
          (row_jcs) => ({ row_jcs }),
        );
      }
      return [5, 4, 2, 0].map((index) => ({ row_jcs: JSON.stringify(fixture.chain[index]) }));
    });
    const signals = createSignalsReader({ pool: api.pool, reader: reader.pool, clock: () => NOW });
    expect((await signals.engine('cuenta')).status).toEqual(fixture.status);
    const list = await signals.signals('cuenta');
    expect(signalsSchema.parse(list)).toEqual(list);
    expect(list.signals.map((signal) => signal.emission)).toEqual(['omitted', 'emitted']);
    const events = await signals.events('cuenta');
    expect(signalsEngineEventsSchema.parse(events)).toEqual(events);
    expect(events.events.map((event) => event.kind)).toEqual(['detener', 'activation']);
    const log = await signals.log('cuenta', VERSION);
    expect(strategyEngineLogSchema.parse(log)).toEqual(log);
    expect(log?.rows.map((row) => row.kind)).toEqual(['omitir', 'detener', 'entrar', 'activation']);
    // Cada lectura de buoh_senales lleva las versiones de la cuenta, no otras.
    for (const call of reader.calls.filter((item) => item.values.length > 0)) {
      expect(call.values[0]).toEqual([VERSION]);
    }
    const asked = api.calls.filter((item) => item.sql.includes("execution_mode = 'shadow'"));
    expect(asked.every((item) => item.values[0] === 'cuenta')).toBe(true);
  });

  it('una versión que no es de la cuenta no tiene registro', async () => {
    const none = fakePool(() => []);
    const reader = fakePool(() => []);
    const signals = createSignalsReader({ pool: none.pool, reader: reader.pool, clock: () => NOW });
    expect(await signals.log('cuenta', VERSION)).toBeNull();
    expect(reader.calls).toEqual([]);
  });

  it('el último incidente de integridad de una versión, con el predicado del índice parcial', async () => {
    const reader = fakePool(() => [{ written_at_utc: '2027-01-20T00:00:40.000Z' }]);
    const signals = createSignalsReader({ pool: api.pool, reader: reader.pool, clock: () => NOW });
    expect(await signals.latestIntegrityIncidentAt(VERSION)).toBe('2027-01-20T00:00:40.000Z');
    expect(reader.calls[0]?.values).toEqual([VERSION]);
    expect(reader.calls[0]?.sql).toContain(ENGINE_EVENTS_PREDICATE);
    expect(reader.calls[0]?.sql).toContain("'integrity_incident'");
    const none = fakePool(() => []);
    expect(
      await createSignalsReader({
        pool: api.pool,
        reader: none.pool,
        clock: () => NOW,
      }).latestIntegrityIncidentAt(VERSION),
    ).toBeNull();
  });

  it('el predicado de los eventos es el del índice parcial de la migración 0002', async () => {
    const reader = fakePool(() => []);
    const signals = createSignalsReader({ pool: api.pool, reader: reader.pool, clock: () => NOW });
    await signals.events('cuenta');
    const migration = readFileSync(
      new URL('../../signal-engine/migrations/0002_indices_de_la_api.sql', import.meta.url),
      'utf8',
    );
    const flat = (text: string) => text.replace(/\s+/gu, ' ');
    const predicate = /WHERE (\(\(row_jcs[\s\S]*?\)\));/u.exec(migration)?.[1];
    expect(predicate).toBeDefined();
    expect(flat(reader.calls[0]?.sql ?? '')).toContain(flat(predicate ?? ''));
  });
});

describe('lo que mira la deriva de la cadena (PR 7b de ADR-0026 §13)', () => {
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
  const sessionRow = () =>
    parseChainRow(
      rehashed(at(fixture.chain, 1), {
        instant_utc: '2027-01-21T00:05:00.000Z',
        record: { ...(at(fixture.chain, 1)['record'] as Json), record_class: 'trading_session' },
      }),
    ) as ShadowChainRow & { record: Json };

  it('cada horario desde su instante, cada detener y reanudar y cada falta del motor; lo demás, no', () => {
    expect(driftRowOf(sessionRow(), JSON.stringify(SESSION))).toEqual({
      kind: 'schedule',
      instant_ms: Date.parse('2027-01-21T00:05:00.000Z'),
      date: '2027-01-21',
      intervals: [[Date.parse('2027-01-21T00:00:00.000Z'), Date.parse('2027-01-21T22:00:00.000Z')]],
    });
    expect(() => driftRowOf(sessionRow(), null)).toThrow(TypeError);
    expect(driftRowOf(parseChainRow(JSON.stringify(STOP)), null)).toEqual({
      kind: 'stop',
      instant_ms: Date.parse(String(STOP['instant_utc'])),
    });
    expect(driftRowOf(parseChainRow(MORE['reanudar'] ?? ''), null)?.kind).toBe('resume');
    expect(driftRowOf(parseChainRow(MORE['engine_unavailable'] ?? ''), null)).toEqual({
      kind: 'unavailable',
      from_ms: Date.parse('2027-01-20T00:00:06.001Z'),
      to_ms: Date.parse('2027-01-20T00:05:00.000Z'),
    });
    // Una cotización de los lotes, el paso del tiempo, el entrar, una omisión o una pausa no cuentan.
    for (const jcs of [1, 2, 3, 5].map((index) => JSON.stringify(fixture.chain[index]))) {
      expect(driftRowOf(parseChainRow(jcs), null)).toBeNull();
    }
    expect(driftRowOf(parseChainRow(MORE['pause'] ?? ''), null)).toBeNull();
  });

  it('espera mientras la cadena no pasó el corte, y lee sus filas y sus posiciones antes de él', async () => {
    const api = fakePool(() => []);
    const before = fakePool(() => [{ instant: '2027-01-21T23:59:59.999Z' }]);
    expect(
      await createSignalsReader({
        pool: api.pool,
        reader: before.pool,
        clock: () => NOW,
      }).driftSample(VERSION, '2027-01-22T00:00:00.000Z'),
    ).toBeNull();
    expect(before.calls).toHaveLength(1);
    const reader = fakePool((sql) => {
      if (sql.includes('ORDER BY chain_number DESC LIMIT 1')) {
        return [{ instant: '2027-01-22T00:00:00.000Z' }];
      }
      if (sql.includes('chain_number = 0')) {
        return [{ input: 'activation', instant: at(fixture.chain, 0)['instant_utc'] }];
      }
      if (sql.includes('positions')) {
        return [];
      }
      return [
        { row_jcs: JSON.stringify(fixture.chain[0]), record_jcs: null },
        { row_jcs: JSON.stringify(STOP), record_jcs: null },
      ];
    });
    const sample = await createSignalsReader({
      pool: api.pool,
      reader: reader.pool,
      clock: () => NOW,
    }).driftSample(VERSION, '2027-01-22T00:00:00.000Z');
    expect(sample).toEqual({
      activationMs: Date.parse(String(at(fixture.chain, 0)['instant_utc'])),
      rows: [{ kind: 'stop', instant_ms: Date.parse(String(STOP['instant_utc'])) }],
      trades: [],
    });
    for (const call of reader.calls) {
      expect(call.values[0]).toBe(VERSION);
    }
  });

  it('con la activación en el corte o después, la muestra está vacía; una cadena que no empieza en su activación es un error', async () => {
    const chainWith = (first: Json) =>
      fakePool((sql) => {
        if (sql.includes('ORDER BY chain_number DESC LIMIT 1')) {
          return [{ instant: '2027-01-22T00:00:05.000Z' }];
        }
        if (sql.includes('chain_number = 0')) {
          return [{ input: first['input'] ?? null, instant: first['instant_utc'] }];
        }
        return new TypeError('No lee más filas.');
      });
    const api = fakePool(() => []);
    const atCutoff = chainWith({
      ...at(fixture.chain, 0),
      instant_utc: '2027-01-22T00:00:00.000Z',
    });
    expect(
      await createSignalsReader({
        pool: api.pool,
        reader: atCutoff.pool,
        clock: () => NOW,
      }).driftSample(VERSION, '2027-01-22T00:00:00.000Z'),
    ).toEqual({ activationMs: Date.parse('2027-01-22T00:00:00.000Z'), rows: [], trades: [] });
    expect(atCutoff.calls).toHaveLength(2);
    await expect(
      createSignalsReader({
        pool: api.pool,
        reader: chainWith(STOP).pool,
        clock: () => NOW,
      }).driftSample(VERSION, '2027-01-22T00:00:00.000Z'),
    ).rejects.toThrow(/no empieza en su activación/u);
  });
});

const STATUS_VERSION = (changes: Partial<ShadowEngineStatus['versions'][number]> = {}) => ({
  strategy_version_id: VERSION,
  running: false,
  stop_causes: ['owner_pause' as const],
  integrity_checks: [],
  ...changes,
});

describe('el motivo de una acción que no se aplica (ADR-0026 §4)', () => {
  const context = (changes: Partial<ActionContext> = {}): ActionContext => ({
    mode: 'shadow',
    state: 'active',
    engine: STATUS_VERSION(),
    incidentAfterStatus: false,
    ...changes,
  });

  it('solo una versión en shadow sin retirar admite una acción', () => {
    for (const action of ['pause', 'resume', 'retire'] as const) {
      expect(actionRejection(context({ mode: 'disabled', state: 'reviewed' }), action)).toBe(
        'not_shadow',
      );
      expect(actionRejection(context({ state: 'retired' }), action)).toBe('retired');
    }
  });

  it('pausar pide una versión active, y retirar se aplica active o paused', () => {
    expect(actionRejection(context({ engine: null }), 'pause')).toBeNull();
    expect(actionRejection(context({ state: 'paused' }), 'pause')).toBe('already_paused');
    for (const state of ['active', 'paused']) {
      expect(actionRejection(context({ state, engine: null }), 'retire'), state).toBeNull();
    }
  });

  it('reanudar pide el estado del motor con la versión, en paused y en active', () => {
    for (const state of ['active', 'paused']) {
      expect(actionRejection(context({ state, engine: null }), 'resume'), state).toBe(
        'engine_status_unavailable',
      );
    }
    expect(actionRejection(context({ state: 'paused' }), 'resume')).toBeNull();
  });

  it('con un incidente de integridad abierto, cada comprobación tiene que volver a pasar', () => {
    const incident = (passes: readonly boolean[]) =>
      context({
        state: 'paused',
        engine: STATUS_VERSION({
          stop_causes: ['integrity_incident', 'owner_pause'],
          integrity_checks: passes.map((passes_again, index) => ({
            check: (['event_object_sha256', 'live_checkpoint'] as const)[index] ?? 'replayed_row',
            passes_again,
          })),
        }),
      });
    expect(actionRejection(incident([false]), 'resume')).toBe('integrity_pending');
    expect(actionRejection(incident([true, false]), 'resume')).toBe('integrity_pending');
    expect(actionRejection(incident([true, true]), 'resume')).toBeNull();
    // La pausa y la retirada no lo miran.
    expect(actionRejection(incident([false]), 'retire')).toBeNull();
  });

  it('un incidente que el motor registró desde el principio del minuto del estado tampoco se levanta', () => {
    // Aunque el estado no lo nombre, como tras un reinicio con una fila que sale distinta.
    expect(actionRejection(context({ state: 'paused', incidentAfterStatus: true }), 'resume')).toBe(
      'integrity_pending',
    );
    expect(actionRejection(context({ incidentAfterStatus: true }), 'retire')).toBeNull();
    expect(actionRejection(context({ incidentAfterStatus: true }), 'pause')).toBeNull();
    // Desde el principio de su minuto, con el mismo reloj del motor.
    const minute = fixture.status.minute_utc;
    expect(incidentAfterStatus(fixture.status, minute)).toBe(true);
    expect(incidentAfterStatus(fixture.status, '2027-01-19T23:59:59.999Z')).toBe(false);
    expect(incidentAfterStatus(fixture.status, null)).toBe(false);
    expect(incidentAfterStatus(null, minute)).toBe(false);
  });

  it('una versión active se reanuda solo si el motor la tiene detenida por una causa a mano', () => {
    for (const cause of SHADOW_STOP_CAUSES) {
      const engine = STATUS_VERSION({
        stop_causes: [cause],
        integrity_checks:
          cause === 'integrity_incident' ? [{ check: 'live_checkpoint', passes_again: true }] : [],
      });
      const manual = (SHADOW_MANUAL_STOP_CAUSES as readonly string[]).includes(cause);
      expect(actionRejection(context({ engine }), 'resume'), cause).toBe(
        manual ? null : 'not_stopped',
      );
    }
    const running = STATUS_VERSION({ running: true, stop_causes: [] });
    expect(actionRejection(context({ engine: running }), 'resume')).toBe('not_stopped');
    // Con una causa de datos y otra a mano, se reanuda: levanta la de mano, y sigue detenida por la otra.
    const both = STATUS_VERSION({ stop_causes: ['data_stale', 'max_drawdown'] });
    expect(actionRejection(context({ engine: both }), 'resume')).toBeNull();
  });
});

describe('el estado del motor que cuenta al reanudar', () => {
  const recorded = Date.parse(fixture.status.recorded_at_utc);

  it('vale si lo guardó hace como mucho 3 minutos y nombra la versión', () => {
    expect(SIGNALS_ENGINE_STATUS_FRESH_MS).toBe(180_000);
    expect(engineVersionOf(fixture.status, VERSION, recorded + 180_000)).toEqual(
      fixture.status.versions[0],
    );
    expect(engineVersionOf(fixture.status, VERSION, recorded + 180_001)).toBeNull();
    expect(engineVersionOf(fixture.status, OTHER, recorded)).toBeNull();
    expect(engineVersionOf(null, VERSION, recorded)).toBeNull();
  });
});
