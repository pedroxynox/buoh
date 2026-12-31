import { createHash, randomBytes } from 'node:crypto';

import {
  deriveShadowRowSha256,
  shadowDecisionSchema,
  shadowInputSchema,
  shadowPositionSchema,
  type ShadowChainRow,
  type SourceEvent,
} from '@buoh/contracts';
import { BATCH_SOURCE_SCHEMA_OPERATIONS } from '@buoh/domain';
import {
  buildRawSourceFrame,
  createPool as createWorkerPool,
  loadConfig,
  logLocation,
  migrate,
  migrateSignals,
} from '@buoh/market-data-worker';
import {
  BATCH_QUOTES_SEQUENCE,
  BATCH_SCHEDULES_SEQUENCE,
  batchLogConfigOptions,
  contentKey,
  createDerivMeasurementProfileFromSourceSchema,
  createS3Client,
  DERIV_SCHEMA_RELEASE,
  DERIV_SOURCE,
  derivBatchLogProfileRow,
  PostgresSourceLogStore,
  S3ObjectStore,
  schemaEntryName,
  SOURCE_SCHEMA_ENTRY,
  SourceEventLog,
  type BatchProfileKind,
  type ExpectedSchemaArchive,
} from '@buoh/market-data-worker/lectura';
import { prepareHost } from '@buoh/strategy-sdk';
import pg, { type Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { offerFrame, quoteFrame, sessionFrame } from '../../backtest/test/support/records.js';
import { DAY } from '../../backtest/test/support/scenario.js';
import { checkpointRowsOf } from '../../market-data-worker/test/support/live-checkpoint-rows.js';
import { batchHostInput } from '../src/index.js';
import {
  BatchFeed,
  LogCapture,
  PostgresReplaySource,
  PostgresSignalStore,
  ShadowLock,
  shadowLockKey,
  ShadowService,
  type ServiceAlert,
} from '../src/servicio.js';
import { at, dayRecords, definition, EVIDENCE, T0 } from '../test/support/engine.js';
import { senalesGrantsSql } from './support/senales.js';

/**
 * El servicio del motor contra PostgreSQL y el almacenamiento S3-compatible locales (ADR-0026 §12,
 * «La integración»; PR 3b1 de su §13): la lectura de cada evento con una sola petición, la consulta
 * del índice, el corte de log, las tablas de `buoh_senales` con su cadena, el reinicio y el bloqueo.
 * El superusuario hace de `ingest` y de `buoh-operaciones`: crea los logs de R_100 con las
 * migraciones del worker, escribe una captura sintética, con la forma de los mensajes de Deriv y
 * precios inventados, crea las tablas del motor y le da a un rol de prueba lo que tendrá el del motor
 * (ADR-0026 §10): leer los logs, e insertar y leer en su esquema. El esquema de fuente es uno
 * sintético, porque los de Deriv no están en el repositorio (ADR-0012 §2).
 */
const DATABASE = 'buoh_integration_senales';
const ENGINE_USER = 'buoh_integration_senales_motor';
const enginePassword = randomBytes(24).toString('hex');
const SCHEMA = 'buoh_senales';
const A = '019b76da-a800-7000-8000-00000000a000';
const B = '019b76da-a800-7000-8000-00000000b000';

/** El esquema sintético de la respuesta `tick`, con lo que lee el normalizador. */
const TICKS_SCHEMA = new TextEncoder().encode(
  JSON.stringify({
    $schema: 'http://json-schema.org/draft-04/schema#',
    properties: {
      echo_req: { type: 'object' },
      msg_type: { enum: ['tick'], type: 'string' },
      req_id: { type: 'integer' },
      subscription: { properties: { id: { type: 'string' } }, type: 'object' },
      tick: {
        additionalProperties: false,
        properties: {
          epoch: { type: 'integer' },
          id: { type: 'string' },
          pip_size: { type: 'number' },
          quote: { type: 'number' },
          symbol: { type: 'string' },
        },
        required: ['pip_size'],
        type: 'object',
      },
    },
    required: ['echo_req', 'msg_type'],
    type: 'object',
  }),
);
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
/**
 * El esquema sintético de la respuesta de cada operación de los lotes, que no comprueba nada, como
 * el de los datasets sintéticos de `apps/backtest` (PR 3b2).
 */
const OPEN_SCHEMA = new TextEncoder().encode(
  '{"$schema":"http://json-schema.org/draft-04/schema#","type":"object"}',
);
const BATCH_ENTRIES = BATCH_SOURCE_SCHEMA_OPERATIONS.map((operation) =>
  schemaEntryName(operation, 'response'),
);
const RELEASE: ExpectedSchemaArchive = {
  ...DERIV_SCHEMA_RELEASE,
  entries_sha256: {
    ...DERIV_SCHEMA_RELEASE.entries_sha256,
    ...Object.fromEntries(BATCH_ENTRIES.map((entry) => [entry, sha256(OPEN_SCHEMA)])),
    [SOURCE_SCHEMA_ENTRY]: sha256(TICKS_SCHEMA),
  },
  release: 'synthetic-deriv-1',
};
const profile = createDerivMeasurementProfileFromSourceSchema({
  source_schema_bytes: TICKS_SCHEMA,
  source_schema_release: RELEASE.release,
  symbol: 'R_100',
});
/** La estrategia de las pruebas del núcleo, con el perfil y el esquema de esta captura. */
const strategy = definition(
  {},
  {
    quality_profile_id: profile.quality_profile.profile_id,
    quality_profile_sha256: profile.quality_profile_sha256,
  },
);

const worker = loadConfig({ ...process.env, BUOH_DEPLOYMENT_ENVIRONMENT: 'test' });
const s3 = createS3Client(worker.s3);
/** Las peticiones de cada comando del cliente de R2 del motor. */
const commands = new Map<string, number>();
const engineS3 = createS3Client(worker.s3);
engineS3.middlewareStack.add(
  (next, context) => (args) => {
    commands.set(context.commandName ?? '', (commands.get(context.commandName ?? '') ?? 0) + 1);
    return next(args);
  },
  { step: 'initialize' },
);

let platform: Pool | undefined;
let admin: Pool | undefined;
let engine: Pool | undefined;
const logs = new Map<number, { pool: Pool; writer: SourceEventLog }>();

function ready<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new TypeError('beforeAll no terminó.');
  }
  return value;
}

const iso = (ms: number) => new Date(ms).toISOString();
let ids = 0;
const id = () => {
  ids += 1;
  return `019b76da-a800-7000-8000-${ids.toString().padStart(12, '0')}`;
};

function opened(connection: string, second: number, supersedes: string | null): SourceEvent {
  return {
    connection_id: connection,
    event_id: id(),
    kind: 'connection_opened',
    occurred_at_utc: at(second),
    schema_version: '1.0.0',
    source: DERIV_SOURCE,
    supersedes_connection_id: supersedes,
  };
}

/** Un tick de R_100 por segundo, de `from` a `to`, que sube dos y baja uno. */
function ticks(connection: string, from: number, to: number): SourceEvent[] {
  const events: SourceEvent[] = [];
  for (let second = from; second <= to; second += 1) {
    const step = second % 3 === 2 ? -1 : 1;
    const quote = (1000 + second / 3 + step / 10).toFixed(2);
    events.push(
      buildRawSourceFrame(
        {
          connection_id: connection,
          observation_id: id(),
          payload_utf8: `{"echo_req":{"req_id":2,"subscribe":1,"ticks":"R_100"},"msg_type":"tick","req_id":2,"subscription":{"id":"sub-1"},"tick":{"epoch":${String(T0 + second)},"id":"sub-1","pip_size":2,"quote":${quote},"symbol":"R_100"}}`,
          received_at_utc: iso((T0 + second) * 1000 + 100),
        },
        profile,
      ),
    );
  }
  return events;
}

/** Crea el log `number` de R_100 con las migraciones del worker, y el rol del motor lo puede leer. */
async function createLog(number: number): Promise<SourceEventLog> {
  const location = logLocation(number);
  await ready(admin).query(`CREATE SCHEMA ${location.schema}`);
  const pool = createWorkerPool({
    ...worker.postgres,
    database: DATABASE,
    schema: location.schema,
    sslMode: 'disable',
  });
  pool.on('error', () => undefined);
  await migrate(pool);
  await ready(admin).query(`GRANT USAGE ON SCHEMA ${location.schema} TO ${ENGINE_USER}`);
  await ready(admin).query(
    `GRANT SELECT ON ALL TABLES IN SCHEMA ${location.schema} TO ${ENGINE_USER}`,
  );
  const objects = new S3ObjectStore(s3, worker.s3.bucket, location.prefix);
  await objects.putIfAbsent(contentKey(sha256(TICKS_SCHEMA)), TICKS_SCHEMA, 'application/json');
  const writer = await SourceEventLog.open({
    objects,
    source: DERIV_SOURCE,
    store: new PostgresSourceLogStore(pool),
    zlibVersion: process.versions.zlib,
  });
  logs.set(number, { pool, writer });
  return writer;
}

/**
 * Crea el log `number` de una secuencia de los lotes, como `buoh-operaciones`: sus migraciones, su
 * perfil, los esquemas de respuesta de la release bajo su prefijo, y la lectura del rol del motor.
 */
async function createBatchLog(
  kind: Extract<BatchProfileKind, 'quotes' | 'schedules'>,
  number: number,
  row = derivBatchLogProfileRow(kind),
): Promise<SourceEventLog> {
  const location = logLocation(
    number,
    kind === 'schedules' ? BATCH_SCHEDULES_SEQUENCE : BATCH_QUOTES_SEQUENCE,
  );
  await ready(admin).query(`CREATE SCHEMA ${location.schema}`);
  const pool = createWorkerPool({
    ...worker.postgres,
    database: DATABASE,
    schema: location.schema,
    sslMode: 'disable',
  });
  pool.on('error', () => undefined);
  await migrate(pool);
  await ready(admin).query(
    `INSERT INTO ${location.schema}.log_quality_profile
       (profile_id, quality_profile_sha256, run_id, assigned_at_utc)
     VALUES ($1, $2, $3, $4)`,
    [row.profile_id, row.quality_profile_sha256, id(), '2026-01-01T00:00:00.000Z'],
  );
  await ready(admin).query(`GRANT USAGE ON SCHEMA ${location.schema} TO ${ENGINE_USER}`);
  await ready(admin).query(
    `GRANT SELECT ON ALL TABLES IN SCHEMA ${location.schema} TO ${ENGINE_USER}`,
  );
  const objects = new S3ObjectStore(s3, worker.s3.bucket, location.prefix);
  await objects.putIfAbsent(contentKey(sha256(OPEN_SCHEMA)), OPEN_SCHEMA, 'application/json');
  const writer = await SourceEventLog.open({
    objects,
    source: DERIV_SOURCE,
    store: new PostgresSourceLogStore(pool),
    zlibVersion: process.versions.zlib,
  });
  batchPools.push(pool);
  return writer;
}

const batchPools: Pool[] = [];

/** Escribe los eventos, cierra un segmento cada `every` y escribe sus puntos de control, como `ingest`. */
async function append(number: number, events: readonly SourceEvent[], every = 50): Promise<void> {
  const log = ready(logs.get(number));
  for (const event of events) {
    await log.writer.append(event);
    if (log.writer.openSegmentStats.event_count >= every) {
      await log.writer.close('window');
    }
  }
  const store = new PostgresSourceLogStore(log.pool);
  for (const row of await checkpointRowsOf({
    log: log.writer,
    profile,
    symbol: 'R_100',
    writtenAt: '2026-01-02T00:00:00.000Z',
  })) {
    await store.insertLiveCheckpoint(row);
  }
}

function capture(): LogCapture {
  return new LogCapture({
    objects: (location) => new S3ObjectStore(engineS3, worker.s3.bucket, location.prefix),
    pool: ready(engine),
    release: RELEASE,
  });
}

/** Las filas de la cadena de la versión, en orden, comprobadas con su contrato y su hash. */
async function chain(versionId: string): Promise<ShadowChainRow[]> {
  const { rows } = await ready(admin).query<{ row_jcs: string }>(
    `SELECT row_jcs FROM ${SCHEMA}.chain_rows WHERE strategy_version_id = $1 ORDER BY chain_number`,
    [versionId],
  );
  return rows.map(({ row_jcs }) => {
    const value = JSON.parse(row_jcs) as Record<string, unknown>;
    const row =
      'input' in value ? shadowInputSchema.parse(value) : shadowDecisionSchema.parse(value);
    expect(deriveShadowRowSha256(row)).toBe(row.row_sha256);
    return row;
  });
}

async function count(table: string): Promise<number> {
  const { rows } = await ready(admin).query<{ n: string }>(
    `SELECT count(*) AS n FROM ${SCHEMA}.${table}`,
  );
  return Number(rows[0]?.n);
}

const clock = { ms: (T0 + 30) * 1000 };
const alerts: ServiceAlert[] = [];

/** Vueltas del servicio, con el reloj en `toSecond` y un segundo más en cada una, hasta ponerse al día. */
async function steps(service: ShadowService, toSecond: number, extra = 3): Promise<void> {
  clock.ms = Math.max(clock.ms, (T0 + toSecond) * 1000);
  for (let round = 0; round < 200; round += 1) {
    const state = await service.step();
    if (state === 'caught_up') {
      break;
    }
  }
  for (let round = 0; round < extra; round += 1) {
    clock.ms += 1000;
    await service.step();
  }
}

beforeAll(async () => {
  platform = new pg.Pool({ ...worker.postgres, database: worker.postgres.database, max: 1 });
  await platform.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  await platform.query(`DROP ROLE IF EXISTS ${ENGINE_USER}`);
  await platform.query(
    `CREATE ROLE ${ENGINE_USER} LOGIN PASSWORD ${pg.escapeLiteral(enginePassword)}`,
  );
  await platform.query(`CREATE DATABASE ${DATABASE}`);
  admin = new pg.Pool({ ...worker.postgres, database: DATABASE, max: 2 });
  // Al borrar la base al final, PostgreSQL cierra las conexiones libres (57P01): no es un fallo.
  admin.on('error', () => undefined);
  expect((await migrateSignals(admin)).applied).toEqual([
    '0001_senales.sql',
    '0002_indices_de_la_api.sql',
    '0003_posiciones.sql',
  ]);
  expect((await migrateSignals(admin)).applied).toEqual([]);
  await admin.query(senalesGrantsSql(SCHEMA, ENGINE_USER));
  engine = new pg.Pool({
    database: DATABASE,
    host: worker.postgres.host,
    max: 3,
    options: '-c search_path=pg_catalog',
    password: enginePassword,
    port: worker.postgres.port,
    user: ENGINE_USER,
  });
  engine.on('error', () => undefined);
});

afterAll(async () => {
  for (const log of logs.values()) {
    await log.pool.end();
  }
  for (const pool of batchPools) {
    await pool.end();
  }
  await engine?.end();
  await admin?.end();
  s3.destroy();
  engineS3.destroy();
  if (platform !== undefined) {
    await platform.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await platform.query(`DROP ROLE IF EXISTS ${ENGINE_USER}`);
    await platform.end();
  }
});

describe('la lectura de la captura (ADR-0026 §2)', () => {
  it('lee el objeto de cada evento con una sola petición GetObject, sin HeadObject', async () => {
    await createLog(1);
    await append(1, [opened(A, -1, null), ...ticks(A, 0, 119)]);
    const reader = capture();
    expect(await reader.activeLog('R_100', clock.ms)).toBe(1);
    const built = await reader.profile('R_100', 1);
    expect(built?.quality_profile_sha256).toBe(profile.quality_profile_sha256);
    expect(built?.source_schema_sha256).toBe(profile.source_schema_sha256);
    const rows = await reader.rowsAfter('R_100', 1, null, 1000);
    expect(rows).toHaveLength(121);
    expect(rows.slice(0, 2).map((row) => [row.segment_index, row.position])).toEqual([
      [0, 0],
      [0, 1],
    ]);
    expect(await reader.rowsAfter('R_100', 1, { position: 49, segment_index: 0 }, 2)).toEqual(
      rows.slice(50, 52),
    );
    commands.clear();
    for (const row of rows) {
      const read = await reader.readEvent('R_100', row);
      expect(read.bytes).not.toBeNull();
      expect(sha256(read.bytes ?? new Uint8Array())).toBe(row.object_sha256);
    }
    expect(Object.fromEntries(commands)).toEqual({ GetObjectCommand: rows.length });
    const first = rows[0];
    if (first === undefined) {
      throw new TypeError('sin filas');
    }
    commands.clear();
    const wrong = await reader.readEvent('R_100', { ...first, byte_length: first.byte_length + 1 });
    expect(wrong.bytes).toBeNull();
    expect(Object.fromEntries(commands)).toEqual({ GetObjectCommand: 1 });
    // Un objeto que falta es contenido que no pasa sus comprobaciones, como uno de otro tamaño.
    const missing = await reader.readEvent('R_100', { ...first, object_sha256: 'e'.repeat(64) });
    expect(missing.bytes).toBeNull();
  });

  it('da cada segmento cerrado con su punto de control, y null si sigue abierto', async () => {
    const reader = capture();
    const closed = await reader.closedSegment('R_100', 1, 0, profile);
    expect(closed?.event_count).toBe(50);
    expect(closed?.checkpoint?.versions_match).toBe(true);
    expect(await reader.closedSegment('R_100', 1, 2, profile)).toBeNull();
  });
});

/** La versión que activan las pruebas del servicio, la única con filas. */
let versionId = '';

describe('el servicio sobre PostgreSQL y R2 (ADR-0026 §5 y §6)', () => {
  it('sigue la captura, guarda cada fila de la cadena con sus señales y el estado de cada minuto', async () => {
    const store = new PostgresSignalStore(ready(engine), SCHEMA);
    const service = await ShadowService.open({
      alert: (alert) => alerts.push(alert),
      capture: capture(),
      held: () => true,
      now: () => clock.ms,
      store,
    });
    service.follow('R_100');
    await steps(service, 120, 0);
    expect(service.caughtUp('R_100')).toBe(true);
    clock.ms = (T0 + 120) * 1000;
    versionId = await service.activate(
      {
        api_recorded_at_utc: iso(clock.ms),
        context: {
          definition: strategy,
          evidence: EVIDENCE,
          source_schema_sha256: profile.source_schema_sha256,
        },
        lifecycle_event_id: '019b76da-a800-7000-8000-0000000a0001',
        prelude: prepareHost(strategy, dayRecords().map(batchHostInput)),
        start: {
          execution: { cost_scale: '1', latency_ms: 1000 },
          indicators_from_utc: at(-7 * 86_400),
        },
      },
      [],
    );
    expect(await count('engine_states')).toBe(1);
    // Los horarios, la oferta y la cotización del día, como los dará la lectura de los lotes.
    for (const record of dayRecords()) {
      await service.applyBatch(record);
    }
    const { rows: stored } = await ready(admin).query<{ n: string }>(
      `SELECT count(*) AS n FROM ${SCHEMA}.chain_rows WHERE record_jcs IS NOT NULL`,
    );
    expect(Number(stored[0]?.n)).toBeGreaterThan(0);
    await append(1, ticks(A, 120, 299));
    await steps(service, 300);
    await steps(service, 400);
    const rows = await chain(versionId);
    expect(rows.map((row) => row.chain_number)).toEqual(rows.map((_, index) => index));
    expect(rows[0]).toMatchObject({ input: 'activation' });
    // Los puntos de control y los segmentos cerrados coinciden: ningún incidente de integridad.
    expect(rows.filter((row) => 'input' in row && row.input === 'integrity')).toEqual([]);
    // El silencio desde el último tick detiene la versión por datos viejos.
    expect(
      rows.some(
        (row) => 'decision' in row && row.decision === 'detener' && row.cause === 'data_stale',
      ),
    ).toBe(true);
    const { rows: signals } = await ready(admin).query<{ chain_number: string }>(
      `SELECT chain_number FROM ${SCHEMA}.signal_events WHERE strategy_version_id = $1`,
      [versionId],
    );
    // Una señal por cada entrar y por cada fila de omisiones de entrar, que cita su fila (§6).
    const entries = rows.filter(
      (row) =>
        'decision' in row &&
        (row.decision === 'entrar' || (row.decision === 'omitir' && row.omitted === 'entrar')),
    );
    expect(entries.length).toBeGreaterThan(0);
    expect(signals.map((item) => Number(item.chain_number)).sort((a, b) => a - b)).toEqual(
      entries.map((row) => row.chain_number),
    );
    // Una posición por cada liquidar, con su fila, su entrar y la señal de ese entrar (§7;
    // precisión del PR 7a).
    const { rows: positions } = await ready(admin).query<{
      chain_number: string;
      entry_chain_number: string;
      signal_id: string;
      position_jcs: string;
    }>(
      `SELECT chain_number, entry_chain_number, signal_id, position_jcs FROM ${SCHEMA}.positions
        WHERE strategy_version_id = $1 ORDER BY position_number`,
      [versionId],
    );
    const settled = rows.filter((row) => 'decision' in row && row.decision === 'liquidar');
    expect(settled.length).toBeGreaterThan(0);
    expect(positions.map((item) => Number(item.chain_number))).toEqual(
      settled.map((row) => row.chain_number),
    );
    for (const item of positions) {
      const position = shadowPositionSchema.parse(JSON.parse(item.position_jcs));
      expect(position).toMatchObject({
        entry_decision_number: Number(item.entry_chain_number),
        signal_id: item.signal_id,
        strategy_version_id: versionId,
      });
    }
    expect(await count('engine_status')).toBeGreaterThan(0);
    expect(alerts).toEqual([]);
  });

  it('decisions:replay lee lo registrado con el rol del motor, solo con SELECT: las filas, su período y el estado de la activación (PR 8)', async () => {
    const source = new PostgresReplaySource(ready(engine), SCHEMA);
    const rows = await chain(versionId);
    const last = rows.at(-1);
    expect(await source.versionsIn(at(-60), at(1000))).toEqual([versionId]);
    expect(await source.versionsIn(at(-7200), at(-3600))).toEqual([]);
    expect(await source.versionsIn(String(last?.instant_utc), String(last?.instant_utc))).toEqual([
      versionId,
    ]);
    const recorded = await source.recorded(versionId);
    expect(recorded.rows).toEqual(rows);
    // El estado guardado con la activación, en su misma transacción: su contexto y sus cursores.
    expect(recorded.activation?.context).toEqual({
      definition: strategy,
      evidence: EVIDENCE,
      source_schema_sha256: profile.source_schema_sha256,
    });
    expect([...(recorded.activation?.batches.keys() ?? [])]).toEqual([]);
    // Los registros de los lotes de esta prueba no salen de un log: no guardan su posición.
    const batchRows = rows.filter((row) => 'input' in row && row.input === 'batch_record');
    expect(batchRows.length).toBeGreaterThan(0);
    expect([...recorded.batchEvents.entries()]).toEqual(
      batchRows.map((row) => [row.chain_number, null]),
    );
    expect((await source.recorded(`sha256:${'0'.repeat(64)}`)).activation).toBeNull();
  });

  it('tras una caída sigue desde su estado: las filas salen iguales y guarda la falta del motor', async () => {
    const before = await chain(versionId);
    // Lo registrado desde el estado guardado lleva los registros de los lotes, que vuelven a aplicarse.
    expect(before.filter((row) => 'input' in row && row.input === 'batch_record')).toHaveLength(3);
    await append(1, ticks(A, 400, 459));
    clock.ms = (T0 + 470) * 1000;
    const service = await ShadowService.open({
      alert: (alert) => alerts.push(alert),
      capture: capture(),
      held: () => true,
      now: () => clock.ms,
      store: new PostgresSignalStore(ready(engine), SCHEMA),
    });
    const after = await chain(versionId);
    expect(after.slice(0, before.length)).toEqual(before);
    const added = after.slice(before.length);
    expect(added.filter((row) => 'input' in row && row.input === 'integrity')).toEqual([]);
    expect(added.at(-1)).toMatchObject({
      input: 'engine_unavailable',
      unavailable_until_utc: iso(clock.ms),
    });
    await steps(service, 480);
    const resumed = await chain(versionId);
    expect(resumed.length).toBeGreaterThan(after.length);
    expect(resumed.map((row) => row.chain_number)).toEqual(resumed.map((_, index) => index));
    await service.stop();
    expect(alerts).toEqual([]);
  });

  it('en el corte pasa al log siguiente desde su segmento 0, y guarda el estado', async () => {
    const states = await count('engine_states');
    await ready(logs.get(1)).writer.close('requested');
    await createLog(2);
    await append(2, [opened(B, 490, A), ...ticks(B, 491, 560)]);
    const service = await ShadowService.open({
      alert: (alert) => alerts.push(alert),
      capture: capture(),
      held: () => true,
      now: () => clock.ms,
      store: new PostgresSignalStore(ready(engine), SCHEMA),
    });
    await steps(service, 565, 8);
    // El primer evento del log 2 corta el log 1, y el motor guarda su estado.
    expect(await count('engine_states')).toBe(states + 1);
    // El minuto siguiente termina con la secuencia en el log 2.
    await steps(service, 600, 2);
    const { rows } = await ready(admin).query<{ status_jcs: string }>(
      `SELECT status_jcs FROM ${SCHEMA}.engine_status ORDER BY write_order DESC LIMIT 1`,
    );
    const status = JSON.parse(rows[0]?.status_jcs ?? '{}') as {
      sequences: { last_applied: { log_number: number } | null }[];
    };
    expect(status.sequences[0]?.last_applied?.log_number).toBe(2);
    const chained = await chain(versionId);
    expect(chained.map((row) => row.chain_number)).toEqual(chained.map((_, index) => index));
    expect(chained.some((row) => row.log_position?.log_number === 2)).toBe(true);
    await service.stop();
    expect(await count('engine_states')).toBe(states + 2);
    expect(alerts).toEqual([]);
  });
});

describe('los logs de los lotes (ADR-0026 §2 y §3; PR 3b2)', () => {
  it('los lee con sus reglas y su esquema, aplica sus registros con la posición de su evento y no los repite tras un reinicio', async () => {
    const schedules = await createBatchLog('schedules', 1);
    const quotes = await createBatchLog('quotes', 1);
    for (const event of [sessionFrame(DAY, 'R_100', T0 + 500), offerFrame('R_100', T0 + 500)]) {
      await schedules.append(event);
    }
    await quotes.append(
      quoteFrame({ commission: '0.36', receivedSecond: T0 + 501, symbol: 'R_100' }),
    );
    const reader = capture();
    expect(await reader.logs('lotes_horarios')).toEqual([1]);
    expect(await reader.batchConfig('lotes_horarios', 1)).not.toBeNull();
    const open = () =>
      ShadowService.open({
        alert: (alert) => alerts.push(alert),
        capture: capture(),
        held: () => true,
        now: () => clock.ms,
        store: new PostgresSignalStore(ready(engine), SCHEMA),
      });
    const service = await open();
    await steps(service, 605, 0);
    const before = (await chain(versionId)).length;
    const feed = new BatchFeed({
      alert: (alert) => alerts.push(alert),
      capture: capture(),
      now: () => clock.ms,
      service,
    });
    commands.clear();
    await feed.sync();
    expect(feed.caughtUp()).toBe(true);
    // Un GetObject por evento de los lotes, más los esquemas de los dos logs.
    expect(commands.get('GetObjectCommand')).toBe(3 + 2 * BATCH_ENTRIES.length);
    const { rows } = await ready(admin).query<{
      record_jcs: string;
      record_segment_index: number;
      record_position: number;
    }>(
      `SELECT record_jcs, record_segment_index, record_position FROM ${SCHEMA}.chain_rows
        WHERE strategy_version_id = $1 AND chain_number >= $2 AND record_jcs IS NOT NULL
        ORDER BY chain_number`,
      [versionId, before],
    );
    expect(rows.map((row) => [row.record_segment_index, row.record_position])).toEqual([
      [0, 0],
      [0, 1],
      [0, 0],
    ]);
    await feed.sync();
    const stopped = (await chain(versionId)).length;
    // Una caída: el último estado guardado es de antes de los lotes, así que tras el reinicio el
    // cursor sale de lo registrado, y los lotes no se vuelven a aplicar.
    const reopened = await open();
    await new BatchFeed({
      alert: (alert) => alerts.push(alert),
      capture: capture(),
      now: () => clock.ms,
      service: reopened,
    }).sync();
    const added = (await chain(versionId)).slice(stopped);
    expect(added.filter((row) => 'input' in row && row.input === 'batch_record')).toEqual([]);
    await reopened.stop();
    expect(alerts).toEqual([]);
  });
});

describe('los logs de los horarios con el perfil v2 (precisión del PR del catálogo de los horarios en ADR-0012 §7)', () => {
  it('lee cada log con las reglas de la versión de su perfil, y rechaza uno con un perfil que no es de sus lotes', async () => {
    await createBatchLog('schedules', 7);
    await createBatchLog('schedules', 8, derivBatchLogProfileRow('schedules', 'v2'));
    await createBatchLog('schedules', 9, derivBatchLogProfileRow('quotes'));
    const reader = capture();
    const symbols = batchLogConfigOptions('schedules').trading_times_symbols;
    expect(await reader.batchConfig('lotes_horarios', 7)).toMatchObject({
      quality_rule_version: '4.0.0',
      trading_times_symbols: symbols,
    });
    expect(await reader.batchConfig('lotes_horarios', 8)).toMatchObject({
      quality_rule_version: '6.0.0',
      trading_times_symbols: symbols,
    });
    await expect(reader.batchConfig('lotes_horarios', 9)).rejects.toThrow(TypeError);
  });
});

describe('las tablas de buoh_senales (ADR-0026 §6 y §12)', () => {
  it('el rol del motor solo inserta y lee: UPDATE, DELETE y TRUNCATE fallan con 42501', async () => {
    const pool = ready(engine);
    for (const table of [
      'chain_rows',
      'signal_events',
      'engine_status',
      'engine_states',
      'positions',
    ]) {
      for (const sql of [
        `UPDATE ${SCHEMA}.${table} SET written_at_utc = written_at_utc`,
        `DELETE FROM ${SCHEMA}.${table}`,
        `TRUNCATE ${SCHEMA}.${table}`,
      ]) {
        const statement =
          table === 'engine_states' ? sql.replace(/written_at_utc/gu, 'saved_at_utc') : sql;
        await expect(pool.query(statement), statement).rejects.toMatchObject({ code: '42501' });
      }
    }
  });

  it('una posición cita la señal emitida de su entrar y un liquidar de su cadena, con su JCS', async () => {
    const { rows } = await ready(admin).query<{
      position_number: string;
      chain_number: string;
      row_sha256: string;
      entry_chain_number: string;
      entry_row_sha256: string;
      signal_id: string;
      position_jcs: string;
    }>(
      `SELECT position_number, chain_number, row_sha256, entry_chain_number, entry_row_sha256,
              signal_id, position_jcs
         FROM ${SCHEMA}.positions WHERE strategy_version_id = $1 ORDER BY position_number LIMIT 1`,
      [versionId],
    );
    const [stored] = rows;
    if (stored === undefined) {
      throw new TypeError('sin posiciones');
    }
    const { rows: others } = await ready(admin).query<{ signal_id: string }>(
      `SELECT signal_id FROM ${SCHEMA}.signal_events
        WHERE strategy_version_id = $1 AND signal_id <> $2 LIMIT 1`,
      [versionId, stored.signal_id],
    );
    const other = others[0]?.signal_id;
    if (other === undefined) {
      throw new TypeError('sin otra señal');
    }
    const insert = (values: {
      signal_id: string;
      position_jcs: string;
      entry_chain_number?: string;
      chain_number?: string;
      row_sha256?: string;
    }) =>
      ready(engine).query(
        `INSERT INTO ${SCHEMA}.positions
           (strategy_version_id, position_number, chain_number, row_sha256, entry_chain_number,
            entry_row_sha256, signal_id, position_jcs, written_at_utc)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          versionId,
          Number(stored.position_number) + 1000,
          values.chain_number ?? stored.chain_number,
          values.row_sha256 ?? stored.row_sha256,
          values.entry_chain_number ?? stored.entry_chain_number,
          stored.entry_row_sha256,
          values.signal_id,
          values.position_jcs,
          iso(clock.ms),
        ],
      );
    const jcs = (changes: Record<string, unknown>) =>
      JSON.stringify({ ...(JSON.parse(stored.position_jcs) as object), ...changes });
    const forged = { position_number: Number(stored.position_number) + 1000 };
    // Otra señal que la de su entrar: la clave foránea lo rechaza.
    await expect(
      insert({ position_jcs: jcs({ ...forged, signal_id: other }), signal_id: other }),
    ).rejects.toMatchObject({ code: '23503' });
    // Un liquidar que no es una fila de su cadena: también.
    const missing = String(Number(stored.chain_number) + 10_000);
    await expect(
      insert({
        chain_number: missing,
        position_jcs: jcs({
          ...forged,
          close_decision_number: Number(missing),
          close_row_sha256: 'a'.repeat(64),
        }),
        row_sha256: 'a'.repeat(64),
        signal_id: stored.signal_id,
      }),
    ).rejects.toMatchObject({ code: '23503' });
    // Un JCS con otra señal que la de su columna, o un entrar que no va antes: CHECK.
    await expect(
      insert({ position_jcs: jcs({ ...forged, signal_id: other }), signal_id: stored.signal_id }),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      insert({
        entry_chain_number: stored.chain_number,
        position_jcs: jcs({ ...forged, entry_decision_number: Number(stored.chain_number) }),
        signal_id: stored.signal_id,
      }),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('ni el dueño cambia una fila, y la cadena rechaza una fila que no cita la anterior', async () => {
    await expect(
      ready(admin).query(`UPDATE ${SCHEMA}.chain_rows SET written_at_utc = written_at_utc`),
    ).rejects.toMatchObject({ code: '23001' });
    await expect(ready(admin).query(`DELETE FROM ${SCHEMA}.engine_states`)).rejects.toMatchObject({
      code: '23001',
    });
    const [last] = (await chain(versionId)).slice(-1);
    if (last === undefined) {
      throw new TypeError('sin filas');
    }
    const forged = {
      ...last,
      chain_number: last.chain_number + 1,
      previous_row_sha256: 'f'.repeat(64),
    };
    await expect(
      ready(engine).query(
        `INSERT INTO ${SCHEMA}.chain_rows
           (strategy_version_id, chain_number, row_sha256, previous_row_sha256, row_jcs, written_at_utc)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          forged.strategy_version_id,
          forged.chain_number,
          forged.row_sha256,
          forged.previous_row_sha256,
          JSON.stringify(forged),
          iso(clock.ms),
        ],
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });
});

describe('el bloqueo buoh:senales (ADR-0026 §5)', () => {
  const connect = async () => {
    const client = new pg.Client({
      database: DATABASE,
      host: worker.postgres.host,
      password: enginePassword,
      port: worker.postgres.port,
      query_timeout: 5_000,
      user: ENGINE_USER,
    });
    await client.connect();
    return client;
  };

  it('una segunda instancia espera hasta que la primera lo suelta', async () => {
    const first = await ShadowLock.acquire({ connect });
    expect(first?.held).toBe(true);
    const controller = new AbortController();
    let tries = 0;
    const waiting = await ShadowLock.acquire({
      connect,
      retryMs: 10,
      signal: controller.signal,
      sleep: () => {
        tries += 1;
        if (tries === 3) {
          controller.abort();
        }
        return Promise.resolve();
      },
    });
    expect(waiting).toBeNull();
    expect(tries).toBe(3);
    await first?.release();
    const second = await ShadowLock.acquire({ connect });
    expect(second?.held).toBe(true);
    expect(await second?.beat()).toBe(true);
    await second?.release();
  });

  it('si su sesión se cierra, deja de tenerlo', async () => {
    const lock = await ShadowLock.acquire({ connect });
    const key = BigInt.asUintN(64, BigInt(shadowLockKey()));
    await ready(admin).query(
      `SELECT pg_terminate_backend(pid) FROM pg_locks
        WHERE locktype = 'advisory' AND granted AND objsubid = 1
          AND classid = $1::bigint::oid AND objid = $2::bigint::oid`,
      [(key >> 32n).toString(), (key & 0xffff_ffffn).toString()],
    );
    expect(await lock?.beat()).toBe(false);
    expect(lock?.held).toBe(false);
    await lock?.release();
  });
});
