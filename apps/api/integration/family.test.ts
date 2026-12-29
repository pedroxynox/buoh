import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import {
  auditEventSchema,
  canonicalJson,
  deriveResearchSearchId,
  deriveResearchSearchStatisticsId,
  researchFamilyStatsSchema,
  researchSearchSpecSchema,
  researchSearchSummarySchema,
  sha256Hex,
  type AuditEvent,
  type LinkSecret,
  type ResearchCandidateList,
  type ResearchCandidateRow,
  type ResearchSearchSpec,
  type ResearchSearchSummary,
} from '@buoh/contracts';
import { loadConfig } from '@buoh/market-data-worker';
import { createS3Client, S3ObjectStore } from '@buoh/market-data-worker/lectura';
import pg, { type Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createAccountService } from '../src/accounts/links.js';
import { hotp, totpStep } from '../src/auth/totp.js';
import { createUuidV7Generator } from '../src/ids.js';
import type { ApiLogLine } from '../src/log.js';
import { loadPostgresConfig, type PostgresConfig } from '../src/postgres/config.js';
import { migrate } from '../src/postgres/migrate.js';
import { createPool, SERVICE_POOL_TIMEOUTS } from '../src/postgres/pool.js';
import {
  startChild,
  STATISTICS_CHILD_LIMITS,
  type ChildOutcome,
  type RunningChild,
} from '../src/queue/child.js';
import { createEvaluationQueue, QUEUE_ROUND_WAIT_MS } from '../src/queue/queue.js';
import { readFamily } from '../src/research/family.js';
import { createRateLimiter } from '../src/accounts/limits.js';
import { createResearchRejectionBuffer } from '../src/research/rejections.js';
import { createResearchCommandService, createResearchService } from '../src/research/service.js';
import { STATISTICS_CHILD_VARIABLES, type StatisticsJob } from '../src/research/statistics.js';

/**
 * La cola del proceso hijo, los estadísticos de cada búsqueda desde sus listas y su familia
 * (ADR-0025 §3 y §10; ADR-0019 §12) contra el PostgreSQL local, sin TLS, y las listas contra el
 * S3-compatible local. El hijo de los estadísticos es el de verdad, `dist/cli/estadisticos.js`, con
 * su entorno de solo lectura. Las búsquedas y sus resúmenes se insertan como los deja el registro,
 * que se prueba en integration/research.test.ts.
 *
 * Las listas van en `temporal/` y `permanente/` del bucket de las pruebas, como en
 * `buoh-investigacion`, cada objeto por su SHA-256: repetir la prueba no cambia lo escrito. Los roles
 * son de todo el servidor: la prueba borra los suyos y su base al empezar y al terminar. Las
 * contraseñas y las claves son aleatorias y nunca se escriben.
 */
const DATABASE = 'buoh_integration_api_familias';
const API_USER = 'buoh_integration_api_familias_api';
const apiPassword = randomBytes(24).toString('hex');
const KEYS = {
  passwordPepper: randomBytes(32),
  totpKey: randomBytes(32),
  tokenKey: randomBytes(32),
};
const START = Date.parse('2026-12-01T12:00:00.000Z');
const HASH = `$argon2id$v=19$m=19456,t=2,p=1$${'A'.repeat(22)}$${'A'.repeat(43)}`;
const CHILD = fileURLToPath(new URL('../dist/cli/estadisticos.js', import.meta.url));

const FIXTURE = JSON.parse(
  readFileSync(
    new URL('../../../packages/contracts/test/fixtures/research-contracts.json', import.meta.url),
    'utf8',
  ),
) as { spec: ResearchSearchSpec; summary: ResearchSearchSummary };

const worker = loadConfig({ ...process.env, BUOH_DEPLOYMENT_ENVIRONMENT: 'test' });
const s3 = createS3Client(worker.s3);
const bucket = new S3ObjectStore(s3, worker.s3.bucket, '');

let local: PostgresConfig;
let platform: Pool | undefined;
let admin: Pool | undefined;
let api: Pool | undefined;

function ready<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new TypeError('beforeAll no terminó.');
  }
  return value;
}

let now = START;
const clock = () => now;
const newId = createUuidV7Generator({ now: clock, randomBytes });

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
  const accounts = createAccountService({
    pool: ready(api),
    environment: 'test',
    origin: 'https://buoh.test',
    keys: KEYS,
    hasher: { hash: () => Promise.resolve(HASH), verify: () => Promise.resolve(true) },
    commonPasswords: new Set(),
    clock,
    randomBytes,
    newId,
  });
  const link = await accounts.createLink({ username, purpose: 'enrollment' });
  const token = link.url.slice('https://buoh.test/enlace/#'.length);
  const secret: LinkSecret = await accounts.issueSecret({ token });
  await accounts.useLink({
    token,
    password: 'una contraseña larga de prueba',
    code: hotp(base32Decode(secret.totp.secret), totpStep(clock())),
    requestId: '00000000-0000-4000-8000-000000000001',
  });
}

interface Account {
  readonly accountId: string;
  readonly credentialId: string;
}

async function account(username: string): Promise<Account> {
  await enroll(username);
  await createResearchCommandService({
    pool: ready(api),
    keys: KEYS,
    clock,
    randomBytes,
    newId,
  }).createCredential({ username });
  const { rows } = await ready(admin).query<{ account_id: string; credential_id: string }>(
    `SELECT a.account_id, c.credential_id FROM buoh_api.accounts a
       JOIN buoh_api.research_credentials c USING (account_id) WHERE a.username = $1`,
    [username],
  );
  const row = rows[0];
  if (row === undefined) {
    throw new TypeError('Sin la cuenta.');
  }
  return { accountId: row.account_id, credentialId: row.credential_id };
}

/** La especificación del ejemplo, del oro, con su semilla y su validación. */
function goldSpec(
  seed: number,
  validation: readonly [string, string] = ['2026-08-03T00:00:00.000Z', '2026-11-23T00:00:00.000Z'],
  finalists = 40,
): ResearchSearchSpec {
  return researchSearchSpecSchema.parse({
    ...structuredClone(FIXTURE.spec),
    windows: {
      train: { from_utc: '2025-12-08T00:00:00.000Z', to_utc: validation[0] },
      validation: { from_utc: validation[0], to_utc: validation[1] },
    },
    seed: String(seed),
    series: FIXTURE.spec.series.map((series) => ({
      ...series,
      validation_finalists: finalists,
    })),
  });
}

/** Inserta una búsqueda de la cuenta como la deja su registro, con un conjunto vacío. */
async function insertSearch(owner: Account, spec: ResearchSearchSpec | string): Promise<string> {
  const specJcs = typeof spec === 'string' ? spec : canonicalJson(spec);
  const searchId = `sha256:${sha256Hex(specJcs)}`;
  // Un conjunto y un manifiesto válidos, como los de test/research-routes.test.ts: la familia no
  // los lee, y el registro de un resumen solo comprueba su forma.
  const setJcs = canonicalJson({
    schema_version: '1.0.0',
    series: [{ sequence: 'frxXAUUSD', dataset_ids: [`sha256:${'d'.repeat(64)}`] }],
  });
  const manifestsJcs = canonicalJson([
    {
      dataset_id: `sha256:${'d'.repeat(64)}`,
      sequence: 'frxXAUUSD',
      log_number: 1,
      first_segment: 0,
      last_segment: 0,
      manifest_key: `manifests/sha256:${'d'.repeat(64)}/0190/${'a'.repeat(64)}.json`,
      manifest_document_sha256: 'a'.repeat(64),
      manifest_object_bytes_sha256: 'b'.repeat(64),
    },
  ]);
  const setId = `sha256:${sha256Hex(setJcs)}`;
  const db = ready(admin);
  await db.query(
    `INSERT INTO buoh_api.research_dataset_sets (dataset_set_id, set_jcs) VALUES ($1, $2)
     ON CONFLICT DO NOTHING`,
    [setId, setJcs],
  );
  await db.query(
    `INSERT INTO buoh_api.research_searches
       (account_id, search_id, credential_id, spec_jcs, dataset_set_id, manifests_jcs,
        registered_at_utc)
     VALUES ($1, $2, $3, $4, $5, $6, '2026-12-01T10:00:00.000Z')`,
    [owner.accountId, searchId, owner.credentialId, specJcs, setId, manifestsJcs],
  );
  return searchId;
}

const rowOf = (number: number, train: number, validation: number | null) =>
  ({
    candidate_number: number,
    stage: 'random' as const,
    genome: [number % 5, 2],
    duplicate_of: null,
    train: { metric_micros: train, trade_count: 40 },
    validation: validation === null ? null : { metric_micros: validation, trade_count: 31 },
  }) satisfies ResearchCandidateRow;

/** Escribe en el bucket la lista de una serie, como el motor, y da su manifiesto y sus sumas. */
async function writeList(
  searchId: string,
  series: ResearchSearchSpec['series'][number],
  salt: number,
  location: 'permanente' | 'temporal',
  corrupt = false,
) {
  const rows = Array.from({ length: 12 }, (_, number) =>
    rowOf(number, (number + 1) * salt * 1000 - 5000, number % 4 === 0 ? -number * salt : null),
  );
  const logical = new TextEncoder().encode(rows.map((row) => `${canonicalJson(row)}\n`).join(''));
  const object = new Uint8Array(gzipSync(logical));
  const sha256 = sha256Hex(object);
  await bucket.putIfAbsent(
    `${location}/${sha256}`,
    corrupt ? new Uint8Array(gzipSync(new TextEncoder().encode('{}\n'))) : object,
    'application/gzip',
  );
  const list: ResearchCandidateList = {
    schema_version: '1.0.0',
    search_id: searchId,
    role: series.role,
    symbol: series.symbol,
    row_count: rows.length,
    parts: [
      {
        part_index: 0,
        row_count: rows.length,
        object_sha256: sha256,
        object_bytes: object.byteLength,
        logical_sha256: createHash('sha256').update(logical).digest('hex'),
        logical_bytes: logical.byteLength,
      },
    ],
  };
  const text = canonicalJson(list);
  await bucket.putIfAbsent(
    `${location}/${sha256Hex(text)}`,
    new TextEncoder().encode(text),
    'application/json',
  );
  const sums = (values: readonly number[]) => ({
    count: values.length,
    sum_micros: values.reduce((total, value) => total + BigInt(value), 0n).toString(),
    sum_squares_micros: values
      .reduce((total, value) => total + BigInt(value) * BigInt(value), 0n)
      .toString(),
  });
  return {
    manifestSha256: sha256Hex(text),
    rows: rows.length,
    train: sums(rows.map((row) => row.train.metric_micros)),
    validation: sums(
      rows.flatMap((row) => (row.validation === null ? [] : [row.validation.metric_micros])),
    ),
  };
}

/**
 * Inserta el resumen de una búsqueda, con sus listas escritas: `consistent`, con los estadísticos de
 * sus listas; `inconsistent`, con otros; `missing`, sin escribir sus listas; y `corrupt`, con una
 * parte que no es la de su manifiesto.
 */
async function summarize(
  owner: Account,
  spec: ResearchSearchSpec,
  kind: 'consistent' | 'inconsistent' | 'missing' | 'corrupt',
  summarizedAtUtc: string,
  location: 'permanente' | 'temporal' = 'temporal',
  insert = true,
): Promise<ResearchSearchSummary> {
  const searchId = deriveResearchSearchId(spec);
  const series = [];
  for (const [index, item] of spec.series.entries()) {
    const list = await writeList(
      searchId,
      item,
      index + 2 + (kind === 'missing' ? 1000 : kind === 'corrupt' ? 2000 : 0),
      location,
      kind === 'corrupt',
    );
    if (kind === 'missing') {
      // Otro manifiesto, que no está: las listas vencieron.
      list.manifestSha256 = sha256Hex(`vencida ${searchId} ${String(index)}`);
    }
    const validation =
      kind === 'inconsistent' && index === 1
        ? { ...list.validation, sum_micros: String(BigInt(list.validation.sum_micros) + 1n) }
        : list.validation;
    series.push({
      role: item.role,
      symbol: item.symbol,
      evaluated: { random: list.rows, evolutionary: 0, optuna: 0 },
      duplicates: 0,
      validation_measurements: list.validation.count,
      filters: [],
      control: item.role === 'market' ? null : 'not_approved',
      list: { manifest_sha256: list.manifestSha256, row_count: list.rows, location },
      statistics: { train: list.train, validation },
    });
  }
  const summary = researchSearchSummarySchema.parse({
    ...structuredClone(FIXTURE.summary),
    search_id: searchId,
    series,
    finalists: [],
    pbo: null,
  });
  if (!insert) {
    return summary;
  }
  const summaryJcs = canonicalJson(summary);
  await ready(admin).query(
    `INSERT INTO buoh_api.research_search_summaries
       (account_id, search_id, credential_id, summary_id, summary_jcs, summarized_at_utc)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      owner.accountId,
      searchId,
      owner.credentialId,
      `sha256:${sha256Hex(summaryJcs)}`,
      summaryJcs,
      summarizedAtUtc,
    ],
  );
  return summary;
}

const childEnv = () => ({
  [STATISTICS_CHILD_VARIABLES.endpoint]: worker.s3.endpoint,
  [STATISTICS_CHILD_VARIABLES.region]: worker.s3.region,
  [STATISTICS_CHILD_VARIABLES.bucket]: worker.s3.bucket,
  [STATISTICS_CHILD_VARIABLES.accessKeyId]: worker.s3.accessKeyId,
  [STATISTICS_CHILD_VARIABLES.secretAccessKey]: worker.s3.secretAccessKey,
});

const realChild = (job: StatisticsJob): RunningChild =>
  startChild({ script: CHILD, env: childEnv(), limits: STATISTICS_CHILD_LIMITS, message: job });

function queueWith(
  startStatistics: ((job: StatisticsJob) => RunningChild) | null,
  pool: Pool = ready(api),
) {
  const lines: ApiLogLine[] = [];
  const queue = createEvaluationQueue({
    pool,
    clock,
    newId,
    log: (line) => lines.push(line),
    isReady: () => true,
    startStatistics,
    reviews: null,
    outOfSample: null,
    drift: null,
    schedule: () => () => undefined,
  });
  return { queue, lines };
}

async function statisticsRow(searchId: string) {
  const { rows } = await ready(admin).query<{
    outcome: string;
    code: string | null;
    statistics_id: string | null;
    statistics_jcs: string | null;
  }>(
    `SELECT outcome, code, statistics_id, statistics_jcs FROM buoh_api.research_search_statistics
      WHERE search_id = $1`,
    [searchId],
  );
  return rows[0] ?? null;
}

async function familyAudit(searchId: string): Promise<AuditEvent[]> {
  const { rows } = await ready(admin).query<{ event_jcs: string }>(
    `SELECT event_jcs FROM buoh_api.audit_events WHERE action = 'research_family_computed'
      ORDER BY audit_event_id`,
  );
  return rows
    .map((row) => auditEventSchema.parse(JSON.parse(row.event_jcs)))
    .filter((event) => event.objects.some((item) => item.id === searchId));
}

async function attempts(searchId: string): Promise<number> {
  const { rows } = await ready(admin).query<{ n: number }>(
    'SELECT count(*)::int AS n FROM buoh_api.research_statistics_attempts WHERE search_id = $1',
    [searchId],
  );
  return rows[0]?.n ?? 0;
}

/**
 * Espera a que la base no tenga sesiones de clientes, para borrarla sin cortar ninguna: `pool.end()`
 * termina antes de que el servidor cierre cada conexión, y `DROP DATABASE … WITH (FORCE)` mandaría a
 * una que todavía no cerró un `57P01` que nadie escucha.
 */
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
}

let pedro: Account;
let lara: Account;

beforeAll(async () => {
  local = loadPostgresConfig({ ...process.env, BUOH_DEPLOYMENT_ENVIRONMENT: 'test' }).postgres;
  platform = new pg.Pool({ ...local, ssl: false, max: 1 });
  await dropAll(platform);
  await platform.query(`CREATE ROLE ${API_USER} LOGIN PASSWORD ${pg.escapeLiteral(apiPassword)}`);
  await platform.query(`CREATE DATABASE ${DATABASE}`);
  admin = new pg.Pool({ ...local, database: DATABASE, ssl: false, max: 2 });
  await migrate(admin);
  await admin.query(`GRANT USAGE ON SCHEMA buoh_api TO ${API_USER}`);
  await admin.query(`GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA buoh_api TO ${API_USER}`);
  await admin.query(`REVOKE INSERT ON buoh_api.buoh_schema_migrations FROM ${API_USER}`);
  await admin.query(`GRANT USAGE ON ALL SEQUENCES IN SCHEMA buoh_api TO ${API_USER}`);
  api = createPool(
    {
      ...local,
      database: DATABASE,
      password: apiPassword,
      sslMode: 'disable',
      user: API_USER,
    },
    SERVICE_POOL_TIMEOUTS,
  );
  pedro = await account('pedro');
  lara = await account('lara');
});

afterAll(async () => {
  s3.destroy();
  await api?.end();
  await admin?.end();
  if (platform !== undefined) {
    await waitForNoSessions(platform, DATABASE);
    await dropAll(platform);
    await platform.end();
  }
});

describe('los estadísticos de cada búsqueda en la cola, con el hijo de verdad (ADR-0025 §3 y §10)', () => {
  it('consistent, inconsistent, asserted y failed, por la hora de su resumen, cada uno con lo suyo', async () => {
    const consistent = goldSpec(1);
    const inconsistent = goldSpec(2);
    const missing = goldSpec(3);
    const corrupt = goldSpec(4);
    await insertSearch(pedro, consistent);
    await insertSearch(pedro, inconsistent);
    await insertSearch(pedro, missing);
    await insertSearch(pedro, corrupt);
    const summaries = [
      await summarize(pedro, consistent, 'consistent', '2026-12-01T11:00:01.000Z', 'permanente'),
      await summarize(pedro, inconsistent, 'inconsistent', '2026-12-01T11:00:02.000Z'),
      await summarize(pedro, missing, 'missing', '2026-12-01T11:00:03.000Z'),
      await summarize(pedro, corrupt, 'corrupt', '2026-12-01T11:00:04.000Z'),
    ];
    // Antes de la cola, la familia los espera.
    const before = await readFamily(
      ready(api),
      pedro.accountId,
      deriveResearchSearchId(consistent),
    );
    expect(before?.pending).toBe(true);

    const order: string[] = [];
    const { queue, lines } = queueWith((job) => {
      order.push(job.search_id);
      return realChild(job);
    });
    await queue.drain();
    expect(order).toEqual(summaries.map((summary) => summary.search_id));
    expect(
      lines.map((line) => (line.event === 'api_queue_job' ? line.outcome : line.event)),
    ).toEqual(['consistent', 'inconsistent', 'asserted', 'failed']);

    const [first, second, third, fourth] = summaries.map((summary) => summary.search_id);
    const consistentRow = await statisticsRow(first ?? '');
    const claimed = {
      search_id: first,
      series: summaries[0]?.series.map((series) => ({
        role: series.role,
        symbol: series.symbol,
        train: series.statistics.train,
        validation: series.statistics.validation,
      })),
    };
    expect(consistentRow).toEqual({
      outcome: 'consistent',
      code: null,
      statistics_id: deriveResearchSearchStatisticsId(
        claimed as Parameters<typeof deriveResearchSearchStatisticsId>[0],
      ),
      statistics_jcs: canonicalJson(claimed as never),
    });
    // La inconsistente guarda lo recalculado, que no es lo del resumen.
    const inconsistentRow = await statisticsRow(second ?? '');
    expect(inconsistentRow).toMatchObject({ outcome: 'inconsistent', code: null });
    expect(inconsistentRow?.statistics_jcs).not.toContain(
      summaries[1]?.series[1]?.statistics.validation.sum_micros ?? '',
    );
    expect(await statisticsRow(third ?? '')).toMatchObject({ outcome: 'asserted', code: null });
    expect(await statisticsRow(fourth ?? '')).toEqual({
      outcome: 'failed',
      code: 'part_integrity_failed',
      statistics_id: null,
      statistics_jcs: null,
    });

    // Una entrada research_family_computed del sistema por cada una, salvo la afirmada.
    const consistentAudit = await familyAudit(first ?? '');
    expect(consistentAudit).toHaveLength(1);
    expect(consistentAudit[0]).toMatchObject({
      schema_version: '1.3.0',
      actor: 'system',
      action: 'research_family_computed',
      reason: 'consistent',
      code: null,
      request_id: null,
      account_id: pedro.accountId,
      objects: [
        { kind: 'account', id: pedro.accountId },
        { kind: 'research_search', id: first },
        { kind: 'research_search_statistics', id: consistentRow?.statistics_id },
      ],
    });
    expect((await familyAudit(second ?? ''))[0]).toMatchObject({ reason: 'inconsistent' });
    expect(await familyAudit(third ?? '')).toEqual([]);
    expect((await familyAudit(fourth ?? ''))[0]).toMatchObject({
      reason: 'failed',
      code: 'part_integrity_failed',
      objects: [
        { kind: 'account', id: pedro.accountId },
        { kind: 'research_search', id: fourth },
      ],
    });

    // La familia: cuatro búsquedas del oro con la misma validación, cada una con su estado.
    const family = researchFamilyStatsSchema.parse(
      await readFamily(ready(api), pedro.accountId, first ?? ''),
    );
    expect([family.pending, family.blocked]).toEqual([false, true]);
    const market = family.series[0];
    expect(market?.searches.map((search) => [search.search_id, search.state])).toEqual(
      [
        [first, 'consistent'],
        [second, 'inconsistent'],
        [third, 'asserted'],
        [fourth, 'failed'],
      ].sort((left, right) => ((left[0] ?? '') < (right[0] ?? '') ? -1 : 1)),
    );
    // De la consistente y de la afirmada, sus 3 medidas; de las otras dos, sus 40 registradas.
    expect(market?.validation.n).toBe(40 + 40 + 40 + 40);
    expect(market?.validation.statistics.count).toBe(6);

    // Otra vuelta no repite nada.
    await queue.drain();
    expect(lines).toHaveLength(4);
    expect(await attempts(first ?? '')).toBe(1);
  });

  it('la familia: solo la cuenta, la misma clase de datos y la validación solapada', async () => {
    const target = goldSpec(10, ['2026-01-10T00:00:00.000Z', '2026-02-10T00:00:00.000Z']);
    const overlapping = goldSpec(11, ['2026-02-09T23:59:59.999Z', '2026-03-01T00:00:00.000Z']);
    const touching = goldSpec(12, ['2026-02-10T00:00:00.000Z', '2026-03-01T00:00:00.000Z']);
    const before = goldSpec(13, ['2026-01-01T00:00:00.000Z', '2026-01-10T00:00:00.000Z']);
    const targetId = await insertSearch(pedro, target);
    const overlappingId = await insertSearch(pedro, overlapping);
    await insertSearch(pedro, touching);
    await insertSearch(pedro, before);
    // Otra clase de datos, con la misma validación: no la lee, así que no tiene que ser válida.
    const candles = JSON.parse(
      canonicalJson(goldSpec(14, ['2026-01-10T00:00:00.000Z', '2026-02-10T00:00:00.000Z'])),
    ) as ResearchSearchSpec;
    await insertSearch(
      pedro,
      canonicalJson({ ...candles, market: { ...candles.market, data: 'deriv_candles' } }),
    );
    // La misma búsqueda en otra cuenta.
    await insertSearch(
      lara,
      goldSpec(15, ['2026-01-10T00:00:00.000Z', '2026-02-10T00:00:00.000Z']),
    );
    const family = researchFamilyStatsSchema.parse(
      await readFamily(ready(api), pedro.accountId, targetId),
    );
    for (const series of family.series) {
      expect(series.searches.map((search) => search.search_id)).toEqual(
        [targetId, overlappingId].sort(),
      );
      expect(series.searches.every((search) => search.state === 'running')).toBe(true);
      expect(series.validation.n).toBe(80);
    }
    expect([family.pending, family.blocked]).toEqual([false, false]);
    expect(await readFamily(ready(api), lara.accountId, targetId)).toBeNull();
  });
});

describe('los cortes y los fallos de la cola (ADR-0025 §7, «Si falla»)', () => {
  /** Un hijo falso que termina con `outcome`, sin arrancar ningún proceso. */
  const fake = (outcome: ChildOutcome) => (): RunningChild => ({
    result: Promise.resolve(outcome),
    stop: () => undefined,
  });

  it('un corte se repite tres veces seguidas; después espera 24 horas, otras tres, y falla con interrupted', async () => {
    const spec = goldSpec(20);
    const searchId = await insertSearch(pedro, spec);
    await summarize(pedro, spec, 'consistent', '2026-12-01T11:10:00.000Z');
    now = Date.parse('2026-12-02T00:00:00.000Z');
    const { queue, lines } = queueWith(fake({ kind: 'interrupted' }));
    await queue.drain();
    expect(await attempts(searchId)).toBe(3);
    expect(await statisticsRow(searchId)).toBeNull();
    // Justo antes de las 24 horas del tercero, no lo intenta.
    now += QUEUE_ROUND_WAIT_MS - 1;
    await queue.drain();
    expect(await attempts(searchId)).toBe(3);
    now += 1;
    await queue.drain();
    expect(await attempts(searchId)).toBe(6);
    expect(await statisticsRow(searchId)).toEqual({
      outcome: 'failed',
      code: 'interrupted',
      statistics_id: null,
      statistics_jcs: null,
    });
    expect((await familyAudit(searchId))[0]).toMatchObject({
      reason: 'failed',
      code: 'interrupted',
    });
    expect(
      lines
        .filter((line) => line.event === 'api_queue_job')
        .map((line) => (line as { code: string }).code),
    ).toEqual([...Array<string>(6).fill('interrupted'), 'interrupted']);
  });

  it('un fallo que saldría igual, como out_of_memory o timeout, no se repite; R2 sin responder sí', async () => {
    for (const [seed, outcome] of [
      [21, 'out_of_memory'],
      [22, 'timeout'],
    ] as const) {
      const spec = goldSpec(seed);
      const searchId = await insertSearch(pedro, spec);
      await summarize(pedro, spec, 'consistent', '2026-12-01T11:20:00.000Z');
      await queueWith(fake({ kind: outcome })).queue.drain();
      expect(await attempts(searchId), outcome).toBe(1);
      expect(await statisticsRow(searchId), outcome).toMatchObject({
        outcome: 'failed',
        code: outcome,
      });
    }
    const spec = goldSpec(23);
    const searchId = await insertSearch(pedro, spec);
    await summarize(pedro, spec, 'consistent', '2026-12-01T11:30:00.000Z');
    let calls = 0;
    const { queue } = queueWith((job) => {
      calls += 1;
      return calls === 1
        ? fake({ kind: 'message', message: { kind: 'storage_unavailable' } })()
        : realChild(job);
    });
    await queue.drain();
    expect(calls).toBe(2);
    expect(await statisticsRow(searchId)).toMatchObject({ outcome: 'consistent' });
  });

  it('sin el token api-investigacion, la cola no calcula nada y los deja esperando', async () => {
    const spec = goldSpec(24);
    const searchId = await insertSearch(pedro, spec);
    await summarize(pedro, spec, 'consistent', '2026-12-01T11:40:00.000Z');
    await queueWith(null).queue.drain();
    expect(await attempts(searchId)).toBe(0);
    const family = await readFamily(ready(api), pedro.accountId, searchId);
    expect(family?.pending).toBe(true);
    // Que la siguiente prueba no la encuentre en la cola.
    await queueWith(realChild).queue.drain();
  });

  it('pararla corta el hijo en curso sin guardar su resultado', async () => {
    const spec = goldSpec(25);
    const searchId = await insertSearch(pedro, spec);
    await summarize(pedro, spec, 'consistent', '2026-12-01T11:50:00.000Z');
    let stop: () => void = () => undefined;
    const { queue } = queueWith(() => {
      let resolve: (outcome: ChildOutcome) => void = () => undefined;
      const result = new Promise<ChildOutcome>((done) => {
        resolve = done;
      });
      // Lo que termine el hijo después de pararla no se guarda, aunque sea un resultado.
      stop = () => {
        resolve({ kind: 'timeout' });
      };
      return {
        result,
        stop: () => {
          stop();
        },
      };
    });
    const draining = queue.drain();
    await new Promise((resolve) => setTimeout(resolve, 200));
    await queue.stop();
    await draining;
    expect(await attempts(searchId)).toBe(1);
    expect(await statisticsRow(searchId)).toBeNull();
    await queueWith(realChild).queue.drain();
  });
});

describe('la cola ante lo raro (ADR-0019 §12)', () => {
  const fake = (outcome: ChildOutcome) => (): RunningChild => ({
    result: Promise.resolve(outcome),
    stop: () => undefined,
  });

  it('registrar un resumen avisa a la cola', async () => {
    const spec = goldSpec(40);
    await insertSearch(pedro, spec);
    const summary = await summarize(pedro, spec, 'consistent', 'sin uso', 'temporal', false);
    let notified = 0;
    const research = createResearchService({
      pool: ready(api),
      reader: ready(api),
      environment: 'test',
      keys: KEYS,
      addresses: null,
      clock,
      randomBytes,
      newId,
      limiter: createRateLimiter(),
      rejections: createResearchRejectionBuffer(),
      objects: bucket,
      onSummarized: () => {
        notified += 1;
      },
    });
    const principal = { accountId: pedro.accountId, credentialId: pedro.credentialId };
    const input = {
      principal,
      searchId: summary.search_id,
      summary,
      requestId: '00000000-0000-4000-8000-000000000401',
    };
    expect((await research.summarize(input))?.created).toBe(true);
    expect(notified).toBe(1);
    // El mismo resumen otra vez no es nuevo: no avisa.
    expect((await research.summarize(input))?.created).toBe(false);
    expect(notified).toBe(1);
    await queueWith(realChild).queue.drain();
    expect(await statisticsRow(summary.search_id)).toMatchObject({ outcome: 'consistent' });
  });

  it('un hijo sin un mensaje válido es crashed y se repite', async () => {
    const spec = goldSpec(41);
    const searchId = await insertSearch(pedro, spec);
    await summarize(pedro, spec, 'consistent', '2026-12-01T12:10:00.000Z');
    let calls = 0;
    const { queue, lines } = queueWith((job) => {
      calls += 1;
      return calls === 1 ? fake({ kind: 'message', message: { kind: 'otro' } })() : realChild(job);
    });
    await queue.drain();
    expect(lines[0]).toMatchObject({ event: 'api_queue_job', outcome: 'retry', code: 'crashed' });
    expect(await attempts(searchId)).toBe(2);
    expect(await statisticsRow(searchId)).toMatchObject({ outcome: 'consistent' });
  });

  it('pararla mientras guarda el intento no arranca el hijo', async () => {
    const spec = goldSpec(42);
    const searchId = await insertSearch(pedro, spec);
    await summarize(pedro, spec, 'consistent', '2026-12-01T12:20:00.000Z');
    let started = 0;
    const stopping: { promise: Promise<void> | null } = { promise: null };
    // La parada llega con el INSERT del intento ya pedido y antes de su respuesta.
    const pool = ready(api);
    const stopOnAttempt = {
      query: (text: string, values?: unknown[]) => {
        const result = pool.query(text, values);
        if (text.includes('INSERT INTO buoh_api.research_statistics_attempts')) {
          stopping.promise = queue.stop();
        }
        return result;
      },
    } as unknown as Pool;
    const { queue } = queueWith((job) => {
      started += 1;
      return realChild(job);
    }, stopOnAttempt);
    await queue.drain();
    expect(stopping.promise).not.toBeNull();
    await stopping.promise;
    expect(started).toBe(0);
    expect(await attempts(searchId)).toBe(1);
    expect(await statisticsRow(searchId)).toBeNull();
    await queueWith(realChild).queue.drain();
  });

  it('si otro proceso ya guardó el resultado, no guarda otro ni otra entrada de auditoría', async () => {
    const spec = goldSpec(43);
    const searchId = await insertSearch(pedro, spec);
    await summarize(pedro, spec, 'consistent', '2026-12-01T12:30:00.000Z');
    const { queue } = queueWith(() => ({
      result: ready(admin)
        .query(
          `INSERT INTO buoh_api.research_search_statistics
             (account_id, search_id, outcome, code, computed_at_utc)
           VALUES ($1, $2, 'failed', 'out_of_memory', '2026-12-01T12:30:01.000Z')`,
          [pedro.accountId, searchId],
        )
        .then(() => ({ kind: 'timeout' }) as const),
      stop: () => undefined,
    }));
    await queue.drain();
    expect(await statisticsRow(searchId)).toMatchObject({
      outcome: 'failed',
      code: 'out_of_memory',
    });
    expect(await familyAudit(searchId)).toEqual([]);
  });

  it('un trabajo que no se puede leer no detiene la cola: lo registra y sigue con el siguiente', async () => {
    // Un resumen guardado que no cumple su contrato, con la identidad de su JCS, antes que otro.
    const broken = goldSpec(44);
    const brokenId = await insertSearch(pedro, broken);
    const jcs = '{"no":"es un resumen"}';
    await ready(admin).query(
      `INSERT INTO buoh_api.research_search_summaries
         (account_id, search_id, credential_id, summary_id, summary_jcs, summarized_at_utc)
       VALUES ($1, $2, $3, $4, $5, '2026-12-01T12:40:00.000Z')`,
      [pedro.accountId, brokenId, pedro.credentialId, `sha256:${sha256Hex(jcs)}`, jcs],
    );
    const spec = goldSpec(45);
    const searchId = await insertSearch(pedro, spec);
    await summarize(pedro, spec, 'consistent', '2026-12-01T12:40:01.000Z');
    const { queue, lines } = queueWith(realChild);
    await queue.drain();
    expect(lines.map((line) => line.event)).toEqual(['api_queue_failed', 'api_queue_job']);
    expect(await statisticsRow(searchId)).toMatchObject({ outcome: 'consistent' });
    expect(await statisticsRow(brokenId)).toBeNull();
    expect(await attempts(brokenId)).toBe(1);
    // Cada vuelta guarda su intento: tras los tres seguidos, las 24 horas y otros tres, falla.
    for (const wait of [0, 0, QUEUE_ROUND_WAIT_MS, 0, 0]) {
      now += wait;
      await queueWith(realChild).queue.drain();
    }
    expect(await attempts(brokenId)).toBe(6);
    await queueWith(realChild).queue.drain();
    expect(await statisticsRow(brokenId)).toMatchObject({ outcome: 'failed', code: 'interrupted' });
  });
});

describe('las tablas de la familia son append-only (ADR-0019 §7)', () => {
  const TABLES = {
    research_statistics_attempts: 'started_at_utc',
    research_search_statistics: 'computed_at_utc',
  } as const;

  it('con el rol de la API, UPDATE, DELETE, TRUNCATE y el DDL fallan con 42501; como su dueño, 23001', async () => {
    const state = (pool: Pool, text: string) =>
      pool.query(text).then(
        () => null,
        (error: unknown) => String((error as { code?: unknown }).code),
      );
    for (const [table, column] of Object.entries(TABLES)) {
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

  it('la base no deja un resultado sin su código, con estadísticos que no son los de su identidad, ni de una búsqueda sin resumen', async () => {
    const spec = goldSpec(30);
    const searchId = await insertSearch(pedro, spec);
    const state = (values: readonly unknown[]) =>
      ready(api)
        .query(
          `INSERT INTO buoh_api.research_search_statistics
             (account_id, search_id, outcome, code, statistics_id, statistics_jcs, computed_at_utc)
           VALUES ($1, $2, $3, $4, $5, $6, '2026-12-01T12:00:00.000Z')`,
          [pedro.accountId, ...values],
        )
        .then(
          () => null,
          (error: unknown) => String((error as { code?: unknown }).code),
        );
    // Sin resumen: la clave foránea.
    expect(await state([searchId, 'failed', 'timeout', null, null])).toBe('23503');
    await summarize(pedro, spec, 'consistent', '2026-12-01T12:00:00.000Z');
    const jcs = '{"a":1}';
    for (const values of [
      [searchId, 'failed', null, null, null],
      [searchId, 'consistent', 'timeout', `sha256:${sha256Hex(jcs)}`, jcs],
      [searchId, 'failed', 'timeout', `sha256:${sha256Hex(jcs)}`, jcs],
      [searchId, 'consistent', null, null, null],
      [searchId, 'consistent', null, `sha256:${'0'.repeat(64)}`, jcs],
      [searchId, 'failed', 'otro', null, null],
      [searchId, 'otro', null, `sha256:${sha256Hex(jcs)}`, jcs],
    ]) {
      expect(await state(values), JSON.stringify(values)).toBe('23514');
    }
    await queueWith(realChild).queue.drain();
  });
});
