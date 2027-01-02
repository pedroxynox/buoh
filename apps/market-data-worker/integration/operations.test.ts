import { randomBytes } from 'node:crypto';

import { DeleteObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { auditEventSchema, canonicalJson, sha256Hex } from '@buoh/contracts';
import pg, { type Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DERIV_SOURCE } from '../src/deriv/profile.js';
import {
  API_READER_ROLE,
  API_ROLE,
  BATCH_CANDLES_SEQUENCE,
  BATCH_QUOTES_SEQUENCE,
  BATCH_ROLE,
  BATCH_SCHEDULES_SEQUENCE,
  BATCH_SEQUENCES,
  createPool,
  createS3Client,
  DATASETS_PREFIX,
  DATASETS_SCHEMA,
  DROP_LOG_LOCK_TIMEOUT_MS,
  findActiveLog,
  GOLD_SEQUENCE,
  healthCommand,
  HISTORY_CANDLES_SEQUENCE,
  HISTORY_GOLD_SEQUENCE,
  HISTORY_R_100_SEQUENCE,
  LOGIN_ROLES,
  loadConfig,
  loadOperationsConfig,
  locateActiveLog,
  logLocation,
  migrate,
  migrateCommand,
  migrateDatasets,
  migrateSignals,
  openHealthStores,
  openLogDeletion,
  openLogObjects,
  openOwnerDatabase,
  openPublicationStores,
  openStartupReads,
  openStores,
  operationsCommand,
  parseStoredHealthObservation,
  POSTGRES_ROLES,
  PostgresSourceLogStore,
  PUBLICATION_ROLE,
  publishDatasetCommand,
  R_100_SEQUENCE,
  readLatestStoredHealth,
  replayCommand,
  runNodeScript,
  S3ObjectStore,
  SIGNALS_API_TABLES,
  SIGNALS_ROLE,
  SIGNALS_SCHEMA,
  SIGNALS_WRITE_TABLES,
  SourceEventLog,
  SourceLock,
  withLog,
  workerChildScript,
  type ChildResult,
  type RunChild,
  type WorkerConfig,
} from '../src/index.js';
import { batchCommand } from '../src/batch/command.js';
import { openBatchLog } from '../src/batch/log.js';
import { openSchemaCopy, SCHEMA_COPY_PREFIX } from '../src/batch/schema-copy.js';
import { realScheduler } from '../src/cli/scheduler.js';
import { derivBatchLogProfileRow } from '../src/deriv/batch-profile.js';
import { derivLogProfileRow } from '../src/deriv/log-profile.js';
import { ownMaxRssBytes } from '../src/operations/child.js';
import { readStoredBatchSourceSchema } from '../src/deriv/stored-source-schema.js';
import { readLogQualityProfile } from '../src/postgres/log-profile.js';
import { START, uuid } from '../test/support/connection-harness.js';
import { contentKey } from '../src/object-keys.js';
import { waitForNoSessions } from '../test/support/databases.js';
import { syntheticSchemas } from '../test/support/connection-harness.js';
import { answer, AnsweringSocket, BATCH_FIXTURE } from '../test/support/batch-fixtures.js';
import { ManualClock, syntheticSchemaArchive } from '../test/support/deriv-fixtures.js';
import { liveEvents, writeLiveLog } from '../test/support/live-log.js';
import { createDerivPublicationProfile } from '../src/deriv/profile.js';
import { SOURCE_SCHEMA_ENTRY } from '../src/deriv/schema-release.js';
import { previousConnectionEvents } from '../test/support/recovery-harness.js';

/**
 * `buoh-operaciones` (ADR-0018 §11) contra PostgreSQL y S3-compatible locales, con
 * `operationsCommand` y la base real con la credencial dueña (`openOwnerDatabase`). El superusuario
 * de los servicios locales solo hace de Render: crea el usuario por defecto, que no es superusuario
 * y tiene `CREATEROLE`, y su base, `buoh_integration_ops`. Lo demás lo hace el servicio: los roles,
 * el log 1 y el siguiente, sus migraciones, sus privilegios, las contraseñas, la verificación por
 * partes con los objetos reales bajo el prefijo de cada log, el espacio y los informes.
 *
 * Los procesos de `db:migrate`, `data:health`, `datasets:publish` y `data:replay` corren en el
 * mismo proceso de la prueba, con el
 * entorno explícito que les da el servicio (`migrateCommand` y `healthCommand`), porque el servidor
 * local no tiene TLS y en `production` los dos lo exigen: solo sus conexiones van con `disable`, en
 * sus dependencias. Que el entorno de cada proceso sea ese y nada más lo prueban
 * test/operations.test.ts y su `runNodeScript`, con procesos reales.
 *
 * Los roles son de todo el servidor: la prueba borra los suyos y su base al empezar y al terminar.
 * Las contraseñas son aleatorias y nunca se escriben.
 */
const DATABASE = 'buoh_integration_ops';
const RENDER_USER = 'buoh_integration_ops_render';
const TEST_ROLES = [
  SIGNALS_ROLE,
  BATCH_ROLE,
  PUBLICATION_ROLE,
  ...LOGIN_ROLES,
  API_ROLE,
  API_READER_ROLE,
  POSTGRES_ROLES.reader,
  POSTGRES_ROLES.owner,
  RENDER_USER,
];
const LOG_1 = 'buoh_log_000001';
const LOG_2 = 'buoh_log_000002';
const fixture = syntheticSchemaArchive();
const clock = new ManualClock(START);
let sequence = 0;
const secret = () => randomBytes(32).toString('base64');
const passwords = {
  agent: secret(),
  api: secret(),
  batch: secret(),
  health: secret(),
  ingest: secret(),
  publication: secret(),
  reader: secret(),
  render: secret(),
  signals: secret(),
};
let local: WorkerConfig;
let platform: Pool | undefined;
let admin: Pool | undefined;

/** Un valor que se inicializa en `beforeAll`; falla si no llegó a hacerlo. */
function ready<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new TypeError('beforeAll no terminó.');
  }
  return value;
}

/** La conexión de un proceso, sin TLS: el servidor local no lo tiene. */
const plain = <T extends WorkerConfig['postgres']>(postgres: T): T => ({
  ...postgres,
  sslMode: 'disable',
});
const plainConfig = (config: WorkerConfig): WorkerConfig => ({
  ...config,
  postgres: plain(config.postgres),
});

/** Las variables de `buoh-operaciones` sobre los servicios locales, con otras contraseñas si se dan. */
function operationsEnvironment(rotated: { agent?: string; health?: string } = {}) {
  return {
    BUOH_AGENTE_POSTGRES_PASSWORD: rotated.agent ?? passwords.agent,
    BUOH_DEPLOYMENT_ENVIRONMENT: 'production',
    BUOH_DUENO_POSTGRES_DB: DATABASE,
    BUOH_DUENO_POSTGRES_HOST: local.postgres.host,
    BUOH_DUENO_POSTGRES_PASSWORD: passwords.render,
    BUOH_DUENO_POSTGRES_PORT: String(local.postgres.port),
    BUOH_DUENO_POSTGRES_SSLMODE: 'require',
    BUOH_DUENO_POSTGRES_USER: RENDER_USER,
    BUOH_INGESTA_POSTGRES_PASSWORD: passwords.ingest,
    BUOH_SALUD_POSTGRES_PASSWORD: rotated.health ?? passwords.health,
    BUOH_SALUD_S3_ACCESS_KEY_ID: local.s3.accessKeyId,
    BUOH_SALUD_S3_BUCKET: local.s3.bucket,
    BUOH_SALUD_S3_ENDPOINT: local.s3.endpoint,
    BUOH_SALUD_S3_REGION: local.s3.region,
    BUOH_SALUD_S3_SECRET_ACCESS_KEY: local.s3.secretAccessKey,
    BUOH_OPERACIONES_S3_ACCESS_KEY_ID: local.s3.accessKeyId,
    BUOH_OPERACIONES_S3_BUCKET: local.s3.bucket,
    BUOH_OPERACIONES_S3_ENDPOINT: local.s3.endpoint,
    BUOH_OPERACIONES_S3_REGION: local.s3.region,
    BUOH_OPERACIONES_S3_SECRET_ACCESS_KEY: local.s3.secretAccessKey,
  };
}

/**
 * `db:migrate` y `data:health` en este proceso, con el entorno que les da el servicio. El
 * `db:migrate` de la API corre en su proceso, con el CLI compilado de `apps/api` y el entorno que le
 * da el servicio, salvo el cifrado, que el servidor local no tiene: `test` y `disable`.
 */
/** El proceso de `batch` en este proceso, con los almacenes locales; lo pone la prueba del PR 5c2. */
let batchChild: RunChild | null = null;

const inProcess: RunChild = async (child, args, env) => {
  if (child === 'batch' && batchChild !== null) {
    return batchChild(child, args, env);
  }
  if (child === 'api_migrate') {
    return runNodeScript(
      workerChildScript(child, args, {
        ...env,
        BUOH_DEPLOYMENT_ENVIRONMENT: 'test',
        BUOH_POSTGRES_SSLMODE: 'disable',
      }),
    );
  }
  if (child === 'migrate' || child === 'datasets_migrate' || child === 'senales_migrate') {
    const { exitCode, line } = await migrateCommand(env, {
      createPool: (postgres) => createPool(plain(postgres)),
      migrate: { datasets_migrate: migrateDatasets, migrate, senales_migrate: migrateSignals }[
        child
      ],
    });
    return { exitCode, stderr: '', stdout: `${line}\n`, timedOut: false } satisfies ChildResult;
  }
  if (child === 'publish') {
    const progress: string[] = [];
    const { exitCode, line } = await publishDatasetCommand(args, env, {
      alert: () => undefined,
      elapsedMs: () => 0,
      maxRssBytes: () => 0,
      nextId: () => uuid((sequence += 1)),
      now: clock.now,
      open: (config) => openPublicationStores(plainConfig(config), { schemas: fixture.expected }),
      progress: (event) => progress.push(JSON.stringify(event)),
      schemas: fixture.expected,
      zlibVersion: process.versions.zlib,
    });
    return {
      exitCode,
      stderr: progress.map((text) => `${text}\n`).join(''),
      stdout: `${line}\n`,
      timedOut: false,
    };
  }
  if (child === 'replay') {
    const { exitCode, line } = await replayCommand(args, env, {
      maxRssBytes: () => 0,
      openStores: (config) => openStores(plainConfig(config)),
    });
    return { exitCode, stderr: '', stdout: `${line}\n`, timedOut: false };
  }
  const result = await healthCommand(args, env, {
    expected: fixture.expected,
    locateLog: (config, requested, logSequence) =>
      locateActiveLog(plainConfig(config), {
        now: clock.now,
        number: requested,
        sequence: logSequence,
        source: DERIV_SOURCE,
      }),
    nextId: () => uuid((sequence += 1)),
    now: clock.now,
    openStores: (config, logSequence) =>
      openHealthStores(plainConfig(config), { sequence: logSequence }),
    scheduler: clock.scheduler,
  });
  return {
    exitCode: result.exitCode,
    stderr: result.stderr === null ? '' : `${result.stderr}\n`,
    stdout: result.stdout === null ? '' : `${result.stdout}\n`,
    timedOut: false,
  };
};

/** Una ejecución del servicio; da su código, sus líneas y sus alertas. */
async function operations(env = operationsEnvironment()) {
  const alerts: unknown[] = [];
  const forwarded: string[] = [];
  const result = await operationsCommand(env, {
    alert: (payload) => alerts.push(payload),
    forwardChildStderr: (text) => forwarded.push(text),
    maxRssBytes: ownMaxRssBytes,
    nextId: () => uuid((sequence += 1)),
    now: clock.now,
    openDatabase: (config) =>
      openOwnerDatabase({ ...config, owner: plain(config.owner) }, { source: DERIV_SOURCE }),
    openDeletion: (config, location) => openLogDeletion(config.operationsObjects, location),
    openObjects: (config, location) => openLogObjects(config.operationsObjects, location),
    runChild: inProcess,
    scheduler: clock.scheduler,
  });
  const lines = result.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  const step = (name: string) => lines.find((line) => line['step'] === name);
  return { alerts, exitCode: result.exitCode, forwarded, lines, step, steps: lines.slice(0, -1) };
}

/** Los informes guardados en un log, en orden. */
async function reportsOf(schema: string) {
  const { rows } = await ready(admin).query<{
    report_jcs: string;
    status: string;
    step: string;
  }>(`SELECT step, status, report_jcs FROM ${schema}.operations_reports ORDER BY report_id`);
  return rows.map((row) => ({
    report: JSON.parse(row.report_jcs) as Record<string, unknown>,
    status: row.status,
    step: row.step,
  }));
}

/** El código SQLSTATE con que falla `text` con ese usuario, o `null` si no falla. */
async function sqlStateAs(
  user: string,
  password: string,
  text: string,
  values: unknown[] = [],
): Promise<string | null> {
  const pool = createPool({
    ...local.postgres,
    database: DATABASE,
    password,
    schema: 'public',
    user,
  });
  try {
    return await pool.query(text, values).then(
      () => null,
      (error: unknown) => String((error as { code?: unknown }).code),
    );
  } finally {
    await pool.end();
  }
}

async function dropDatabaseAndRoles(server: Pool): Promise<void> {
  await server.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  for (const role of TEST_ROLES) {
    await server.query(`DROP ROLE IF EXISTS ${role}`);
  }
}

beforeAll(async () => {
  local = loadConfig({ ...process.env, BUOH_DEPLOYMENT_ENVIRONMENT: 'test' });
  platform = createPool({ ...local.postgres, schema: 'public' });
  await dropDatabaseAndRoles(platform);
  await platform.query(
    `CREATE ROLE ${RENDER_USER} LOGIN CREATEROLE CREATEDB PASSWORD ${pg.escapeLiteral(passwords.render)}`,
  );
  await platform.query(`CREATE DATABASE ${DATABASE} OWNER ${RENDER_USER}`);
  admin = createPool({ ...local.postgres, database: DATABASE, schema: 'public' });
});

afterAll(async () => {
  await admin?.end();
  if (platform !== undefined) {
    // Sin sesiones: `DROP DATABASE … WITH (FORCE)` terminaría las que todavía se cierran.
    await waitForNoSessions(platform, DATABASE);
    await dropDatabaseAndRoles(platform);
    await platform.end();
  }
});

describe('buoh-operaciones (ADR-0018 §11)', () => {
  it('la primera ejecución crea los roles y el log 1, con sus siete migraciones como buoh_dueno, sus privilegios y las contraseñas, y guarda en él la salud, la verificación, el espacio y la memoria', async () => {
    const run = await operations();
    expect(run.alerts).toEqual([]);
    // data:health leyó el log sin ninguna alerta: ni un almacén sin responder ni un rechazo.
    expect(run.forwarded).toEqual([]);
    expect(run.exitCode).toBe(0);
    expect(run.steps.map((line) => [line['step'], line['status']])).toEqual([
      ['roles_and_logs', 'completed'],
      ['health', 'completed'],
      // Ningún log terminó: el informe final no guarda nada (ADR-0018 §6, «Traspaso»). Ninguno
      // venció: la retención tampoco.
      ['final_health', 'completed'],
      ['retention', 'completed'],
      ['verification', 'completed'],
      ['space', 'completed'],
      ['memory', 'completed'],
    ]);
    // A las 10:00 UTC toca la ejecución 120; el log 1 todavía no tiene segmentos.
    expect(run.step('verification')?.['report']).toEqual({
      due: 0,
      mismatched: [],
      read: 0,
      slot: 120,
    });
    expect(run.steps[0]?.['report']).toMatchObject({
      failures: [],
      migrated: [{ log: 1 }],
      passwords_set: ['buoh_ingesta', 'buoh_salud', 'buoh_agente'],
      prepared: [{ log: 1, sequence: 'R_100' }],
    });
    const owners = await ready(admin).query<{ owner: string }>(
      `SELECT DISTINCT tableowner AS owner FROM pg_tables WHERE schemaname = $1
       UNION SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = $1`,
      [LOG_1],
    );
    expect(owners.rows).toEqual([{ owner: POSTGRES_ROLES.owner }]);
    const migrations = await ready(admin).query(`SELECT name FROM ${LOG_1}.buoh_schema_migrations`);
    expect(migrations.rowCount).toBe(7);
    // El perfil del log nuevo (ADR-0020 §4): el de publicación, que dio esta ejecución.
    expect(run.steps[0]?.['report']).toMatchObject({
      profiles_assigned: [{ log: 1, sequence: 'R_100' }],
    });
    const profile = await ready(admin).query(
      `SELECT profile_slot, profile_id, quality_profile_sha256, run_id::text, assigned_at_utc
         FROM ${LOG_1}.log_quality_profile`,
    );
    expect(profile.rows).toEqual([
      {
        ...derivLogProfileRow('R_100', 'v2'),
        assigned_at_utc: START,
        profile_slot: 1,
        run_id: run.steps[0]?.['run_id'],
      },
    ]);

    const reports = await reportsOf(LOG_1);
    expect(reports.map((item) => [item.step, item.status])).toEqual([
      ['roles_and_logs', 'completed'],
      ['health', 'completed'],
      ['verification', 'completed'],
      ['space', 'completed'],
      ['memory', 'completed'],
    ]);
    // La memoria del proceso de la prueba, que hace de principal, y un `null` por cada proceso que
    // lanzó: aquí corren dentro de este proceso (`inProcess`), que no da la suya. La memoria de un
    // proceso aparte la comprueban, con procesos reales, las pruebas de `runNodeScript`.
    expect(reports.at(-1)?.report).toEqual({
      children: [
        { child: 'migrate', max_rss_bytes: null },
        { child: 'health', max_rss_bytes: null },
      ],
      max_rss_bytes: expect.any(Number) as number,
    });
    expect(reports.at(-1)?.report['max_rss_bytes']).toBeGreaterThan(16 * 1024 * 1024);
    expect(reports[1]?.report).toMatchObject({
      alerts: [],
      exit_code: 1,
      log: 1,
      report: {
        connection_state: 'disconnected',
        service_health: 'paused',
        source: DERIV_SOURCE,
      },
    });
  });

  it('los roles de ejecución inician sesión con sus contraseñas; buoh_ingesta no toca los informes y buoh_salud los lee', async () => {
    const reports = `SELECT count(*) FROM ${LOG_1}.operations_reports`;
    expect(await sqlStateAs(POSTGRES_ROLES.ingest, passwords.ingest, reports)).toBe('42501');
    expect(
      await sqlStateAs(
        POSTGRES_ROLES.ingest,
        passwords.ingest,
        `INSERT INTO ${LOG_1}.operations_reports (report_id, run_id, step, status, observed_at_utc, report_jcs)
         VALUES ('${uuid(9001)}', '${uuid(9002)}', 'health', 'completed', '${START}', '{}')`,
      ),
    ).toBe('42501');
    expect(await sqlStateAs(POSTGRES_ROLES.health, passwords.health, reports)).toBeNull();
    expect(await sqlStateAs(POSTGRES_ROLES.agent, passwords.agent, reports)).toBeNull();
  });

  it('log_quality_profile (ADR-0020 §4): buoh_ingesta y buoh_lectura solo la leen (42501 al insertar), es append-only y admite una sola fila', async () => {
    const table = `${LOG_1}.log_quality_profile`;
    const insert = (slot: number) =>
      `INSERT INTO ${table} (profile_slot, profile_id, quality_profile_sha256, run_id, assigned_at_utc)
       VALUES (${String(slot)}, 'deriv_options-publication-v1-R_100', '${'a'.repeat(64)}',
               '${uuid(9301)}', '${START}')`;
    for (const [role, password] of [
      [POSTGRES_ROLES.ingest, passwords.ingest],
      [POSTGRES_ROLES.health, passwords.health],
      [POSTGRES_ROLES.agent, passwords.agent],
    ] as const) {
      expect(await sqlStateAs(role, password, `SELECT count(*) FROM ${table}`), role).toBeNull();
      expect(await sqlStateAs(role, password, insert(1)), role).toBe('42501');
    }
    const asOwner = (statement: string) =>
      sqlStateAs(RENDER_USER, passwords.render, `SET ROLE ${POSTGRES_ROLES.owner}; ${statement}`);
    // Una segunda fila: la clave constante la rechaza, y otra clave, su CHECK.
    expect(await asOwner(insert(1))).toBe('23505');
    expect(await asOwner(insert(2))).toBe('23514');
    for (const statement of [
      `UPDATE ${table} SET profile_id = 'otro'`,
      `DELETE FROM ${table}`,
      `TRUNCATE ${table}`,
    ]) {
      expect(await asOwner(statement), statement).toBe('23001');
    }
    const rows = await ready(admin).query(`SELECT profile_id FROM ${table}`);
    expect(rows.rows).toEqual([{ profile_id: 'deriv_options-publication-v2-R_100' }]);
  });

  it('operations_reports es append-only: UPDATE, DELETE y TRUNCATE fallan con 23001, también como buoh_dueno, su dueño', async () => {
    const before = await reportsOf(LOG_1);
    expect(before.length).toBeGreaterThan(0);
    for (const statement of [
      `UPDATE ${LOG_1}.operations_reports SET status = 'failed'`,
      `DELETE FROM ${LOG_1}.operations_reports`,
      `TRUNCATE ${LOG_1}.operations_reports`,
    ]) {
      expect(
        await sqlStateAs(
          RENDER_USER,
          passwords.render,
          `SET ROLE ${POSTGRES_ROLES.owner}; ${statement}`,
        ),
      ).toBe('23001');
    }
    expect(await reportsOf(LOG_1)).toEqual(before);
  });

  it('sin nada que cambiar, no crea otro log ni pone contraseñas, y solo guarda los informes de la salud, de la verificación y de la memoria', async () => {
    const run = await operations();
    expect(run.exitCode).toBe(0);
    expect(run.steps[0]?.['report']).toEqual({
      failures: [],
      migrated: [],
      passwords_set: [],
      passwords_unchecked: [],
      prepared: [],
      profiles_assigned: [],
    });
    // El espacio ya se midió hoy: no vuelve a medir ni guarda su informe.
    expect(run.step('space')?.['report']).toMatchObject({ measured: false });
    expect((await reportsOf(LOG_1)).map((item) => item.step)).toEqual([
      'roles_and_logs',
      'health',
      'verification',
      'space',
      'memory',
      'health',
      'verification',
      'memory',
    ]);
    const logs = await ready(admin).query(
      "SELECT 1 FROM pg_namespace WHERE nspname ~ '^buoh_log_'",
    );
    expect(logs.rowCount).toBe(1);
  });

  it('en cuanto ingest escribe en el log 1, prepara el log 2, y la salud sigue en el log 1', async () => {
    expect(
      await sqlStateAs(
        POSTGRES_ROLES.ingest,
        passwords.ingest,
        `INSERT INTO ${LOG_1}.ingestion_heartbeats
           (heartbeat_id, source, run_id, observed_at_utc, pg_backend_pid, connection_state,
            backlog_count, backlog_bytes)
         VALUES ('${uuid(9101)}', '${DERIV_SOURCE}', '${uuid(9102)}', '${START}', 4242,
                 'connecting', 0, 0)`,
      ),
    ).toBeNull();
    const run = await operations();
    expect(run.exitCode).toBe(0);
    expect(run.steps[0]?.['report']).toMatchObject({
      migrated: [{ log: 2 }],
      prepared: [{ log: 2, sequence: 'R_100' }],
    });
    expect(run.steps[1]).toMatchObject({ log: 1, status: 'completed' });
    expect(
      await sqlStateAs(
        POSTGRES_ROLES.ingest,
        passwords.ingest,
        `SELECT 1 FROM ${LOG_2}.ingestion_cursors`,
      ),
    ).toBeNull();
    // El informe del paso 1 queda en el log activo, el 1, como el de la salud.
    expect((await reportsOf(LOG_1)).map((item) => item.step).slice(-4)).toEqual([
      'roles_and_logs',
      'health',
      'verification',
      'memory',
    ]);
  });

  it('con las 4 conexiones de buoh_agente abiertas, su contraseña no se puede comprobar (53300): no se pone ni es un fallo, y una rotada se aplica igual', async () => {
    const agent = createPool({
      ...local.postgres,
      database: DATABASE,
      password: passwords.agent,
      schema: 'public',
      user: POSTGRES_ROLES.agent,
    });
    const held = await Promise.all([1, 2, 3, 4].map(() => agent.connect()));
    try {
      const run = await operations();
      expect(run.alerts).toEqual([]);
      expect(run.forwarded).toEqual([]);
      expect(run.exitCode).toBe(0);
      expect(run.steps[0]?.['report']).toEqual({
        failures: [],
        migrated: [],
        passwords_set: [],
        passwords_unchecked: [POSTGRES_ROLES.agent],
        prepared: [],
        profiles_assigned: [],
      });

      // PostgreSQL rechaza una contraseña mala (28P01) antes de mirar el límite del rol.
      const rotated = secret();
      const rotation = await operations(operationsEnvironment({ agent: rotated }));
      expect(rotation.exitCode).toBe(0);
      expect(rotation.steps[0]?.['report']).toMatchObject({
        passwords_set: [POSTGRES_ROLES.agent],
        passwords_unchecked: [],
      });
      passwords.agent = rotated;
    } finally {
      for (const client of held) {
        client.release();
      }
      await agent.end();
    }
  });

  it('los segmentos que tocan en una ejecución son los de índice i con i mod 288 igual a ella, de la fuente del servicio, en orden', async () => {
    // Una copia de la tabla en un esquema que no es de un log, para que ninguna ejecución la vea.
    const schema = 'buoh_integration_ops_modulo';
    await ready(admin).query(`CREATE SCHEMA ${schema} AUTHORIZATION ${POSTGRES_ROLES.owner}`);
    await ready(admin).query(
      `CREATE TABLE ${schema}.closed_source_segments
         (LIKE ${LOG_1}.closed_source_segments INCLUDING ALL)`,
    );
    await ready(admin).query(
      `ALTER TABLE ${schema}.closed_source_segments OWNER TO ${POSTGRES_ROLES.owner}`,
    );
    await ready(admin).query(
      `INSERT INTO ${schema}.closed_source_segments
         (source, segment_index, event_count, raw_frame_count, byte_count, logical_content_sha256,
          object_bytes_sha256, object_size_bytes, compression, close_reason,
          segment_policy_version, first_event_time_utc, last_event_time_utc)
       SELECT source, i, 1, 0, 10, repeat('a', 64), repeat('b', 64), 10, 'none', 'window',
              '1.0.0', '2026-03-02T00:00:00.000Z', '2026-03-02T00:00:00.000Z'
         FROM (VALUES ($1, 0), ($1, 287), ($1, 288), ($1, 289), ($1, 576), ('synthetic', 0))
              AS rows (source, i)`,
      [DERIV_SOURCE],
    );
    const config = loadOperationsConfig(operationsEnvironment());
    const database = openOwnerDatabase(
      { ...config, owner: plain(config.owner) },
      { source: DERIV_SOURCE },
    );
    try {
      const location = { number: 999_999, prefix: 'logs/999999/', schema };
      const indexes = async (slot: number) =>
        (await database.listSegmentsDue(location, slot)).map((row) => row.segment_index);
      expect(await indexes(0)).toEqual([0, 288, 576]);
      expect(await indexes(1)).toEqual([289]);
      expect(await indexes(287)).toEqual([287]);
      expect(await indexes(2)).toEqual([]);
    } finally {
      await database.close();
    }
  });

  it('assignLogProfile solo da el perfil a un log sin fila, sin escrituras y sin el uso de buoh_ingesta; readLogQualityProfile la lee (ADR-0020 §4)', async () => {
    // Esquemas que no son de un log, para que ninguna ejecución los vea, con las migraciones de un log.
    const schemas = {
      fresh: 'buoh_integration_ops_profile_fresh',
      granted: 'buoh_integration_ops_profile_granted',
      heartbeat: 'buoh_integration_ops_profile_heartbeat',
      written: 'buoh_integration_ops_profile_written',
    } as const;
    const location = (schema: string) => ({ number: 999_999, prefix: 'logs/999999/', schema });
    for (const schema of Object.values(schemas)) {
      await ready(admin).query(`CREATE SCHEMA ${schema} AUTHORIZATION ${POSTGRES_ROLES.owner}`);
      const pool = createPool({
        ...local.postgres,
        database: DATABASE,
        password: passwords.render,
        schema,
        user: RENDER_USER,
      });
      try {
        await migrate(pool, { ownerRole: POSTGRES_ROLES.owner });
      } finally {
        await pool.end();
      }
    }
    await ready(admin).query(
      `GRANT USAGE ON SCHEMA ${schemas.granted} TO ${POSTGRES_ROLES.ingest}`,
    );
    await ready(admin).query(
      `INSERT INTO ${schemas.heartbeat}.ingestion_heartbeats
         (heartbeat_id, source, run_id, observed_at_utc, pg_backend_pid, connection_state,
          backlog_count, backlog_bytes)
       VALUES ('${uuid(9311)}', 'synthetic', '${uuid(9312)}', '${START}', 4343, 'connecting', 0, 0)`,
    );
    await ready(admin).query(
      // Su disparador busca los segmentos del log con el search_path: el del esquema.
      `SET search_path TO ${schemas.written};
       INSERT INTO ${schemas.written}.source_event_index
         (source, segment_index, position, event_id, kind, event_time_utc, object_sha256, byte_length)
       VALUES ('synthetic', 0, 0, '${uuid(9314)}', 'connection_opened', '${START}', '${'c'.repeat(64)}', 10);
       RESET search_path`,
    );
    const config = loadOperationsConfig(operationsEnvironment());
    const database = openOwnerDatabase(
      { ...config, owner: plain(config.owner) },
      { source: DERIV_SOURCE },
    );
    const row = { ...derivLogProfileRow('R_100'), assigned_at_utc: START, run_id: uuid(9313) };
    try {
      expect(
        await database.assignLogProfile(location(schemas.fresh), row, POSTGRES_ROLES.ingest),
      ).toBe(true);
      // Ya tiene su fila: la segunda vez no inserta nada, tampoco con otro perfil.
      expect(
        await database.assignLogProfile(
          location(schemas.fresh),
          { ...row, profile_id: 'otro' },
          POSTGRES_ROLES.ingest,
        ),
      ).toBe(false);
      expect(
        await database.assignLogProfile(location(schemas.granted), row, POSTGRES_ROLES.ingest),
      ).toBe(false);
      expect(
        await database.assignLogProfile(location(schemas.heartbeat), row, POSTGRES_ROLES.ingest),
      ).toBe(false);
      expect(
        await database.assignLogProfile(location(schemas.written), row, POSTGRES_ROLES.ingest),
      ).toBe(false);
      const reader = ready(admin);
      expect(await readLogQualityProfile(reader, schemas.fresh)).toEqual(
        derivLogProfileRow('R_100'),
      );
      expect(await readLogQualityProfile(reader, schemas.granted)).toBeNull();
      expect(await readLogQualityProfile(reader, schemas.heartbeat)).toBeNull();
      expect(await readLogQualityProfile(reader, schemas.written)).toBeNull();
      // Un esquema sin la tabla, como un log sin la migración 0007: tampoco tiene perfil.
      expect(await readLogQualityProfile(reader, 'public')).toBeNull();
    } finally {
      await database.close();
      for (const schema of Object.values(schemas)) {
        await ready(admin).query(`DROP SCHEMA ${schema} CASCADE`);
      }
    }
  });

  it('una contraseña nueva de un rol, como tras una rotación, se aplica antes de la salud, que ya la usa', async () => {
    const rotated = secret();
    const run = await operations(operationsEnvironment({ health: rotated }));
    expect(run.exitCode).toBe(0);
    expect(run.forwarded).toEqual([]);
    expect(run.steps[0]?.['report']).toMatchObject({ passwords_set: ['buoh_salud'] });
    expect(run.steps[1]).toMatchObject({ status: 'completed' });
    expect(await sqlStateAs(POSTGRES_ROLES.health, rotated, 'SELECT 1')).toBeNull();
    expect(await sqlStateAs(POSTGRES_ROLES.health, passwords.health, 'SELECT 1')).toBe('28P01');
  });

  // Los eventos que escribe en el log 1, sin su esquema de fuente guardado, cambian la salud de las
  // ejecuciones siguientes: la prueba de la retención, después, no la mira.
  it('vuelve a leer con el token operaciones el segmento que toca, bajo el prefijo del log; uno que falta deja su alerta; y el espacio se mide una vez al día', async () => {
    const location = logLocation(1);
    const target = withLog(
      { ...local, postgres: { ...local.postgres, database: DATABASE } },
      location,
    );
    /** Escribe en el log 1 los eventos de una conexión y cierra su segmento: da su fila. */
    const writeSegment = async () => {
      const stores = openStores(target);
      try {
        const log = await SourceEventLog.open({
          objects: stores.objects,
          source: DERIV_SOURCE,
          store: stores.sourceLog,
          zlibVersion: process.versions.zlib,
        });
        for (const event of previousConnectionEvents()) {
          await log.append(event);
        }
        return await log.close('requested');
      } finally {
        await stores.close();
      }
    };
    const closed = await writeSegment();
    expect(closed).toMatchObject({ segment_index: 0 });
    if (closed === null) {
      throw new TypeError('Falta el segmento cerrado.');
    }
    const key = `sha256/${closed.object_bytes_sha256}`;
    const objects = S3ObjectStore.fromConfig(target.s3);
    const bytes = await objects.get(key, closed.object_size_bytes);

    // A las 00:00 UTC del día siguiente toca la ejecución 0: la del segmento 0.
    clock.jumpWallClock(Date.parse('2026-03-03T00:00:00.000Z') - Date.parse(clock.now()));
    const first = await operations();
    expect(first.exitCode).toBe(0);
    expect(first.alerts).toEqual([]);
    expect(first.step('verification')).toMatchObject({
      report: { due: 1, mismatched: [], read: 1, slot: 0 },
      status: 'completed',
    });
    const space = first.step('space')?.['report'] as {
      database_bytes: number;
      logs: { bytes: number; log: number }[];
      measured: boolean;
    };
    expect(space.measured).toBe(true);
    expect(space.logs.map((item) => item.log)).toEqual([1, 2]);
    expect(space.logs.every((item) => item.bytes > 0)).toBe(true);
    expect(space.database_bytes).toBeGreaterThanOrEqual(
      space.logs.reduce((sum, item) => sum + item.bytes, 0),
    );

    const s3 = new S3Client({
      credentials: {
        accessKeyId: local.s3.accessKeyId,
        secretAccessKey: local.s3.secretAccessKey,
      },
      endpoint: local.s3.endpoint,
      forcePathStyle: true,
      region: local.s3.region,
    });
    try {
      await s3.send(
        new DeleteObjectCommand({ Bucket: local.s3.bucket, Key: `${location.prefix}${key}` }),
      );
      const second = await operations();
      expect(second.exitCode).toBe(0);
      expect(second.step('verification')).toMatchObject({
        report: {
          due: 1,
          mismatched: [{ log: 1, reason: 'object_missing', segment_index: 0 }],
          read: 1,
          slot: 0,
        },
        status: 'completed',
      });
      expect(second.alerts).toEqual([
        {
          event: 'operations_segment_mismatch',
          log: '1',
          reason: 'object_missing',
          segment_index: '0',
          sequence: 'R_100',
        },
      ]);
      expect(second.step('space')?.['report']).toMatchObject({ measured: false });
      const stored = (await reportsOf(LOG_1)).filter(
        (item) => item.step !== 'health' && item.step !== 'memory',
      );
      expect(stored.slice(-3).map((item) => item.step)).toEqual([
        'verification',
        'space',
        'verification',
      ]);
      expect(stored.at(-1)?.report).toMatchObject({
        mismatched: [{ log: 1, reason: 'object_missing', segment_index: 0 }],
      });

      // Con el objeto otra vez en su sitio, a las 00:05 toca la ejecución 1: el segmento 0 espera
      // al día siguiente.
      expect(await objects.putIfAbsent(key, bytes, 'application/gzip')).toBe('created');
      clock.jumpWallClock(5 * 60 * 1000);
      const third = await operations();
      expect(third.alerts).toEqual([]);
      expect(third.step('verification')?.['report']).toEqual({
        due: 0,
        mismatched: [],
        read: 0,
        slot: 1,
      });

      // Un día con solo una medida fallida, como la que guarda el servicio si PostgreSQL no
      // responde: no cuenta, así que la ejecución siguiente vuelve a medir.
      clock.jumpWallClock(24 * 60 * 60 * 1000);
      await ready(admin).query(
        `INSERT INTO ${LOG_1}.operations_reports
           (report_id, run_id, step, status, observed_at_utc, report_jcs)
         VALUES ($1, $2, 'space', 'failed', $3, '{"reason":"57P01"}')`,
        [uuid(9201), uuid(9202), '2026-03-04T00:01:00.000Z'],
      );
      const fourth = await operations();
      expect(fourth.step('space')?.['report']).toMatchObject({ measured: true });
    } finally {
      // Lo deja como estaba: el bucket es de todas las pruebas.
      await objects.putIfAbsent(key, bytes, 'application/gzip');
      objects.destroy();
      s3.destroy();
    }
  });

  // Después de la verificación: el log 1 tiene su latido de las 10:00 UTC del 2026-03-02 y sus
  // objetos bajo logs/000001/, y el log 2 está preparado.
  it('la retención: vence el log 1 y se borran su prefijo y su esquema, sin tocar los objetos ni las filas de los logs 2 y 3; después vence el 2, el activo de una captura detenida, y el preparado queda', async () => {
    const s3 = new S3Client({
      credentials: {
        accessKeyId: local.s3.accessKeyId,
        secretAccessKey: local.s3.secretAccessKey,
      },
      endpoint: local.s3.endpoint,
      forcePathStyle: true,
      region: local.s3.region,
    });
    /** Las claves del bucket bajo el prefijo, con su listado propio, sin el código del worker. */
    const keysUnder = async (prefix: string): Promise<string[]> => {
      const keys: string[] = [];
      let token: string | undefined;
      do {
        const page = await s3.send(
          new ListObjectsV2Command({
            Bucket: local.s3.bucket,
            ContinuationToken: token,
            Prefix: prefix,
          }),
        );
        keys.push(...(page.Contents ?? []).flatMap((item) => item.Key ?? []));
        token = page.IsTruncated === true ? page.NextContinuationToken : undefined;
      } while (token !== undefined);
      return keys.sort();
    };
    const schemaExists = async (schema: string): Promise<boolean> =>
      ((await ready(admin).query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [schema]))
        .rowCount ?? 0) > 0;
    /** Las filas de las tablas de la captura de un log, que la retención de otro no puede cambiar. */
    const captureRows = async (schema: string) =>
      Promise.all(
        ['ingestion_heartbeats', 'source_event_index', 'closed_source_segments'].map(
          async (table) =>
            (
              await ready(admin).query<Record<string, unknown>>(
                `SELECT * FROM ${schema}.${table} ORDER BY 1, 2, 3`,
              )
            ).rows,
        ),
      );
    const LOG_3 = 'buoh_log_000003';
    const second = withLog(
      { ...local, postgres: { ...local.postgres, database: DATABASE } },
      logLocation(2),
    );
    const secondObjects = S3ObjectStore.fromConfig(second.s3);
    try {
      // Una escritura en el log 2, de la hora de la prueba: el servicio prepara el log 3.
      const writtenAt = clock.now();
      expect(
        await sqlStateAs(
          POSTGRES_ROLES.ingest,
          passwords.ingest,
          `INSERT INTO ${LOG_2}.ingestion_heartbeats
             (heartbeat_id, source, run_id, observed_at_utc, pg_backend_pid, connection_state,
              backlog_count, backlog_bytes)
           VALUES ('${uuid(9301)}', '${DERIV_SOURCE}', '${uuid(9302)}', '${writtenAt}', 4343,
                   'connecting', 0, 0)`,
        ),
      ).toBeNull();
      for (const index of [1, 2]) {
        const bytes = new Uint8Array(randomBytes(64));
        expect(
          await secondObjects.putIfAbsent(`sha256/retencion-${String(index)}`, bytes, 'x/y'),
        ).toBe('created');
      }
      const prepared = await operations();
      expect(prepared.steps[0]?.['report']).toMatchObject({
        prepared: [{ log: 3, sequence: 'R_100' }],
      });

      const firstKeys = await keysUnder('logs/000001/');
      const secondKeys = await keysUnder('logs/000002/');
      expect(firstKeys.length).toBeGreaterThan(0);
      expect(secondKeys).toEqual(
        expect.arrayContaining([
          'logs/000002/sha256/retencion-1',
          'logs/000002/sha256/retencion-2',
        ]),
      );
      const secondRows = await captureRows(LOG_2);
      // Un dataset vivo: un objeto bajo datasets/ y el esquema buoh_datasets, de buoh_dueno, con una
      // fila. La retención de un log no los toca (ADR-0020 §5 y §12).
      const datasetKey = `${DATASETS_PREFIX}sha256/${sha256Hex('retencion-dataset')}`;
      const root = new S3ObjectStore(createS3Client(local.s3), local.s3.bucket, '');
      await root.putIfAbsent(datasetKey, new TextEncoder().encode('retencion-dataset'), 'x/y');
      root.destroy();
      await migrateDatasets(ready(admin), { ownerRole: POSTGRES_ROLES.owner });
      await ready(admin).query(
        `INSERT INTO ${DATASETS_SCHEMA}.datasets (dataset_id, state, source, manifest_core_jcs)
         VALUES ('sha256:' || encode(sha256('{}'), 'hex'), 'published', $1, '{}')`,
        [DERIV_SOURCE],
      );
      const datasetRows = async (): Promise<unknown[]> => {
        const result = await ready(admin).query<Record<string, unknown>>(
          `SELECT * FROM ${DATASETS_SCHEMA}.datasets`,
        );
        return result.rows;
      };
      const datasetsBefore = await datasetRows();
      expect(datasetsBefore).toHaveLength(1);

      // El borrado del esquema vuelve a mirar la última escritura en su transacción: antes de vencer
      // no borra nada; un log que no existe no es un fallo; y con alguien leyendo sus tablas espera
      // como mucho DROP_LOG_LOCK_TIMEOUT_MS y falla con 55P03, sin borrarlo.
      const config = loadOperationsConfig(operationsEnvironment());
      const database = openOwnerDatabase(
        { ...config, owner: plain(config.owner) },
        { source: DERIV_SOURCE },
      );
      try {
        expect(
          await database.dropExpiredLog(logLocation(1), '2026-04-01T09:59:59.999Z', R_100_SEQUENCE),
        ).toBe('not_expired');
        expect(
          await database.dropExpiredLog(logLocation(999_998), clock.now(), R_100_SEQUENCE),
        ).toBe('absent');
        const reader = await ready(admin).connect();
        try {
          await reader.query('BEGIN');
          await reader.query(`SELECT 1 FROM ${LOG_1}.ingestion_heartbeats LIMIT 1`);
          const started = Date.now();
          await expect(
            database.dropExpiredLog(logLocation(1), '2026-04-01T10:00:00.000Z', R_100_SEQUENCE),
          ).rejects.toMatchObject({ code: '55P03' });
          const waited = Date.now() - started;
          expect(waited).toBeGreaterThanOrEqual(DROP_LOG_LOCK_TIMEOUT_MS - 50);
          expect(waited).toBeLessThan(DROP_LOG_LOCK_TIMEOUT_MS + 2000);
        } finally {
          await reader.query('ROLLBACK');
          reader.release();
        }
      } finally {
        await database.close();
      }
      expect(await schemaExists(LOG_1)).toBe(true);

      // Un milisegundo antes de los 30 días de la última escritura del log 1, nada vence.
      clock.jumpWallClock(Date.parse('2026-04-01T09:59:59.999Z') - Date.parse(clock.now()));
      const early = await operations();
      expect(early.step('retention')).toMatchObject({
        report: { log: null },
        status: 'completed',
      });
      expect(await keysUnder('logs/000001/')).toEqual(firstKeys);
      expect(await schemaExists(LOG_1)).toBe(true);

      // A los 30 días justos vence, y una sola ejecución lo borra: primero su prefijo, después su
      // esquema.
      clock.jumpWallClock(1);
      const expired = await operations();
      expect(expired.step('retention')).toMatchObject({
        event: 'operations_step',
        log: null,
        status: 'completed',
      });
      expect(expired.step('retention')?.['report']).toEqual({
        deleted: firstKeys.length,
        locked: 0,
        log: 1,
        schema_dropped: true,
        sequence: 'R_100',
      });
      expect(await keysUnder('logs/000001/')).toEqual([]);
      expect(await schemaExists(LOG_1)).toBe(false);
      expect(await keysUnder(datasetKey)).toEqual([datasetKey]);
      expect(await schemaExists(DATASETS_SCHEMA)).toBe(true);
      expect(await datasetRows()).toEqual(datasetsBefore);
      expect(await keysUnder('logs/000002/')).toEqual(secondKeys);
      expect(await captureRows(LOG_2)).toEqual(secondRows);
      expect(await schemaExists(LOG_3)).toBe(true);
      // El informe queda en el log activo, el 2.
      expect((await reportsOf(LOG_2)).filter((item) => item.step === 'retention')).toEqual([
        {
          report: {
            deleted: firstKeys.length,
            locked: 0,
            log: 1,
            schema_dropped: true,
            sequence: 'R_100',
          },
          status: 'completed',
          step: 'retention',
        },
      ]);

      // Sin captura, el log 2, el activo, vence a los 30 días de su latido; el 3, preparado, queda,
      // y pasa a ser el activo.
      clock.jumpWallClock(
        Date.parse(writtenAt) + 30 * 24 * 60 * 60 * 1000 - Date.parse(clock.now()),
      );
      const stopped = await operations();
      expect(stopped.step('retention')).toMatchObject({
        report: { deleted: secondKeys.length, locked: 0, log: 2, schema_dropped: true },
        status: 'completed',
      });
      expect(await keysUnder('logs/000002/')).toEqual([]);
      expect(await schemaExists(LOG_2)).toBe(false);
      expect(await keysUnder(datasetKey)).toEqual([datasetKey]);
      expect(await datasetRows()).toEqual(datasetsBefore);
      expect(await schemaExists(LOG_3)).toBe(true);
      expect(stopped.steps[0]?.['report']).toMatchObject({ prepared: [] });
      expect((await reportsOf(LOG_3)).map((item) => item.step)).toContain('retention');
    } finally {
      secondObjects.destroy();
      s3.destroy();
    }
  });

  it('con la contraseña de buoh_api, el paso 1 crea el rol, migra buoh_api como buoh_dueno con el db:migrate de la API y le da solo SELECT e INSERT; buoh_lectura no la lee (ADR-0019 §7)', async () => {
    // Hasta aquí, sin la contraseña, como en producción hasta el PR 6, el servicio no tocó la API.
    const api = async () => {
      const { rows } = await ready(admin).query<{ roles: number; schemas: number }>(
        `SELECT (SELECT count(*)::int FROM pg_roles WHERE rolname = $1) AS roles,
                (SELECT count(*)::int FROM pg_namespace WHERE nspname = $1) AS schemas`,
        [API_ROLE],
      );
      return rows[0];
    };
    expect(await api()).toEqual({ roles: 0, schemas: 0 });

    const env = { ...operationsEnvironment(), BUOH_API_POSTGRES_PASSWORD: passwords.api };
    const first = await operations(env);
    expect(first.alerts).toEqual([]);
    expect(first.step('roles_and_logs')).toMatchObject({
      report: {
        api_migrated: [
          '0001_auditoria.sql',
          '0002_cuentas.sql',
          '0003_sesiones.sql',
          '0004_preferencias.sql',
          '0005_investigacion.sql',
          '0006_resumenes.sql',
          '0007_estrategias.sql',
          '0008_repeticiones.sql',
          '0009_familias.sql',
          '0010_congelaciones.sql',
          '0011_revisiones.sql',
          '0012_pruebas.sql',
          '0013_deriva.sql',
          '0014_confirmaciones.sql',
          '0015_repeticiones_de_confirmaciones.sql',
        ],
        failures: [],
        passwords_set: [API_ROLE],
      },
      status: 'completed',
    });
    expect(await api()).toEqual({ roles: 1, schemas: 1 });
    const { rows: owners } = await ready(admin).query<{ owner: string; name: string }>(
      `SELECT nspname AS name, nspowner::regrole::text AS owner FROM pg_namespace WHERE nspname = $1
        UNION ALL
       SELECT tablename, tableowner FROM pg_tables WHERE schemaname = $1
        ORDER BY name`,
      [API_ROLE],
    );
    expect(owners).toEqual(
      [
        'account_links',
        'account_preferences',
        'accounts',
        'audit_events',
        'buoh_api',
        'buoh_schema_migrations',
        'credential_disablements',
        'credentials',
        'link_totp_secrets',
        'research_backtests',
        'research_confirmation_summaries',
        'research_confirmations',
        'research_credential_revocations',
        'research_credentials',
        'research_dataset_sets',
        'research_freezes',
        'research_search_statistics',
        'research_search_summaries',
        'research_searches',
        'research_statistics_attempts',
        'session_activity',
        'session_closures',
        'sessions',
        'strategy_drift_attempts',
        'strategy_drift_bases',
        'strategy_drift_tests',
        'strategy_lifecycle_events',
        'strategy_oos_attempts',
        'strategy_oos_decidable',
        'strategy_oos_parts',
        'strategy_oos_tests',
        'strategy_replica_attempts',
        'strategy_replica_results',
        'strategy_reviews',
        'strategy_versions',
        'totp_steps_used',
      ].map((name) => ({ name, owner: POSTGRES_ROLES.owner })),
    );

    // buoh_api lee e inserta en sus tablas, y nada más.
    const asApi = (text: string, values: unknown[] = []) =>
      sqlStateAs(API_ROLE, passwords.api, text, values);
    const event = auditEventSchema.parse({
      account_id: '01900000-0000-7000-8000-00000000a001',
      action: 'session_started',
      actor: 'account',
      audit_event_id: '01900000-0000-7000-8000-000000000001',
      objects: [{ id: '01900000-0000-7000-8000-00000000b001', kind: 'session' }],
      occurred_at_utc: '2026-11-03T10:00:00.000Z',
      reason: 'password_and_totp',
      request_id: '00000000-0000-4000-8000-000000000001',
      schema_version: '1.0.0',
    });
    expect(
      await asApi(
        `INSERT INTO buoh_api.audit_events
           (audit_event_id, account_id, occurred_at_utc, action, event_jcs)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          event.audit_event_id,
          event.account_id,
          event.occurred_at_utc,
          event.action,
          canonicalJson(event),
        ],
      ),
    ).toBeNull();
    for (const text of [
      'SELECT count(*) FROM buoh_api.audit_events',
      'SELECT count(*) FROM buoh_api.buoh_schema_migrations',
    ]) {
      expect(await asApi(text), text).toBeNull();
    }
    // Con sus privilegios, buoh_api inserta en una tabla con el trigger de write_order, que necesita
    // el uso de su secuencia, y aunque pida el máximo de bigint, la base guarda el de la secuencia.
    expect(
      await asApi(
        `INSERT INTO buoh_api.accounts (account_id, username, created_at_utc)
         VALUES ('01900000-0000-7000-8000-00000000a001', 'operaciones', '2026-11-03T10:00:00.000Z')`,
      ),
    ).toBeNull();
    expect(
      await asApi(
        `INSERT INTO buoh_api.account_links
           (link_id, write_order, account_id, purpose, token_hmac, created_at_utc, expires_at_utc)
         OVERRIDING SYSTEM VALUE
         VALUES ('01900000-0000-7000-8000-00000000c001', 9223372036854775807,
                 '01900000-0000-7000-8000-00000000a001', 'enrollment', decode(repeat('ab', 32), 'hex'),
                 '2026-11-03T10:00:00.000Z', '2026-11-03T10:15:00.000Z')`,
      ),
    ).toBeNull();
    const { rows: orders } = await ready(admin).query<{ write_order: string }>(
      'SELECT write_order::text AS write_order FROM buoh_api.account_links',
    );
    expect(orders).toHaveLength(1);
    expect(orders[0]?.write_order).not.toBe('9223372036854775807');
    for (const text of [
      "INSERT INTO buoh_api.buoh_schema_migrations (name, sha256) VALUES ('0003_x.sql', 'x')",
      'CREATE TABLE buoh_api.intrusa (x int)',
      'CREATE SCHEMA intruso',
      // Sin crear funciones en ningún esquema, buoh_api no puede poner una nextval propia delante
      // de la del trigger de write_order (ADR-0019 §7).
      "CREATE FUNCTION public.nextval(text) RETURNS bigint LANGUAGE sql AS 'SELECT 1::bigint'",
      "CREATE FUNCTION buoh_api.nextval(text) RETURNS bigint LANGUAGE sql AS 'SELECT 1::bigint'",
      `SELECT count(*) FROM ${logLocation(3).schema}.operations_reports`,
    ]) {
      expect(await asApi(text), text).toBe('42501');
    }
    // En cada tabla de la API, también las de las cuentas (migración 0002) y las del motor de
    // investigación (0005, 0006 y 0008), las del registro de estrategias (0007), las de la familia (0009), la de las congelaciones (0010), las de la revisión técnica (0011), las de la prueba fuera de muestra (0012), las de la deriva (0013) y las de la confirmación (0014), buoh_api lee e inserta, salvo en la de migraciones, que solo lee, y nunca
    // modifica, borra ni cambia la tabla; y buoh_lectura, con buoh_salud y buoh_agente, no la lee.
    const { rows: tables } = await ready(admin).query<{ name: string; first_column: string }>(
      `SELECT c.relname AS name, a.attname AS first_column
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = 1
        WHERE n.nspname = $1 AND c.relkind = 'r' ORDER BY c.relname`,
      [API_ROLE],
    );
    expect(tables).toHaveLength(35);
    for (const { name, first_column: column } of tables) {
      const table = `buoh_api.${name}`;
      expect(await asApi(`SELECT count(*) FROM ${table}`), table).toBeNull();
      const { rows: insert } = await ready(admin).query<{ allowed: boolean }>(
        "SELECT has_table_privilege($1, $2, 'INSERT') AS allowed",
        [API_ROLE, table],
      );
      expect(insert, table).toEqual([{ allowed: name !== 'buoh_schema_migrations' }]);
      for (const text of [
        `UPDATE ${table} SET ${column} = ${column}`,
        `DELETE FROM ${table}`,
        `TRUNCATE ${table}`,
        `ALTER TABLE ${table} ADD COLUMN intrusa int`,
        `DROP TABLE ${table}`,
      ]) {
        expect(await asApi(text), text).toBe('42501');
      }
      for (const [user, password] of [
        [POSTGRES_ROLES.health, passwords.health],
        [POSTGRES_ROLES.agent, passwords.agent],
      ] as const) {
        expect(await sqlStateAs(user, password, `SELECT count(*) FROM ${table}`), table).toBe(
          '42501',
        );
      }
    }

    // La ejecución siguiente no cambia nada.
    const second = await operations(env);
    expect(second.step('roles_and_logs')).toMatchObject({
      report: { api_migrated: [], failures: [], passwords_set: [] },
      status: 'completed',
    });
  });

  it('con la contraseña de buoh_api_lectura, el paso 1 crea el rol, miembro de buoh_lectura y de nada más, que lee la salud del log activo y no escribe ni lee buoh_api (ADR-0019 §7 y §8)', async () => {
    const roleOf = async () => {
      const { rows } = await ready(admin).query<{
        can_login: boolean;
        create_role: boolean;
        memberships: string[];
        superuser: boolean;
      }>(
        `SELECT r.rolcanlogin AS can_login, r.rolcreaterole AS create_role, r.rolsuper AS superuser,
                ARRAY(SELECT g.rolname::text FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
                       WHERE m.member = r.oid ORDER BY g.rolname) AS memberships
           FROM pg_roles r WHERE r.rolname = $1`,
        [API_READER_ROLE],
      );
      return rows;
    };
    // Hasta aquí, sin su contraseña, el servicio no creó el rol.
    expect(await roleOf()).toEqual([]);

    const env = {
      ...operationsEnvironment(),
      BUOH_API_LECTURA_POSTGRES_PASSWORD: passwords.reader,
      BUOH_API_POSTGRES_PASSWORD: passwords.api,
    };
    const first = await operations(env);
    expect(first.alerts).toEqual([]);
    expect(first.step('roles_and_logs')).toMatchObject({
      report: { api_migrated: [], failures: [], passwords_set: [API_READER_ROLE] },
      status: 'completed',
    });
    expect(await roleOf()).toEqual([
      {
        can_login: true,
        create_role: false,
        memberships: [POSTGRES_ROLES.reader],
        superuser: false,
      },
    ]);

    // Con las opciones de sesión del pool de lectura de la API: sin esquema por defecto y en solo
    // lectura. Busca el log activo y lee el mismo último informe de la salud que ve el dueño.
    const reader = new pg.Pool({
      database: DATABASE,
      host: local.postgres.host,
      max: 1,
      options: '-c search_path=pg_catalog -c default_transaction_read_only=on',
      password: passwords.reader,
      port: local.postgres.port,
      ssl: false,
      user: API_READER_ROLE,
    });
    try {
      const active = await findActiveLog(reader, { now: clock.now, source: DERIV_SOURCE });
      if (active === null) {
        throw new TypeError('Sin log activo.');
      }
      const { rows: latest } = await ready(admin).query<{
        observed_at_utc: string;
        report_jcs: string;
        status: string;
      }>(
        `SELECT status, observed_at_utc, report_jcs FROM ${active.schema}.operations_reports
          WHERE step = 'health' ORDER BY report_id DESC LIMIT 1`,
      );
      expect(latest).toHaveLength(1);
      const [expected] = latest;
      if (expected === undefined) {
        throw new TypeError('Sin informe de la salud.');
      }
      expect(await readLatestStoredHealth(reader, active)).toEqual(
        parseStoredHealthObservation(expected),
      );
      expect(await readLatestStoredHealth(reader, active)).toMatchObject({ status: 'completed' });
      // La sesión de solo lectura rechaza cualquier escritura antes de mirar los privilegios.
      const readOnly = await reader
        .query(
          `INSERT INTO ${active.schema}.operations_reports
             SELECT * FROM ${active.schema}.operations_reports LIMIT 0`,
        )
        .then(
          () => null,
          (error: unknown) => String((error as { code?: unknown }).code),
        );
      expect(readOnly).toBe('25006');

      // Sin esas opciones, sus privilegios: lee las tablas del log, y nada más.
      const asReader = (text: string) => sqlStateAs(API_READER_ROLE, passwords.reader, text);
      const schema = active.schema;
      expect(await asReader(`SELECT count(*) FROM ${schema}.source_event_index`)).toBeNull();
      expect(await asReader(`SELECT count(*) FROM ${schema}.operations_reports`)).toBeNull();
      for (const text of [
        `INSERT INTO ${schema}.operations_reports SELECT * FROM ${schema}.operations_reports LIMIT 0`,
        `UPDATE ${schema}.ingestion_heartbeats SET source = source`,
        `DELETE FROM ${schema}.operations_reports`,
        `TRUNCATE ${schema}.operations_reports`,
        `CREATE TABLE ${schema}.intrusa (x int)`,
        'CREATE SCHEMA intruso',
        'SELECT count(*) FROM buoh_api.audit_events',
        'SELECT count(*) FROM buoh_api.credentials',
        'SELECT count(*) FROM buoh_api.sessions',
      ]) {
        expect(await asReader(text), text).toBe('42501');
      }
    } finally {
      await reader.end();
    }

    // La ejecución siguiente solo comprueba su contraseña.
    const second = await operations(env);
    expect(second.step('roles_and_logs')).toMatchObject({
      report: { api_migrated: [], failures: [], passwords_set: [] },
      status: 'completed',
    });
  });

  it('con la contraseña de buoh_publicacion: el paso 1 crea buoh_datasets y el rol, el 6 publica el log terminado y el 7 lo verifica en los dos modos (ADR-0020 §8)', async () => {
    const env = {
      ...operationsEnvironment(),
      BUOH_PUBLICACION_POSTGRES_PASSWORD: passwords.publication,
    };
    const first = await operations(env);
    expect(first.step('roles_and_logs')).toMatchObject({
      report: { failures: [], passwords_set: [PUBLICATION_ROLE] },
      status: 'completed',
    });
    // buoh_datasets ya existía, con su migración: no aplica nada.
    expect(first.step('roles_and_logs')?.['report']).toMatchObject({ datasets_migrated: [] });
    expect(first.step('publication')).toMatchObject({ status: 'completed' });
    expect(
      await sqlStateAs(
        PUBLICATION_ROLE,
        passwords.publication,
        `SELECT count(*) FROM ${DATASETS_SCHEMA}.datasets`,
      ),
    ).toBeNull();

    // Una captura sintética de 20 minutos en el log activo, con su esquema de fuente.
    const location = await findActiveLog(ready(admin), { now: clock.now, source: DERIV_SOURCE });
    if (location === null) {
      throw new TypeError('Sin log activo.');
    }
    const target = withLog(
      { ...local, postgres: { ...local.postgres, database: DATABASE } },
      location,
    );
    const objects = S3ObjectStore.fromConfig(target.s3);
    const pool = createPool(target.postgres);
    try {
      await objects.putIfAbsent(
        contentKey(fixture.expected.entries_sha256[SOURCE_SCHEMA_ENTRY]),
        fixture.entries[SOURCE_SCHEMA_ENTRY],
        'application/json',
      );
      const end = Date.parse(clock.now()) - 60_000;
      const profile = createDerivPublicationProfile({
        schemas: syntheticSchemas(),
        symbol: 'R_100',
      });
      await writeLiveLog({
        events: liveEvents(profile, [{ end: 'requested', fromMs: end - 20 * 60_000, toMs: end }]),
        objects,
        source: DERIV_SOURCE,
        store: new PostgresSourceLogStore(pool),
      });
    } finally {
      objects.destroy();
      await pool.end();
    }
    // El servicio prepara el log siguiente; una escritura en él termina el de la captura.
    const prepared = await operations(env);
    const next = (prepared.step('roles_and_logs')?.['report'] as { prepared: unknown[] }).prepared;
    expect(next).toEqual([{ log: location.number + 1, sequence: 'R_100' }]);
    expect(
      await sqlStateAs(
        POSTGRES_ROLES.ingest,
        passwords.ingest,
        `INSERT INTO ${logLocation(location.number + 1).schema}.ingestion_heartbeats
           (heartbeat_id, source, run_id, observed_at_utc, pg_backend_pid, connection_state,
            backlog_count, backlog_bytes)
         VALUES ('${uuid(9401)}', '${DERIV_SOURCE}', '${uuid(9402)}', '${clock.now()}', 4343,
                 'connecting', 0, 0)`,
      ),
    ).toBeNull();

    const published = await operations(env);
    expect(published.step('publication')).toMatchObject({
      report: { result: { first_segment: 0, log: location.number, status: 'published' } },
      status: 'completed',
    });
    const result = (published.step('publication')?.['report'] as { result: { dataset_id: string } })
      .result;
    expect(published.step('dataset_verification')).toMatchObject({
      report: {
        dataset_id: result.dataset_id,
        results: [
          { mode: 'verify-only', status: 'passed' },
          { mode: 'recompute', status: 'passed' },
        ],
      },
      status: 'completed',
    });
    const { rows } = await ready(admin).query<{ mode: string; status: string }>(
      `SELECT mode, status FROM ${DATASETS_SCHEMA}.dataset_verifications WHERE dataset_id = $1
        ORDER BY verified_at_utc, mode`,
      [result.dataset_id],
    );
    expect(rows.map((row) => [row.mode, row.status]).sort()).toEqual([
      ['recompute', 'passed'],
      ['verify-only', 'passed'],
    ]);
    // Los informes de los dos pasos quedan en el log activo, y ninguno lleva un precio.
    const reports = await reportsOf(logLocation(location.number + 1).schema);
    expect(reports.map((item) => item.step)).toEqual(
      expect.arrayContaining(['publication', 'dataset_verification']),
    );
    expect(JSON.stringify(reports)).not.toContain('1234.56');

    // La ejecución siguiente no tiene nada que publicar ni que verificar.
    const quiet = await operations(env);
    expect(quiet.step('publication')).toMatchObject({
      report: { result: { status: 'nothing_due' } },
    });
    expect(quiet.step('dataset_verification')).toMatchObject({ report: { dataset_id: null } });

    // El informe de un fallo de antes de leer el estado no lleva `state`, y no lo cambia: el estado
    // sigue siendo el del último informe que lo lleva.
    const config = loadOperationsConfig(env);
    const database = openOwnerDatabase(
      { ...config, owner: plain(config.owner) },
      { source: DERIV_SOURCE },
    );
    try {
      const active = logLocation(location.number + 1);
      const before = await database.latestReportWithState(active, 'publication');
      expect(before?.report).toMatchObject({ state: { attempts: null, stopped: [] } });
      await database.appendReport(active, {
        observed_at_utc: clock.now(),
        report: { reason: '57014' },
        report_id: uuid((sequence += 1)),
        run_id: uuid((sequence += 1)),
        status: 'failed',
        step: 'publication',
      });
      expect((await database.latestReportWithState(active, 'publication'))?.report_id).toBe(
        before?.report_id,
      );
    } finally {
      await database.close();
    }
  });

  it('con el oro en BUOH_OPERACIONES_SIMBOLOS (ADR-0021 §1): el paso 1 prepara su log 1 con sus migraciones, sus privilegios y, desde el PR 7 de su §9, su perfil, la salud lo observa con su símbolo y guarda su informe en él, el espacio lo mide y la retención trabaja bajo su prefijo', async () => {
    const gold = logLocation(1, GOLD_SEQUENCE);
    const env = { ...operationsEnvironment(), BUOH_OPERACIONES_SIMBOLOS: 'R_100,frxXAUUSD' };
    const run = await operations(env);
    expect(run.step('roles_and_logs')).toMatchObject({
      report: { failures: [] },
      status: 'completed',
    });
    const report = run.step('roles_and_logs')?.['report'] as {
      prepared: unknown[];
      profiles_assigned: unknown[];
    };
    expect(report.prepared).toContainEqual({ log: 1, sequence: 'frxXAUUSD' });
    expect(report.profiles_assigned).toContainEqual({ log: 1, sequence: 'frxXAUUSD' });
    // Sus siete migraciones, de buoh_dueno, el uso de buoh_ingesta y el perfil de publicación del oro
    // (precisión del PR 7 de ADR-0021 §9).
    const { rows: applied } = await ready(admin).query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${gold.schema}.buoh_schema_migrations`,
    );
    expect(applied).toEqual([{ n: 7 }]);
    const { rows: owners } = await ready(admin).query<{ owner: string; usage: boolean }>(
      `SELECT nspowner::regrole::text AS owner, has_schema_privilege($2, nspname, 'USAGE') AS usage
         FROM pg_namespace WHERE nspname = $1`,
      [gold.schema, POSTGRES_ROLES.ingest],
    );
    expect(owners).toEqual([{ owner: POSTGRES_ROLES.owner, usage: true }]);
    expect(await readLogQualityProfile(ready(admin), gold.schema)).toMatchObject(
      derivLogProfileRow('frxXAUUSD', 'v2'),
    );

    // Una salud por secuencia: la del oro, con su símbolo, va a su log.
    const healths = run.steps.filter((line) => line['step'] === 'health');
    expect(healths.map((line) => (line['report'] as { sequence: string }).sequence)).toEqual([
      'R_100',
      'frxXAUUSD',
    ]);
    expect(healths[1]).toMatchObject({
      log: 1,
      report: { log: 1, report: { service_health: 'paused' }, sequence: 'frxXAUUSD' },
      status: 'completed',
    });
    const goldReports = await reportsOf(gold.schema);
    expect(goldReports.map((item) => [item.step, item.status, item.report['sequence']])).toEqual([
      ['health', 'completed', 'frxXAUUSD'],
    ]);
    // La salud que leen la API y el motor, la del log activo de R_100, sigue siendo la de R_100.
    const active = await findActiveLog(ready(admin), { now: clock.now, source: DERIV_SOURCE });
    if (active === null) {
      throw new TypeError('Falta el log activo de R_100.');
    }
    const { rows: latest } = await ready(admin).query<{ report_jcs: string }>(
      `SELECT report_jcs FROM ${active.schema}.operations_reports
        WHERE step = 'health' ORDER BY report_id DESC LIMIT 1`,
    );
    expect(JSON.parse(latest[0]?.report_jcs ?? '{}')).toMatchObject({ sequence: 'R_100' });

    const config = loadOperationsConfig(env);
    const database = openOwnerDatabase(
      { ...config, owner: plain(config.owner) },
      { source: DERIV_SOURCE },
    );
    try {
      expect((await database.measureSpace()).logs).toContainEqual(
        expect.objectContaining({ log: 1, sequence: 'frxXAUUSD' }),
      );
      expect(await database.listLogs(GOLD_SEQUENCE)).toEqual([
        { lastWriteUtc: null, location: gold, readable: true },
      ]);
      // Sin escrituras no vence: el borrado de su esquema no borra nada.
      expect(await database.dropExpiredLog(gold, clock.now(), GOLD_SEQUENCE)).toBe('not_expired');
      // Un log de otra secuencia se rechaza sin leer nada, exista o no un log con su número.
      for (const other of [logLocation(1), logLocation(999_997)]) {
        await expect(
          database.dropExpiredLog(other, clock.now(), GOLD_SEQUENCE),
        ).rejects.toBeInstanceOf(TypeError);
      }
    } finally {
      await database.close();
    }

    // La retención lista y borra bajo el prefijo del log del oro, y solo bajo él.
    const objects = new S3ObjectStore(createS3Client(local.s3), local.s3.bucket, gold.prefix);
    const deletion = openLogDeletion(config.operationsObjects, gold);
    try {
      await objects.putIfAbsent('sha256/oro-retencion', new TextEncoder().encode('oro'), 'x/y');
      expect(await deletion.list(null, 10)).toEqual(['sha256/oro-retencion']);
      expect(await deletion.delete('sha256/oro-retencion')).toBe('deleted');
      expect(await deletion.list(null, 10)).toEqual([]);

      // Con una escritura de hace más de 30 días, el log 1 del oro vence, y la retención lo borra
      // entero en una ejecución: su objeto, bajo su prefijo, y su esquema.
      expect(
        await sqlStateAs(
          POSTGRES_ROLES.ingest,
          passwords.ingest,
          `INSERT INTO ${gold.schema}.ingestion_heartbeats
             (heartbeat_id, source, run_id, observed_at_utc, pg_backend_pid, connection_state,
              backlog_count, backlog_bytes)
           VALUES ('${uuid(9501)}', '${DERIV_SOURCE}', '${uuid(9502)}', '2026-01-01T00:00:00.000Z',
                   4343, 'connecting', 0, 0)`,
        ),
      ).toBeNull();
      await objects.putIfAbsent('sha256/oro-vencido', new TextEncoder().encode('oro'), 'x/y');
      const expired = await operations(env);
      expect(expired.step('retention')).toMatchObject({
        report: { deleted: 1, locked: 0, log: 1, schema_dropped: true, sequence: 'frxXAUUSD' },
        status: 'completed',
      });
      expect(await deletion.list(null, 10)).toEqual([]);
      const { rows: left } = await ready(admin).query(
        'SELECT 1 FROM pg_namespace WHERE nspname = $1',
        [gold.schema],
      );
      expect(left).toEqual([]);
      // El oro sigue con su log 2, que preparó la misma ejecución.
      expect(await reportsOf(logLocation(2, GOLD_SEQUENCE).schema)).toContainEqual(
        expect.objectContaining({ step: 'health' }),
      );
    } finally {
      deletion.close();
      objects.destroy();
    }
  });

  it('con la contraseña de buoh_lotes (ADR-0021 §3, precisión del PR 5b de su §9): el paso 1 crea el rol, sin pertenencias, y el log 1 de cada secuencia por lotes con su perfil; buoh_lotes solo lee e inserta en ellos (42501 en los logs en vivo, en buoh_datasets y en buoh_api), y buoh_ingesta no toca los suyos', async () => {
    const roleOf = async () => {
      const { rows } = await ready(admin).query<{
        can_login: boolean;
        create_role: boolean;
        memberships: string[];
        superuser: boolean;
      }>(
        `SELECT r.rolcanlogin AS can_login, r.rolcreaterole AS create_role, r.rolsuper AS superuser,
                ARRAY(SELECT g.rolname::text FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
                       WHERE m.member = r.oid ORDER BY g.rolname) AS memberships
           FROM pg_roles r WHERE r.rolname = $1`,
        [BATCH_ROLE],
      );
      return rows;
    };
    // Hasta aquí, sin su contraseña, el servicio no creó el rol ni ningún log de los lotes.
    expect(await roleOf()).toEqual([]);
    const { rows: none } = await ready(admin).query(
      "SELECT nspname FROM pg_namespace WHERE nspname LIKE 'buoh\\_lotes\\_%'",
    );
    expect(none).toEqual([]);

    const env = { ...operationsEnvironment(), BUOH_LOTES_POSTGRES_PASSWORD: passwords.batch };
    const first = await operations(env);
    expect(first.alerts).toEqual([]);
    expect(first.step('roles_and_logs')).toMatchObject({
      report: { failures: [], passwords_set: [BATCH_ROLE] },
      status: 'completed',
    });
    const report = first.step('roles_and_logs')?.['report'] as {
      prepared: unknown[];
      profiles_assigned: unknown[];
    };
    expect(await roleOf()).toEqual([
      { can_login: true, create_role: false, memberships: [], superuser: false },
    ]);
    const kinds = [
      'schedules',
      'quotes',
      'candles',
      'history_r_100',
      'history_frxxauusd',
      'history_candles',
      'history_schedules',
      'history_schedules_b',
    ] as const;
    expect(kinds).toHaveLength(BATCH_SEQUENCES.length);
    for (const [index, sequence] of BATCH_SEQUENCES.entries()) {
      const { schema } = logLocation(1, sequence);
      expect(report.prepared).toContainEqual({ log: 1, sequence: sequence.name });
      expect(report.profiles_assigned).toContainEqual({ log: 1, sequence: sequence.name });
      // Sus siete migraciones, de buoh_dueno; el uso de buoh_lotes y de buoh_lectura, y nada de
      // buoh_ingesta; y su perfil de los lotes, en su versión más nueva: el v2 en los horarios,
      // desde el PR del catálogo de los horarios (precisión de ADR-0012 §7), y el v1 en los demás.
      const { rows: applied } = await ready(admin).query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${schema}.buoh_schema_migrations`,
      );
      expect(applied, schema).toEqual([{ n: 7 }]);
      const { rows: owners } = await ready(admin).query(
        `SELECT nspowner::regrole::text AS owner,
                has_schema_privilege($2, nspname, 'USAGE') AS batch,
                has_schema_privilege($3, nspname, 'USAGE') AS reader,
                has_schema_privilege($4, nspname, 'USAGE') AS ingest
           FROM pg_namespace WHERE nspname = $1`,
        [schema, BATCH_ROLE, POSTGRES_ROLES.reader, POSTGRES_ROLES.ingest],
      );
      expect(owners, schema).toEqual([
        { batch: true, ingest: false, owner: POSTGRES_ROLES.owner, reader: true },
      ]);
      const kind = kinds[index] ?? 'schedules';
      expect(await readLogQualityProfile(ready(admin), schema)).toEqual(
        derivBatchLogProfileRow(kind, kind === 'schedules' ? 'v2' : 'v1'),
      );
    }

    // Los logs en vivo que existen: el activo de R_100 y los del oro.
    const active = await findActiveLog(ready(admin), { now: clock.now, source: DERIV_SOURCE });
    if (active === null) {
      throw new TypeError('Falta el log activo de R_100.');
    }
    const { rows: liveSchemas } = await ready(admin).query<{ name: string }>(
      `SELECT nspname AS name FROM pg_namespace WHERE nspname = $1 OR nspname ~ $2`,
      [active.schema, '^buoh_frxxauusd_log_[0-9]{6}$'],
    );
    expect(liveSchemas.length).toBeGreaterThanOrEqual(2);
    const quotes = logLocation(1, BATCH_QUOTES_SEQUENCE).schema;
    const heartbeat = (schema: string, id: number) =>
      `INSERT INTO ${schema}.ingestion_heartbeats
         (heartbeat_id, source, run_id, observed_at_utc, pg_backend_pid, connection_state,
          backlog_count, backlog_bytes)
       VALUES ('${uuid(id)}', '${DERIV_SOURCE}', '${uuid(id + 1)}', '${clock.now()}', 4343,
               'connecting', 0, 0)`;
    const asBatch = (text: string) => sqlStateAs(BATCH_ROLE, passwords.batch, text);
    // En sus logs, lee e inserta, y nada más.
    expect(await asBatch(`SELECT count(*) FROM ${quotes}.source_event_index`)).toBeNull();
    expect(await asBatch(`SELECT count(*) FROM ${quotes}.log_quality_profile`)).toBeNull();
    expect(await asBatch(heartbeat(quotes, 9601))).toBeNull();
    for (const text of [
      `UPDATE ${quotes}.ingestion_heartbeats SET source = source`,
      `DELETE FROM ${quotes}.ingestion_heartbeats`,
      `TRUNCATE ${quotes}.ingestion_heartbeats`,
      `CREATE TABLE ${quotes}.intrusa (x int)`,
      `INSERT INTO ${quotes}.log_quality_profile SELECT * FROM ${quotes}.log_quality_profile LIMIT 0`,
      `SELECT count(*) FROM ${quotes}.operations_reports`,
      `INSERT INTO ${quotes}.operations_reports SELECT * FROM ${quotes}.operations_reports LIMIT 0`,
      'CREATE SCHEMA intruso',
      // Nada en los logs en vivo, en buoh_datasets ni en buoh_api.
      ...liveSchemas.flatMap(({ name }) => [
        `SELECT count(*) FROM ${name}.source_event_index`,
        `SELECT count(*) FROM ${name}.log_quality_profile`,
        heartbeat(name, 9611),
      ]),
      'SELECT count(*) FROM buoh_datasets.datasets',
      'SELECT count(*) FROM buoh_datasets.dataset_log_ranges',
      'SELECT count(*) FROM buoh_api.audit_events',
    ]) {
      expect(await asBatch(text), text).toBe('42501');
    }
    // buoh_ingesta no toca los logs de los lotes; buoh_salud y buoh_agente los leen.
    for (const text of [
      `SELECT count(*) FROM ${quotes}.source_event_index`,
      heartbeat(quotes, 9621),
    ]) {
      expect(await sqlStateAs(POSTGRES_ROLES.ingest, passwords.ingest, text), text).toBe('42501');
    }
    const read = `SELECT count(*) FROM ${quotes}.ingestion_heartbeats`;
    expect(await sqlStateAs(POSTGRES_ROLES.health, passwords.health, read)).toBeNull();
    expect(await sqlStateAs(POSTGRES_ROLES.agent, passwords.agent, read)).toBeNull();

    // Con esa escritura, la ejecución siguiente prepara el log 2 de las cotizaciones, con su
    // perfil, y no vuelve a poner la contraseña.
    const second = await operations(env);
    expect(second.step('roles_and_logs')).toMatchObject({
      report: {
        failures: [],
        passwords_set: [],
        prepared: [{ log: 2, sequence: 'lotes_cotizaciones' }],
        profiles_assigned: [{ log: 2, sequence: 'lotes_cotizaciones' }],
      },
      status: 'completed',
    });
    expect(
      await readLogQualityProfile(ready(admin), logLocation(2, BATCH_QUOTES_SEQUENCE).schema),
    ).toEqual(derivBatchLogProfileRow('quotes'));
    // La salud no observa los logs de los lotes ni guarda informes en ellos.
    expect(
      second.steps
        .filter((line) => line['step'] === 'health')
        .map((line) => (line['report'] as { sequence: string }).sequence),
    ).not.toContain('lotes_cotizaciones');
    expect(await reportsOf(quotes)).toEqual([]);

    // El espacio y la lista de los logs los ven, como los de cualquier secuencia.
    const config = loadOperationsConfig(env);
    const database = openOwnerDatabase(
      { ...config, owner: plain(config.owner) },
      { source: DERIV_SOURCE },
    );
    try {
      expect((await database.measureSpace()).logs).toContainEqual(
        expect.objectContaining({ log: 1, sequence: 'lotes_velas' }),
      );
      expect(await database.listLogs(BATCH_QUOTES_SEQUENCE)).toEqual([
        {
          lastWriteUtc: clock.now(),
          location: logLocation(1, BATCH_QUOTES_SEQUENCE),
          readable: true,
        },
        { lastWriteUtc: null, location: logLocation(2, BATCH_QUOTES_SEQUENCE), readable: true },
      ]);

      // assignLogProfile mira el uso del escritor que se le da: un esquema que ya usa buoh_lotes,
      // sin fila ni escrituras, no recibe perfil. Un esquema que no es de un log, para que ninguna
      // ejecución lo vea, con las migraciones de un log.
      const granted = 'buoh_integration_ops_profile_batch';
      await ready(admin).query(`CREATE SCHEMA ${granted} AUTHORIZATION ${POSTGRES_ROLES.owner}`);
      const pool = createPool({
        ...local.postgres,
        database: DATABASE,
        password: passwords.render,
        schema: granted,
        user: RENDER_USER,
      });
      try {
        await migrate(pool, { ownerRole: POSTGRES_ROLES.owner });
      } finally {
        await pool.end();
      }
      await ready(admin).query(`GRANT USAGE ON SCHEMA ${granted} TO ${BATCH_ROLE}`);
      const row = {
        ...derivBatchLogProfileRow('candles'),
        assigned_at_utc: START,
        run_id: uuid(9631),
      };
      const location = { number: 999_999, prefix: 'logs/999999/', schema: granted };
      expect(await database.assignLogProfile(location, row, BATCH_ROLE)).toBe(false);
      expect(await readLogQualityProfile(ready(admin), granted)).toBeNull();
    } finally {
      await database.close();
    }
  });

  it('con la contraseña de buoh_senales (ADR-0026 §10; PR 4 de su §13), después de la API: el paso 1 crea el rol, miembro de buoh_lectura y de nada más, migra buoh_senales como buoh_dueno con las migraciones del motor y le da SELECT e INSERT en sus tablas, SELECT en las del registro de buoh_api y nada más; lee los logs en vivo, los de los lotes y buoh_datasets, y buoh_lectura lee buoh_senales', async () => {
    const roleOf = async () => {
      const { rows } = await ready(admin).query<{
        can_login: boolean;
        create_role: boolean;
        memberships: string[];
        superuser: boolean;
      }>(
        `SELECT r.rolcanlogin AS can_login, r.rolcreaterole AS create_role, r.rolsuper AS superuser,
                ARRAY(SELECT g.rolname::text FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
                       WHERE m.member = r.oid ORDER BY g.rolname) AS memberships
           FROM pg_roles r WHERE r.rolname = $1`,
        [SIGNALS_ROLE],
      );
      return rows;
    };
    // Hasta aquí, sin su contraseña, el servicio no creó el rol ni el esquema.
    expect(await roleOf()).toEqual([]);
    const { rows: none } = await ready(admin).query(
      'SELECT 1 FROM pg_namespace WHERE nspname = $1',
      [SIGNALS_SCHEMA],
    );
    expect(none).toEqual([]);

    const env = {
      ...operationsEnvironment(),
      BUOH_API_POSTGRES_PASSWORD: passwords.api,
      BUOH_LOTES_POSTGRES_PASSWORD: passwords.batch,
      BUOH_SENALES_POSTGRES_PASSWORD: passwords.signals,
    };
    const first = await operations(env);
    expect(first.alerts).toEqual([]);
    expect(first.step('roles_and_logs')).toMatchObject({
      report: {
        failures: [],
        passwords_set: [SIGNALS_ROLE],
        senales_migrated: ['0001_senales.sql', '0002_indices_de_la_api.sql', '0003_posiciones.sql'],
      },
      status: 'completed',
    });
    expect(await roleOf()).toEqual([
      {
        can_login: true,
        create_role: false,
        memberships: [POSTGRES_ROLES.reader],
        superuser: false,
      },
    ]);
    // El esquema, sus tablas y la tabla de migraciones, de buoh_dueno.
    const { rows: owners } = await ready(admin).query<{ name: string; owner: string }>(
      `SELECT nspname AS name, nspowner::regrole::text AS owner FROM pg_namespace WHERE nspname = $1
        UNION ALL
       SELECT tablename, tableowner FROM pg_tables WHERE schemaname = $1
        ORDER BY name`,
      [SIGNALS_SCHEMA],
    );
    expect(owners).toEqual(
      [SIGNALS_SCHEMA, 'buoh_schema_migrations', ...SIGNALS_WRITE_TABLES]
        .sort()
        .map((name) => ({ name, owner: POSTGRES_ROLES.owner })),
    );

    const asSignals = (text: string) => sqlStateAs(SIGNALS_ROLE, passwords.signals, text);
    const privilege = async (table: string, kind: string) => {
      const { rows } = await ready(admin).query<{ allowed: boolean }>(
        'SELECT has_table_privilege($1, $2, $3) AS allowed',
        [SIGNALS_ROLE, table, kind],
      );
      return rows[0]?.allowed;
    };
    // En buoh_senales: lee e inserta en sus tablas, solo lee la de migraciones, y nada más.
    for (const name of SIGNALS_WRITE_TABLES) {
      const table = `${SIGNALS_SCHEMA}.${name}`;
      const column = name === 'engine_states' ? 'saved_at_utc' : 'written_at_utc';
      expect(await asSignals(`SELECT count(*) FROM ${table}`), table).toBeNull();
      expect(await privilege(table, 'INSERT'), table).toBe(true);
      for (const text of [
        `UPDATE ${table} SET ${column} = ${column}`,
        `DELETE FROM ${table}`,
        `TRUNCATE ${table}`,
        `ALTER TABLE ${table} ADD COLUMN intrusa int`,
        `DROP TABLE ${table}`,
      ]) {
        expect(await asSignals(text), text).toBe('42501');
      }
    }
    const migrations = `${SIGNALS_SCHEMA}.buoh_schema_migrations`;
    expect(await asSignals(`SELECT count(*) FROM ${migrations}`)).toBeNull();
    expect(await privilege(migrations, 'INSERT')).toBe(false);
    expect(await asSignals(`CREATE TABLE ${SIGNALS_SCHEMA}.intrusa (x int)`)).toBe('42501');
    // El motor inserta, y la tabla es append-only: el DELETE falla en la base, también para el dueño.
    expect(
      await asSignals(
        `INSERT INTO ${SIGNALS_SCHEMA}.engine_states (state_sha256, state_jcs, saved_at_utc)
         VALUES (encode(sha256(convert_to('{}', 'UTF8')), 'hex'), '{}', '2026-12-26T00:00:00.000Z')`,
      ),
    ).toBeNull();
    expect(
      await sqlStateAs(
        RENDER_USER,
        passwords.render,
        `DELETE FROM ${SIGNALS_SCHEMA}.engine_states`,
      ),
    ).toBe('23001');

    // En buoh_api, solo leer las tablas del registro de estrategias y del informe de evidencia.
    const { rows: apiTables } = await ready(admin).query<{ name: string }>(
      "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'buoh_api' ORDER BY tablename",
    );
    expect(apiTables.length).toBeGreaterThan(SIGNALS_API_TABLES.length);
    for (const { name } of apiTables) {
      const table = `buoh_api.${name}`;
      const readable = (SIGNALS_API_TABLES as readonly string[]).includes(name);
      expect(await asSignals(`SELECT count(*) FROM ${table}`), table).toBe(
        readable ? null : '42501',
      );
      expect(await privilege(table, 'INSERT'), table).toBe(false);
    }
    // Los logs en vivo y los de los lotes, y buoh_datasets, por buoh_lectura; sin escribir en ellos.
    const active = await findActiveLog(ready(admin), { now: clock.now, source: DERIV_SOURCE });
    if (active === null) {
      throw new TypeError('Falta el log activo de R_100.');
    }
    const quotes = logLocation(1, BATCH_QUOTES_SEQUENCE).schema;
    for (const schema of [active.schema, quotes]) {
      for (const table of ['source_event_index', 'closed_source_segments', 'log_quality_profile']) {
        expect(await asSignals(`SELECT count(*) FROM ${schema}.${table}`), schema).toBeNull();
      }
      expect(await privilege(`${schema}.source_event_index`, 'INSERT'), schema).toBe(false);
    }
    for (const table of ['datasets', 'published_manifest_records', 'dataset_log_ranges']) {
      expect(await asSignals(`SELECT count(*) FROM ${DATASETS_SCHEMA}.${table}`), table).toBeNull();
    }
    expect(await privilege(`${DATASETS_SCHEMA}.datasets`, 'INSERT')).toBe(false);
    // buoh_lectura lee buoh_senales: el agente y, por buoh_api_lectura, la API; buoh_api no.
    for (const [user, password] of [
      [POSTGRES_ROLES.agent, passwords.agent],
      [POSTGRES_ROLES.health, passwords.health],
    ] as const) {
      expect(
        await sqlStateAs(user, password, `SELECT count(*) FROM ${SIGNALS_SCHEMA}.chain_rows`),
        user,
      ).toBeNull();
    }
    expect(
      await sqlStateAs(
        API_ROLE,
        passwords.api,
        `SELECT count(*) FROM ${SIGNALS_SCHEMA}.chain_rows`,
      ),
    ).toBe('42501');

    // La ejecución siguiente no cambia nada.
    const second = await operations(env);
    expect(second.step('roles_and_logs')).toMatchObject({
      report: { failures: [], passwords_set: [], senales_migrated: [] },
      status: 'completed',
    });
  });

  it('el comando de los lotes (PR 5c1 de ADR-0021 §9) escribe con buoh_lotes en el log activo de cada secuencia, raw primero, con la política 2.0.0, y su estado sigue en la ejecución siguiente', async () => {
    // Después de la prueba anterior: buoh_lotes existe, y cada secuencia por lotes tiene su log 1
    // preparado, y las cotizaciones, una escritura en él y su log 2.
    // Al minuto 1 de la media hora siguiente, le toca la primera parte de las cotizaciones, 21. El
    // tiempo corre de verdad desde ahí, con el temporizador real y un ritmo de 10 ms, para que la
    // prueba mida los almacenes y los privilegios, y no el ritmo, que prueba test/batch-command.test.ts.
    const halfHour = 30 * 60_000;
    const startMs = Math.ceil(Date.parse(clock.now()) / halfHour) * halfHour + 60_000;
    const realStart = Date.now();
    const batchNow = () => new Date(startMs + (Date.now() - realStart)).toISOString();
    const env = {
      BUOH_DEPLOYMENT_ENVIRONMENT: 'production',
      BUOH_POSTGRES_DB: DATABASE,
      BUOH_POSTGRES_HOST: local.postgres.host,
      BUOH_POSTGRES_PASSWORD: passwords.batch,
      BUOH_POSTGRES_PORT: String(local.postgres.port),
      BUOH_POSTGRES_SSLMODE: 'require',
      BUOH_POSTGRES_USER: BATCH_ROLE,
      BUOH_S3_ACCESS_KEY_ID: local.s3.accessKeyId,
      BUOH_S3_BUCKET: local.s3.bucket,
      BUOH_S3_ENDPOINT: local.s3.endpoint,
      BUOH_S3_REGION: local.s3.region,
      BUOH_S3_SECRET_ACCESS_KEY: local.s3.secretAccessKey,
    };
    let id = 0;
    const sockets: AnsweringSocket[] = [];
    const index = { value: 0 };
    const deps: Parameters<typeof batchCommand>[2] = {
      acquireLock: (config, sequence) =>
        SourceLock.acquire({ postgres: plain(config.postgres), sequence, source: DERIV_SOURCE }),
      connect: (input) => {
        const socket = new AnsweringSocket(input, answer, index);
        sockets.push(socket);
        return socket;
      },
      expected: BATCH_FIXTURE.expected,
      fetch: () => Promise.resolve(new Response(BATCH_FIXTURE.archive, { status: 200 })),
      nextId: () => uuid((id += 1) + 20_000),
      now: batchNow,
      // El de producción, con la conexión sin TLS del servidor local.
      openLog: (config, lock, log) => openBatchLog(plainConfig(config), lock, log),
      openReads: (config, sequence) =>
        openStartupReads(plainConfig(config), {
          now: batchNow,
          sequence,
          source: DERIV_SOURCE,
        }),
      pacingMs: 10,
      scheduler: realScheduler,
    };
    const runBatch = (argv: readonly string[]) => batchCommand(argv, env, deps);

    const first = await runBatch(['--json']);
    expect(first.stderr).toBeNull();
    expect(first.exitCode).toBe(0);
    const line = JSON.parse(first.stdout ?? '{}') as {
      sequences: { log: number; next: number; sequence: string; status: string }[];
      state: Record<string, unknown>;
    };
    expect(line.sequences.map((item) => [item.sequence, item.status, item.log])).toEqual([
      ['lotes_horarios', 'completed', 1],
      ['lotes_cotizaciones', 'completed', 1],
      ['lotes_velas', 'completed', 1],
    ]);
    for (const item of line.sequences) {
      const sequence = BATCH_SEQUENCES.find((candidate) => candidate.name === item.sequence);
      if (sequence === undefined) {
        throw new TypeError(item.sequence);
      }
      const { schema } = logLocation(1, sequence);
      const { rows: kinds } = await ready(admin).query<{ kind: string; n: number }>(
        `SELECT kind, count(*)::int AS n FROM ${schema}.source_event_index GROUP BY kind ORDER BY kind`,
      );
      expect(kinds, schema).toEqual([
        { kind: 'connection_closed', n: 1 },
        { kind: 'connection_opened', n: 1 },
        { kind: 'raw_source_frame', n: item.next },
      ]);
      const { rows: segments } = await ready(admin).query<{ open: number; policies: string[] }>(
        `SELECT (SELECT count(*)::int FROM ${schema}.source_event_index i
                  WHERE NOT EXISTS (SELECT 1 FROM ${schema}.closed_source_segments c
                                     WHERE c.segment_index = i.segment_index)) AS open,
                ARRAY(SELECT DISTINCT segment_policy_version FROM ${schema}.closed_source_segments)
                  AS policies`,
      );
      // Nada queda abierto, y cada segmento cerrado es de la política de los lotes.
      expect(segments, schema).toEqual([{ open: 0, policies: ['2.0.0'] }]);
    }
    // Los objetos están bajo el prefijo de su log.
    const objects = new S3ObjectStore(
      createS3Client(local.s3),
      local.s3.bucket,
      logLocation(1, BATCH_SCHEDULES_SEQUENCE).prefix,
    );
    try {
      const { rows } = await ready(admin).query<{
        object_bytes_sha256: string;
        object_size_bytes: string;
      }>(
        `SELECT object_bytes_sha256, object_size_bytes::text FROM
           ${logLocation(1, BATCH_SCHEDULES_SEQUENCE).schema}.closed_source_segments`,
      );
      expect(rows).toHaveLength(1);
      const [segment] = rows;
      const bytes = await objects.get(
        contentKey(segment?.object_bytes_sha256 ?? ''),
        Number(segment?.object_size_bytes),
      );
      expect(bytes.byteLength).toBe(Number(segment?.object_size_bytes));
    } finally {
      objects.destroy();
    }

    // Antes del primer evento de cada log vacío, el comando guardó con buoh_lotes su esquema de
    // fuente (precisión del PR 5d2 de ADR-0021 §9); el log 1 de las cotizaciones ya tenía una
    // escritura, así que no lo guarda. buoh_publicacion lee los segmentos, el perfil y el esquema de
    // cada log de los lotes: sin la marca de su clase, no hay nada que publicar.
    for (const [sequence, expected] of [
      [BATCH_SCHEDULES_SEQUENCE, 'found'],
      [BATCH_QUOTES_SEQUENCE, 'missing'],
      [BATCH_CANDLES_SEQUENCE, 'found'],
    ] as const) {
      const store = new S3ObjectStore(
        createS3Client(local.s3),
        local.s3.bucket,
        logLocation(1, sequence).prefix,
      );
      try {
        expect(
          (await readStoredBatchSourceSchema(store, BATCH_FIXTURE.expected)).status,
          sequence.name,
        ).toBe(expected);
      } finally {
        store.destroy();
      }
    }
    for (const name of ['lotes_horarios', 'lotes_velas']) {
      const published = await publishDatasetCommand(
        ['--sequence', name],
        {
          ...env,
          BUOH_POSTGRES_PASSWORD: passwords.publication,
          BUOH_POSTGRES_USER: PUBLICATION_ROLE,
        },
        {
          alert: () => undefined,
          elapsedMs: () => 0,
          maxRssBytes: () => 0,
          nextId: () => uuid((id += 1) + 20_000),
          now: batchNow,
          open: (config) =>
            openPublicationStores(plainConfig(config), { schemas: BATCH_FIXTURE.expected }),
          schemas: BATCH_FIXTURE.expected,
          zlibVersion: process.versions.zlib,
        },
      );
      expect(JSON.parse(published.line), name).toMatchObject({
        sequence: name,
        status: 'nothing_due',
      });
      expect(published.exitCode).toBe(0);
    }

    // Con su estado, otra ejecución en la misma media hora no tiene nada que pedir.
    const again = await runBatch(['--json', '--state', JSON.stringify(line.state)]);
    expect(again.exitCode).toBe(0);
    expect(
      (JSON.parse(again.stdout ?? '{}') as { sequences: { status: string }[] }).sequences.map(
        (item) => item.status,
      ),
    ).toEqual(['idle', 'idle', 'idle']);
    expect(sockets).toHaveLength(3);
  });

  it('el paso de los lotes (PR 5c2 de ADR-0021 §9) lanza batch con buoh_lotes y el token lotes, guarda su estado en el log activo de R_100 y lo pasa a la ejecución siguiente; batchLogSummary da los conteos de un log de los lotes', async () => {
    // Después de la prueba anterior, en la media hora siguiente: el paso empieza sin estado, así
    // que las tres secuencias vuelven a pedir lo suyo.
    const halfHour = 30 * 60_000;
    const startMs = Math.ceil(Date.parse(clock.now()) / halfHour) * halfHour + 31 * 60_000;
    const realStart = Date.now();
    const batchNow = () => new Date(startMs + (Date.now() - realStart)).toISOString();
    let id = 0;
    const index = { value: 0 };
    const received: Readonly<Record<string, string>>[] = [];
    // La copia de los esquemas (precisión del PR de las cotizaciones de los lotes en ADR-0021 §3),
    // la de producción, en el bucket local: se borra antes, para que la primera ejecución la guarde,
    // y la segunda la lee aunque la descarga falle.
    const copyKey = SCHEMA_COPY_PREFIX + contentKey(BATCH_FIXTURE.expected.archive_sha256);
    const root = createS3Client(local.s3);
    await root.send(new DeleteObjectCommand({ Bucket: local.s3.bucket, Key: copyKey }));
    const download = { ok: true };
    batchChild = async (_child, args, env) => {
      received.push(env);
      const result = await batchCommand(args, env, {
        acquireLock: (config, sequence) =>
          SourceLock.acquire({ postgres: plain(config.postgres), sequence, source: DERIV_SOURCE }),
        connect: (input) => new AnsweringSocket(input, answer, index),
        expected: BATCH_FIXTURE.expected,
        fetch: () =>
          download.ok
            ? Promise.resolve(new Response(BATCH_FIXTURE.archive, { status: 200 }))
            : Promise.reject(Object.assign(new Error('sin red'), { code: 'ECONNRESET' })),
        nextId: () => uuid((id += 1) + 40_000),
        now: batchNow,
        openLog: (config, lock, log) => openBatchLog(plainConfig(config), lock, log),
        openReads: (config, sequence) =>
          openStartupReads(plainConfig(config), { now: batchNow, sequence, source: DERIV_SOURCE }),
        openSchemaCopy,
        pacingMs: 10,
        scheduler: realScheduler,
      });
      return {
        exitCode: result.exitCode,
        stderr: result.stderr === null ? '' : `${result.stderr}\n`,
        stdout: result.stdout === null ? '' : `${result.stdout}\n`,
        timedOut: false,
      };
    };
    const env = {
      ...operationsEnvironment(),
      BUOH_LOTES_POSTGRES_PASSWORD: passwords.batch,
      BUOH_LOTES_S3_ACCESS_KEY_ID: local.s3.accessKeyId,
      BUOH_LOTES_S3_BUCKET: local.s3.bucket,
      BUOH_LOTES_S3_ENDPOINT: local.s3.endpoint,
      BUOH_LOTES_S3_REGION: local.s3.region,
      BUOH_LOTES_S3_SECRET_ACCESS_KEY: local.s3.secretAccessKey,
    };
    /** Los informes del paso de los lotes en todos los logs de R_100, en orden. */
    const batchReports = async () => {
      const { rows: schemas } = await ready(admin).query<{ nspname: string }>(
        "SELECT nspname FROM pg_namespace WHERE nspname ~ '^buoh_log_[0-9]{6}$' ORDER BY nspname",
      );
      const found: { report_id: string; report: Record<string, unknown>; schema: string }[] = [];
      for (const { nspname } of schemas) {
        const { rows } = await ready(admin).query<{ report_id: string; report_jcs: string }>(
          `SELECT report_id::text AS report_id, report_jcs FROM ${nspname}.operations_reports
            WHERE step = 'batch'`,
        );
        found.push(
          ...rows.map((row) => ({
            report: JSON.parse(row.report_jcs) as Record<string, unknown>,
            report_id: row.report_id,
            schema: nspname,
          })),
        );
      }
      return found.sort((left, right) => left.report_id.localeCompare(right.report_id));
    };

    try {
      const first = await operations(env);
      expect(first.step('batch')).toMatchObject({ status: 'completed' });
      expect(received[0]?.['BUOH_POSTGRES_USER']).toBe(BATCH_ROLE);
      expect(received[0]?.['BUOH_POSTGRES_PASSWORD']).toBe(passwords.batch);
      const firstLine = first.step('batch')?.['report'] as {
        sequences: { sequence: string; status: string }[];
        state: Record<string, unknown>;
      };
      expect(firstLine.sequences.map((item) => item.status)).toEqual([
        'completed',
        'completed',
        'completed',
      ]);
      const stored = await batchReports();
      expect(stored).toHaveLength(1);
      expect(stored[0]?.report['state']).toEqual(firstLine.state);
      expect(stored[0]?.report['schema_copy']).toEqual({ read: 'not_found', write: 'stored' });
      const copied = await new S3ObjectStore(root, local.s3.bucket, '').get(copyKey, 5_242_880);
      expect(copied).toEqual(BATCH_FIXTURE.archive);

      download.ok = false;
      const second = await operations(env);
      expect(second.step('batch')).toMatchObject({ status: 'completed' });
      const secondLine = second.step('batch')?.['report'] as {
        schema_copy: unknown;
        sequences: { status: string }[];
        state: Record<string, unknown>;
      };
      expect(secondLine.schema_copy).toEqual({ read: 'loaded', write: null });
      expect(secondLine.sequences.map((item) => item.status)).toEqual(['idle', 'idle', 'idle']);
      expect(secondLine.state).toEqual(firstLine.state);
      expect(await batchReports()).toHaveLength(2);
      // Ningún log de los lotes terminó: el informe final no guarda nada.
      expect(
        second.lines.filter((line) => line['step'] === 'batch_final').map((line) => line['report']),
      ).toEqual(BATCH_SEQUENCES.map((item) => ({ log: null, sequence: item.name })));
    } finally {
      batchChild = null;
      root.destroy();
    }

    const config = loadOperationsConfig(env);
    const database = openOwnerDatabase(
      { ...config, owner: plain(config.owner) },
      { source: DERIV_SOURCE },
    );
    try {
      // Los horarios piden 11 cada día, con una conexión, y cada ejecución cierra su segmento: la
      // del 5c1 y la primera de aquí, cada una con sus 11 respuestas, su apertura y su cierre.
      const location = logLocation(1, BATCH_SCHEDULES_SEQUENCE);
      expect(await database.batchLogSummary(location)).toEqual({
        closed_segments: 2,
        events: { connection_closed: 2, connection_opened: 2, raw_source_frame: 22 },
        last_closed_segment: 1,
        open_events: 0,
        operational_incidents: 0,
      });
      // Un evento en un segmento sin cerrar y una incidencia operativa, sintéticos, como los dejaría
      // una ejecución cortada. Los disparadores del log nombran sus tablas sin esquema.
      const client = await ready(admin).connect();
      try {
        await client.query(`SET search_path TO ${location.schema}`);
        await client.query(
          `INSERT INTO source_event_index
             (source, segment_index, position, event_id, kind, event_time_utc, object_sha256,
              byte_length)
           VALUES ($1, 2, 0, $2, 'raw_source_frame', '2026-01-01T00:00:00.000Z', $3, 10)`,
          [DERIV_SOURCE, uuid(60_001), 'b'.repeat(64)],
        );
        await client.query(
          `INSERT INTO operational_incidents
             (incident_id, incident_type, severity, source, symbol, observed_at_utc, incident_jcs)
           VALUES ($1, 'persistence_unavailable', 'error', $2, NULL, '2026-01-01T00:00:00.000Z',
                   '{}')`,
          [`sha256:${'c'.repeat(64)}`, DERIV_SOURCE],
        );
        await client.query('RESET search_path');
      } finally {
        client.release();
      }
      expect(await database.batchLogSummary(location)).toEqual({
        closed_segments: 2,
        events: { connection_closed: 2, connection_opened: 2, raw_source_frame: 23 },
        last_closed_segment: 1,
        open_events: 1,
        operational_incidents: 1,
      });
    } finally {
      await database.close();
    }
  });

  it('el paso 7 verifica las publicaciones de las historias después de todas las demás, aunque sean más antiguas, y cada una con los modos que le faltan (precisión del PR 6e de ADR-0021 §9); con otro código, repite una vez lo que no pasó (precisión del PR #170 de ADR-0020 §8)', async () => {
    const env = {
      ...operationsEnvironment(),
      BUOH_PUBLICACION_POSTGRES_PASSWORD: passwords.publication,
    };
    const config = loadOperationsConfig(env);
    const database = openOwnerDatabase(
      { ...config, owner: plain(config.owner) },
      { source: DERIV_SOURCE },
    );
    const sql = ready(admin);
    let next = 70_000;
    const verify = async (publication: string, dataset: string, mode: string) => {
      next += 1;
      await sql.query(
        `INSERT INTO ${DATASETS_SCHEMA}.dataset_verifications
           (verification_id, dataset_id, publication_id, mode, status, exit_code, error_code,
            report_jcs, run_id, verified_at_utc)
         VALUES ($1, $2, $3, $4, 'passed', 0, NULL, '{}', $5, '2026-01-01T00:00:00.000Z')`,
        [uuid(next), dataset, publication, mode, uuid(next + 500)],
      );
    };
    const record = async (publication: string, dataset: string, at: string, state: string) => {
      await sql.query(
        `INSERT INTO ${DATASETS_SCHEMA}.published_manifest_records
           (publication_id, deployment_environment, dataset_id, schema_version,
            manifest_document_sha256, manifest_object_uri, manifest_object_bytes_sha256,
            published_at_utc, state)
         VALUES ($1, 'production', $2, '1.1.0', $3, 'datasets/sintetico', $3, $4, $5)`,
        [publication, dataset, 'd'.repeat(64), at, state],
      );
    };
    /**
     * Un dataset publicado de una secuencia, sintético: solo sus filas, sin objetos. Con `range:
     * false`, sin su rango; con `republished`, su rango es de una publicación anterior, sustituida.
     */
    const publish = async (
      sequenceName: string,
      publishedAt: string,
      options: { range?: boolean; republished?: boolean } = {},
    ) => {
      next += 1;
      const core = canonicalJson({ fake: next, sequence: sequenceName });
      const dataset = `sha256:${sha256Hex(core)}`;
      await sql.query(
        `INSERT INTO ${DATASETS_SCHEMA}.datasets (dataset_id, state, source, manifest_core_jcs)
         VALUES ($1, 'published', $2, $3)`,
        [dataset, DERIV_SOURCE, core],
      );
      let ranged = uuid(next);
      if (options.republished === true) {
        await record(ranged, dataset, '1999-12-31T00:00:00.000Z', 'superseded');
        next += 1;
      }
      const publication = uuid(next);
      await record(publication, dataset, publishedAt, 'active');
      if (options.republished !== true) {
        ranged = publication;
      }
      if (options.range !== false) {
        await sql.query(
          `INSERT INTO ${DATASETS_SCHEMA}.dataset_log_ranges
             (dataset_id, publication_id, log_number, first_segment, last_segment, clean,
              pending_continuity_symbols, open_condition_types, sequence)
           VALUES ($1, $2, $3, 0, 0, true, '{}', '{}', $4)`,
          [dataset, ranged, 900_000 + next, sequenceName],
        );
      }
      return { dataset, publication };
    };
    try {
      // Las publicaciones de las pruebas anteriores quedan verificadas, para empezar sin ninguna.
      const { rows: pending } = await sql.query<{ dataset_id: string; publication_id: string }>(
        `SELECT dataset_id, publication_id::text AS publication_id
           FROM ${DATASETS_SCHEMA}.published_manifest_records WHERE state = 'active'`,
      );
      for (const row of pending) {
        for (const mode of ['verify-only', 'recompute']) {
          await verify(row.publication_id, row.dataset_id, mode);
        }
      }
      expect(await database.nextPublicationToVerify(null)).toBeNull();

      // Las historias, publicadas antes que las demás, como las publica su comando, también la de
      // las velas (precisión del PR 6d).
      const history = await publish(HISTORY_R_100_SEQUENCE.name, '2000-01-01T00:00:00.000Z');
      const candleHistory = await publish(
        HISTORY_CANDLES_SEQUENCE.name,
        '2000-01-01T00:00:00.500Z',
      );
      const gold = await publish(HISTORY_GOLD_SEQUENCE.name, '2000-01-01T00:00:01.000Z');
      const candles = await publish(BATCH_CANDLES_SEQUENCE.name, '2000-01-02T00:00:00.000Z');
      const live = await publish(R_100_SEQUENCE.name, '2000-01-03T00:00:00.000Z');
      // Uno sin rango no es de una historia; uno de una historia vuelto a publicar sigue siéndolo,
      // aunque su rango sea de la publicación sustituida.
      const orphan = await publish(R_100_SEQUENCE.name, '2000-01-04T00:00:00.000Z', {
        range: false,
      });
      const again = await publish(HISTORY_GOLD_SEQUENCE.name, '2000-01-01T00:00:02.000Z', {
        republished: true,
      });
      const expectNext = async (
        target: { dataset: string; publication: string },
        done: string[],
        code: string | null = null,
      ) => {
        expect(await database.nextPublicationToVerify(code)).toEqual({
          dataset_id: target.dataset,
          modes_done: done,
          publication_id: target.publication,
        });
      };

      await expectNext(candles, []);
      await verify(candles.publication, candles.dataset, 'verify-only');
      await expectNext(candles, ['verify-only']);
      await verify(candles.publication, candles.dataset, 'recompute');
      await expectNext(live, []);
      await verify(live.publication, live.dataset, 'recompute');
      await expectNext(live, ['recompute']);
      await verify(live.publication, live.dataset, 'verify-only');
      await expectNext(orphan, []);
      for (const mode of ['verify-only', 'recompute']) {
        await verify(orphan.publication, orphan.dataset, mode);
      }
      // Solo quedan las historias, en el orden en que se publicaron.
      await expectNext(history, []);
      for (const mode of ['verify-only', 'recompute']) {
        await verify(history.publication, history.dataset, mode);
      }
      await expectNext(candleHistory, []);
      for (const mode of ['verify-only', 'recompute']) {
        await verify(candleHistory.publication, candleHistory.dataset, mode);
      }
      await expectNext(gold, []);
      // Una verificación repetida no cuenta dos veces: le sigue faltando la recomputación.
      await verify(gold.publication, gold.dataset, 'verify-only');
      await verify(gold.publication, gold.dataset, 'verify-only');
      await expectNext(gold, ['verify-only']);
      await verify(gold.publication, gold.dataset, 'recompute');
      await expectNext(again, []);
      for (const mode of ['verify-only', 'recompute']) {
        await verify(again.publication, again.dataset, mode);
      }
      expect(await database.nextPublicationToVerify(null)).toBeNull();

      // Con un código, un modo cuya última verificación no es passed y la dio otro código, o
      // ninguno, se repite una vez (precisión del PR #170 de ADR-0020 §8), después de las que no
      // repiten nada de su grupo.
      const code = 'c'.repeat(40);
      const other = 'b'.repeat(40);
      const result = async (
        target: { dataset: string; publication: string },
        mode: string,
        status: 'failed' | 'incomplete' | 'passed',
        version: string | null,
      ) => {
        next += 1;
        const failed = status === 'failed';
        await sql.query(
          `INSERT INTO ${DATASETS_SCHEMA}.dataset_verifications
             (verification_id, dataset_id, publication_id, mode, status, exit_code, error_code,
              report_jcs, run_id, verified_at_utc, code_version)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, '2026-01-01T00:00:00.000Z', $10)`,
          [
            uuid(next),
            target.dataset,
            target.publication,
            mode,
            status,
            status === 'passed' ? 0 : failed ? 1 : null,
            status === 'passed' ? null : failed ? 'OBJECT_INTEGRITY' : 'CHILD_TIMEOUT',
            status === 'passed' ? '{}' : null,
            uuid(next + 500),
            version,
          ],
        );
      };
      // Las anteriores son passed sin código: ninguna se repite.
      expect(await database.nextPublicationToVerify(code)).toBeNull();
      await result(live, 'recompute', 'failed', other);
      await result(history, 'verify-only', 'incomplete', null);
      // Uno que pasó después de fallar no se repite; uno que falló después de pasar, sí.
      await result(candles, 'verify-only', 'failed', other);
      await result(candles, 'verify-only', 'passed', other);
      await result(orphan, 'recompute', 'failed', other);
      // Sin código, cualquier resultado vale, como antes.
      expect(await database.nextPublicationToVerify(null)).toBeNull();
      // Una nueva, sin verificar, va antes que las que se repiten de su grupo, aunque sea más
      // reciente; las historias, después de todas las demás.
      const fresh = await publish(BATCH_QUOTES_SEQUENCE.name, '2000-01-05T00:00:00.000Z');
      // Un passed de otro código no se repite: a esta solo le falta su primera recomputación.
      const partial = await publish(BATCH_SCHEDULES_SEQUENCE.name, '2000-01-06T00:00:00.000Z');
      await result(partial, 'verify-only', 'passed', other);
      await expectNext(fresh, [], code);
      for (const mode of ['verify-only', 'recompute']) {
        await verify(fresh.publication, fresh.dataset, mode);
      }
      await expectNext(partial, ['verify-only'], code);
      await verify(partial.publication, partial.dataset, 'recompute');
      await expectNext(live, ['verify-only'], code);
      // Con el mismo código, su resultado vale.
      await result(live, 'recompute', 'failed', code);
      await expectNext(orphan, ['verify-only'], code);
      await result(orphan, 'recompute', 'passed', code);
      await expectNext(history, ['recompute'], code);
      await result(history, 'verify-only', 'incomplete', code);
      expect(await database.nextPublicationToVerify(code)).toBeNull();
      // Con otro código, se repiten otra vez.
      await expectNext(live, ['verify-only'], other);
    } finally {
      await database.close();
    }
  });
});
