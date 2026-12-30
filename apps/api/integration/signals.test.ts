import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  auditEventSchema,
  canonicalJson,
  deriveShadowRowSha256,
  deriveSignalEventId,
  deriveStrategyVersionId,
  sha256Hex,
  signalsEngineEventsSchema,
  signalsEngineSchema,
  signalsSchema,
  strategyActionSchema,
  strategyEngineLogSchema,
  strategyShadowReportSchema,
  type JsonValue,
  type ShadowChainRow,
  type ShadowEngineStatus,
  type SignalEvent,
  type StrategyActionRequest,
  type StrategyDefinition,
} from '@buoh/contracts';
import { migrateSignals } from '@buoh/market-data-worker';
import pg, { type Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { AuthenticatedSession } from '../src/accounts/sessions.js';
import { loadPostgresConfig, type PostgresConfig } from '../src/postgres/config.js';
import { migrate } from '../src/postgres/migrate.js';
import { createPool, createReaderPool, SERVICE_POOL_TIMEOUTS } from '../src/postgres/pool.js';
import {
  createSignalsReader,
  ENGINE_EVENTS_PREDICATE,
  type SignalsReader,
} from '../src/signals/reader.js';
import { StrategyActionRejectedError } from '../src/strategies/actions.js';
import { createStrategyRegistry, type StrategyRegistry } from '../src/strategies/registry.js';

/**
 * Las lecturas del motor de señales y las acciones del propietario (ADR-0026 §4 y §6; PR 5 de su
 * §13) contra el PostgreSQL local, sin TLS: las tablas de `buoh_senales` con sus migraciones, también
 * los índices de la `0002`, leídas con un rol como `buoh_api_lectura`, de solo lectura y con
 * `SELECT` en ellas; el registro de estrategias con un rol que solo tiene los privilegios de
 * `buoh_api`; y cada acción, con su evento del ciclo de vida, que acepta la base, su entrada de
 * auditoría 1.4.0 y su rechazo. La cadena y las señales son las del fixture de los contratos del
 * motor, con la versión en shadow de los vectores de StrategyDefinition y sus hashes calculados otra
 * vez. Las contraseñas son aleatorias y nunca se escriben.
 */
const DATABASE = 'buoh_integration_api_senales';
const API_USER = 'buoh_integration_api_senales_api';
const READER_USER = 'buoh_integration_api_senales_lectura';
const apiPassword = randomBytes(24).toString('hex');
const readerPassword = randomBytes(24).toString('hex');

interface ValidCase {
  readonly name: string;
  readonly definition: StrategyDefinition;
  readonly version_id: string;
}

const VALID = JSON.parse(
  readFileSync(
    new URL('../../../test-vectors/strategy-definition/v1/valid.json', import.meta.url),
    'utf8',
  ),
) as readonly ValidCase[];

function vector(name: string): ValidCase {
  const found = VALID.find((item) => item.name === name);
  if (found === undefined) {
    throw new TypeError(`Falta el vector ${name}.`);
  }
  return found;
}

type Json = Record<string, unknown>;

const fixture = JSON.parse(
  readFileSync(
    new URL('../../../packages/contracts/test/fixtures/shadow-contracts.json', import.meta.url),
    'utf8',
  ),
) as { chain: Json[]; signals: SignalEvent[]; status: ShadowEngineStatus };

const FROZEN = vector('multup-r100-ticks');
const SHADOW = vector('multup-r100-shadow');
const ACCOUNT_A = FROZEN.definition.responsible;
const ACCOUNT_B = '01934f3a-7b2c-7d4e-8f60-0a1b2c3d4e61';
/** Una versión que sigue el motor y no es de ninguna de las dos cuentas. */
const FOREIGN = `sha256:${'f'.repeat(64)}`;

/**
 * La cadena del fixture para la versión en shadow, sin su registro de los lotes, que en la base
 * necesita su registro entero: la activación, el `entrar`, el paso del tiempo, la detención y la
 * omisión de la señal pendiente, numeradas de nuevo y con sus hashes.
 */
function chainFor(versionId: string): ShadowChainRow[] {
  let previous: string | null = null;
  return fixture.chain
    .filter((row) => row['input'] !== 'batch_record')
    .map((row, index) => {
      const value = {
        ...row,
        strategy_version_id: versionId,
        chain_number: index,
        previous_row_sha256: previous,
      } as unknown as ShadowChainRow;
      const hashed = { ...value, row_sha256: deriveShadowRowSha256(value) } as ShadowChainRow;
      previous = hashed.row_sha256;
      return hashed;
    });
}

const CHAIN = chainFor(SHADOW.version_id);
/** El elemento `index` de una lista del fixture, que tiene que estar. */
function at<T>(list: readonly T[], index: number): T {
  const item = list[index];
  if (item === undefined) {
    throw new TypeError(`Falta el elemento ${String(index)} del fixture.`);
  }
  return item;
}

const ENTRY_ROW = at(CHAIN, 1);
const OMISSION_ROW = at(CHAIN, 4);

/** Las dos señales del fixture, de la versión en shadow, citando sus filas nuevas. */
const SIGNALS: SignalEvent[] = fixture.signals.map((signal) => {
  const own = (row: ShadowChainRow) => ({
    chain_number: row.chain_number,
    row_sha256: row.row_sha256,
  });
  const value: SignalEvent = {
    ...signal,
    strategy: {
      strategy_id: SHADOW.definition.strategy_id,
      semantic_version: SHADOW.definition.semantic_version,
      version_id: SHADOW.version_id,
    },
    decision: own(signal.emission === 'emitted' ? ENTRY_ROW : OMISSION_ROW),
    entry: signal.entry === null ? null : own(ENTRY_ROW),
  };
  return { ...value, signal_id: deriveSignalEventId(value) };
});

const MINUTE_MS = 60_000;
const START = Date.parse('2027-01-20T00:01:20.000Z');
let now = START;

/** El estado de un minuto, con la versión en shadow y la ajena, en orden de su identidad. */
function statusAt(
  minuteMs: number,
  shadow: Partial<ShadowEngineStatus['versions'][number]>,
): ShadowEngineStatus {
  const versions: ShadowEngineStatus['versions'] = [
    {
      strategy_version_id: SHADOW.version_id,
      running: false,
      stop_causes: ['data_stale'],
      integrity_checks: [],
      ...shadow,
    },
    { strategy_version_id: FOREIGN, running: true, stop_causes: [], integrity_checks: [] },
  ];
  return {
    ...fixture.status,
    minute_utc: new Date(minuteMs).toISOString(),
    recorded_at_utc: new Date(minuteMs + MINUTE_MS + 50).toISOString(),
    versions: versions.sort((left, right) =>
      left.strategy_version_id < right.strategy_version_id ? -1 : 1,
    ),
  };
}

let local: PostgresConfig;
let platform: Pool | undefined;
let admin: Pool | undefined;
let apiPool: Pool | undefined;
let readerPool: Pool | undefined;
let reader: SignalsReader;
let registry: StrategyRegistry;
let beforeSignals: Awaited<ReturnType<SignalsReader['engine']>> | undefined;
let counter = 0;

function ready<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new TypeError('beforeAll no terminó.');
  }
  return value;
}

const sessionOf = (accountId: string): AuthenticatedSession => ({
  sessionId: '01900000-0000-7000-8000-00000000b001',
  sessionSecret: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8',
  accountId,
  lastActivityMs: 0,
});

function newId(): string {
  counter += 1;
  return `01947a00-0000-7000-8000-${counter.toString(16).padStart(12, '0')}`;
}

type Queryable = Pick<Pool, 'query'>;

/** Un evento del ciclo de vida, con su entrada de auditoría sintética, como lo escribía F2.8. */
async function insertEvent(
  client: Queryable,
  versionId: string,
  state: string,
  actor: string,
  at: string,
  reason = 'synthetic_reason',
): Promise<void> {
  const auditEventId = newId();
  await client.query(
    `INSERT INTO buoh_api.audit_events
       (audit_event_id, account_id, occurred_at_utc, action, event_jcs)
     VALUES ($1, $2, $3, 'strategy_synthetic', $4)`,
    [
      auditEventId,
      ACCOUNT_A,
      at,
      canonicalJson({
        account_id: ACCOUNT_A,
        action: 'strategy_synthetic',
        audit_event_id: auditEventId,
        occurred_at_utc: at,
      }),
    ],
  );
  await client.query(
    `INSERT INTO buoh_api.strategy_lifecycle_events
       (event_id, account_id, version_id, state, actor, reason, recorded_at_utc, audit_event_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [newId(), ACCOUNT_A, versionId, state, actor, reason, at, auditEventId],
  );
}

/** Registra una versión con su primer estado, en una transacción: la base no admite una sin él. */
async function registerVersion(
  definition: StrategyDefinition,
  at: string,
  first: { readonly state: string; readonly actor: string },
): Promise<void> {
  const client = await ready(admin).connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO buoh_api.strategy_versions
         (account_id, version_id, strategy_id, semantic_version, execution_mode,
          promoted_from_version_id, definition_jcs, registered_at_utc)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        definition.responsible,
        deriveStrategyVersionId(definition),
        definition.strategy_id,
        definition.semantic_version,
        definition.execution_mode,
        definition.promoted_from?.version_id ?? null,
        canonicalJson(definition),
        at,
      ],
    );
    await insertEvent(client, deriveStrategyVersionId(definition), first.state, first.actor, at);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Guarda el estado de un minuto, como lo guarda el motor. */
async function insertStatus(status: ShadowEngineStatus): Promise<void> {
  await ready(admin).query(
    `INSERT INTO buoh_senales.engine_status (minute_utc, status_jcs, written_at_utc)
     VALUES ($1, $2, $3)`,
    [status.minute_utc, canonicalJson(status), status.recorded_at_utc],
  );
}

/**
 * Un incidente de integridad de la versión, la fila siguiente de su cadena, escrito a `writtenAt`
 * con el reloj del motor.
 */
async function insertIncident(writtenAt: string): Promise<void> {
  const last = at(CHAIN, CHAIN.length - 1);
  const base = Object.fromEntries(
    Object.entries(at(fixture.chain, 3)).filter(([key]) => key !== 'deadlines'),
  );
  const value = {
    ...base,
    strategy_version_id: SHADOW.version_id,
    input: 'integrity',
    cause: 'integrity_incident',
    failed_check: 'event_object_sha256',
    chain_number: last.chain_number + 1,
    previous_row_sha256: last.row_sha256,
    instant_utc: last.instant_utc,
  } as unknown as ShadowChainRow;
  const row = { ...value, row_sha256: deriveShadowRowSha256(value) } as ShadowChainRow;
  await ready(admin).query(
    `INSERT INTO buoh_senales.chain_rows
       (strategy_version_id, chain_number, row_sha256, previous_row_sha256, row_jcs, written_at_utc)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      row.strategy_version_id,
      row.chain_number,
      row.row_sha256,
      row.previous_row_sha256,
      canonicalJson(row),
      writtenAt,
    ],
  );
}

beforeAll(async () => {
  local = loadPostgresConfig({ ...process.env, BUOH_DEPLOYMENT_ENVIRONMENT: 'test' }).postgres;
  platform = new pg.Pool({ ...local, ssl: false, max: 1 });
  await platform.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  for (const [user, password] of [
    [API_USER, apiPassword],
    [READER_USER, readerPassword],
  ] as const) {
    await platform.query(`DROP ROLE IF EXISTS ${user}`);
    await platform.query(`CREATE ROLE ${user} LOGIN PASSWORD ${pg.escapeLiteral(password)}`);
  }
  await platform.query(`CREATE DATABASE ${DATABASE}`);
  admin = new pg.Pool({ ...local, database: DATABASE, ssl: false, max: 2 });
  admin.on('error', () => undefined);
  await migrate(admin);
  await admin.query(`GRANT USAGE ON SCHEMA buoh_api TO ${API_USER}`);
  await admin.query(`GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA buoh_api TO ${API_USER}`);
  await admin.query(`REVOKE INSERT ON buoh_api.buoh_schema_migrations FROM ${API_USER}`);
  await admin.query(`GRANT USAGE ON ALL SEQUENCES IN SCHEMA buoh_api TO ${API_USER}`);
  for (const [accountId, username] of [
    [ACCOUNT_A, 'cuenta-a'],
    [ACCOUNT_B, 'cuenta-b'],
  ] as const) {
    await admin.query(
      `INSERT INTO buoh_api.accounts (account_id, username, created_at_utc)
       VALUES ($1, $2, '2027-01-01T00:00:00.000Z')`,
      [accountId, username],
    );
  }
  apiPool = createPool(
    { ...local, database: DATABASE, password: apiPassword, sslMode: 'disable', user: API_USER },
    SERVICE_POOL_TIMEOUTS,
  );
  apiPool.on('error', () => undefined);
  readerPool = createReaderPool({
    ...local,
    database: DATABASE,
    password: readerPassword,
    sslMode: 'disable',
    user: READER_USER,
  });
  readerPool.on('error', () => undefined);
  reader = createSignalsReader({ pool: apiPool, reader: readerPool, clock: () => now });
  registry = createStrategyRegistry({
    pool: apiPool,
    clock: () => now,
    newId,
    engine: reader,
  });
  // La versión congelada, revisada, y su versión en shadow, aprobada por la cuenta A.
  await registerVersion(FROZEN.definition, '2027-01-10T00:00:00.000Z', {
    state: 'draft',
    actor: 'research_engine',
  });
  await insertEvent(admin, FROZEN.version_id, 'reviewed', 'system', '2027-01-10T01:00:00.000Z');
  await registerVersion(SHADOW.definition, '2027-01-19T00:00:00.000Z', {
    state: 'active',
    actor: 'account',
  });
  // Antes de que buoh-operaciones cree buoh_senales, el motor todavía no escribió nada.
  beforeSignals = await reader.engine(ACCOUNT_A);
  await migrateSignals(admin);
  // Como buoh_lectura (grantSignalsPrivileges): uso del esquema y SELECT en sus tablas.
  await admin.query(`GRANT USAGE ON SCHEMA buoh_senales TO ${READER_USER}`);
  await admin.query(`GRANT SELECT ON ALL TABLES IN SCHEMA buoh_senales TO ${READER_USER}`);
  for (const row of CHAIN) {
    await admin.query(
      `INSERT INTO buoh_senales.chain_rows
         (strategy_version_id, chain_number, row_sha256, previous_row_sha256, row_jcs, written_at_utc)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        row.strategy_version_id,
        row.chain_number,
        row.row_sha256,
        row.previous_row_sha256,
        canonicalJson(row),
        '2027-01-20T00:00:30.000Z',
      ],
    );
  }
  for (const signal of SIGNALS) {
    await admin.query(
      `INSERT INTO buoh_senales.signal_events
         (signal_id, strategy_version_id, chain_number, row_sha256, signal_jcs, written_at_utc)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        signal.signal_id,
        signal.strategy.version_id,
        signal.decision.chain_number,
        signal.decision.row_sha256,
        canonicalJson(signal),
        '2027-01-20T00:00:30.000Z',
      ],
    );
  }
  await insertStatus(statusAt(Date.parse('2027-01-20T00:00:00.000Z'), {}));
}, 60_000);

afterAll(async () => {
  await apiPool?.end();
  await readerPool?.end();
  await admin?.end();
  if (platform !== undefined) {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const { rows } = await platform.query<{ sessions: number }>(
        `SELECT count(*)::int AS sessions FROM pg_stat_activity
          WHERE datname = $1 AND backend_type = 'client backend'`,
        [DATABASE],
      );
      if ((rows[0]?.sessions ?? 0) === 0 || Date.now() > deadline) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await platform.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await platform.query(`DROP ROLE IF EXISTS ${API_USER}`);
    await platform.query(`DROP ROLE IF EXISTS ${READER_USER}`);
    await platform.end();
  }
});

/**
 * Una cadena que mira la deriva (PR 7b de ADR-0026 §13), en `buoh_senales`: la del fixture para
 * `version` y, después, el horario del día, una falta del motor, un reanudar, un `liquidar` en cada
 * instante de `liquidations`, con su posición, sus centavos y su causa, `take_profit` si no la
 * lleva, y una fila pasado el corte, en `last`; con la señal emitida de su `entrar`.
 */
async function insertDriftChain(
  version: string,
  liquidations: readonly (readonly [string, number, ('stop_out' | 'take_profit')?])[],
  last = '2027-01-20T01:00:00.000Z',
): Promise<void> {
  const session = {
    schema_version: '1.0.0',
    observation_id: '01947a00-0000-7000-8000-0000000000d1',
    source: 'deriv',
    connector_version: 'deriv-batch-1.0.0',
    symbol: 'R_100',
    trading_date: '2027-01-20',
    intervals: [
      { opens_at_utc: '2027-01-20T00:00:00.000Z', closes_at_utc: '2027-01-20T22:00:00.000Z' },
    ],
    received_at_utc: '2027-01-20T00:04:00.000Z',
    raw_payload_sha256: 'c'.repeat(64),
  };
  const sessionJcs = canonicalJson(session);
  const source = fixture.chain as unknown as Record<string, unknown>[];
  const recordRow = at(source, 1);
  const entryRow = at(source, 2);
  const timeRow = at(source, 3);
  const stopRow = at(source, 4);
  const liquidate = (
    instant: string,
    position: number,
    cents: number,
    cause: string,
  ): Record<string, unknown> => ({
    ...stopRow,
    decision: 'liquidar',
    cause,
    position_number: position,
    contract: entryRow['contract'],
    result_cents: cents,
    instant_utc: instant,
  });
  // La cadena del fixture y, después, el horario del día, una falta del motor, un reanudar, una
  // posición liquidada antes del corte y otra en él, y una fila pasado el corte.
  const extra: [Record<string, unknown>, string | null][] = [
    [
      {
        ...recordRow,
        instant_utc: '2027-01-20T00:10:00.000Z',
        record: {
          ...(recordRow['record'] as Record<string, unknown>),
          record_class: 'trading_session',
          record_sha256: sha256Hex(sessionJcs),
        },
      },
      sessionJcs,
    ],
    [
      {
        ...Object.fromEntries(Object.entries(timeRow).filter(([key]) => key !== 'deadlines')),
        input: 'engine_unavailable',
        unavailable_from_utc: '2027-01-20T00:12:00.000Z',
        unavailable_until_utc: '2027-01-20T00:13:00.000Z',
        instant_utc: '2027-01-20T00:12:00.000Z',
      },
      null,
    ],
    [
      {
        ...stopRow,
        decision: 'reanudar',
        cause: 'owner_resume',
        instant_utc: '2027-01-20T00:20:00.000Z',
      },
      null,
    ],
    ...liquidations.map(
      ([instant, cents, cause], position): [Record<string, unknown>, string | null] => [
        liquidate(instant, position, cents, cause ?? 'take_profit'),
        null,
      ],
    ),
    [{ ...at(source, 5), instant_utc: last }, null],
  ];
  let previous: string | null = null;
  const rows = [
    ...fixture.chain
      .filter((row) => row['input'] !== 'batch_record')
      .map((row) => [row as unknown as Record<string, unknown>, null] as const),
    ...extra,
  ].map(([row, record], index) => {
    const value = {
      ...row,
      strategy_version_id: version,
      chain_number: index,
      previous_row_sha256: previous,
    } as unknown as ShadowChainRow;
    const hashed = { ...value, row_sha256: deriveShadowRowSha256(value) } as ShadowChainRow;
    previous = hashed.row_sha256;
    return [hashed, record] as const;
  });
  for (const [row, record] of rows) {
    await ready(admin).query(
      `INSERT INTO buoh_senales.chain_rows
         (strategy_version_id, chain_number, row_sha256, previous_row_sha256, row_jcs,
          record_jcs, written_at_utc)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        row.strategy_version_id,
        row.chain_number,
        row.row_sha256,
        row.previous_row_sha256,
        canonicalJson(row),
        record,
        '2027-01-20T01:00:30.000Z',
      ],
    );
  }
  // La señal emitida del entrar y las dos posiciones, como las guarda el motor con su liquidar.
  const entry = at(rows, 1)[0];
  const emitted = fixture.signals.find((signal) => signal.emission === 'emitted');
  if (emitted === undefined) {
    throw new TypeError('El fixture no tiene una señal emitida.');
  }
  const unsigned: SignalEvent = {
    ...emitted,
    strategy: { ...emitted.strategy, version_id: version },
    decision: { chain_number: entry.chain_number, row_sha256: entry.row_sha256 },
    entry: { chain_number: entry.chain_number, row_sha256: entry.row_sha256 },
  };
  const signal = { ...unsigned, signal_id: deriveSignalEventId(unsigned) };
  await ready(admin).query(
    `INSERT INTO buoh_senales.signal_events
       (signal_id, strategy_version_id, chain_number, row_sha256, signal_jcs, written_at_utc)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      signal.signal_id,
      version,
      entry.chain_number,
      entry.row_sha256,
      canonicalJson(signal),
      '2027-01-20T01:00:30.000Z',
    ],
  );
  const place = (observation: string, time: string) => ({
    log_number: 7,
    observation_id: `01947a00-0000-7000-8000-0000000000${observation}`,
    sequence: 'R_100',
    source_time_utc: time,
  });
  for (const [offset, [, cents, cause]] of liquidations.entries()) {
    const close = at(rows, 8 + offset)[0];
    const position = {
      close_decision_number: close.chain_number,
      close_row_sha256: close.row_sha256,
      contract: entryRow['contract'],
      costs: {
        applied: '0.36',
        basis: 'quote',
        kind: 'commission',
        quote: {
          log_number: 3,
          observation_id: '01947a00-0000-7000-8000-000000000020',
          received_at_utc: '2027-01-19T23:30:00.000Z',
          sequence: 'lotes_cotizaciones',
        },
        quoted: '0.36',
      },
      entry: { place: place('11', '2027-01-20T00:00:01.400Z'), price: '1234.56' },
      entry_decision_number: entry.chain_number,
      entry_row_sha256: entry.row_sha256,
      estimated: false,
      exit: {
        cause: cause ?? 'take_profit',
        place: place('12', '2027-01-20T00:05:00.000Z'),
        price: null,
      },
      liquidated_at_window_close: false,
      offer_basis: 'offer',
      position_number: offset,
      purchase_utc: entryRow['purchase_utc'],
      result_cents: cents,
      schema_version: '1.0.0',
      signal_id: signal.signal_id,
      stake: '10',
      stale_quote: false,
      strategy_version_id: version,
      won: null,
    };
    await ready(admin).query(
      `INSERT INTO buoh_senales.positions
         (strategy_version_id, position_number, chain_number, row_sha256, entry_chain_number,
          entry_row_sha256, signal_id, position_jcs, written_at_utc)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        version,
        position.position_number,
        close.chain_number,
        close.row_sha256,
        entry.chain_number,
        entry.row_sha256,
        signal.signal_id,
        canonicalJson(position as unknown as JsonValue),
        '2027-01-20T01:00:30.000Z',
      ],
    );
  }
}

describe('las lecturas del motor de señales contra PostgreSQL (ADR-0026 §6)', () => {
  it('antes de que exista buoh_senales, el estado está vacío', () => {
    expect(beforeSignals).toEqual({ read_at_utc: new Date(START).toISOString(), status: null });
  });

  it('el estado del motor, con solo las versiones de la cuenta', async () => {
    const own = signalsEngineSchema.parse(await reader.engine(ACCOUNT_A));
    expect(own.status?.versions.map((item) => item.strategy_version_id)).toEqual([
      SHADOW.version_id,
    ]);
    const other = signalsEngineSchema.parse(await reader.engine(ACCOUNT_B));
    expect(other.status?.versions).toEqual([]);
    expect(other.status?.sequences).toEqual(fixture.status.sequences);
  });

  it('las señales de la cuenta, de la más nueva a la más vieja', async () => {
    const own = signalsSchema.parse(await reader.signals(ACCOUNT_A));
    expect(own.signals.map((signal) => signal.signal_id)).toEqual([
      SIGNALS[1]?.signal_id,
      SIGNALS[0]?.signal_id,
    ]);
    expect(own.truncated).toBe(false);
    expect((await reader.signals(ACCOUNT_B)).signals).toEqual([]);
  });

  it('los eventos de la Auditoría y el registro de la versión', async () => {
    const events = signalsEngineEventsSchema.parse(await reader.events(ACCOUNT_A));
    expect(events.events.map((event) => [event.kind, event.chain_number])).toEqual([
      ['detener', 3],
      ['activation', 0],
    ]);
    expect((await reader.events(ACCOUNT_B)).events).toEqual([]);
    const log = strategyEngineLogSchema.parse(await reader.log(ACCOUNT_A, SHADOW.version_id));
    expect(log.rows.map((row) => row.kind)).toEqual(['omitir', 'detener', 'entrar', 'activation']);
    expect(await reader.log(ACCOUNT_B, SHADOW.version_id)).toBeNull();
    // La congelada es de la cuenta, y el motor no la sigue: su registro está vacío.
    expect((await reader.log(ACCOUNT_A, FROZEN.version_id))?.rows).toEqual([]);
  });

  it('lo que mira la deriva: la activación, los horarios, cada detener y reanudar, las faltas del motor y las posiciones liquidadas antes del corte, y solo con la cadena pasada el corte (PR 7b de ADR-0026 §13)', async () => {
    const version = `sha256:${'d'.repeat(64)}`;
    await insertDriftChain(version, [
      ['2027-01-20T00:25:00.000Z', 714],
      ['2027-01-20T00:30:00.000Z', 300],
    ]);
    // Otra versión, con sus posiciones en los mismos números de su cadena: no se mezclan.
    const other = `sha256:${'e'.repeat(64)}`;
    await insertDriftChain(other, [
      ['2027-01-20T00:24:00.000Z', 111],
      ['2027-01-20T00:29:00.000Z', 222],
    ]);
    // Sin una fila desde el corte, el motor todavía no lo pasó: espera. Con su última fila en el
    // corte, ya lo pasó.
    expect(await reader.driftSample(version, '2027-01-20T01:00:00.001Z')).toBeNull();
    expect((await reader.driftSample(version, '2027-01-20T01:00:00.000Z'))?.trades).toHaveLength(2);
    expect(await reader.driftSample(version, '2027-01-20T00:30:00.000Z')).toEqual({
      activationMs: Date.parse('2027-01-20T00:00:00.000Z'),
      rows: [
        { kind: 'stop', instant_ms: Date.parse('2027-01-20T00:00:06.001Z') },
        {
          kind: 'schedule',
          instant_ms: Date.parse('2027-01-20T00:10:00.000Z'),
          date: '2027-01-20',
          intervals: [
            [Date.parse('2027-01-20T00:00:00.000Z'), Date.parse('2027-01-20T22:00:00.000Z')],
          ],
        },
        {
          kind: 'unavailable',
          from_ms: Date.parse('2027-01-20T00:12:00.000Z'),
          to_ms: Date.parse('2027-01-20T00:13:00.000Z'),
        },
        { kind: 'resume', instant_ms: Date.parse('2027-01-20T00:20:00.000Z') },
      ],
      // La liquidada en el corte no cuenta: es del día siguiente.
      trades: [{ settled_ms: Date.parse('2027-01-20T00:25:00.000Z'), cents: 714 }],
    });
    // Con el corte en el horario, lo de ese instante y lo de después ya no cuentan.
    const early = await reader.driftSample(version, '2027-01-20T00:10:00.000Z');
    expect(early?.rows.map((row) => row.kind)).toEqual(['stop']);
    expect(early?.trades).toEqual([]);
    // Con el corte después, cuentan las dos.
    expect((await reader.driftSample(version, '2027-01-20T00:30:00.001Z'))?.trades).toEqual([
      { settled_ms: Date.parse('2027-01-20T00:25:00.000Z'), cents: 714 },
      { settled_ms: Date.parse('2027-01-20T00:30:00.000Z'), cents: 300 },
    ]);
    // Y la otra versión ve solo las suyas.
    expect((await reader.driftSample(other, '2027-01-20T00:30:00.000Z'))?.trades).toEqual([
      { settled_ms: Date.parse('2027-01-20T00:24:00.000Z'), cents: 111 },
      { settled_ms: Date.parse('2027-01-20T00:29:00.000Z'), cents: 222 },
    ]);
    // La espera es de la cadena de cada versión: la de la versión del fixture termina a las
    // 00:00:06.001, aunque las otras dos pasen del corte.
    expect(await reader.driftSample(SHADOW.version_id, '2027-01-20T00:30:00.000Z')).toBeNull();
    // Con la activación en el corte, el motor no decidió nada antes: la muestra está vacía.
    expect(await reader.driftSample(version, '2027-01-20T00:00:00.000Z')).toEqual({
      activationMs: Date.parse('2027-01-20T00:00:00.000Z'),
      rows: [],
      trades: [],
    });
    // Y con la activación después, como tras una aprobación en los últimos segundos del día: con el
    // mismo corte en que las otras tienen su muestra entera, la de esta versión está vacía.
    const late = `sha256:${'6'.repeat(64)}`;
    let before: string | null = null;
    for (const [index, instant] of [
      '2027-01-20T00:40:00.000Z',
      '2027-01-20T00:41:00.000Z',
    ].entries()) {
      const value = {
        ...at(fixture.chain as unknown as Record<string, unknown>[], index === 0 ? 0 : 3),
        strategy_version_id: late,
        chain_number: index,
        previous_row_sha256: before,
        instant_utc: instant,
      } as unknown as ShadowChainRow;
      const row = { ...value, row_sha256: deriveShadowRowSha256(value) } as ShadowChainRow;
      before = row.row_sha256;
      await ready(admin).query(
        `INSERT INTO buoh_senales.chain_rows
           (strategy_version_id, chain_number, row_sha256, previous_row_sha256, row_jcs, written_at_utc)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          late,
          index,
          row.row_sha256,
          row.previous_row_sha256,
          canonicalJson(row),
          '2027-01-20T00:41:30.000Z',
        ],
      );
    }
    expect(await reader.driftSample(late, '2027-01-20T00:30:00.000Z')).toEqual({
      activationMs: Date.parse('2027-01-20T00:30:00.000Z'),
      rows: [],
      trades: [],
    });
    expect((await reader.driftSample(version, '2027-01-20T00:30:00.000Z'))?.rows).toHaveLength(4);
  });

  it('el informe de shadow: lo liquidado hasta las 00:00 UTC del día de la última fila y la deriva guardada, solo de una versión en shadow de la cuenta (PR 7c de ADR-0026 §13)', async () => {
    // Otra versión en shadow de la misma congelada, con otra evaluación en su promoción.
    const definition: StrategyDefinition = {
      ...SHADOW.definition,
      promoted_from: {
        version_id: FROZEN.version_id,
        evaluation_id: '01947a00-0000-7000-8000-00000000c7c0',
      },
    };
    const version = deriveStrategyVersionId(definition);
    await registerVersion(definition, '2027-01-19T12:00:00.000Z', {
      state: 'active',
      actor: 'account',
    });
    const empty = { basis: null, latest_test: null, tests: 0, drift_pauses: 0 };
    // Mientras el motor no la sigue, no tiene filas ni cifras.
    expect(strategyShadowReportSchema.parse(await reader.shadowReport(ACCOUNT_A, version))).toEqual(
      {
        version_id: version,
        read_at_utc: new Date(now).toISOString(),
        engine_version: 'shadow-engine-1.0.0',
        last_row_utc: null,
        results: null,
        drift: empty,
      },
    );
    // La cadena: la activación el 2027-01-20 a las 00:00, dos posiciones liquidadas ese día, una
    // ganada y otra perdida, otra pasadas las 00:00 del día siguiente, y su última fila, a las
    // 00:00:05 de ese día. La peor caída depende del orden de las dos primeras.
    await insertDriftChain(
      version,
      [
        ['2027-01-20T00:25:00.000Z', 714],
        ['2027-01-20T00:40:00.000Z', -1000, 'stop_out'],
        ['2027-01-21T00:00:01.000Z', 300],
      ],
      '2027-01-21T00:00:05.000Z',
    );
    // Lo que guardó la cola: su base, una prueba sin deriva, una fallida y dos pausas por deriva,
    // con una pausa del propietario en medio, que no cuenta. La cola guarda cada pausa por deriva
    // con su prueba `drift`; aquí van sin ella, porque el informe cuenta las pausas por su evento.
    const basis = {
      schema_version: '1.0.0',
      version_id: version,
      frozen_version_id: FROZEN.version_id,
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
    await ready(admin).query(
      `INSERT INTO buoh_api.strategy_drift_bases
         (account_id, version_id, outcome, code, basis_jcs, computed_at_utc)
       VALUES ($1, $2, 'computed', NULL, $3, '2027-01-20T00:30:00.000Z')`,
      [ACCOUNT_A, version, canonicalJson(basis)],
    );
    const statistics = {
      schema_version: '1.0.0',
      version_id: version,
      test_date: '2027-01-21',
      cutoff_utc: '2027-01-21T00:00:00.000Z',
      sample_from_utc: '2027-01-20T00:10:00.000Z',
      reference: { trades: 5, decidable_ms: 5_400_000 },
      shadow: { trades: 1, decidable_ms: 78_000_000, net_result_cents: 714 },
      frequency: { lower_tail: '0.9', upper_tail: '0.2', p_value: '0.4', drift: false },
      result: null,
      levels: { frequency: '0.00001', result: '0.001' },
      drift: null,
    };
    // La del día siguiente se guarda antes que la de su día, que falló: cuenta la del día más nuevo.
    await ready(admin).query(
      `INSERT INTO buoh_api.strategy_drift_tests
         (account_id, version_id, test_date, outcome, reason, code, statistics_jcs,
          lifecycle_event_id, audit_event_id, completed_at_utc)
       VALUES ($1, $2, '2027-01-21', 'no_drift', NULL, NULL, $3, NULL, NULL,
               '2027-01-21T00:20:00.000Z')`,
      [ACCOUNT_A, version, canonicalJson(statistics as unknown as JsonValue)],
    );
    await ready(admin).query(
      `INSERT INTO buoh_api.strategy_drift_tests
         (account_id, version_id, test_date, outcome, reason, code, statistics_jcs,
          lifecycle_event_id, audit_event_id, completed_at_utc)
       VALUES ($1, $2, '2027-01-20', 'failed', NULL, 'timeout', NULL, NULL, NULL,
               '2027-01-21T00:25:00.000Z')`,
      [ACCOUNT_A, version],
    );
    // Sus horas van antes del reloj de las acciones de abajo, que leen la última auditoría.
    for (const [state, actor, reason, at] of [
      ['paused', 'system', 'drift', '2027-01-19T13:00:00.000Z'],
      ['active', 'account', 'resumed', '2027-01-19T14:00:00.000Z'],
      ['paused', 'account', 'paused', '2027-01-19T15:00:00.000Z'],
      ['active', 'account', 'resumed', '2027-01-19T16:00:00.000Z'],
      ['paused', 'system', 'drift', '2027-01-19T17:00:00.000Z'],
    ] as const) {
      await insertEvent(ready(admin), version, state, actor, at, reason);
    }
    const report = strategyShadowReportSchema.parse(await reader.shadowReport(ACCOUNT_A, version));
    expect(report.last_row_utc).toBe('2027-01-21T00:00:05.000Z');
    // Del corte en adelante no cuenta nada: ni la posición liquidada a las 00:00:01 ni la última
    // fila, otra omisión. Lo liquidado va 0, 714 y −286, en el orden de la cadena: la peor caída va
    // del máximo de la primera al valle de la segunda, 1000 centavos, el 1 % del capital.
    expect(report.results).toEqual({
      from_utc: '2027-01-20T00:00:00.000Z',
      to_utc: '2027-01-21T00:00:00.000Z',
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
        peak_utc: '2027-01-20T00:25:00.000Z',
        trough_utc: '2027-01-20T00:40:00.000Z',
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
      daily_sharpe: { days: 1, sharpe: null, skewness: null, kurtosis: null },
      omitted_by_cause: [{ cause: 'data_stale', count: 3 }],
      stopped_ms_by_cause: [{ cause: 'data_stale', ms: 1_193_999 }],
      engine_unavailable_ms: 60_000,
      estimated_positions: 0,
      stale_quote_positions: 0,
      cost_assumption_positions: 0,
      offer_assumption_positions: 0,
    });
    expect(report.drift).toEqual({
      basis: {
        outcome: 'computed',
        code: null,
        computed_at_utc: '2027-01-20T00:30:00.000Z',
        reference: { trades: 5, decidable_ms: 5_400_000, net_result_cents: -625 },
      },
      latest_test: {
        test_date: '2027-01-21',
        outcome: 'no_drift',
        reason: null,
        code: null,
        completed_at_utc: '2027-01-21T00:20:00.000Z',
        statistics: {
          sample_from_utc: '2027-01-20T00:10:00.000Z',
          cutoff_utc: '2027-01-21T00:00:00.000Z',
          reference: { trades: 5, decidable_ms: 5_400_000 },
          shadow: { trades: 1, decidable_ms: 78_000_000, net_result_cents: 714 },
          frequency: { p_value: '0.4', drift: false },
          result: null,
          levels: { frequency: '0.00001', result: '0.001' },
        },
      },
      tests: 2,
      drift_pauses: 2,
    });
    // Solo de una versión en shadow de la cuenta: ni de otra cuenta ni la congelada.
    expect(await reader.shadowReport(ACCOUNT_B, version)).toBeNull();
    expect(await reader.shadowReport(ACCOUNT_A, FROZEN.version_id)).toBeNull();
    // La de la cadena del fixture termina el día de su activación: todavía sin cifras.
    const fixtureReport = strategyShadowReportSchema.parse(
      await reader.shadowReport(ACCOUNT_A, SHADOW.version_id),
    );
    expect(fixtureReport.last_row_utc).toBe(at(CHAIN, CHAIN.length - 1).instant_utc);
    expect(fixtureReport.results).toBeNull();
    expect(fixtureReport.drift).toEqual(empty);
  });

  it('PostgreSQL usa los índices de la migración 0002', async () => {
    const client = await ready(admin).connect();
    try {
      await client.query('SET enable_seqscan = off');
      const plan = async (sql: string) =>
        (await client.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql}`)).rows
          .map((row) => row['QUERY PLAN'])
          .join('\n');
      expect(
        await plan(
          `SELECT row_jcs FROM buoh_senales.chain_rows
            WHERE strategy_version_id = '${SHADOW.version_id}' AND ${ENGINE_EVENTS_PREDICATE}
            ORDER BY chain_number DESC LIMIT 201`,
        ),
      ).toContain('chain_rows_engine_events');
      expect(
        await plan(
          `SELECT signal_jcs FROM buoh_senales.signal_events
            WHERE strategy_version_id = '${SHADOW.version_id}'
            ORDER BY chain_number DESC LIMIT 101`,
        ),
      ).toContain('signal_events_by_version');
    } finally {
      client.release();
    }
  });

  it('el rol de lectura no escribe en buoh_senales', async () => {
    const code = await ready(readerPool)
      .query(
        `INSERT INTO buoh_senales.engine_status (minute_utc, status_jcs, written_at_utc)
              VALUES ('2027-01-20T00:00:00.000Z', '{}', '2027-01-20T00:00:00.000Z')`,
      )
      .then(
        () => 'sin error',
        (error: unknown) => String((error as { code?: unknown }).code),
      );
    expect(code).toBe('25006');
  });
});

describe('las acciones del propietario contra PostgreSQL (ADR-0026 §4)', () => {
  const act = (accountId: string, versionId: string, request: StrategyActionRequest) =>
    registry.act({
      session: sessionOf(accountId),
      versionId,
      request,
      requestId: '00000000-0000-4000-8000-000000000001',
    });
  const rejection = (operation: Promise<unknown>) =>
    operation.then(
      () => 'sin rechazo',
      (error: unknown) =>
        error instanceof StrategyActionRejectedError ? error.reason : `otro: ${String(error)}`,
    );
  const lastAudit = async () => {
    const { rows } = await ready(admin).query<{ event_jcs: string }>(
      `SELECT event_jcs FROM buoh_api.audit_events ORDER BY occurred_at_utc DESC, audit_event_id DESC LIMIT 1`,
    );
    return auditEventSchema.parse(JSON.parse(rows[0]?.event_jcs ?? 'null'));
  };
  const lastState = async () => {
    const { rows } = await ready(admin).query<{ state: string; actor: string; reason: string }>(
      `SELECT state, actor, reason FROM buoh_api.strategy_lifecycle_events
        WHERE version_id = $1 ORDER BY write_order DESC LIMIT 1`,
      [SHADOW.version_id],
    );
    return rows[0];
  };

  it('pausa, reanuda con el estado del motor a la vista y retira, cada una con su auditoría', async () => {
    // Una congelada no admite acciones, y otra cuenta no tiene la versión.
    expect(
      await rejection(act(ACCOUNT_A, FROZEN.version_id, { action: 'pause', text: null })),
    ).toBe('not_shadow');
    expect(await act(ACCOUNT_B, SHADOW.version_id, { action: 'pause', text: null })).toBeNull();

    // Una versión active que el motor tiene detenida solo por datos viejos no se reanuda: vuelve sola.
    now = START + 10_000;
    expect(
      await rejection(
        act(ACCOUNT_A, SHADOW.version_id, { action: 'resume', text: 'Quiero que siga.' }),
      ),
    ).toBe('not_stopped');

    now = START + 20_000;
    const paused = strategyActionSchema.parse(
      await act(ACCOUNT_A, SHADOW.version_id, { action: 'pause', text: 'Me voy de viaje.' }),
    );
    expect(paused.event).toMatchObject({ state: 'paused', actor: 'account', reason: 'paused' });
    expect(await lastState()).toEqual({ state: 'paused', actor: 'account', reason: 'paused' });
    expect(await lastAudit()).toMatchObject({
      schema_version: '1.4.0',
      action: 'strategy_paused',
      actor: 'account',
      account_id: ACCOUNT_A,
      reason: 'paused',
      text: 'Me voy de viaje.',
      objects: [
        { kind: 'account', id: ACCOUNT_A },
        { kind: 'strategy_version', id: SHADOW.version_id },
      ],
      audit_event_id: paused.event.audit_event_id,
    });
    expect(
      await rejection(act(ACCOUNT_A, SHADOW.version_id, { action: 'pause', text: null })),
    ).toBe('already_paused');

    // Con el último estado de hace más de 3 minutos, no se reanuda.
    now =
      Date.parse(statusAt(Date.parse('2027-01-20T00:00:00.000Z'), {}).recorded_at_utc) + 180_001;
    expect(
      await rejection(act(ACCOUNT_A, SHADOW.version_id, { action: 'resume', text: 'Ya volví.' })),
    ).toBe('engine_status_unavailable');

    // Con un incidente de integridad cuya comprobación no vuelve a pasar, tampoco.
    const minute = Date.parse('2027-01-20T00:04:00.000Z');
    await insertStatus(
      statusAt(minute, {
        stop_causes: ['integrity_incident', 'owner_pause'],
        integrity_checks: [{ check: 'event_object_sha256', passes_again: false }],
      }),
    );
    now = minute + MINUTE_MS + 1_000;
    expect(
      await rejection(act(ACCOUNT_A, SHADOW.version_id, { action: 'resume', text: 'Ya volví.' })),
    ).toBe('integrity_pending');

    // Vuelve a pasar, pero el motor registró otro incidente desde el principio de ese minuto, que el
    // estado puede no haber visto, como tras un reinicio: tampoco.
    const passing = {
      stop_causes: ['integrity_incident', 'owner_pause'] as const,
      integrity_checks: [{ check: 'event_object_sha256' as const, passes_again: true }],
    };
    await insertStatus(
      statusAt(minute + MINUTE_MS, {
        stop_causes: [...passing.stop_causes],
        integrity_checks: passing.integrity_checks,
      }),
    );
    await insertIncident(new Date(minute + MINUTE_MS + 30_000).toISOString());
    now = minute + 2 * MINUTE_MS + 1_000;
    expect(
      await rejection(act(ACCOUNT_A, SHADOW.version_id, { action: 'resume', text: 'Ya volví.' })),
    ).toBe('integrity_pending');

    // Con el estado del minuto siguiente, que ya lo vio y dice que vuelve a pasar, se reanuda:
    // paused → active.
    await insertStatus(
      statusAt(minute + 2 * MINUTE_MS, {
        stop_causes: [...passing.stop_causes],
        integrity_checks: passing.integrity_checks,
      }),
    );
    now = minute + 3 * MINUTE_MS + 1_000;
    const resumed = strategyActionSchema.parse(
      await act(ACCOUNT_A, SHADOW.version_id, {
        action: 'resume',
        text: 'El objeto volvió a pasar su SHA-256; fue un fallo de lectura.',
      }),
    );
    expect(resumed.event).toMatchObject({ state: 'active', reason: 'resumed' });
    expect(await lastAudit()).toMatchObject({
      action: 'strategy_resumed',
      reason: 'resumed',
      text: 'El objeto volvió a pasar su SHA-256; fue un fallo de lectura.',
    });

    // Una versión active detenida por la caída máxima se reanuda: active → active, que acepta la base.
    await insertStatus(statusAt(minute + 3 * MINUTE_MS, { stop_causes: ['max_drawdown'] }));
    now = minute + 4 * MINUTE_MS + 1_000;
    strategyActionSchema.parse(
      await act(ACCOUNT_A, SHADOW.version_id, {
        action: 'resume',
        text: 'La caída fue de un solo día de mucha volatilidad.',
      }),
    );
    expect(await lastState()).toEqual({ state: 'active', actor: 'account', reason: 'resumed' });

    // Retirarla es el último estado: después no admite nada.
    now += 1_000;
    const retired = strategyActionSchema.parse(
      await act(ACCOUNT_A, SHADOW.version_id, { action: 'retire', text: 'Ya no sigo esta idea.' }),
    );
    expect(retired.event).toMatchObject({ state: 'retired', reason: 'retired' });
    expect(await lastAudit()).toMatchObject({
      action: 'strategy_retired',
      text: 'Ya no sigo esta idea.',
    });
    for (const request of [
      { action: 'pause', text: null },
      { action: 'retire', text: 'Otra vez.' },
    ] as const) {
      expect(await rejection(act(ACCOUNT_A, SHADOW.version_id, request)), request.action).toBe(
        'retired',
      );
    }
  });
});
