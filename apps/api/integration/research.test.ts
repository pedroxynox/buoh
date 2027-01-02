import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  auditEventSchema,
  backtestResultSchema,
  backtestSpecSchema,
  canonicalJson,
  deriveBacktestId,
  deriveBacktestResultLogicalSha256,
  deriveResearchDatasetSetId,
  deriveResearchSearchId,
  LABORATORY_SEARCHES_MAX,
  laboratoryBacktestSchema,
  laboratorySearchBacktestsSchema,
  laboratorySearchFinalistsSchema,
  laboratoryEngineSchema,
  laboratoryReportSchema,
  laboratoryReportsSchema,
  laboratorySearchSchema,
  laboratorySearchesSchema,
  researchConfirmationFamilySchema,
  researchDatasetSelectionSchema,
  researchDatasetSetSchema,
  researchDocumentSha256,
  researchFamilyStatsSchema,
  researchSearchSpecSchema,
  researchSearchSummarySchema,
  sha256Hex,
  type AuditEvent,
  type BacktestResult,
  type BacktestSpec,
  type LinkSecret,
  type ResearchBacktest,
  type ResearchCandidateList,
  type ResearchSearchSpec,
  type ResearchSearchSummary,
} from '@buoh/contracts';
import { DATASETS_SCHEMA, loadConfig, migrateDatasets } from '@buoh/market-data-worker';
import { createS3Client, ObjectReadError, S3ObjectStore } from '@buoh/market-data-worker/lectura';
import pg, { type Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type AccountCommandError } from '../src/accounts/errors.js';
import type { AuthenticatedSession } from '../src/accounts/sessions.js';
import { createRateLimiter } from '../src/accounts/limits.js';
import { createAccountService } from '../src/accounts/links.js';
import { hotp, totpStep } from '../src/auth/totp.js';
import { ApiRequestError } from '../src/errors.js';
import { createUuidV7Generator } from '../src/ids.js';
import { loadPostgresConfig, type PostgresConfig } from '../src/postgres/config.js';
import { migrate } from '../src/postgres/migrate.js';
import { createPool, createReaderPool, SERVICE_POOL_TIMEOUTS } from '../src/postgres/pool.js';
import { ResearchBacktestRejectedError } from '../src/research/backtests.js';
import { ResearchConfirmationRejectedError } from '../src/research/confirmations.js';
import { ResearchSearchRejectedError } from '../src/research/datasets.js';
import { readResearchDatasets } from '../src/research/datasets-reader.js';
import {
  createResearchLaboratory,
  LABORATORY_REPORT_PREFIX,
  LABORATORY_STATUS_PREFIX,
} from '../src/research/laboratory.js';
import { ResearchSummaryRejectedError, type ResearchObjects } from '../src/research/summaries.js';
import { createResearchRejectionBuffer } from '../src/research/rejections.js';
import { listFamilyConfirmations } from '../src/research/confirmation-store.js';
import {
  insertResearchBacktest,
  listResearchSearchValidations,
  pageResearchSearchBacktests,
} from '../src/research/store.js';
import {
  createResearchCommandService,
  createResearchService,
  RESEARCH_SEARCHES_PER_DAY,
  type ResearchPrincipal,
} from '../src/research/service.js';
import {
  confirmationFixture,
  confirmationObjects,
  type ConfirmationFixture,
} from '../test/confirmation-fixture.js';

/**
 * La credencial del motor de investigación, el registro de sus búsquedas y sus resúmenes (ADR-0023
 * §5 y §6) contra el PostgreSQL local, sin TLS, y las listas de los resúmenes contra el S3-compatible
 * local, bajo un prefijo aleatorio del bucket de las pruebas. El superusuario migra `buoh_api` y `buoh_datasets`, como
 * `buoh-operaciones`, da a un rol de prueba los privilegios de `buoh_api` (`SELECT` e `INSERT`) y a
 * otro los de `buoh_lectura` en `buoh_datasets`, y publica los datasets con sus filas. El servicio
 * corre con esos dos roles.
 *
 * Los roles son de todo el servidor: la prueba borra los suyos y su base al empezar y al terminar.
 * Las contraseñas y las claves son aleatorias y nunca se escriben.
 */
const DATABASE = 'buoh_integration_api_investigacion';
const API_USER = 'buoh_integration_api_investigacion_api';
const READER_USER = 'buoh_integration_api_investigacion_lectura';
const apiPassword = randomBytes(24).toString('hex');
const KEYS = {
  passwordPepper: randomBytes(32),
  totpKey: randomBytes(32),
  tokenKey: randomBytes(32),
};
const START = Date.parse('2026-11-29T12:00:00.000Z');
const NEW_TABLES = {
  research_credentials: 'created_at_utc',
  research_credential_revocations: 'reason',
  research_dataset_sets: 'set_jcs',
  research_searches: 'registered_at_utc',
  research_search_summaries: 'summarized_at_utc',
  research_backtests: 'registered_at_utc',
} as const;
const HASH = `$argon2id$v=19$m=19456,t=2,p=1$${'A'.repeat(22)}$${'A'.repeat(43)}`;

const EXAMPLE = (
  JSON.parse(
    readFileSync(
      new URL('../../../packages/contracts/test/fixtures/research-contracts.json', import.meta.url),
      'utf8',
    ),
  ) as { spec: ResearchSearchSpec }
).spec;
const SUMMARY_EXAMPLE = (
  JSON.parse(
    readFileSync(
      new URL('../../../packages/contracts/test/fixtures/research-contracts.json', import.meta.url),
      'utf8',
    ),
  ) as { summary: ResearchSearchSummary }
).summary;
/** `buoh-investigacion` en las pruebas: el bucket del S3 local, bajo un prefijo de esta ejecución. */
const worker = loadConfig({ ...process.env, BUOH_DEPLOYMENT_ENVIRONMENT: 'test' });
const s3 = createS3Client(worker.s3);
const researchObjects = new S3ObjectStore(
  s3,
  worker.s3.bucket,
  `investigacion-${randomBytes(8).toString('hex')}/`,
);
/** La especificación de ejemplo, con un período de enero de 2026 y la semilla `seed`. */
const specOf = (seed: number, toUtc = '2026-01-10T00:00:00.000Z'): ResearchSearchSpec =>
  researchSearchSpecSchema.parse({
    ...structuredClone(EXAMPLE),
    period: { from_utc: '2026-01-02T00:00:00.000Z', to_utc: toUtc },
    windows: {
      train: { from_utc: '2026-01-03T00:00:00.000Z', to_utc: '2026-01-07T00:00:00.000Z' },
      validation: { from_utc: '2026-01-07T00:00:00.000Z', to_utc: toUtc },
    },
    seed: String(seed),
  });

let local: PostgresConfig;
let platform: Pool | undefined;
let admin: Pool | undefined;
let api: Pool | undefined;
let reader: Pool | undefined;

function ready<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new TypeError('beforeAll no terminó.');
  }
  return value;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
let uuid = 0;
const nextUuid = () => `01900000-0000-7000-8000-${(uuid++).toString(16).padStart(12, '0')}`;

function testClock(start = START) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const services = (
  clock = testClock(),
  environment: 'test' | 'production' = 'test',
  pool: Pool = ready(api),
  objects: ResearchObjects | null = researchObjects,
) => {
  const newId = createUuidV7Generator({ now: clock.now, randomBytes });
  const deps = {
    pool,
    keys: KEYS,
    clock: clock.now,
    randomBytes,
    newId,
  };
  return {
    command: createResearchCommandService(deps),
    research: createResearchService({
      ...deps,
      reader: ready(reader),
      environment,
      addresses: null,
      limiter: createRateLimiter(),
      rejections: createResearchRejectionBuffer(),
      objects,
    }),
    clock,
  };
};

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Decode(text: string): Buffer {
  let bits = '';
  for (const character of text) {
    bits += BASE32.indexOf(character).toString(2).padStart(5, '0');
  }
  const bytes: number[] = [];
  for (let index = 0; index + 8 <= bits.length; index += 8) {
    bytes.push(Number.parseInt(bits.slice(index, index + 8), 2));
  }
  return Buffer.from(bytes);
}

/** Da de alta `username` con un enlace, como el propietario, sin el coste de Argon2id. */
async function enroll(username: string): Promise<void> {
  const clock = testClock();
  const accounts = createAccountService({
    pool: ready(api),
    environment: 'test',
    origin: 'https://buoh.test',
    keys: KEYS,
    hasher: { hash: () => Promise.resolve(HASH), verify: () => Promise.resolve(true) },
    commonPasswords: new Set(),
    clock: clock.now,
    randomBytes,
    newId: createUuidV7Generator({ now: clock.now, randomBytes }),
  });
  const link = await accounts.createLink({ username, purpose: 'enrollment' });
  const token = link.url.slice('https://buoh.test/enlace/#'.length);
  const secret: LinkSecret = await accounts.issueSecret({ token });
  await accounts.useLink({
    token,
    password: 'una contraseña larga de prueba',
    code: hotp(base32Decode(secret.totp.secret), totpStep(clock.now())),
    requestId: '00000000-0000-4000-8000-000000000001',
  });
}

async function accountId(username: string): Promise<string> {
  const { rows } = await ready(admin).query<{ account_id: string }>(
    'SELECT account_id FROM buoh_api.accounts WHERE username = $1',
    [username],
  );
  return rows[0]?.account_id ?? '';
}

async function researchAudit(): Promise<AuditEvent[]> {
  const { rows } = await ready(admin).query<{ event_jcs: string }>(
    `SELECT event_jcs FROM buoh_api.audit_events WHERE action LIKE 'research_%'
      ORDER BY audit_event_id`,
  );
  return rows.map((row) => auditEventSchema.parse(JSON.parse(row.event_jcs)));
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('La operación no se rechazó.');
    },
    (error: unknown) => (error instanceof ApiRequestError ? error.failure : error),
  );
}

const nextSegment = new Map<string, number>();

/**
 * Un dataset publicado en `buoh_datasets` con sus filas, como `datasets:publish`, y verificado en los
 * dos modos salvo con `verified: false` o con `modes`. El núcleo solo lleva los instantes que lee la
 * API: la base comprueba que `dataset_id` es su SHA-256.
 */
async function publish(
  sequence: string,
  log: number,
  input: {
    readonly ticks?: readonly [string, string];
    /** La apertura de su primera y su última vela, como `candle_time_*`. */
    readonly candles?: readonly [string, string];
    readonly published?: string;
    readonly verified?: boolean;
    /** La de `recompute`, si no es la de `verified`. */
    readonly recompute?: boolean;
    /**
     * Una verificación anterior en cada modo, con ese estado: cuenta la última, como cuando
     * `buoh-operaciones` vuelve a verificar con un código nuevo (precisión del PR #170 de ADR-0020 §8).
     */
    readonly earlier?: 'failed' | 'incomplete' | 'passed';
    /** Los modos con alguna verificación, si no son los dos: sin ninguna, todavía sin verificar. */
    readonly modes?: readonly ('verify-only' | 'recompute')[];
    readonly environment?: string;
  } = {},
): Promise<string> {
  const core = canonicalJson({
    n: nextUuid(),
    event_time_from_utc: input.ticks?.[0] ?? null,
    event_time_to_utc: input.ticks?.[1] ?? null,
    ...(input.candles === undefined
      ? {}
      : { candle_time_from_utc: input.candles[0], candle_time_to_utc: input.candles[1] }),
  });
  const datasetId = `sha256:${sha256(core)}`;
  const publicationId = nextUuid();
  const key = `${sequence}:${String(log)}`;
  const first = nextSegment.get(key) ?? 0;
  nextSegment.set(key, first + 1);
  const db = ready(admin);
  await db.query(
    `INSERT INTO ${DATASETS_SCHEMA}.datasets (dataset_id, state, source, manifest_core_jcs)
     VALUES ($1, 'published', 'deriv_options', $2)`,
    [datasetId, core],
  );
  await db.query(
    `INSERT INTO ${DATASETS_SCHEMA}.published_manifest_records
       (publication_id, deployment_environment, dataset_id, schema_version,
        manifest_document_sha256, manifest_object_uri, manifest_object_bytes_sha256,
        published_at_utc, state)
     VALUES ($1, $2, $3, '1.1.0', $4, $5, $6, $7, 'active')`,
    [
      publicationId,
      input.environment ?? 'test',
      datasetId,
      sha256(`documento ${core}`),
      `s3://buoh-captura/datasets/manifests/${datasetId}/${publicationId}/${sha256(core)}.json`,
      sha256(`bytes ${core}`),
      input.published ?? '2026-01-01T00:00:00.000Z',
    ],
  );
  await db.query(
    `INSERT INTO ${DATASETS_SCHEMA}.dataset_log_ranges
       (dataset_id, publication_id, sequence, log_number, first_segment, last_segment, clean,
        pending_continuity_symbols, open_condition_types)
     VALUES ($1, $2, $3, $4, $5, $5, true, '{}', '{}')`,
    [datasetId, publicationId, sequence, log, first],
  );
  const verification = async (mode: string, status: 'failed' | 'incomplete' | 'passed') => {
    await db.query(
      `INSERT INTO ${DATASETS_SCHEMA}.dataset_verifications
         (verification_id, dataset_id, publication_id, mode, status, exit_code, error_code,
          report_jcs, run_id, verified_at_utc)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, '2026-01-01T00:10:00.000Z')`,
      [
        nextUuid(),
        datasetId,
        publicationId,
        mode,
        status,
        { failed: 1, incomplete: null, passed: 0 }[status],
        { failed: 'STORAGE_OBJECT_MISMATCH', incomplete: 'CHILD_TIMEOUT', passed: null }[status],
        status === 'passed' ? '{}' : null,
        nextUuid(),
      ],
    );
  };
  for (const mode of input.modes ?? ['verify-only', 'recompute']) {
    const passed =
      mode === 'recompute' ? (input.recompute ?? input.verified ?? true) : (input.verified ?? true);
    if (input.earlier !== undefined) {
      await verification(mode, input.earlier);
    }
    await verification(mode, passed ? 'passed' : 'failed');
  }
  return datasetId;
}

async function waitForNoSessions(server: Pool, database: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { rows } = await server.query<{ sessions: number }>(
      `SELECT count(*)::int AS sessions FROM pg_stat_activity
        WHERE datname = $1 AND backend_type = 'client backend'`,
      [database],
    );
    if (rows[0]?.sessions === 0) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`La base ${database} sigue con sesiones.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function dropAll(server: Pool): Promise<void> {
  await server.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  await server.query(`DROP ROLE IF EXISTS ${API_USER}`);
  await server.query(`DROP ROLE IF EXISTS ${READER_USER}`);
}

/** Los datasets del ejemplo: la historia y la captura del oro, R_100, las cotizaciones y los horarios. */
const ids: Record<string, string> = {};

beforeAll(async () => {
  local = loadPostgresConfig({ ...process.env, BUOH_DEPLOYMENT_ENVIRONMENT: 'test' }).postgres;
  platform = new pg.Pool({ ...local, ssl: false, max: 1 });
  await dropAll(platform);
  for (const user of [API_USER, READER_USER]) {
    await platform.query(`CREATE ROLE ${user} LOGIN PASSWORD ${pg.escapeLiteral(apiPassword)}`);
  }
  await platform.query(`CREATE DATABASE ${DATABASE}`);
  admin = new pg.Pool({ ...local, database: DATABASE, ssl: false, max: 2 });
  await migrate(admin);
  await admin.query(`GRANT USAGE ON SCHEMA buoh_api TO ${API_USER}`);
  await admin.query(`GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA buoh_api TO ${API_USER}`);
  await admin.query(`REVOKE INSERT ON buoh_api.buoh_schema_migrations FROM ${API_USER}`);
  await admin.query(`GRANT USAGE ON ALL SEQUENCES IN SCHEMA buoh_api TO ${API_USER}`);
  await migrateDatasets(admin);
  await admin.query(`GRANT USAGE ON SCHEMA ${DATASETS_SCHEMA} TO ${READER_USER}`);
  await admin.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${DATASETS_SCHEMA} TO ${READER_USER}`);
  const user = (name: string) => ({
    ...local,
    database: DATABASE,
    password: apiPassword,
    sslMode: 'disable' as const,
    user: name,
  });
  api = createPool(user(API_USER), SERVICE_POOL_TIMEOUTS);
  reader = createReaderPool(user(READER_USER));
  await enroll('pedro');
  await createAccountService({
    pool: api,
    environment: 'test',
    origin: 'https://buoh.test',
    keys: KEYS,
    hasher: { hash: () => Promise.resolve(HASH), verify: () => Promise.resolve(true) },
    commonPasswords: new Set(),
    clock: () => START,
    randomBytes,
    newId: createUuidV7Generator({ now: () => START, randomBytes }),
  }).createLink({ username: 'lara', purpose: 'enrollment' });

  ids['H1'] = await publish('lotes_historia_frxxauusd', 1, {
    ticks: ['2025-12-30T00:00:00.000Z', '2026-01-03T00:00:00.000Z'],
  });
  ids['H2'] = await publish('lotes_historia_frxxauusd', 2, {
    ticks: ['2026-01-03T00:00:01.000Z', '2026-01-05T00:00:00.000Z'],
  });
  ids['L1'] = await publish('frxXAUUSD', 1, {
    ticks: ['2026-01-05T00:00:01.000Z', '2026-01-12T00:00:00.000Z'],
  });
  ids['R1'] = await publish('lotes_historia_r_100', 1, {
    ticks: ['2025-12-31T00:00:00.000Z', '2026-01-06T00:00:00.000Z'],
  });
  ids['R2'] = await publish('R_100', 1, {
    ticks: ['2026-01-06T00:00:02.000Z', '2026-01-11T00:00:00.000Z'],
  });
  // Q1 y S1 fallaron y pasaron al volver a verificarse: cuenta la última, y el tramo sigue entero.
  ids['Q1'] = await publish('lotes_cotizaciones', 1, { earlier: 'failed' });
  ids['Q2'] = await publish('lotes_cotizaciones', 1, { published: '2026-01-10T00:30:00.000Z' });
  ids['S1'] = await publish('lotes_horarios', 1, { earlier: 'incomplete' });
  ids['S2'] = await publish('lotes_horarios', 1, { published: '2026-01-10T00:00:00.000Z' });
  // Sin ninguna verificación, como los de la historia que esperan la suya, o con un solo modo: cada
  // uno corta el tramo, y el log siguiente, desde su segmento 0, empieza otro.
  for (const [log, modes] of [
    [1, []],
    [2, ['verify-only']],
    [3, ['recompute']],
    [4, undefined],
  ] as const) {
    await publish('lotes_historia_velas', log, {
      candles: [`2026-01-0${String(log)}T00:00:00.000Z`, `2026-01-0${String(log)}T11:59:00.000Z`],
    });
    if (modes !== undefined) {
      await publish('lotes_historia_velas', log, {
        candles: [`2026-01-0${String(log)}T12:00:00.000Z`, `2026-01-0${String(log)}T23:59:00.000Z`],
        modes,
      });
    }
  }
  // Un día de velas de 1 minuto: su instante es el fin de cada vela.
  await publish('lotes_velas', 1, {
    candles: ['2026-01-05T00:00:00.000Z', '2026-01-05T23:59:00.000Z'],
  });
  // De otro entorno: no cuenta.
  await publish('R_100', 7, {
    ticks: ['2026-01-01T00:00:00.000Z', '2026-01-20T00:00:00.000Z'],
    environment: 'production',
  });
  // Los horarios van enteros, también los publicados después del período.
  ids['S3'] = await publish('lotes_horarios', 2, { published: '2026-01-11T00:00:00.000Z' });
  // Verificado solo en un modo: corta el tramo de R_100. Su recomputación pasó antes y falló al
  // volver a verificarse: cuenta la última.
  await publish('R_100', 2, {
    ticks: ['2026-01-11T00:00:01.000Z', '2026-01-12T00:00:00.000Z'],
    recompute: false,
    earlier: 'passed',
  });
});

afterAll(async () => {
  s3.destroy();
  await api?.end();
  await reader?.end();
  await admin?.end();
  if (platform !== undefined) {
    await waitForNoSessions(platform, DATABASE);
    await dropAll(platform);
    await platform.end();
  }
});

describe('la credencial del motor contra PostgreSQL (ADR-0023 §5)', () => {
  it('cuenta motor crear y revocar: una credencial vigente por cuenta, con sus entradas de auditoría', async () => {
    const { command } = services();
    const code = (promise: Promise<unknown>) =>
      promise.then(
        () => 'sin error',
        (error: unknown) => (error as AccountCommandError).code,
      );
    expect(await code(command.createCredential({ username: 'nadie' }))).toBe('account_not_found');
    expect(await code(command.createCredential({ username: 'lara' }))).toBe('account_not_enrolled');
    expect(await code(command.revokeCredential({ username: 'nadie' }))).toBe('account_not_found');
    expect(await command.revokeCredential({ username: 'pedro' })).toBe(false);

    const first = await command.createCredential({ username: 'pedro' });
    expect(first.replaced).toBe(false);
    expect(first.token).toMatch(/^buoh_motor_[A-Za-z0-9_-]{43}$/u);
    const second = await command.createCredential({ username: 'pedro' });
    expect(second.replaced).toBe(true);
    expect(await command.revokeCredential({ username: 'pedro' })).toBe(true);
    expect(await command.revokeCredential({ username: 'pedro' })).toBe(false);

    const { rows: credentials } = await ready(admin).query<{ credential_id: string }>(
      'SELECT credential_id FROM buoh_api.research_credentials ORDER BY write_order',
    );
    const [firstId = '', secondId = ''] = credentials.map((row) => row.credential_id);
    const { rows: revocations } = await ready(admin).query<{
      credential_id: string;
      reason: string;
    }>(
      'SELECT credential_id, reason FROM buoh_api.research_credential_revocations ORDER BY revoked_at_utc, reason',
    );
    expect(revocations).toEqual(
      expect.arrayContaining([
        { credential_id: firstId, reason: 'replaced' },
        { credential_id: secondId, reason: 'revoked' },
      ]),
    );
    expect(revocations).toHaveLength(2);
    const pedro = await accountId('pedro');
    const audit = await researchAudit();
    expect(audit.map((event) => [event.action, event.reason, event.actor])).toEqual([
      ['research_credential_created', 'created', 'operator'],
      ['research_credential_created', 'replaced', 'operator'],
      ['research_credential_revoked', 'revoked', 'operator'],
    ]);
    expect(audit[1]?.objects).toEqual(
      [
        { kind: 'account', id: pedro },
        { kind: 'research_credential', id: firstId },
        { kind: 'research_credential', id: secondId },
      ].sort((a, b) => (`${a.kind}:${a.id}` < `${b.kind}:${b.id}` ? -1 : 1)),
    );
    expect(JSON.stringify(audit)).not.toContain(first.token);
  });

  it('solo vale el token vigente; uno insertado con su SHA-256 sin clave no vale', async () => {
    const { command, research } = services();
    const old = await command.createCredential({ username: 'pedro' });
    const current = await command.createCredential({ username: 'pedro' });
    const pedro = await accountId('pedro');
    expect(
      await research.authenticate({
        authorization: `Bearer ${current.token}`,
        address: '192.0.2.10',
      }),
    ).toMatchObject({ accountId: pedro });
    expect(
      await failure(
        research.authenticate({ authorization: `Bearer ${old.token}`, address: '192.0.2.10' }),
      ),
    ).toEqual({ status: 401, code: 'unauthenticated' });
    // Quien tiene la contraseña del rol de la API inserta una credencial con un token suyo.
    const forged = `buoh_motor_${Buffer.alloc(32, 7).toString('base64url')}`;
    await ready(api).query(
      `INSERT INTO buoh_api.research_credentials (credential_id, account_id, token_hmac, created_at_utc)
       VALUES ($1, $2, $3, '2026-11-29T12:00:00.000Z')`,
      [nextUuid(), pedro, createHash('sha256').update(Buffer.alloc(32, 7)).digest()],
    );
    expect(
      await failure(
        research.authenticate({ authorization: `Bearer ${forged}`, address: '192.0.2.10' }),
      ),
    ).toEqual({ status: 401, code: 'unauthenticated' });
  });
});

describe('las búsquedas contra PostgreSQL (ADR-0023 §6)', () => {
  let principal: ResearchPrincipal;

  beforeAll(async () => {
    const { command, research } = services();
    const { token } = await command.createCredential({ username: 'pedro' });
    principal = await research.authenticate({
      authorization: `Bearer ${token}`,
      address: '192.0.2.10',
    });
  });

  it('los tramos de cada secuencia, de este entorno', async () => {
    const { research } = services();
    const datasets = await research.datasets();
    expect(
      datasets.sequences.map((item) => [item.sequence, item.data, item.intervals.length]),
    ).toEqual([
      ['R_100', 'ticks', 1],
      ['frxXAUUSD', 'ticks', 1],
      ['lotes_cotizaciones', 'records', 1],
      ['lotes_historia_frxxauusd', 'ticks', 1],
      ['lotes_historia_r_100', 'ticks', 1],
      ['lotes_historia_velas', 'candles', 4],
      ['lotes_horarios', 'records', 1],
      ['lotes_velas', 'candles', 1],
    ]);
    // Un dataset sin ninguna verificación, o con un solo modo, también corta el tramo.
    expect(
      datasets.sequences.find((item) => item.sequence === 'lotes_historia_velas')?.intervals,
    ).toEqual(
      [1, 2, 3, 4].map((log) => ({
        first_log: log,
        last_log: log,
        dataset_count: 1,
        from_utc: `2026-01-0${String(log)}T00:01:00.000Z`,
        to_utc: `2026-01-0${String(log)}T12:00:00.000Z`,
      })),
    );
    expect(datasets.sequences.at(-1)?.intervals).toEqual([
      {
        first_log: 1,
        last_log: 1,
        dataset_count: 1,
        from_utc: '2026-01-05T00:01:00.000Z',
        to_utc: '2026-01-06T00:00:00.000Z',
      },
    ]);
    expect(datasets.sequences[0]?.intervals).toEqual([
      {
        first_log: 1,
        last_log: 1,
        dataset_count: 1,
        from_utc: '2026-01-06T00:00:02.000Z',
        to_utc: '2026-01-11T00:00:00.000Z',
      },
    ]);
  });

  it('con sus dataset_id, solo esos, en su orden de secuencia, log y segmentos (PR 5a de ADR-0025)', async () => {
    const all = await readResearchDatasets(ready(reader), 'test');
    const some = [all.at(-1), all[0]].flatMap((item) =>
      item === undefined ? [] : [item.dataset_id],
    );
    expect(some).toHaveLength(2);
    expect(
      (await readResearchDatasets(ready(reader), 'test', some)).map((item) => item.dataset_id),
    ).toEqual(all.filter((item) => some.includes(item.dataset_id)).map((item) => item.dataset_id));
    expect(await readResearchDatasets(ready(reader), 'test', [])).toEqual([]);
    expect(await readResearchDatasets(ready(reader), 'test', null)).toEqual(all);
  });

  it('el Laboratorio da, de cada secuencia, lo publicado y hasta dónde está verificada, con buoh_api_lectura (PR 2b de ADR-0027 §9)', async () => {
    const laboratory = createResearchLaboratory({
      pool: ready(api),
      reader: ready(reader),
      environment: 'test',
      objects: researchObjects,
      clock: () => Date.parse('2026-12-05T15:00:00.000Z'),
      log: () => undefined,
    });
    const datasets = (
      await laboratory.engine({
        sessionId: nextUuid(),
        sessionSecret: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8',
        accountId: principal.accountId,
        lastActivityMs: 0,
      })
    ).datasets;
    const tramo = (
      logs: readonly [number, number],
      count: number,
      span: readonly [string, string] | null,
    ) => ({
      first_log: logs[0],
      last_log: logs[1],
      dataset_count: count,
      from_utc: span?.[0] ?? null,
      to_utc: span?.[1] ?? null,
    });
    const sequence = (
      name: string,
      data: string,
      count: number,
      span: readonly [string, string] | null,
      intervals: readonly ReturnType<typeof tramo>[],
    ) => ({
      sequence: name,
      data,
      dataset_count: count,
      from_utc: span?.[0] ?? null,
      to_utc: span?.[1] ?? null,
      intervals,
    });
    const r100 = ['2026-01-06T00:00:02.000Z', '2026-01-11T00:00:00.000Z'] as const;
    const gold = ['2026-01-05T00:00:01.000Z', '2026-01-12T00:00:00.000Z'] as const;
    const goldHistory = ['2025-12-30T00:00:00.000Z', '2026-01-05T00:00:00.000Z'] as const;
    const r100History = ['2025-12-31T00:00:00.000Z', '2026-01-06T00:00:00.000Z'] as const;
    const candles = ['2026-01-05T00:01:00.000Z', '2026-01-06T00:00:00.000Z'] as const;
    expect(datasets).toEqual({
      read_at_utc: '2026-12-05T15:00:00.000Z',
      sequences: [
        // La recomputación del log 2 falló al volver a verificarse; el log 7 es de otro entorno.
        sequence(
          'R_100',
          'ticks',
          2,
          [r100[0], '2026-01-12T00:00:00.000Z'],
          [tramo([1, 1], 1, r100)],
        ),
        sequence('frxXAUUSD', 'ticks', 1, gold, [tramo([1, 1], 1, gold)]),
        sequence('lotes_cotizaciones', 'records', 2, null, [tramo([1, 1], 2, null)]),
        sequence('lotes_historia_frxxauusd', 'ticks', 2, goldHistory, [
          tramo([1, 2], 2, goldHistory),
        ]),
        // La historia de los horarios, sin datasets: también sale, vacía.
        sequence('lotes_historia_horarios', 'records', 0, null, []),
        sequence('lotes_historia_horarios_b', 'records', 0, null, []),
        sequence('lotes_historia_r_100', 'ticks', 1, r100History, [tramo([1, 1], 1, r100History)]),
        // El segundo dataset de los logs 1 a 3, sin verificar en los dos modos, corta su tramo.
        sequence(
          'lotes_historia_velas',
          'candles',
          7,
          ['2026-01-01T00:01:00.000Z', '2026-01-04T12:00:00.000Z'],
          [1, 2, 3, 4].map((log) =>
            tramo([log, log], 1, [
              `2026-01-0${String(log)}T00:01:00.000Z`,
              `2026-01-0${String(log)}T12:00:00.000Z`,
            ]),
          ),
        ),
        sequence('lotes_horarios', 'records', 3, null, [tramo([1, 2], 3, null)]),
        sequence('lotes_velas', 'candles', 1, candles, [tramo([1, 1], 1, candles)]),
      ],
    });
  });

  it('la selección da el conjunto que registraría la búsqueda, sin registrar nada (PR 1a de ADR-0033 §9)', async () => {
    const { research } = services();
    const spec = specOf(1);
    const before = (await researchAudit()).length;
    const queryOf = (from: ResearchSearchSpec) => ({
      market: { symbol: from.market.symbol, data: from.market.data },
      period: from.period,
      series: from.series.map(({ symbol, sequences }) => ({ symbol, sequences })),
    });
    const selection = await research.selectDatasets({ query: queryOf(spec) });
    expect(researchDatasetSelectionSchema.parse(selection)).toEqual(selection);
    // El mismo conjunto que registra la búsqueda de la semilla 1 en la prueba siguiente.
    const set = {
      schema_version: '1.0.0' as const,
      series: [
        { sequence: 'R_100', dataset_ids: [ids['R2']] },
        { sequence: 'frxXAUUSD', dataset_ids: [ids['L1']] },
        { sequence: 'lotes_cotizaciones', dataset_ids: [ids['Q1'], ids['Q2']] },
        { sequence: 'lotes_historia_frxxauusd', dataset_ids: [ids['H1'], ids['H2']] },
        { sequence: 'lotes_historia_r_100', dataset_ids: [ids['R1']] },
        { sequence: 'lotes_horarios', dataset_ids: [ids['S1'], ids['S2'], ids['S3']] },
      ],
    };
    expect(selection.dataset_set).toEqual(set);
    expect(selection.dataset_set_id).toBe(deriveResearchDatasetSetId(set as never));
    expect(selection.datasets.map((item) => item.dataset_id)).toEqual(
      set.series.flatMap((item) => item.dataset_ids),
    );
    // Solo la serie del oro, la que pide la medición: sin las secuencias de R_100.
    const gold = await research.selectDatasets({
      query: {
        ...queryOf(spec),
        series: [{ symbol: 'frxXAUUSD', sequences: spec.series[0]?.sequences ?? [] }],
      },
    });
    expect(gold.dataset_set.series).toEqual(
      set.series.filter((item) => !['R_100', 'lotes_historia_r_100'].includes(item.sequence)),
    );
    const notCovered = await failure(
      research.selectDatasets({ query: queryOf(specOf(2, '2026-01-20T00:00:00.000Z')) }),
    );
    expect(notCovered).toBeInstanceOf(ResearchSearchRejectedError);
    expect((notCovered as ResearchSearchRejectedError).reason).toBe('datasets_not_covered');
    // Ni una búsqueda ni una entrada de auditoría: la búsqueda de la semilla 1 sigue sin registrar.
    expect(await researchAudit()).toHaveLength(before);
    expect(await research.search({ principal, searchId: deriveResearchSearchId(spec) })).toBeNull();
  });

  it('registra la búsqueda una vez, con su conjunto, sus manifiestos y su entrada de auditoría', async () => {
    const { research } = services();
    const spec = specOf(1);
    const before = (await researchAudit()).length;
    const { created, registration } = await research.register({
      principal,
      spec,
      requestId: '00000000-0000-4000-8000-000000000101',
    });
    expect(created).toBe(true);
    const set = {
      schema_version: '1.0.0',
      series: [
        { sequence: 'R_100', dataset_ids: [ids['R2']] },
        { sequence: 'frxXAUUSD', dataset_ids: [ids['L1']] },
        { sequence: 'lotes_cotizaciones', dataset_ids: [ids['Q1'], ids['Q2']] },
        { sequence: 'lotes_historia_frxxauusd', dataset_ids: [ids['H1'], ids['H2']] },
        { sequence: 'lotes_historia_r_100', dataset_ids: [ids['R1']] },
        { sequence: 'lotes_horarios', dataset_ids: [ids['S1'], ids['S2'], ids['S3']] },
      ],
    };
    expect(registration).toMatchObject({
      search_id: deriveResearchSearchId(spec),
      registered_at_utc: '2026-11-29T12:00:00.000Z',
      dataset_set_id: deriveResearchDatasetSetId(set as never),
      dataset_set: set,
    });
    // Cada manifiesto lleva su lugar en dataset_log_ranges (PR 4d2 de ADR-0023 §14).
    expect(registration.datasets[3]).toMatchObject({
      dataset_id: ids['Q2'],
      sequence: 'lotes_cotizaciones',
      log_number: 1,
      first_segment: 1,
      last_segment: 1,
    });
    expect(registration.datasets[0]).toEqual({
      dataset_id: ids['R2'],
      sequence: 'R_100',
      log_number: 1,
      first_segment: 0,
      last_segment: 0,
      manifest_key: expect.stringMatching(/^datasets\/manifests\/sha256:/u) as string,
      manifest_document_sha256: expect.stringMatching(/^[0-9a-f]{64}$/u) as string,
      manifest_object_bytes_sha256: expect.stringMatching(/^[0-9a-f]{64}$/u) as string,
    });
    const audit = await researchAudit();
    expect(audit).toHaveLength(before + 1);
    // Los UUIDv7 de la misma hora no van en orden entre servicios: se busca por su acción.
    const registered = audit.filter((event) => event.action === 'research_search_registered');
    expect(registered).toHaveLength(1);
    expect(registered[0]).toMatchObject({
      schema_version: '1.1.0',
      account_id: principal.accountId,
      actor: 'research_engine',
      action: 'research_search_registered',
      reason: 'registered',
      request_id: '00000000-0000-4000-8000-000000000101',
    });
    expect(registered[0]?.objects.map((object) => object.kind)).toEqual([
      'account',
      'research_dataset_set',
      'research_search',
    ]);

    // Con los mismos datos, la selección de sus series da el conjunto registrado (PR 1a de
    // ADR-0033 §9), sin otra entrada.
    expect(
      await research.selectDatasets({
        query: {
          market: { symbol: spec.market.symbol, data: spec.market.data },
          period: spec.period,
          series: spec.series.map(({ symbol, sequences }) => ({ symbol, sequences })),
        },
      }),
    ).toEqual({
      dataset_set_id: registration.dataset_set_id,
      dataset_set: registration.dataset_set,
      datasets: registration.datasets,
    });
    expect(await researchAudit()).toHaveLength(before + 1);

    // La misma especificación devuelve la ya registrada, sin otra entrada, aunque cambien los datos.
    await publish('lotes_horarios', 2, { published: '2026-01-12T00:00:00.000Z' });
    const again = await research.register({
      principal,
      spec,
      requestId: '00000000-0000-4000-8000-000000000102',
    });
    expect(again).toEqual({ created: false, registration });
    expect(await researchAudit()).toHaveLength(before + 1);
    expect(await research.search({ principal, searchId: registration.search_id })).toEqual({
      ...registration,
      spec,
    });
    expect(
      await research.search({
        principal: { ...principal, accountId: nextUuid() },
        searchId: registration.search_id,
      }),
    ).toBeNull();
  });

  it('unos datos que no cubren el período son search_rejected, sin registrar nada', async () => {
    const { research } = services();
    const before = (await researchAudit()).length;
    const error = await failure(
      research.register({
        principal,
        spec: specOf(2, '2026-01-20T00:00:00.000Z'),
        requestId: '00000000-0000-4000-8000-000000000103',
      }),
    );
    expect(error).toBeInstanceOf(ResearchSearchRejectedError);
    expect((error as ResearchSearchRejectedError).reason).toBe('datasets_not_covered');
    expect(await researchAudit()).toHaveLength(before);
  });

  it('como mucho 20 búsquedas por día UTC; la 21.ª es limit_reached y queda en la auditoría', async () => {
    const clock = testClock(Date.parse('2026-11-30T08:00:00.000Z'));
    // Con la puerta, las transacciones esperan a que haya dos: así las dos peticiones a la vez pasan
    // la primera cuenta antes de que ninguna registre, y solo las detiene la cuenta con el bloqueo.
    let waiting: (() => void)[] = [];
    let gate = false;
    const pool = {
      query: (text: string, values?: unknown[]) => ready(api).query(text, values),
      connect: async () => {
        if (gate) {
          await new Promise<void>((resolve) => {
            waiting.push(resolve);
            if (waiting.length === 2) {
              for (const release of waiting) {
                release();
              }
              waiting = [];
            }
          });
        }
        return ready(api).connect();
      },
    } as unknown as Pool;
    const { research } = services(clock, 'test', pool);
    for (let seed = 100; seed < 99 + RESEARCH_SEARCHES_PER_DAY; seed += 1) {
      const { created } = await research.register({
        principal,
        spec: specOf(seed),
        requestId: '00000000-0000-4000-8000-000000000104',
      });
      expect(created).toBe(true);
    }
    // Dos a la vez por la vigésima: las dos pasan la primera cuenta, y el bloqueo deja una.
    gate = true;
    const both = await Promise.all(
      [500, 501].map((seed) =>
        failure(
          research.register({
            principal,
            spec: specOf(seed),
            requestId: '00000000-0000-4000-8000-000000000108',
          }),
        ).catch((value: unknown) => value),
      ),
    );
    gate = false;
    expect(
      both.filter((value) => (value as { code?: unknown }).code === 'limit_reached'),
    ).toHaveLength(1);
    expect(
      await failure(
        research.register({
          principal,
          spec: specOf(999),
          requestId: '00000000-0000-4000-8000-000000000105',
        }),
      ),
    ).toEqual({ status: 429, code: 'limit_reached' });
    // Una ya registrada se devuelve también con el tope lleno.
    expect(
      (
        await research.register({
          principal,
          spec: specOf(100),
          requestId: '00000000-0000-4000-8000-000000000106',
        })
      ).created,
    ).toBe(false);
    await research.flushPendingRejections();
    const rejected = (await researchAudit()).filter(
      (event) => event.action === 'research_requests_rejected',
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({
      action: 'research_requests_rejected',
      reason: 'limit_reached',
      account_id: principal.accountId,
      failure_count: 2,
    });
    // Al día UTC siguiente se puede otra vez.
    clock.advance(16 * 3_600_000);
    expect(
      (
        await research.register({
          principal,
          spec: specOf(999),
          requestId: '00000000-0000-4000-8000-000000000107',
        })
      ).created,
    ).toBe(true);
  });
});

/**
 * El resumen del ejemplo para `spec`, con sus listas escritas en `buoh-investigacion` bajo
 * `location`: cada manifiesto en JCS, nombrado por su SHA-256, y sus partes, unos bytes cualesquiera
 * nombrados por el suyo, porque la API solo lee su cabecera. Con `write: false` no escribe nada.
 */
async function storedSummary(
  spec: ResearchSearchSpec,
  location: 'permanente' | 'temporal',
  write = true,
): Promise<ResearchSearchSummary> {
  const searchId = deriveResearchSearchId(spec);
  const series = [];
  for (const item of SUMMARY_EXAMPLE.series) {
    const parts: ResearchCandidateList['parts'] = [];
    for (let index = 0; index * 50_000 < item.list.row_count; index += 1) {
      const bytes = randomBytes(100 + index);
      if (write) {
        await researchObjects.putIfAbsent(
          `${location}/${sha256Hex(bytes)}`,
          bytes,
          'application/gzip',
        );
      }
      parts.push({
        part_index: index,
        row_count: Math.min(50_000, item.list.row_count - index * 50_000),
        object_sha256: sha256Hex(bytes),
        object_bytes: bytes.byteLength,
        logical_sha256: sha256Hex(`filas ${String(index)}`),
        logical_bytes: 1000,
      });
    }
    const list: ResearchCandidateList = {
      schema_version: '1.0.0',
      search_id: searchId,
      role: item.role,
      symbol: item.symbol,
      row_count: item.list.row_count,
      parts,
    };
    const text = canonicalJson(list);
    if (write) {
      await researchObjects.putIfAbsent(
        `${location}/${sha256Hex(text)}`,
        new TextEncoder().encode(text),
        'application/json',
      );
    }
    series.push({ ...item, list: { ...item.list, manifest_sha256: sha256Hex(text), location } });
  }
  return researchSearchSummarySchema.parse({
    ...structuredClone(SUMMARY_EXAMPLE),
    search_id: searchId,
    series,
  });
}

describe('los resúmenes contra PostgreSQL y el S3 local (ADR-0023 §6; PR 3c)', () => {
  let principal: ResearchPrincipal;

  beforeAll(async () => {
    const { command, research } = services();
    const { token } = await command.createCredential({ username: 'pedro' });
    principal = await research.authenticate({
      authorization: `Bearer ${token}`,
      address: '192.0.2.10',
    });
  });

  // Un día UTC después de los de las pruebas del tope, que llenan los suyos.
  const register = async (seed: number) => {
    const { research } = services(testClock(Date.parse('2026-12-02T08:00:00.000Z')));
    const spec = specOf(seed);
    await research.register({ principal, spec, requestId: '00000000-0000-4000-8000-000000000201' });
    return spec;
  };
  const reason = (promise: Promise<unknown>) =>
    promise.then(
      () => 'aceptado',
      (error: unknown) =>
        error instanceof ResearchSummaryRejectedError
          ? error.reason
          : error instanceof ApiRequestError
            ? error.failure.code
            : (error as Error).name,
    );

  it('registra el resumen una vez, con su entrada de auditoría; el mismo devuelve el registrado', async () => {
    const spec = await register(300);
    const searchId = deriveResearchSearchId(spec);
    const summary = await storedSummary(spec, 'permanente');
    const clock = testClock(Date.parse('2026-12-01T09:00:00.000Z'));
    const { research } = services(clock);
    const before = (await researchAudit()).length;
    const summaryId = `sha256:${sha256(canonicalJson(summary))}`;
    // Sin su resumen, el motor no lee ninguno (PR 4a de ADR-0033 §9).
    expect(await research.summary({ principal, searchId })).toBeNull();
    expect(
      await research.summarize({
        principal,
        searchId,
        summary,
        requestId: '00000000-0000-4000-8000-000000000202',
      }),
    ).toEqual({
      created: true,
      registration: {
        search_id: searchId,
        summary_id: summaryId,
        summarized_at_utc: '2026-12-01T09:00:00.000Z',
      },
    });
    const audit = await researchAudit();
    expect(audit).toHaveLength(before + 1);
    const summarized = audit.filter((event) => event.action === 'research_search_summarized');
    expect(summarized).toHaveLength(1);
    expect(summarized[0]).toMatchObject({
      schema_version: '1.1.0',
      occurred_at_utc: '2026-12-01T09:00:00.000Z',
      account_id: principal.accountId,
      actor: 'research_engine',
      reason: 'completed',
      request_id: '00000000-0000-4000-8000-000000000202',
    });
    expect(summarized[0]?.objects).toEqual([
      { kind: 'account', id: principal.accountId },
      { kind: 'research_search', id: searchId },
      { kind: 'research_search_summary', id: summaryId },
    ]);
    const { rows } = await ready(admin).query<{ summary_jcs: string; credential_id: string }>(
      'SELECT summary_jcs, credential_id FROM buoh_api.research_search_summaries WHERE search_id = $1',
      [searchId],
    );
    expect(rows).toEqual([
      { summary_jcs: canonicalJson(summary), credential_id: principal.credentialId },
    ]);
    // El registrado, con el mismo JCS, sin ninguna entrada de auditoría.
    const read = await research.summary({ principal, searchId });
    expect(read === null ? null : canonicalJson(read)).toBe(canonicalJson(summary));
    expect(await research.summary({ principal, searchId: `sha256:${'0'.repeat(64)}` })).toBeNull();
    expect(await researchAudit()).toHaveLength(before + 1);

    // El mismo resumen, más tarde y sin el token: el registrado, sin otra entrada ni leer R2.
    clock.advance(60_000);
    expect(
      await services(clock, 'test', ready(api), null).research.summarize({
        principal,
        searchId,
        summary,
        requestId: '00000000-0000-4000-8000-000000000203',
      }),
    ).toEqual({
      created: false,
      registration: {
        search_id: searchId,
        summary_id: summaryId,
        summarized_at_utc: '2026-12-01T09:00:00.000Z',
      },
    });
    // Otro resumen de la misma búsqueda: ya tiene uno.
    expect(
      await reason(
        research.summarize({
          principal,
          searchId,
          summary: { ...summary, outcome: 'interrupted' },
          requestId: '00000000-0000-4000-8000-000000000204',
        }),
      ),
    ).toBe('already_summarized');
    expect(await researchAudit()).toHaveLength(before + 1);
  });

  it('sin la búsqueda en la cuenta, null; uno que no es de su búsqueda, sin el token o sin sus listas, se rechaza sin registrar nada', async () => {
    const spec = await register(301);
    const searchId = deriveResearchSearchId(spec);
    const other = deriveResearchSearchId(await register(302));
    const { research } = services();
    const before = (await researchAudit()).length;
    const summary = await storedSummary(spec, 'temporal');
    const call = (value: ResearchSearchSummary, input: { searchId?: string } = {}) =>
      research.summarize({
        principal,
        searchId: input.searchId ?? searchId,
        summary: value,
        requestId: '00000000-0000-4000-8000-000000000205',
      });
    expect(
      await research.summarize({
        principal: { ...principal, accountId: await accountId('lara') },
        searchId,
        summary,
        requestId: '00000000-0000-4000-8000-000000000205',
      }),
    ).toBeNull();
    expect(await call(summary, { searchId: `sha256:${'0'.repeat(64)}` })).toBeNull();
    // De otra búsqueda registrada, o de otra versión del motor.
    expect(await reason(call(summary, { searchId: other }))).toBe('summary_mismatch');
    expect(
      await reason(
        call({ ...summary, environment: { ...summary.environment, engine_version: '9.9.9' } }),
      ),
    ).toBe('summary_mismatch');
    // Sin el token api-investigacion.
    expect(
      await reason(
        services(testClock(), 'test', ready(api), null).research.summarize({
          principal,
          searchId,
          summary,
          requestId: '00000000-0000-4000-8000-000000000205',
        }),
      ),
    ).toBe('not_ready');
    // Las listas en otro prefijo, o sin escribir.
    const elsewhere = researchSearchSummarySchema.parse({
      ...summary,
      series: summary.series.map((item) => ({
        ...item,
        list: { ...item.list, location: 'permanente' },
      })),
    });
    expect(await reason(call(elsewhere))).toBe('list_missing');
    expect(await reason(call(await storedSummary(spec, 'temporal', false)))).toBe('list_missing');
    expect(await researchAudit()).toHaveLength(before);
    const { rows } = await ready(admin).query<{ n: number }>(
      'SELECT count(*)::int AS n FROM buoh_api.research_search_summaries WHERE search_id = $1',
      [searchId],
    );
    expect(rows[0]?.n).toBe(0);
    // Con sus listas, sí.
    expect((await call(summary))?.created).toBe(true);
  });

  it('dos resúmenes a la vez de la misma búsqueda: uno se registra y el otro ve el registrado dentro de la transacción', async () => {
    // Con la puerta, las dos transacciones esperan a que haya dos: así las dos pasan la primera
    // búsqueda del resumen, sin bloqueo, y solo las ordena el bloqueo de la cuenta.
    let waiting: (() => void)[] = [];
    const pool = {
      query: (text: string, values?: unknown[]) => ready(api).query(text, values),
      connect: async () => {
        await new Promise<void>((resolve) => {
          waiting.push(resolve);
          if (waiting.length === 2) {
            for (const release of waiting) {
              release();
            }
            waiting = [];
          }
        });
        return ready(api).connect();
      },
    } as unknown as Pool;
    const { research } = services(testClock(), 'test', pool);
    const both = async (first: ResearchSearchSummary, second: ResearchSearchSummary) => {
      const searchId = first.search_id;
      return Promise.all(
        [first, second].map((summary) =>
          reason(
            research
              .summarize({
                principal,
                searchId,
                summary,
                requestId: '00000000-0000-4000-8000-000000000207',
              })
              .then((result) => {
                if (result?.created === true) {
                  throw new Error('created');
                }
                return result;
              }),
          ),
        ),
      );
    };
    const before = (await researchAudit()).length;
    const same = await storedSummary(await register(304), 'temporal');
    const sameResults = await both(same, same);
    expect(sameResults.sort()).toEqual(['Error', 'aceptado']);
    const other = await storedSummary(await register(305), 'temporal');
    const otherResults = await both(other, { ...other, outcome: 'interrupted' });
    expect(otherResults.sort()).toEqual(['Error', 'already_summarized']);
    // Dos registros de búsqueda y dos resúmenes, uno por búsqueda.
    expect(await researchAudit()).toHaveLength(before + 4);
  });

  it('una parte que falta en R2 es part_missing, leyendo solo su cabecera', async () => {
    const spec = await register(303);
    const summary = await storedSummary(spec, 'temporal');
    const [market, ...controls] = summary.series;
    if (market === undefined) {
      throw new TypeError('El ejemplo tiene la serie del mercado.');
    }
    // Un manifiesto de la serie del mercado cuya parte no existe.
    const text = canonicalJson({
      schema_version: '1.0.0',
      search_id: deriveResearchSearchId(spec),
      role: 'market',
      symbol: market.symbol,
      row_count: 1,
      parts: [
        {
          part_index: 0,
          row_count: 1,
          object_sha256: sha256Hex('una parte que nadie escribió'),
          object_bytes: 10,
          logical_sha256: sha256Hex('filas'),
          logical_bytes: 10,
        },
      ],
    });
    await researchObjects.putIfAbsent(
      `temporal/${sha256Hex(text)}`,
      new TextEncoder().encode(text),
      'application/json',
    );
    const missing = researchSearchSummarySchema.parse({
      ...summary,
      series: [
        {
          ...market,
          evaluated: { random: 1, evolutionary: 0, optuna: 0 },
          duplicates: 0,
          validation_measurements: 0,
          filters: [],
          list: { ...market.list, manifest_sha256: sha256Hex(text), row_count: 1 },
          statistics: {
            train: { count: 1, sum_micros: '0', sum_squares_micros: '0' },
            validation: { count: 0, sum_micros: '0', sum_squares_micros: '0' },
          },
        },
        ...controls,
      ],
      finalists: [],
    });
    expect(
      await reason(
        services().research.summarize({
          principal,
          searchId: deriveResearchSearchId(spec),
          summary: missing,
          requestId: '00000000-0000-4000-8000-000000000206',
        }),
      ),
    ).toBe('part_missing');
  });
});

const BACKTEST_EXAMPLE = JSON.parse(
  readFileSync(
    new URL('../../../packages/contracts/test/fixtures/backtest-contracts.json', import.meta.url),
    'utf8',
  ),
) as { spec: BacktestSpec; result: BacktestResult; failed: BacktestResult };

describe('las repeticiones contra PostgreSQL y el S3 local (ADR-0024 §10; PR 5a)', () => {
  let principal: ResearchPrincipal;

  beforeAll(async () => {
    const { command, research } = services();
    const { token } = await command.createCredential({ username: 'pedro' });
    principal = await research.authenticate({
      authorization: `Bearer ${token}`,
      address: '192.0.2.10',
    });
  });

  const reason = (promise: Promise<unknown>) =>
    promise.then(
      (value) => (value === null ? 'null' : 'aceptado'),
      (error: unknown) =>
        error instanceof ResearchBacktestRejectedError
          ? error.reason
          : error instanceof ApiRequestError
            ? error.failure.code
            : (error as Error).name,
    );

  /** Una búsqueda registrada, con su resumen si `summarized`, en un día que no llenan las demás. */
  const searchOf = async (seed: number, summarized = true) => {
    const { research } = services(testClock(Date.parse('2026-12-03T08:00:00.000Z')));
    const spec = specOf(seed);
    const { registration } = await research.register({
      principal,
      spec,
      requestId: '00000000-0000-4000-8000-000000000301',
    });
    if (summarized) {
      await research.summarize({
        principal,
        searchId: registration.search_id,
        summary: await storedSummary(spec, 'permanente'),
        requestId: '00000000-0000-4000-8000-000000000302',
      });
    }
    return { spec, registration };
  };

  /**
   * La repetición de la finalista del ejemplo en el entrenamiento de la búsqueda, con su serie del
   * mercado: su `BacktestSpec`, su resultado y sus partes en `permanente/`, salvo con `write: false`.
   */
  const storedBacktest = async (
    search: Awaited<ReturnType<typeof searchOf>>,
    options: {
      readonly failed?: boolean;
      readonly write?: boolean;
      readonly window?: 'train' | 'validation';
    } = {},
  ) => {
    const [market] = search.registration.dataset_set.series;
    const window = search.spec.windows[options.window ?? 'train'];
    const spec = backtestSpecSchema.parse({
      ...BACKTEST_EXAMPLE.spec,
      strategy_version_id: SUMMARY_EXAMPLE.finalists[0]?.strategy_version_id,
      series: [market],
      indicators_from_utc: search.spec.period.from_utc,
      window_from_utc: window.from_utc,
      // Uno distinto por búsqueda: un BacktestSpec no nombra su búsqueda, y la definición de una
      // finalista real sí, por su origen (ADR-0022 §1).
      window_to_utc: new Date(
        Date.parse(window.to_utc) - Number(search.spec.seed) * 1000,
      ).toISOString(),
    });
    const backtestId = deriveBacktestId(spec);
    const result = backtestResultSchema.parse({
      ...(options.failed === true ? BACKTEST_EXAMPLE.failed : BACKTEST_EXAMPLE.result),
      backtest_id: backtestId,
    });
    const specText = canonicalJson(spec);
    const resultText = canonicalJson(result);
    if (options.write !== false) {
      const encoder = new TextEncoder();
      await researchObjects.putIfAbsent(
        `permanente/${sha256Hex(specText)}`,
        encoder.encode(specText),
        'application/json',
      );
      await researchObjects.putIfAbsent(
        `permanente/${sha256Hex(resultText)}`,
        encoder.encode(resultText),
        'application/json',
      );
      // La API solo lee la cabecera de cada parte: unos bytes del tamaño de su manifiesto.
      for (const part of result.parts) {
        await researchObjects.putIfAbsent(
          `permanente/${part.object_sha256}`,
          randomBytes(part.object_bytes),
          'application/gzip',
        );
      }
    }
    return {
      spec,
      result,
      body: {
        search_id: search.registration.search_id,
        backtest_id: backtestId,
        result_sha256: sha256Hex(resultText),
        parity: options.failed === true ? ('not_compared' as const) : ('match' as const),
      },
    };
  };

  it('registra la repetición una vez, con su entrada de auditoría 1.2.0; la misma devuelve la registrada', async () => {
    const search = await searchOf(400);
    const { spec, result, body } = await storedBacktest(search);
    const clock = testClock(Date.parse('2026-12-05T09:00:00.000Z'));
    const { research } = services(clock);
    const before = (await researchAudit()).length;
    const registration = {
      search_id: body.search_id,
      backtest_id: body.backtest_id,
      result_sha256: body.result_sha256,
      window: 'train',
      variant: null,
      status: 'completed',
      parity: 'match',
      registered_at_utc: '2026-12-05T09:00:00.000Z',
    };
    expect(
      await research.registerBacktest({
        principal,
        backtest: body,
        requestId: '00000000-0000-4000-8000-000000000303',
      }),
    ).toEqual({ created: true, registration });
    const audit = await researchAudit();
    expect(audit).toHaveLength(before + 1);
    const registered = audit.filter((event) => event.action === 'research_backtest_registered');
    expect(registered).toHaveLength(1);
    expect(registered[0]).toMatchObject({
      schema_version: '1.2.0',
      occurred_at_utc: '2026-12-05T09:00:00.000Z',
      account_id: principal.accountId,
      actor: 'research_engine',
      reason: 'completed',
      request_id: '00000000-0000-4000-8000-000000000303',
    });
    expect(registered[0]?.objects).toEqual([
      { kind: 'account', id: principal.accountId },
      { kind: 'research_backtest', id: body.backtest_id },
      { kind: 'research_backtest_result', id: `sha256:${body.result_sha256}` },
      { kind: 'research_search', id: body.search_id },
      { kind: 'strategy_version', id: spec.strategy_version_id },
    ]);
    const { rows } = await ready(admin).query(
      `SELECT credential_id, strategy_version_id, window_role, variant, result_logical_sha256,
              status, error_code, parity
         FROM buoh_api.research_backtests WHERE backtest_id = $1`,
      [body.backtest_id],
    );
    expect(rows).toEqual([
      {
        credential_id: principal.credentialId,
        strategy_version_id: spec.strategy_version_id,
        window_role: 'train',
        variant: null,
        result_logical_sha256: deriveBacktestResultLogicalSha256(result),
        status: 'completed',
        error_code: null,
        parity: 'match',
      },
    ]);

    // La misma, más tarde y sin el token: la registrada, sin otra entrada ni leer R2.
    clock.advance(60_000);
    expect(
      await services(clock, 'test', ready(api), null).research.registerBacktest({
        principal,
        backtest: body,
        requestId: '00000000-0000-4000-8000-000000000304',
      }),
    ).toEqual({ created: false, registration });
    // El mismo backtest con otra paridad: ya está registrado.
    expect(
      await reason(
        research.registerBacktest({
          principal,
          backtest: { ...body, parity: 'mismatch' },
          requestId: '00000000-0000-4000-8000-000000000305',
        }),
      ),
    ).toBe('already_registered');
    // O con otro resultado.
    expect(
      await reason(
        research.registerBacktest({
          principal,
          backtest: { ...body, result_sha256: 'b'.repeat(64) },
          requestId: '00000000-0000-4000-8000-000000000309',
        }),
      ),
    ).toBe('already_registered');
    expect(await researchAudit()).toHaveLength(before + 1);
  });

  it('uno fallido se registra con su código y sin paridad', async () => {
    const search = await searchOf(401);
    const { body } = await storedBacktest(search, { failed: true });
    const { research } = services(testClock(Date.parse('2026-12-05T10:00:00.000Z')));
    expect(
      await research.registerBacktest({
        principal,
        backtest: body,
        requestId: '00000000-0000-4000-8000-000000000306',
      }),
    ).toMatchObject({ created: true, registration: { status: 'failed', parity: 'not_compared' } });
    const { rows } = await ready(admin).query(
      'SELECT status, error_code FROM buoh_api.research_backtests WHERE backtest_id = $1',
      [body.backtest_id],
    );
    expect(rows).toEqual([{ status: 'failed', error_code: 'interrupted' }]);
  });

  it('el Laboratorio da las repeticiones de cada búsqueda de 10 en 10 y cada una con lo suyo de permanente/ (ADR-0032 §5)', async () => {
    const at = (iso: string) => services(testClock(Date.parse(iso))).research;
    const paged = await searchOf(410);
    const other = await searchOf(411);
    const stored = [
      await storedBacktest(paged),
      await storedBacktest(paged, { window: 'validation' }),
      await storedBacktest(other, { failed: true }),
    ];
    // Las dos de la primera búsqueda con la misma hora; la fallida, de la otra, después.
    for (const [index, item] of stored.entries()) {
      await at(
        index < 2 ? '2026-12-05T11:00:00.000Z' : '2026-12-05T12:00:00.000Z',
      ).registerBacktest({
        principal,
        backtest: item.body,
        requestId: `00000000-0000-4000-8000-00000000031${String(index)}`,
      });
    }
    const laboratory = createResearchLaboratory({
      pool: ready(api),
      reader: ready(reader),
      environment: 'test',
      objects: researchObjects,
      clock: () => Date.parse('2026-12-05T15:00:00.000Z'),
      log: () => undefined,
    });
    const session = (accountId: string): AuthenticatedSession => ({
      sessionId: nextUuid(),
      sessionSecret: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8',
      accountId,
      lastActivityMs: 0,
    });
    const own = session(principal.accountId);
    const searchId = paged.registration.search_id;
    const listed = laboratorySearchBacktestsSchema.parse(
      await laboratory.searchBacktests(own, searchId, 1),
    );
    expect(listed).toMatchObject({
      search_id: searchId,
      page: 1,
      page_count: 1,
      backtest_count: 2,
    });
    // Con la misma hora, de la identidad mayor a la menor, y solo las de la búsqueda.
    expect(listed.backtests.map((item) => item.backtest_id)).toEqual(
      [stored[0], stored[1]]
        .map((item) => item?.body.backtest_id)
        .sort()
        .reverse(),
    );
    // Una página después de la última va vacía, con sus totales.
    expect(await laboratory.searchBacktests(own, searchId, 2)).toEqual({
      search_id: searchId,
      page: 2,
      page_count: 1,
      backtest_count: 2,
      backtests: [],
    });
    const failed = stored[2]?.body;
    expect(
      laboratorySearchBacktestsSchema.parse(
        await laboratory.searchBacktests(own, other.registration.search_id, 1),
      ).backtests,
    ).toMatchObject([
      {
        backtest_id: failed?.backtest_id,
        status: 'failed',
        error_code: 'interrupted',
        parity: 'not_compared',
        registered_at_utc: '2026-12-05T12:00:00.000Z',
      },
    ]);
    // Una búsqueda de la cuenta sin repeticiones tiene una página vacía.
    const empty = await searchOf(413);
    expect(await laboratory.searchBacktests(own, empty.registration.search_id, 1)).toEqual({
      search_id: empty.registration.search_id,
      page: 1,
      page_count: 1,
      backtest_count: 0,
      backtests: [],
    });
    const first = stored[0];
    expect(
      laboratoryBacktestSchema.parse(await laboratory.backtest(own, first?.body.backtest_id ?? '')),
    ).toEqual({
      backtest: {
        backtest_id: first?.body.backtest_id,
        search_id: first?.body.search_id,
        confirmation_id: null,
        strategy_version_id: first?.spec.strategy_version_id,
        window: 'train',
        variant: null,
        status: 'completed',
        error_code: null,
        parity: 'match',
        result_sha256: first?.body.result_sha256,
        registered_at_utc: '2026-12-05T11:00:00.000Z',
      },
      spec: first?.spec,
      result: first?.result,
    });
    // Otra cuenta no ve la búsqueda ni sus repeticiones.
    const stranger = session(nextUuid());
    expect(await laboratory.searchBacktests(stranger, searchId, 1)).toBeNull();
    expect(await laboratory.backtest(stranger, first?.body.backtest_id ?? '')).toBeNull();
  });

  it('las páginas de las repeticiones de una búsqueda en PostgreSQL: 21, con dos a la misma hora en cada borde de página, y 10 justas (ADR-0032 §5)', async () => {
    const laboratory = createResearchLaboratory({
      pool: ready(api),
      reader: ready(reader),
      environment: 'test',
      objects: researchObjects,
      clock: () => Date.parse('2026-12-05T15:00:00.000Z'),
      log: () => undefined,
    });
    const own: AuthenticatedSession = {
      sessionId: nextUuid(),
      sessionSecret: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8',
      accountId: principal.accountId,
      lastActivityMs: 0,
    };
    const hex = (text: string) => createHash('sha256').update(text).digest('hex');
    /**
     * `count` filas de la búsqueda, insertadas en un orden que no es el de la lista: la hora baja un
     * segundo cada dos filas, desde la segunda, así que las filas 9 y 10 (el borde de las páginas 1 y
     * 2) y las 19 y 20 tienen la misma hora; a igual hora decide la identidad, que es un hash.
     */
    const insertRows = async (searchId: string, count: number) => {
      const rows = Array.from({ length: count }, (_, index) => ({
        backtestId: `sha256:${hex(`${searchId} ${String(index)}`)}`,
        registeredAtUtc: new Date(
          Date.parse('2026-12-05T13:00:00.000Z') - Math.floor((index + 1) / 2) * 1000,
        ).toISOString(),
      }));
      for (const row of rows) {
        await insertResearchBacktest(ready(admin), {
          accountId: principal.accountId,
          credentialId: principal.credentialId,
          backtestId: row.backtestId,
          searchId,
          confirmationId: null,
          strategyVersionId: `sha256:${hex(`versión ${row.backtestId}`)}`,
          window: 'train',
          variant: null,
          resultSha256: hex(`resultado ${row.backtestId}`),
          resultLogicalSha256: hex(`lógico ${row.backtestId}`),
          status: 'completed',
          errorCode: null,
          parity: 'match',
          registeredAtUtc: row.registeredAtUtc,
        });
      }
      return [...rows]
        .sort((a, b) =>
          a.registeredAtUtc !== b.registeredAtUtc
            ? a.registeredAtUtc < b.registeredAtUtc
              ? 1
              : -1
            : a.backtestId < b.backtestId
              ? 1
              : -1,
        )
        .map((row) => row.backtestId);
    };
    const pageIds = async (searchId: string, page: number) =>
      laboratorySearchBacktestsSchema
        .parse(await laboratory.searchBacktests(own, searchId, page))
        .backtests.map((item) => item.backtest_id);

    const many = (await searchOf(414)).registration.search_id;
    const expected = await insertRows(many, 21);
    const first = laboratorySearchBacktestsSchema.parse(
      await laboratory.searchBacktests(own, many, 1),
    );
    expect(first).toMatchObject({ page: 1, page_count: 3, backtest_count: 21 });
    // Cada página sigue a la anterior, sin repetir ni saltar ninguna, también en los bordes.
    expect([
      ...first.backtests.map((item) => item.backtest_id),
      ...(await pageIds(many, 2)),
      ...(await pageIds(many, 3)),
    ]).toEqual(expected);
    expect(await pageIds(many, 3)).toHaveLength(1);
    expect(await laboratory.searchBacktests(own, many, 4)).toEqual({
      search_id: many,
      page: 4,
      page_count: 3,
      backtest_count: 21,
      backtests: [],
    });

    const exact = (await searchOf(415)).registration.search_id;
    const ten = await insertRows(exact, 10);
    expect(
      laboratorySearchBacktestsSchema.parse(await laboratory.searchBacktests(own, exact, 1)),
    ).toMatchObject({ page: 1, page_count: 1, backtest_count: 10 });
    expect(await pageIds(exact, 1)).toEqual(ten);
    expect(await pageIds(exact, 2)).toEqual([]);
  });

  it('las finalistas de una búsqueda: su repetición sobre validación, no la de entrenamiento (PR 5b de ADR-0027 §9)', async () => {
    const at = services(testClock(Date.parse('2026-12-06T11:00:00.000Z'))).research;
    const both = await searchOf(420);
    const onlyTrain = await searchOf(421);
    const validation = await storedBacktest(both, { window: 'validation' });
    let request = 330;
    for (const item of [await storedBacktest(both), validation, await storedBacktest(onlyTrain)]) {
      request += 1;
      await at.registerBacktest({
        principal,
        backtest: item.body,
        requestId: `00000000-0000-4000-8000-000000000${String(request)}`,
      });
    }
    const laboratory = createResearchLaboratory({
      pool: ready(api),
      reader: ready(reader),
      environment: 'test',
      objects: researchObjects,
      clock: () => Date.parse('2026-12-06T15:00:00.000Z'),
      log: () => undefined,
    });
    const session = (accountId: string): AuthenticatedSession => ({
      sessionId: nextUuid(),
      sessionSecret: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8',
      accountId,
      lastActivityMs: 0,
    });
    const own = session(principal.accountId);
    // La finalista del ejemplo tiene 2 operaciones: su repetición sobre validación, leída del S3
    // local, la deja fuera por pocas.
    expect(
      laboratorySearchFinalistsSchema.parse(
        await laboratory.finalists(own, both.registration.search_id),
      ),
    ).toEqual({
      search_id: both.registration.search_id,
      finalists: 1,
      eligible: 0,
      excluded: { not_registered: 0, failed: 0, mismatch: 0, unreadable: 0, few_trades: 1 },
      shown: [],
    });
    // Solo con la de entrenamiento, no tiene la suya.
    expect(await laboratory.finalists(own, onlyTrain.registration.search_id)).toMatchObject({
      finalists: 1,
      excluded: { not_registered: 1 },
    });
    // Sin resumen, o de otra cuenta, null.
    const unsummarized = await searchOf(422, false);
    expect(await laboratory.finalists(own, unsummarized.registration.search_id)).toBeNull();
    expect(await laboratory.finalists(session(nextUuid()), both.registration.search_id)).toBeNull();
  });

  it('sin la búsqueda en la cuenta, null; sin su resumen, sin el token o sin su BacktestSpec, se rechaza sin registrar nada', async () => {
    const call = (
      body: Awaited<ReturnType<typeof storedBacktest>>['body'],
      objects: ResearchObjects | null = researchObjects,
    ) =>
      services(
        testClock(Date.parse('2026-12-05T11:00:00.000Z')),
        'test',
        ready(api),
        objects,
      ).research.registerBacktest({
        principal,
        backtest: body,
        requestId: '00000000-0000-4000-8000-000000000307',
      });
    const search = await searchOf(402);
    const { body } = await storedBacktest(search, { write: false });
    expect(await reason(call({ ...body, search_id: `sha256:${'0'.repeat(64)}` }))).toBe('null');
    const unsummarized = await searchOf(403, false);
    const other = await storedBacktest(unsummarized, { write: false });
    const before = (await researchAudit()).length;
    expect(await reason(call(other.body))).toBe('search_not_summarized');
    expect(await reason(call(body, null))).toBe('not_ready');
    expect(await reason(call(body))).toBe('spec_missing');
    expect(await researchAudit()).toHaveLength(before);
    const { rows } = await ready(admin).query(
      'SELECT 1 FROM buoh_api.research_backtests WHERE search_id = ANY($1)',
      [[body.search_id, other.body.search_id]],
    );
    expect(rows).toEqual([]);
  });

  it('como mucho 500 repeticiones por día UTC; la 501.ª es limit_reached', async () => {
    const search = await searchOf(404);
    const { body } = await storedBacktest(search);
    // 500 filas del mismo día, escritas por su dueño: el límite cuenta las de la cuenta.
    await ready(admin).query(
      `INSERT INTO buoh_api.research_backtests
         (account_id, backtest_id, search_id, credential_id, strategy_version_id, window_role,
          variant, result_sha256, result_logical_sha256, status, error_code, parity,
          registered_at_utc)
       SELECT $1, 'sha256:' || encode(sha256(convert_to('limite ' || n, 'UTF8')), 'hex'), $2, $3,
              $4, 'train', NULL, $5, $5, 'completed', NULL, 'match', '2026-12-06T00:00:00.000Z'
         FROM generate_series(1, 500) AS n`,
      [
        principal.accountId,
        body.search_id,
        principal.credentialId,
        SUMMARY_EXAMPLE.finalists[0]?.strategy_version_id,
        'a'.repeat(64),
      ],
    );
    const at = (iso: string) =>
      services(testClock(Date.parse(iso))).research.registerBacktest({
        principal,
        backtest: body,
        requestId: '00000000-0000-4000-8000-000000000308',
      });
    expect(await reason(at('2026-12-06T23:59:59.999Z'))).toBe('limit_reached');
    expect(await reason(at('2026-12-07T00:00:00.000Z'))).toBe('aceptado');
  });

  it('la base no deja una paridad, una variante o un código que no corresponden, ni una búsqueda sin resumen', async () => {
    const { rows } = await ready(admin).query<Record<string, unknown>>(
      'SELECT * FROM buoh_api.research_backtests ORDER BY registered_at_utc LIMIT 1',
    );
    const row = rows[0] ?? {};
    const insert = (changes: Record<string, unknown>) => {
      const values = { ...row, backtest_id: `sha256:${'9'.repeat(64)}`, ...changes };
      const columns = Object.keys(values);
      return ready(api)
        .query(
          `INSERT INTO buoh_api.research_backtests (${columns.join(', ')})
           VALUES (${columns.map((_, index) => `$${String(index + 1)}`).join(', ')})`,
          Object.values(values),
        )
        .then(
          () => null,
          (error: unknown) => String((error as { code?: unknown }).code),
        );
    };
    expect(await insert({ parity: 'not_compared' })).toBe('23514');
    expect(await insert({ variant: 'latency_0', parity: 'not_compared' })).toBe('23514');
    expect(await insert({ variant: 'latency_0', window_role: 'validation' })).toBe('23514');
    expect(await insert({ status: 'failed' })).toBe('23514');
    expect(await insert({ error_code: 'timeout' })).toBe('23514');
    expect(await insert({ result_sha256: `sha256:${'a'.repeat(64)}` })).toBe('23514');
    const unsummarized = await searchOf(405, false);
    expect(await insert({ search_id: unsummarized.registration.search_id })).toBe('23503');
    expect(await insert({ account_id: await accountId('lara') })).toBe('23503');
  });
});

describe('las tablas del motor son append-only (ADR-0019 §7)', () => {
  it('cada tabla nueva tiene filas, para que los triggers de fila se prueben', async () => {
    for (const table of Object.keys(NEW_TABLES)) {
      const { rows } = await ready(admin).query<{ n: number }>(
        `SELECT count(*)::int AS n FROM buoh_api.${table}`,
      );
      expect(rows[0]?.n, table).toBeGreaterThan(0);
    }
  });

  it('con el rol de la API, UPDATE, DELETE, TRUNCATE y el DDL fallan con 42501; como su dueño, 23001', async () => {
    const state = (pool: Pool, text: string) =>
      pool.query(text).then(
        () => null,
        (error: unknown) => String((error as { code?: unknown }).code),
      );
    for (const [table, column] of Object.entries(NEW_TABLES)) {
      for (const text of [
        `UPDATE buoh_api.${table} SET ${column} = ${column}`,
        `DELETE FROM buoh_api.${table}`,
        `TRUNCATE buoh_api.${table}`,
        `ALTER TABLE buoh_api.${table} ADD COLUMN intrusa int`,
        `DROP TABLE buoh_api.${table}`,
      ]) {
        expect(await state(ready(api), text), text).toBe('42501');
      }
      for (const text of [
        `UPDATE buoh_api.${table} SET ${column} = ${column}`,
        `DELETE FROM buoh_api.${table}`,
        `TRUNCATE buoh_api.${table} CASCADE`,
      ]) {
        expect(await state(ready(admin), text), text).toBe('23001');
      }
    }
  });

  it('la base no deja que una búsqueda cite la credencial de otra cuenta', async () => {
    const { rows } = await ready(admin).query<{
      search_id: string;
      credential_id: string;
      spec_jcs: string;
      dataset_set_id: string;
      manifests_jcs: string;
    }>(
      'SELECT search_id, credential_id, spec_jcs, dataset_set_id, manifests_jcs FROM buoh_api.research_searches LIMIT 1',
    );
    const row = rows[0];
    expect(row).toBeDefined();
    const code = await ready(api)
      .query(
        `INSERT INTO buoh_api.research_searches
           (account_id, search_id, credential_id, spec_jcs, dataset_set_id, manifests_jcs,
            registered_at_utc)
         VALUES ($1, $2, $3, $4, $5, $6, '2026-11-29T12:00:00.000Z')`,
        [
          await accountId('lara'),
          row?.search_id,
          row?.credential_id,
          row?.spec_jcs,
          row?.dataset_set_id,
          row?.manifests_jcs,
        ],
      )
      .then(
        () => null,
        (error: unknown) => String((error as { code?: unknown }).code),
      );
    expect(code).toBe('23503');
  });

  it('la base no deja que un resumen cite una búsqueda o una credencial de otra cuenta, ni otra identidad que la de su JCS', async () => {
    const { rows } = await ready(admin).query<{
      account_id: string;
      search_id: string;
      credential_id: string;
      summary_id: string;
      summary_jcs: string;
    }>(
      'SELECT account_id, search_id, credential_id, summary_id, summary_jcs FROM buoh_api.research_search_summaries LIMIT 1',
    );
    const row = rows[0];
    expect(row).toBeDefined();
    const state = (values: unknown[]) =>
      ready(api)
        .query(
          `INSERT INTO buoh_api.research_search_summaries
             (account_id, search_id, credential_id, summary_id, summary_jcs, summarized_at_utc)
           VALUES ($1, $2, $3, $4, $5, '2026-12-01T09:00:00.000Z')`,
          values,
        )
        .then(
          () => null,
          (error: unknown) => String((error as { code?: unknown }).code),
        );
    const lara = await accountId('lara');
    expect(
      await state([lara, row?.search_id, row?.credential_id, row?.summary_id, row?.summary_jcs]),
    ).toBe('23503');
    expect(
      await state([
        row?.account_id,
        `sha256:${'0'.repeat(64)}`,
        row?.credential_id,
        row?.summary_id,
        row?.summary_jcs,
      ]),
    ).toBe('23503');
    // Uno por búsqueda.
    expect(
      await state([
        row?.account_id,
        row?.search_id,
        row?.credential_id,
        row?.summary_id,
        row?.summary_jcs,
      ]),
    ).toBe('23505');
    const { rows: free } = await ready(admin).query<{ search_id: string }>(
      `SELECT s.search_id FROM buoh_api.research_searches s
        WHERE s.account_id = $1 AND NOT EXISTS (
          SELECT 1 FROM buoh_api.research_search_summaries r
           WHERE r.account_id = s.account_id AND r.search_id = s.search_id)
        LIMIT 1`,
      [row?.account_id],
    );
    expect(
      await state([
        row?.account_id,
        free[0]?.search_id,
        row?.credential_id,
        `sha256:${'0'.repeat(64)}`,
        row?.summary_jcs,
      ]),
    ).toBe('23514');
    // La búsqueda propia, sin resumen, con la credencial de otra cuenta: la rechaza la clave de la
    // credencial, no la de la búsqueda.
    const laraCredential = nextUuid();
    await ready(admin).query(
      `INSERT INTO buoh_api.research_credentials (credential_id, account_id, token_hmac, created_at_utc)
       VALUES ($1, $2, $3, '2026-12-01T09:00:00.000Z')`,
      [laraCredential, lara, randomBytes(32)],
    );
    expect(
      await state([
        row?.account_id,
        free[0]?.search_id,
        laraCredential,
        row?.summary_id,
        row?.summary_jcs,
      ]),
    ).toBe('23503');
    // Con la credencial propia, la misma fila entra: lo que la rechazaba era la credencial.
    expect(
      await state([
        row?.account_id,
        free[0]?.search_id,
        row?.credential_id,
        row?.summary_id,
        row?.summary_jcs,
      ]),
    ).toBeNull();
  });

  it('la base comprueba la identidad de una búsqueda y de un conjunto con su JCS', async () => {
    const state = (text: string, values: unknown[]) =>
      ready(api)
        .query(text, values)
        .then(
          () => null,
          (error: unknown) => String((error as { code?: unknown }).code),
        );
    expect(
      await state(
        'INSERT INTO buoh_api.research_dataset_sets (dataset_set_id, set_jcs) VALUES ($1, $2)',
        [`sha256:${'0'.repeat(64)}`, '{}'],
      ),
    ).toBe('23514');
  });
});

describe('el Laboratorio contra PostgreSQL y el S3 local (PR 6a de ADR-0023 §14)', () => {
  const sessionOf = (id: string): AuthenticatedSession => ({
    sessionId: nextUuid(),
    sessionSecret: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8',
    accountId: id,
    lastActivityMs: 0,
  });
  const laboratory = () =>
    createResearchLaboratory({
      pool: ready(api),
      reader: ready(reader),
      environment: 'test',
      objects: researchObjects,
      clock: () => Date.parse('2026-12-05T15:00:00.000Z'),
      log: () => undefined,
    });

  it('las búsquedas de la cuenta, de la más nueva a la más vieja, con su resumen; otra cuenta no las ve', async () => {
    const { command, research } = services();
    const { token } = await command.createCredential({ username: 'pedro' });
    const principal = await research.authenticate({
      authorization: `Bearer ${token}`,
      address: '192.0.2.10',
    });
    const at = (iso: string) => services(testClock(Date.parse(iso))).research;
    const first = specOf(600);
    const second = specOf(601);
    await at('2026-12-04T08:00:00.000Z').register({
      principal,
      spec: first,
      requestId: '00000000-0000-4000-8000-000000000601',
    });
    await at('2026-12-04T09:00:00.000Z').register({
      principal,
      spec: second,
      requestId: '00000000-0000-4000-8000-000000000602',
    });
    const summary = await storedSummary(first, 'temporal');
    await at('2026-12-04T10:00:00.000Z').summarize({
      principal,
      searchId: deriveResearchSearchId(first),
      summary,
      requestId: '00000000-0000-4000-8000-000000000603',
    });

    const own = sessionOf(principal.accountId);
    const listed = laboratorySearchesSchema.parse(await laboratory().searches(own));
    const position = (spec: ResearchSearchSpec) =>
      listed.searches.findIndex((item) => item.search_id === deriveResearchSearchId(spec));
    expect(position(second)).toBeGreaterThanOrEqual(0);
    expect(position(second)).toBeLessThan(position(first));
    const { rows } = await ready(admin).query<{ count: number }>(
      'SELECT count(*)::int AS count FROM buoh_api.research_searches WHERE account_id = $1',
      [principal.accountId],
    );
    expect(listed.searches).toHaveLength(Math.min(rows[0]?.count ?? 0, LABORATORY_SEARCHES_MAX));
    expect(listed.searches[position(first)]).toEqual({
      search_id: deriveResearchSearchId(first),
      registered_at_utc: '2026-12-04T08:00:00.000Z',
      market: first.market,
      windows: first.windows,
      summary: {
        summary_id: `sha256:${sha256(canonicalJson(summary))}`,
        summarized_at_utc: '2026-12-04T10:00:00.000Z',
        outcome: summary.outcome,
        finalists: summary.finalists.length,
      },
    });
    expect(listed.searches[position(second)]?.summary).toBeNull();

    // Con la misma hora de registro, de la identidad mayor a la menor.
    const twins = [specOf(602), specOf(603)];
    for (const [index, spec] of twins.entries()) {
      await at('2026-12-04T11:00:00.000Z').register({
        principal,
        spec,
        requestId: `00000000-0000-4000-8000-00000000060${String(4 + index)}`,
      });
    }
    const tied = laboratorySearchesSchema.parse(await laboratory().searches(own));
    const twinIds = twins
      .map((spec) => deriveResearchSearchId(spec))
      .sort()
      .reverse();
    expect(tied.searches.slice(0, 2).map((item) => item.search_id)).toEqual(twinIds);
    expect(
      laboratorySearchSchema.parse(await laboratory().search(own, deriveResearchSearchId(first))),
    ).toEqual({
      search_id: deriveResearchSearchId(first),
      registered_at_utc: '2026-12-04T08:00:00.000Z',
      spec: first,
      summary: {
        summary_id: `sha256:${sha256(canonicalJson(summary))}`,
        summarized_at_utc: '2026-12-04T10:00:00.000Z',
        summary,
      },
    });

    // Una cuenta sin la credencial del motor no ve las búsquedas, el estado ni los informes.
    await enroll('lucia');
    const stranger = sessionOf(await accountId('lucia'));
    expect(await laboratory().searches(stranger)).toEqual({ searches: [], truncated: false });
    expect(await laboratory().search(stranger, deriveResearchSearchId(first))).toBeNull();
    expect((await laboratory().engine(stranger)).latest).toBeNull();
    expect((await laboratory().reports(stranger)).reports).toEqual([]);
  });

  it('el último estado y los informes, listados y leídos del S3 local', async () => {
    const { command } = services();
    await command.createCredential({ username: 'pedro' });
    const own = sessionOf(await accountId('pedro'));
    const fixture = JSON.parse(
      readFileSync(
        new URL(
          '../../../packages/contracts/test/fixtures/research-contracts.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as {
      status: Parameters<typeof canonicalJson>[0];
      report: Parameters<typeof canonicalJson>[0];
    };
    const put = async (prefix: string, document: Parameters<typeof canonicalJson>[0]) => {
      const text = canonicalJson(document);
      await researchObjects.putIfAbsent(
        prefix + sha256Hex(text),
        new TextEncoder().encode(text),
        'application/json',
      );
      return sha256Hex(text);
    };
    const statusName = await put(LABORATORY_STATUS_PREFIX, fixture.status);
    const reportName = await put(LABORATORY_REPORT_PREFIX, fixture.report);
    // Lo demás de esos prefijos no cuenta.
    await put('estado/', { otro: 'documento' });
    await put('permanente/', { otro: 'documento' });

    const engine = laboratoryEngineSchema.parse(await laboratory().engine(own));
    expect(engine.latest).toMatchObject({ object_sha256: statusName, status: fixture.status });
    const reports = laboratoryReportsSchema.parse(await laboratory().reports(own));
    expect(reports.reports.map((item) => item.object_sha256)).toEqual([reportName]);
    expect(laboratoryReportSchema.parse(await laboratory().report(own, reportName))).toEqual({
      object_sha256: reportName,
      report: fixture.report,
    });
    expect(await laboratory().report(own, 'f'.repeat(64))).toBeNull();
  });
});

describe('las carpetas de las notas contra el S3 local (PR 2 de ADR-0027 §9)', () => {
  it('listFolders da las carpetas directas del prefijo, sin sus objetos ni las de más abajo', async () => {
    const bytes = randomBytes(16);
    for (const key of [
      'notas-carpetas/2026-12-05T10/a',
      'notas-carpetas/2026-12-05T10/b',
      'notas-carpetas/2026-12-05T11/sub/c',
      'notas-carpetas/raiz',
    ]) {
      await researchObjects.putIfAbsent(key, bytes, 'application/json');
    }
    expect(await researchObjects.listFolders('notas-carpetas/', 10)).toEqual([
      'notas-carpetas/2026-12-05T10/',
      'notas-carpetas/2026-12-05T11/',
    ]);
    await expect(researchObjects.listFolders('notas-carpetas/', 1)).rejects.toSatisfy(
      (error: unknown) => error instanceof ObjectReadError && error.reason === 'too_large',
    );
    expect(await researchObjects.listFolders('notas-carpetas/2026-12-05T10/', 10)).toEqual([]);
  });
});

/** La serie de una búsqueda en velas del oro guardada por su dueño, con un dataset de velas. */
const CANDLE_DATASET = `sha256:${'c'.repeat(64)}`;
const CANDLE_SET = {
  schema_version: '1.0.0',
  series: [{ sequence: 'lotes_velas', dataset_ids: [CANDLE_DATASET] }],
};
const CANDLE_MANIFESTS = [
  {
    dataset_id: CANDLE_DATASET,
    sequence: 'lotes_velas',
    log_number: 1,
    first_segment: 0,
    last_segment: 0,
    manifest_key: `datasets/manifests/${CANDLE_DATASET}/0190/${'a'.repeat(64)}.json`,
    manifest_document_sha256: 'a'.repeat(64),
    manifest_object_bytes_sha256: 'b'.repeat(64),
  },
];

describe('las confirmaciones contra PostgreSQL y el S3 local (ADR-0033 §3 y §4; PR 3b1 de su §9)', () => {
  let principal: ResearchPrincipal;

  beforeAll(async () => {
    const { command, research } = services();
    const { token } = await command.createCredential({ username: 'pedro' });
    principal = await research.authenticate({
      authorization: `Bearer ${token}`,
      address: '192.0.2.10',
    });
  });

  /**
   * Una búsqueda del oro en velas con el período de las de ticks de estas pruebas. Su dueño la guarda
   * en PostgreSQL, con su resumen salvo con `summarized` en `false`, porque los datasets de velas de
   * las pruebas no cubren su período; y guarda en el S3 local la copia de sus listas en permanente/
   * y la versión en ticks de cada finalista en permanente/estrategias/, salvo con `objects` en
   * `false`.
   */
  const storedCandleSearch = async (
    seed: string,
    options: {
      readonly summarized?: boolean;
      readonly objects?: boolean;
      readonly toUtc?: string;
    } = {},
  ): Promise<ConfirmationFixture> => {
    const toUtc = options.toUtc ?? '2026-01-10T00:00:00.000Z';
    const fixture = confirmationFixture({
      seed,
      period: { from_utc: '2026-01-02T00:00:00.000Z', to_utc: toUtc },
      train: { from_utc: '2026-01-03T00:00:00.000Z', to_utc: '2026-01-07T00:00:00.000Z' },
      validation: { from_utc: '2026-01-07T00:00:00.000Z', to_utc: toUtc },
    });
    const setJcs = canonicalJson(CANDLE_SET);
    const setId = deriveResearchDatasetSetId(researchDatasetSetSchema.parse(CANDLE_SET));
    await ready(admin).query(
      `INSERT INTO buoh_api.research_dataset_sets (dataset_set_id, set_jcs) VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [setId, setJcs],
    );
    await ready(admin).query(
      `INSERT INTO buoh_api.research_searches
         (account_id, search_id, credential_id, spec_jcs, dataset_set_id, manifests_jcs,
          registered_at_utc)
       VALUES ($1, $2, $3, $4, $5, $6, '2026-11-20T00:00:00.000Z')`,
      [
        principal.accountId,
        fixture.searchId,
        principal.credentialId,
        canonicalJson(fixture.search),
        setId,
        canonicalJson(CANDLE_MANIFESTS),
      ],
    );
    if (options.summarized !== false) {
      await ready(admin).query(
        `INSERT INTO buoh_api.research_search_summaries
           (account_id, search_id, credential_id, summary_id, summary_jcs, summarized_at_utc)
         VALUES ($1, $2, $3, $4, $5, '2026-11-21T00:00:00.000Z')`,
        [
          principal.accountId,
          fixture.searchId,
          principal.credentialId,
          `sha256:${researchDocumentSha256(fixture.searchSummary)}`,
          canonicalJson(fixture.searchSummary),
        ],
      );
    }
    if (options.objects !== false) {
      const stored = confirmationObjects(fixture);
      for (const [key, text] of stored.bytes) {
        if (!key.startsWith('temporal/')) {
          await researchObjects.putIfAbsent(
            key,
            new TextEncoder().encode(text),
            'application/json',
          );
        }
      }
      for (const [key, size] of stored.sizes) {
        if (!key.startsWith('temporal/')) {
          await researchObjects.putIfAbsent(key, randomBytes(size), 'application/gzip');
        }
      }
    }
    return fixture;
  };
  const reason = (promise: Promise<unknown>) =>
    promise.then(
      () => 'aceptado',
      (error: unknown) =>
        error instanceof ResearchConfirmationRejectedError ||
        error instanceof ResearchSearchRejectedError
          ? error.reason
          : error instanceof ApiRequestError
            ? error.failure.code
            : (error as Error).name,
    );
  const REQUEST = '00000000-0000-4000-8000-000000000801';

  it('registra la confirmación una vez, con el conjunto de su serie de ticks y su entrada 1.6.0; la misma devuelve la registrada, y otra de su búsqueda es already_confirmed', async () => {
    const fixture = await storedCandleSearch('801');
    const clock = testClock(Date.parse('2026-12-10T08:00:00.000Z'));
    const { research } = services(clock);
    const before = (await researchAudit()).length;
    const selection = await research.selectDatasets({
      query: {
        market: { symbol: 'frxXAUUSD', data: 'ticks' },
        period: fixture.spec.period,
        series: [fixture.spec.series],
      },
    });
    const registration = {
      confirmation_id: fixture.confirmationId,
      search_id: fixture.searchId,
      registered_at_utc: '2026-12-10T08:00:00.000Z',
      ...selection,
    };
    expect(await research.confirm({ principal, spec: fixture.spec, requestId: REQUEST })).toEqual({
      created: true,
      registration,
    });
    // La serie de ticks del oro, con su historia, las cotizaciones y los horarios.
    expect(selection.dataset_set.series.map((item) => item.sequence)).toEqual(
      fixture.spec.series.sequences,
    );
    const audit = await researchAudit();
    expect(audit).toHaveLength(before + 1);
    expect(audit.at(-1)).toEqual({
      schema_version: '1.6.0',
      audit_event_id: expect.any(String) as string,
      occurred_at_utc: '2026-12-10T08:00:00.000Z',
      account_id: principal.accountId,
      actor: 'research_engine',
      action: 'research_confirmation_registered',
      reason: 'registered',
      objects: [
        { kind: 'account', id: principal.accountId },
        { kind: 'research_confirmation', id: fixture.confirmationId },
        { kind: 'research_dataset_set', id: selection.dataset_set_id },
        { kind: 'research_search', id: fixture.searchId },
      ],
      request_id: REQUEST,
    });
    const { rows } = await ready(admin).query<Record<string, string>>(
      `SELECT search_id, credential_id, spec_jcs, dataset_set_id, manifests_jcs
         FROM buoh_api.research_confirmations WHERE confirmation_id = $1`,
      [fixture.confirmationId],
    );
    expect(rows).toEqual([
      {
        search_id: fixture.searchId,
        credential_id: principal.credentialId,
        spec_jcs: canonicalJson(fixture.spec),
        dataset_set_id: selection.dataset_set_id,
        manifests_jcs: canonicalJson(selection.datasets),
      },
    ]);
    // La misma, más tarde y sin el token: la registrada, sin otra entrada ni leer R2.
    clock.advance(60_000);
    expect(
      await services(clock, 'test', ready(api), null).research.confirm({
        principal,
        spec: fixture.spec,
        requestId: REQUEST,
      }),
    ).toEqual({ created: false, registration });
    // Otra de la misma búsqueda, con otro commit del motor: la búsqueda ya tiene una.
    expect(
      await reason(
        research.confirm({
          principal,
          spec: { ...fixture.spec, engine_commit: 'f'.repeat(40) },
          requestId: REQUEST,
        }),
      ),
    ).toBe('already_confirmed');
    expect(await researchAudit()).toHaveLength(before + 1);
  });

  it('sin la búsqueda en la cuenta, null; sin su resumen, sin su copia en permanente/, sin el token o sin los ticks del período, se rechaza sin registrar nada', async () => {
    const { research } = services(testClock(Date.parse('2026-12-11T08:00:00.000Z')));
    const before = (await researchAudit()).length;
    const confirm = (spec: ConfirmationFixture['spec'], objects = true) =>
      services(
        testClock(Date.parse('2026-12-11T08:00:00.000Z')),
        'test',
        ready(api),
        objects ? researchObjects : null,
      ).research.confirm({
        principal,
        spec,
        requestId: REQUEST,
      });
    const unknown = confirmationFixture({ seed: '802' });
    expect(
      await research.confirm({ principal, spec: unknown.spec, requestId: REQUEST }),
    ).toBeNull();
    const unsummarized = await storedCandleSearch('803', { summarized: false });
    expect(await reason(confirm(unsummarized.spec))).toBe('search_not_summarized');
    const unstored = await storedCandleSearch('804', { objects: false });
    expect(await reason(confirm(unstored.spec))).toBe('list_missing');
    expect(await reason(confirm(unstored.spec, false))).toBe('not_ready');
    const mismatched = await storedCandleSearch('805');
    expect(
      await reason(
        confirm({ ...mismatched.spec, execution: { ...mismatched.spec.execution, latency_ms: 0 } }),
      ),
    ).toBe('confirmation_mismatch');
    // Los ticks de las pruebas llegan al 2026-01-12: una búsqueda hasta el 20 no está cubierta.
    const uncovered = await storedCandleSearch('806', { toUtc: '2026-01-20T00:00:00.000Z' });
    expect(await reason(confirm(uncovered.spec))).toBe('datasets_not_covered');
    expect(await researchAudit()).toHaveLength(before);
    const { rows } = await ready(admin).query(
      'SELECT 1 FROM buoh_api.research_confirmations WHERE search_id = ANY($1)',
      [[unsummarized.searchId, unstored.searchId, mismatched.searchId, uncovered.searchId]],
    );
    expect(rows).toEqual([]);
  });

  it('registra el resumen una vez, con sus estadísticos comprobados y su entrada 1.6.0; el mismo devuelve el registrado y otro es already_summarized', async () => {
    const fixture = await storedCandleSearch('811');
    const clock = testClock(Date.parse('2026-12-12T08:00:00.000Z'));
    const { research } = services(clock);
    await research.confirm({ principal, spec: fixture.spec, requestId: REQUEST });
    clock.advance(3_600_000);
    const before = (await researchAudit()).length;
    const summaryId = `sha256:${researchDocumentSha256(fixture.summary)}`;
    const registration = {
      confirmation_id: fixture.confirmationId,
      summary_id: summaryId,
      summarized_at_utc: '2026-12-12T09:00:00.000Z',
      statistics: 'consistent',
    };
    const summarize = (summary: ConfirmationFixture['summary'], objects = true) =>
      services(
        clock,
        'test',
        ready(api),
        objects ? researchObjects : null,
      ).research.summarizeConfirmation({
        principal,
        confirmationId: fixture.confirmationId,
        summary,
        requestId: REQUEST,
      });
    expect(await summarize(fixture.summary)).toEqual({ created: true, registration });
    const audit = await researchAudit();
    expect(audit).toHaveLength(before + 1);
    expect(audit.at(-1)).toMatchObject({
      schema_version: '1.6.0',
      occurred_at_utc: '2026-12-12T09:00:00.000Z',
      account_id: principal.accountId,
      actor: 'research_engine',
      action: 'research_confirmation_summarized',
      reason: 'completed',
      objects: [
        { kind: 'account', id: principal.accountId },
        { kind: 'research_confirmation', id: fixture.confirmationId },
        { kind: 'research_confirmation_summary', id: summaryId },
      ],
      request_id: REQUEST,
    });
    clock.advance(60_000);
    expect(await summarize(fixture.summary, false)).toEqual({ created: false, registration });
    expect(await reason(summarize({ ...fixture.summary, outcome: 'interrupted' }))).toBe(
      'already_summarized',
    );
    expect(await researchAudit()).toHaveLength(before + 1);
    const { rows } = await ready(admin).query<Record<string, string>>(
      `SELECT credential_id, summary_jcs, statistics
         FROM buoh_api.research_confirmation_summaries WHERE confirmation_id = $1`,
      [fixture.confirmationId],
    );
    expect(rows).toEqual([
      {
        credential_id: principal.credentialId,
        summary_jcs: canonicalJson(fixture.summary),
        statistics: 'consistent',
      },
    ]);
  });

  it('unos estadísticos que no son los de sus filas dejan la confirmación inconsistente; sin la confirmación, null; otra versión o sin la definición, se rechaza', async () => {
    const fixture = await storedCandleSearch('812');
    const clock = testClock(Date.parse('2026-12-13T08:00:00.000Z'));
    const { research } = services(clock);
    await research.confirm({ principal, spec: fixture.spec, requestId: REQUEST });
    const summarize = (
      summary: ConfirmationFixture['summary'],
      confirmationId = fixture.confirmationId,
    ) => research.summarizeConfirmation({ principal, confirmationId, summary, requestId: REQUEST });
    expect(await summarize(fixture.summary, `sha256:${'0'.repeat(64)}`)).toBeNull();
    const before = (await researchAudit()).length;
    expect(
      await reason(
        summarize({
          ...fixture.summary,
          environment: { ...fixture.summary.environment, engine_version: '1.2.0' },
        }),
      ),
    ).toBe('summary_mismatch');
    const swapped = structuredClone(fixture.summary);
    const [a, b] = swapped.finalists;
    if (a !== undefined && b !== undefined) {
      [a.strategy_version_id, b.strategy_version_id] = [
        b.strategy_version_id,
        a.strategy_version_id,
      ];
    }
    expect(await reason(summarize(swapped))).toBe('version_mismatch');
    const unknown = structuredClone(fixture.summary);
    const first = unknown.finalists[0];
    if (first !== undefined) first.strategy_version_id = `sha256:${'0'.repeat(64)}`;
    expect(await reason(summarize(unknown))).toBe('definition_missing');
    expect(await researchAudit()).toHaveLength(before);
    const inconsistent = structuredClone(fixture.summary);
    inconsistent.statistics.validation.sum_micros = '1';
    const result = await summarize(inconsistent);
    expect(result?.registration.statistics).toBe('inconsistent');
    expect(await researchAudit()).toHaveLength(before + 1);
  });

  it('la base no deja una confirmación sin el resumen de su búsqueda, de otra búsqueda que la de su JCS, ni dos de una búsqueda', async () => {
    const { rows } = await ready(admin).query<Record<string, unknown>>(
      'SELECT * FROM buoh_api.research_confirmations ORDER BY registered_at_utc LIMIT 1',
    );
    const row = rows[0] ?? {};
    const insert = (changes: Record<string, unknown>) => {
      const values = { ...row, ...changes };
      const columns = Object.keys(values);
      return ready(api)
        .query(
          `INSERT INTO buoh_api.research_confirmations (${columns.join(', ')})
           VALUES (${columns.map((_, index) => `$${String(index + 1)}`).join(', ')})`,
          Object.values(values),
        )
        .then(
          () => null,
          (error: unknown) => String((error as { code?: unknown }).code),
        );
    };
    const specJcs = (searchId: string) =>
      canonicalJson({
        ...(JSON.parse(String(row['spec_jcs'])) as Record<string, string>),
        search_id: searchId,
      });
    const unsummarized = await storedCandleSearch('813', { summarized: false, objects: false });
    const other = specJcs(unsummarized.searchId);
    expect(
      await insert({
        search_id: unsummarized.searchId,
        spec_jcs: other,
        confirmation_id: `sha256:${sha256(other)}`,
      }),
    ).toBe('23503');
    // Su especificación nombra otra búsqueda que su columna.
    const summarized = await storedCandleSearch('814', { objects: false });
    expect(
      await insert({
        search_id: summarized.searchId,
        spec_jcs: other,
        confirmation_id: `sha256:${sha256(other)}`,
      }),
    ).toBe('23514');
    // Con otra identidad que la de su JCS, o una segunda de la misma búsqueda.
    expect(await insert({ confirmation_id: `sha256:${'0'.repeat(64)}` })).toBe('23514');
    const second = specJcs(String(row['search_id'])).replace(
      '"engine_commit":"',
      '"engine_commit":"0',
    );
    expect(await insert({ spec_jcs: second, confirmation_id: `sha256:${sha256(second)}` })).toBe(
      '23505',
    );
    expect(await insert({ account_id: await accountId('lara') })).toBe('23503');
  });
  it('a la vez: dos confirmaciones iguales y otra de la misma búsqueda registran una, y tres resúmenes, uno, sin un error', async () => {
    const fixture = await storedCandleSearch('815');
    const clock = testClock(Date.parse('2026-12-14T08:00:00.000Z'));
    const before = (await researchAudit()).length;
    // Cada una con su servicio, como tres peticiones en paralelo, que se cruzan en la transacción.
    const confirm = (spec: ConfirmationFixture['spec']) =>
      services(clock).research.confirm({ principal, spec, requestId: REQUEST });
    const other = { ...fixture.spec, engine_commit: 'e'.repeat(40) };
    const confirmed = await Promise.allSettled([
      confirm(fixture.spec),
      confirm(fixture.spec),
      confirm(other),
    ]);
    const registered = await ready(admin).query<{ confirmation_id: string }>(
      'SELECT confirmation_id FROM buoh_api.research_confirmations WHERE search_id = $1',
      [fixture.searchId],
    );
    expect(registered.rows).toHaveLength(1);
    const winner = registered.rows[0]?.confirmation_id;
    const outcome = (result: PromiseSettledResult<unknown>) =>
      result.status === 'fulfilled'
        ? (result.value as { created: boolean }).created
          ? 'created'
          : 'existing'
        : result.reason instanceof ResearchConfirmationRejectedError
          ? result.reason.reason
          : String(result.reason);
    // La que gana se registra una vez; la misma la devuelve, y la otra es already_confirmed.
    const expected =
      winner === fixture.confirmationId
        ? [['created', 'existing'], ['already_confirmed']]
        : [['already_confirmed', 'already_confirmed'], ['created']];
    expect([
      confirmed.slice(0, 2).map(outcome).sort(),
      [outcome(confirmed[2] as PromiseSettledResult<unknown>)],
    ]).toEqual(expected);
    expect(await researchAudit()).toHaveLength(before + 1);
    // El resumen de la que ganó, sea cual sea.
    const confirmationId = winner ?? fixture.confirmationId;
    const own = { ...fixture.summary, confirmation_id: confirmationId };
    const summarize = (summary: ConfirmationFixture['summary']) =>
      services(clock).research.summarizeConfirmation({
        principal,
        confirmationId,
        summary,
        requestId: REQUEST,
      });
    const summarized = await Promise.allSettled([
      summarize(own),
      summarize(own),
      summarize({ ...own, outcome: 'interrupted' }),
    ]);
    const stored = await ready(admin).query<{ summary_jcs: string }>(
      'SELECT summary_jcs FROM buoh_api.research_confirmation_summaries WHERE confirmation_id = $1',
      [confirmationId],
    );
    expect(stored.rows).toHaveLength(1);
    const same = stored.rows[0]?.summary_jcs === canonicalJson(own);
    expect([
      summarized.slice(0, 2).map(outcome).sort(),
      [outcome(summarized[2] as PromiseSettledResult<unknown>)],
    ]).toEqual(
      same
        ? [['created', 'existing'], ['already_summarized']]
        : [['already_summarized', 'already_summarized'], ['created']],
    );
    expect(await researchAudit()).toHaveLength(before + 2);
  });

  it('sus dos tablas son append-only: con el rol de la API, 42501; como su dueño, 23001 (ADR-0019 §7)', async () => {
    const state = (pool: Pool, text: string) =>
      pool.query(text).then(
        () => null,
        (error: unknown) => String((error as { code?: unknown }).code),
      );
    for (const [table, column] of [
      ['research_confirmations', 'registered_at_utc'],
      ['research_confirmation_summaries', 'summarized_at_utc'],
    ] as const) {
      const { rows } = await ready(admin).query<{ n: number }>(
        `SELECT count(*)::int AS n FROM buoh_api.${table}`,
      );
      expect(rows[0]?.n, table).toBeGreaterThan(0);
      for (const text of [
        `UPDATE buoh_api.${table} SET ${column} = ${column}`,
        `DELETE FROM buoh_api.${table}`,
        `TRUNCATE buoh_api.${table}`,
        `ALTER TABLE buoh_api.${table} ADD COLUMN intrusa int`,
        `DROP TABLE buoh_api.${table}`,
      ]) {
        expect(await state(ready(api), text), text).toBe('42501');
      }
      for (const text of [
        `UPDATE buoh_api.${table} SET ${column} = ${column}`,
        `DELETE FROM buoh_api.${table}`,
        `TRUNCATE buoh_api.${table} CASCADE`,
      ]) {
        expect(await state(ready(admin), text), text).toBe('23001');
      }
    }
  });

  /**
   * Una búsqueda en velas con su confirmación registrada el día de `clock` y, salvo con `summarized`
   * en `false`, con su resumen, consistente (PR 3b2 de ADR-0033 §9).
   */
  const confirmedSearch = async (
    seed: string,
    clock: ReturnType<typeof testClock>,
    summarized = true,
  ) => {
    const fixture = await storedCandleSearch(seed);
    const { research } = services(clock);
    const confirmed = await research.confirm({ principal, spec: fixture.spec, requestId: REQUEST });
    if (confirmed === null) {
      throw new TypeError('La búsqueda en velas está registrada.');
    }
    if (summarized) {
      await research.summarizeConfirmation({
        principal,
        confirmationId: fixture.confirmationId,
        summary: fixture.summary,
        requestId: REQUEST,
      });
    }
    return { fixture, registration: confirmed.registration };
  };

  /**
   * La repetición de la versión en ticks de la primera finalista en el entrenamiento, con la serie
   * de ticks de su confirmación: su `BacktestSpec`, su resultado y sus partes en `permanente/`.
   */
  const storedTickBacktest = async (confirmed: Awaited<ReturnType<typeof confirmedSearch>>) => {
    const { fixture, registration } = confirmed;
    const spec = backtestSpecSchema.parse({
      ...BACKTEST_EXAMPLE.spec,
      strategy_version_id: fixture.summary.finalists[0]?.strategy_version_id,
      series: registration.dataset_set.series,
      indicators_from_utc: fixture.spec.period.from_utc,
      window_from_utc: fixture.spec.windows.train.from_utc,
      window_to_utc: fixture.spec.windows.train.to_utc,
      execution: { latency_ms: fixture.spec.execution.latency_ms, cost_scale: '1' },
    });
    const backtestId = deriveBacktestId(spec);
    const result = backtestResultSchema.parse({
      ...BACKTEST_EXAMPLE.result,
      backtest_id: backtestId,
    });
    const encoder = new TextEncoder();
    const specText = canonicalJson(spec);
    const resultText = canonicalJson(result);
    await researchObjects.putIfAbsent(
      `permanente/${sha256Hex(specText)}`,
      encoder.encode(specText),
      'application/json',
    );
    await researchObjects.putIfAbsent(
      `permanente/${sha256Hex(resultText)}`,
      encoder.encode(resultText),
      'application/json',
    );
    for (const part of result.parts) {
      await researchObjects.putIfAbsent(
        `permanente/${part.object_sha256}`,
        randomBytes(part.object_bytes),
        'application/gzip',
      );
    }
    return {
      search_id: fixture.searchId,
      confirmation_id: fixture.confirmationId,
      backtest_id: backtestId,
      result_sha256: sha256Hex(resultText),
      parity: 'match' as const,
    };
  };

  const backtestReason = (promise: Promise<unknown>) =>
    promise.then(
      (value) => (value === null ? 'null' : 'aceptado'),
      (error: unknown) =>
        error instanceof ResearchBacktestRejectedError
          ? error.reason
          : error instanceof ApiRequestError
            ? error.failure.code
            : (error as Error).name,
    );

  it('registra la repetición de una versión en ticks con su confirmación, una vez, sin que el Laboratorio la cuente en su búsqueda', async () => {
    const clock = testClock(Date.parse('2026-12-16T08:00:00.000Z'));
    const { research } = services(clock);
    const unsummarized = await confirmedSearch('851', clock, false);
    const early = await storedTickBacktest(unsummarized);
    const register = (backtest: ResearchBacktest) =>
      backtestReason(research.registerBacktest({ principal, backtest, requestId: REQUEST }));
    // Sin el resumen de la confirmación, que nombra las versiones en ticks.
    expect(await register(early)).toBe('confirmation_not_summarized');
    const confirmed = await confirmedSearch('852', clock);
    const body = await storedTickBacktest(confirmed);
    // Otra confirmación, o la de otra búsqueda: no existe para esa búsqueda.
    expect(await register({ ...body, confirmation_id: `sha256:${'9'.repeat(64)}` })).toBe('null');
    expect(await register({ ...body, confirmation_id: unsummarized.fixture.confirmationId })).toBe(
      'null',
    );
    // Sin la confirmación, la versión en ticks no es una finalista de la búsqueda en velas.
    const withoutConfirmation = {
      search_id: body.search_id,
      backtest_id: body.backtest_id,
      result_sha256: body.result_sha256,
      parity: body.parity,
    };
    expect(await register(withoutConfirmation)).toBe('not_a_finalist');
    // Un minuto después de las confirmaciones, para que su entrada sea la última.
    clock.advance(60_000);
    const before = (await researchAudit()).length;
    const registration = {
      search_id: body.search_id,
      confirmation_id: body.confirmation_id,
      backtest_id: body.backtest_id,
      result_sha256: body.result_sha256,
      window: 'train',
      variant: null,
      status: 'completed',
      parity: 'match',
      registered_at_utc: '2026-12-16T08:01:00.000Z',
    };
    expect(
      await research.registerBacktest({ principal, backtest: body, requestId: REQUEST }),
    ).toEqual({
      created: true,
      registration,
    });
    const audit = await researchAudit();
    expect(audit).toHaveLength(before + 1);
    expect(audit.at(-1)).toMatchObject({
      schema_version: '1.2.0',
      action: 'research_backtest_registered',
      reason: 'completed',
      objects: [
        { kind: 'account', id: principal.accountId },
        { kind: 'research_backtest', id: body.backtest_id },
        { kind: 'research_backtest_result', id: `sha256:${body.result_sha256}` },
        { kind: 'research_search', id: body.search_id },
        {
          kind: 'strategy_version',
          id: confirmed.fixture.summary.finalists[0]?.strategy_version_id,
        },
      ],
    });
    const { rows } = await ready(admin).query(
      `SELECT search_id, confirmation_id, strategy_version_id, window_role
         FROM buoh_api.research_backtests WHERE backtest_id = $1`,
      [body.backtest_id],
    );
    expect(rows).toEqual([
      {
        search_id: body.search_id,
        confirmation_id: body.confirmation_id,
        strategy_version_id: confirmed.fixture.summary.finalists[0]?.strategy_version_id,
        window_role: 'train',
      },
    ]);
    // La misma, más tarde y sin el token: la registrada. Sin la confirmación, already_registered.
    clock.advance(60_000);
    expect(
      await services(clock, 'test', ready(api), null).research.registerBacktest({
        principal,
        backtest: body,
        requestId: REQUEST,
      }),
    ).toEqual({ created: false, registration });
    expect(await register(withoutConfirmation)).toBe('already_registered');
    expect(await researchAudit()).toHaveLength(before + 1);
    // La sección Laboratorio no la cuenta entre las repeticiones de la búsqueda en velas: va en la
    // página de su confirmación (PR 3d2 de ADR-0033 §9).
    expect(
      await pageResearchSearchBacktests(ready(api), principal.accountId, body.search_id, 10, 0),
    ).toEqual({ found: true, count: 0, rows: [] });
    const confirmationPage = await pageResearchSearchBacktests(
      ready(api),
      principal.accountId,
      body.search_id,
      10,
      0,
      true,
    );
    expect(confirmationPage).toMatchObject({ found: true, count: 1 });
    expect(confirmationPage.rows.map((row) => [row.backtestId, row.confirmationId])).toEqual([
      [body.backtest_id, body.confirmation_id],
    ]);
    expect(
      await listResearchSearchValidations(ready(api), principal.accountId, body.search_id, 10),
    ).toEqual([]);
  });

  it('la base no deja una repetición con la confirmación de otra búsqueda ni con una confirmación sin resumen', async () => {
    const clock = testClock(Date.parse('2026-12-17T08:00:00.000Z'));
    const unsummarized = await confirmedSearch('861', clock, false);
    const summarized = await confirmedSearch('862', clock);
    const insert = (searchId: string, confirmationId: string, digit: string) =>
      ready(admin)
        .query(
          `INSERT INTO buoh_api.research_backtests
             (account_id, backtest_id, search_id, confirmation_id, credential_id,
              strategy_version_id, window_role, variant, result_sha256, result_logical_sha256,
              status, error_code, parity, registered_at_utc)
           VALUES ($1, $2, $3, $4, $5, $6, 'train', NULL, $7, $7, 'completed', NULL, 'match',
                   '2026-12-17T08:00:00.000Z')`,
          [
            principal.accountId,
            `sha256:${digit.repeat(64)}`,
            searchId,
            confirmationId,
            principal.credentialId,
            `sha256:${digit.repeat(64)}`,
            digit.repeat(64),
          ],
        )
        .then(
          () => 'aceptado',
          (error: unknown) => (error as { code?: string }).code,
        );
    expect(
      await insert(unsummarized.fixture.searchId, unsummarized.fixture.confirmationId, '7'),
    ).toBe('23503');
    expect(
      await insert(unsummarized.fixture.searchId, summarized.fixture.confirmationId, '8'),
    ).toBe('23503');
    expect(await insert(summarized.fixture.searchId, summarized.fixture.confirmationId, '9')).toBe(
      'aceptado',
    );
  });

  it('la familia de ticks del oro suma las confirmaciones con la validación solapada, y con la identidad de una confirmación da la familia unida', async () => {
    const clock = testClock(Date.parse('2026-12-18T08:00:00.000Z'));
    const { research } = services(clock);
    const confirmed = await confirmedSearch('871', clock);
    const open = await confirmedSearch('872', clock, false);
    const { registration: tick } = await research.register({
      principal,
      spec: specOf(871),
      requestId: REQUEST,
    });
    const family = await research.family({ principal, searchId: tick.search_id });
    const parsed = researchFamilyStatsSchema.parse(family);
    const [market, shuffled, r100] = parsed.series;
    expect(market?.searches).toContainEqual({
      search_id: confirmed.fixture.confirmationId,
      state: 'consistent',
      validation_finalists: 3,
      statistics: confirmed.fixture.summary.statistics,
    });
    expect(market?.searches).toContainEqual({
      search_id: open.fixture.confirmationId,
      state: 'running',
      validation_finalists: 3,
      statistics: null,
    });
    for (const series of [shuffled, r100]) {
      expect(series?.searches.map((item) => item.search_id)).not.toContain(
        confirmed.fixture.confirmationId,
      );
    }
    const union = researchConfirmationFamilySchema.parse(
      await research.family({ principal, searchId: confirmed.fixture.confirmationId }),
    );
    expect(union.search_id).toBe(confirmed.fixture.searchId);
    expect(union.candles.searches.map((item) => item.search_id)).toContain(
      confirmed.fixture.searchId,
    );
    const ticks = union.ticks.searches.map((item) => item.search_id);
    expect(ticks).toContain(tick.search_id);
    expect(ticks).toContain(confirmed.fixture.confirmationId);
    expect(ticks).toContain(open.fixture.confirmationId);
    // La serie del mercado de la familia de la búsqueda en ticks es la familia de ticks de la
    // confirmación: las dos tienen la misma validación.
    expect(union.ticks).toEqual({
      searches: market?.searches,
      validation: market?.validation,
      train: market?.train,
    });
    expect(await research.family({ principal, searchId: `sha256:${'8'.repeat(64)}` })).toBeNull();
  });

  it('las confirmaciones de la familia son las de validación solapada, con los extremos abiertos', async () => {
    const clock = testClock(Date.parse('2026-12-19T08:00:00.000Z'));
    const { fixture } = await confirmedSearch('881', clock);
    // Su validación va del 2026-01-07 al 2026-01-10.
    const ids = async (fromUtc: string, toUtc: string) =>
      (
        await listFamilyConfirmations(ready(api), {
          accountId: principal.accountId,
          fromUtc,
          toUtc,
        })
      ).map((row) => row.confirmationId);
    expect(await ids('2026-01-09T00:00:00.000Z', '2026-01-11T00:00:00.000Z')).toContain(
      fixture.confirmationId,
    );
    expect(await ids('2026-01-06T00:00:00.000Z', '2026-01-07T00:00:00.001Z')).toContain(
      fixture.confirmationId,
    );
    expect(await ids('2026-01-10T00:00:00.000Z', '2026-01-12T00:00:00.000Z')).not.toContain(
      fixture.confirmationId,
    );
    expect(await ids('2026-01-01T00:00:00.000Z', '2026-01-07T00:00:00.000Z')).not.toContain(
      fixture.confirmationId,
    );
  });

  it('otra cuenta no ve la confirmación: ni en su familia, ni como familia unida, ni en una repetición', async () => {
    const clock = testClock(Date.parse('2026-12-19T09:00:00.000Z'));
    const { research } = services(clock);
    const confirmed = await confirmedSearch('891', clock);
    const body = await storedTickBacktest(confirmed);
    const stranger: ResearchPrincipal = { ...principal, accountId: nextUuid() };
    expect(
      await listFamilyConfirmations(ready(api), {
        accountId: stranger.accountId,
        fromUtc: '2026-01-01T00:00:00.000Z',
        toUtc: '2026-01-31T00:00:00.000Z',
      }),
    ).toEqual([]);
    expect(
      await research.family({ principal: stranger, searchId: confirmed.fixture.confirmationId }),
    ).toBeNull();
    expect(
      await research.registerBacktest({ principal: stranger, backtest: body, requestId: REQUEST }),
    ).toBeNull();
    // La cuenta de la confirmación sí la tiene.
    expect(
      await listFamilyConfirmations(ready(api), {
        accountId: principal.accountId,
        fromUtc: '2026-01-01T00:00:00.000Z',
        toUtc: '2026-01-31T00:00:00.000Z',
      }),
    ).toContainEqual(expect.objectContaining({ confirmationId: confirmed.fixture.confirmationId }));
  });

  // El último: el tope cuenta las filas desde el principio del día, y las de días posteriores a los
  // de las demás pruebas las llenarían.
  it('cada confirmación cuenta en las 20 búsquedas del día UTC, y con 20 ya registradas es limit_reached', async () => {
    // Búsquedas escritas por su dueño: el tope cuenta las filas de la cuenta de cada día.
    const fill = (day: string, count: number) =>
      ready(admin).query(
        `INSERT INTO buoh_api.research_searches
           (account_id, search_id, credential_id, spec_jcs, dataset_set_id, manifests_jcs,
            registered_at_utc)
         SELECT $1, 'sha256:' || encode(sha256(convert_to($4 || n, 'UTF8')), 'hex'), $2, $4 || n,
                $3, '[]', $5
           FROM generate_series(1, $6::int) AS n`,
        [
          principal.accountId,
          principal.credentialId,
          deriveResearchDatasetSetId(researchDatasetSetSchema.parse(CANDLE_SET)),
          `tope ${day} `,
          `${day}T01:00:00.000Z`,
          count,
        ],
      );
    const confirmAt = (iso: string, spec: ConfirmationFixture['spec']) =>
      services(testClock(Date.parse(iso))).research.confirm({
        principal,
        spec,
        requestId: REQUEST,
      });
    const full = await storedCandleSearch('807');
    await fill('2026-12-20', RESEARCH_SEARCHES_PER_DAY);
    expect(await reason(confirmAt('2026-12-20T23:59:59.999Z', full.spec))).toBe('limit_reached');
    expect(await reason(confirmAt('2026-12-21T00:00:00.000Z', full.spec))).toBe('aceptado');
    // Con esa confirmación y 19 búsquedas del 2026-12-21, la búsqueda siguiente ya no cabe.
    await fill('2026-12-21', RESEARCH_SEARCHES_PER_DAY - 1);
    expect(
      await reason(
        services(testClock(Date.parse('2026-12-21T12:00:00.000Z'))).research.register({
          principal,
          spec: specOf(808),
          requestId: REQUEST,
        }),
      ),
    ).toBe('limit_reached');
  });
  it('dos confirmaciones a la vez con 19 búsquedas en el día: la transacción deja pasar una, y la otra es limit_reached', async () => {
    const first = await storedCandleSearch('816');
    const second = await storedCandleSearch('817');
    await ready(admin).query(
      `INSERT INTO buoh_api.research_searches
         (account_id, search_id, credential_id, spec_jcs, dataset_set_id, manifests_jcs,
          registered_at_utc)
       SELECT $1, 'sha256:' || encode(sha256(convert_to('carrera ' || n, 'UTF8')), 'hex'), $2,
              'carrera ' || n, $3, '[]', '2026-12-22T01:00:00.000Z'
         FROM generate_series(1, $4::int) AS n`,
      [
        principal.accountId,
        principal.credentialId,
        deriveResearchDatasetSetId(researchDatasetSetSchema.parse(CANDLE_SET)),
        RESEARCH_SEARCHES_PER_DAY - 1,
      ],
    );
    const clock = testClock(Date.parse('2026-12-22T12:00:00.000Z'));
    // Las dos pasan el tope antes de la transacción, con 19; dentro, la segunda ve ya 20.
    const results = await Promise.all(
      [first, second].map((fixture) =>
        reason(
          services(clock).research.confirm({ principal, spec: fixture.spec, requestId: REQUEST }),
        ),
      ),
    );
    expect([...results].sort()).toEqual(['aceptado', 'limit_reached']);
    const { rows } = await ready(admin).query(
      'SELECT 1 FROM buoh_api.research_confirmations WHERE search_id = ANY($1)',
      [[first.searchId, second.searchId]],
    );
    expect(rows).toHaveLength(1);
  });
});
