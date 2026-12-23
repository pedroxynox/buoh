import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  auditEventSchema,
  backtestResultSchema,
  backtestSpecSchema,
  canonicalJson,
  deriveBacktestId,
  deriveBacktestResultLogicalSha256,
  deriveResearchSearchId,
  deriveResearchSearchStatisticsId,
  deriveStrategyVersionId,
  REVIEW_FAILURE_CODES,
  researchSearchSpecSchema,
  researchSearchSummarySchema,
  sha256Hex,
  type AuditEvent,
  type BacktestResult,
  type BacktestSpec,
  type LinkSecret,
  type ResearchCandidateFreeze,
  type ResearchSearchSpec,
  type ResearchSearchSummary,
  type StrategyDefinition,
} from '@buoh/contracts';
import { backtestEnvironment, MemoryResultStore, runBacktests } from '@buoh/backtest/ejecutar';
import { loadConfig } from '@buoh/market-data-worker';
import { createS3Client, S3ObjectStore } from '@buoh/market-data-worker/lectura';
import pg, { type Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  definitionWith,
  scenario,
  specOf as scenarioSpec,
} from '../../backtest/test/support/scenario.js';
import { at } from '../../backtest/test/support/datasets.js';
import { createAccountService } from '../src/accounts/links.js';
import { createRateLimiter } from '../src/accounts/limits.js';
import { hotp, totpStep } from '../src/auth/totp.js';
import { ApiRequestError } from '../src/errors.js';
import { createUuidV7Generator } from '../src/ids.js';
import type { ApiLogLine } from '../src/log.js';
import { loadPostgresConfig, type PostgresConfig } from '../src/postgres/config.js';
import { migrate } from '../src/postgres/migrate.js';
import { createPool, SERVICE_POOL_TIMEOUTS } from '../src/postgres/pool.js';
import {
  REPLICA_CHILD_LIMITS,
  startChild,
  type ChildOutcome,
  type RunningChild,
} from '../src/queue/child.js';
import { createEvaluationQueue, QUEUE_ROUND_WAIT_MS } from '../src/queue/queue.js';
import type { StatisticsJob } from '../src/research/statistics.js';
import type { ResearchStoredDataset } from '../src/research/datasets.js';
import { ResearchFreezeRejectedError } from '../src/research/freezes.js';
import { createResearchRejectionBuffer } from '../src/research/rejections.js';
import {
  REPLICA_CHILD_VARIABLES,
  replicaOutcomeSchema,
  type ReplicaJob,
} from '../src/research/replica.js';
import { prepareReplica } from '../src/research/replica-plan.js';
import { createResearchCommandService, createResearchService } from '../src/research/service.js';
import { listStrategyVersions } from '../src/strategies/registry.js';
import { freezeOf, R100_DEFINITION } from '../test/freeze-fixture.js';

/**
 * La réplica y la revisión técnica de cada versión congelada (ADR-0025 §5, §6, §10 y §12; PR 5a de
 * su §15) contra el PostgreSQL local, sin TLS, y el S3-compatible local: la cola, que la pasa a
 * `reviewed` o la retira con su entrada `strategy_reviewed`, sus cortes y sus fallos, la excepción
 * de `already_frozen` y las tablas append-only. Las congelaciones se registran con el servicio, como
 * en integration/freezes.test.ts; el hijo es uno de mentira, que da los resultados que se le piden,
 * salvo en la última prueba, que arranca el de verdad, `dist/cli/replica.js`, con los datasets
 * sintéticos de apps/backtest y su entorno de solo lectura.
 *
 * Los objetos de la investigación van en un prefijo aleatorio del bucket de las pruebas, y los de
 * los datasets sintéticos, por su nombre, como en `buoh-captura`. Los roles son de todo el
 * servidor: la prueba borra los suyos y su base al empezar y al terminar. Las contraseñas y las
 * claves son aleatorias y nunca se escriben.
 */

/** El valor, que la prueba sabe que existe. */
function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new TypeError('Falta un valor.');
  }
  return value;
}

const DATABASE = 'buoh_integration_api_revisiones';
const API_USER = 'buoh_integration_api_revisiones_api';
const apiPassword = randomBytes(24).toString('hex');
const KEYS = {
  passwordPepper: randomBytes(32),
  totpKey: randomBytes(32),
  tokenKey: randomBytes(32),
};
const HASH = `$argon2id$v=19$m=19456,t=2,p=1$${'A'.repeat(22)}$${'A'.repeat(43)}`;
const START = Date.parse('2026-12-23T12:00:00.000Z');
const CHILD = fileURLToPath(new URL('../dist/cli/replica.js', import.meta.url));

const fixture = (name: string): unknown =>
  JSON.parse(
    readFileSync(
      new URL(`../../../packages/contracts/test/fixtures/${name}.json`, import.meta.url),
      'utf8',
    ),
  );
const RESEARCH = fixture('research-contracts') as {
  spec: ResearchSearchSpec;
  summary: ResearchSearchSummary;
};
const BACKTEST = fixture('backtest-contracts') as { spec: BacktestSpec; result: BacktestResult };

const worker = loadConfig({ ...process.env, BUOH_DEPLOYMENT_ENVIRONMENT: 'test' });
const s3 = createS3Client(worker.s3);
const objects = new S3ObjectStore(
  s3,
  worker.s3.bucket,
  `revisiones-${randomBytes(8).toString('hex')}/`,
);
const capture = new S3ObjectStore(s3, worker.s3.bucket, '');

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

interface Account {
  readonly accountId: string;
  readonly credentialId: string;
}

async function account(username: string): Promise<Account> {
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

const service = () =>
  createResearchService({
    pool: ready(api),
    reader: null,
    environment: 'test',
    keys: KEYS,
    addresses: null,
    clock,
    randomBytes,
    newId,
    limiter: createRateLimiter(),
    rejections: createResearchRejectionBuffer(),
    objects,
  });

/** La especificación del ejemplo, de R_100, con su semilla. */
function searchSpec(seed: number): ResearchSearchSpec {
  const base = structuredClone(RESEARCH.spec);
  return researchSearchSpecSchema.parse({
    ...base,
    market: { ...base.market, symbol: 'R_100', quality_profile_id: 'deriv_options-v1-r_100' },
    grammar:
      base.grammar.multiplier === null
        ? base.grammar
        : { ...base.grammar, multiplier: { ...base.grammar.multiplier, multipliers: [100, 200] } },
    seed: String(seed),
    series: base.series.slice(0, 2).map((item) => ({
      ...item,
      symbol: 'R_100' as const,
      sequences: ['R_100', 'lotes_cotizaciones', 'lotes_historia_r_100', 'lotes_horarios'],
    })),
  });
}

type Key =
  'train' | 'validation' | 'cost_scale_1.5' | 'cost_scale_2' | 'latency_0' | 'latency_2000';
const KEY_ORDER: readonly Key[] = [
  'train',
  'validation',
  'cost_scale_1.5',
  'cost_scale_2',
  'latency_0',
  'latency_2000',
];

/**
 * El `BacktestResult` de un backtest, `completed`, del ejemplo de los contratos, con su resultado
 * neto: una ganancia y una pérdida de 5 USD que lo suman, en % de 1000 USD.
 */
function handResult(backtestId: string, cents: number, runner: 'api' | 'vps'): BacktestResult {
  const base = structuredClone(BACKTEST.result);
  const metrics = must(base.metrics);
  const win = cents + 500;
  return backtestResultSchema.parse({
    ...base,
    backtest_id: backtestId,
    environment: { ...base.environment, runner },
    metrics: {
      ...metrics,
      net_result_cents: cents,
      net_result_percent: (cents / 1000).toFixed(6),
      wins: { count: 1, sum_cents: win, mean_cents: win, median_cents: win, largest_cents: win },
    },
  });
}

/** Una validación de 60 días con horario y 60 operaciones que gana, en tres tramos que ganan. */
function winningDaily(fromUtc: string) {
  const from = Date.parse(fromUtc);
  const third = 20 * 86_400_000;
  return {
    daily_cents: Array.from({ length: 60 }, (_, day) => (day % 3 === 0 ? 40 : 100)),
    schedule_days: 60,
    trades: 60,
    subwindows: [0, 1, 2].map((index) => ({
      from_ms: from + index * third,
      to_ms: from + (index + 1) * third,
      net_result_cents: 1600,
    })),
  };
}

/** Los datasets de la serie del ejemplo de los contratos, publicados y verificados. */
function publishedDatasets(except: readonly string[] = []): ResearchStoredDataset[] {
  return BACKTEST.spec.series.flatMap((series, index) =>
    series.dataset_ids
      .filter((id) => !except.includes(id))
      .map((id, position) => ({
        dataset_id: id,
        sequence: series.sequence,
        log: 1 + index,
        first_segment: position,
        last_segment: position,
        published_at_utc: '2026-11-30T00:00:00.000Z',
        verified: true,
        ticks: null,
        candles: null,
        manifest: {
          dataset_id: id,
          sequence: series.sequence,
          log_number: 1 + index,
          first_segment: position,
          last_segment: position,
          manifest_key: `manifests/${id}/0190/${'a'.repeat(64)}.json`,
          manifest_document_sha256: 'a'.repeat(64),
          manifest_object_bytes_sha256: 'b'.repeat(64),
        },
      })),
  );
}

interface Frozen {
  readonly freeze: ResearchCandidateFreeze;
  readonly versionId: string;
  readonly ids: Record<Key, string>;
  readonly validationFromUtc: string;
}

/**
 * Una búsqueda de R_100 de la cuenta como la dejan sus registros, con su resumen, sus estadísticos
 * `consistent`, las seis repeticiones de su finalista 7, cada `BacktestSpec` en `permanente/`
 * (salvo `missing`) y la de la validación con su resultado, y su hash lógico, el de `handResult`; y
 * su congelación, registrada con el servicio. La definición varía `max_entries_per_day` con
 * `entries`: las mismas `entries` son las mismas reglas.
 */
async function frozen(
  owner: Account,
  seed: number,
  options: { readonly entries: number; readonly missing?: Key; readonly demonstration?: boolean },
): Promise<Frozen> {
  const spec = searchSpec(seed);
  const searchId = deriveResearchSearchId(spec);
  const db = ready(admin);
  const setJcs = canonicalJson({
    schema_version: '1.0.0',
    series: BACKTEST.spec.series.map((item) => ({
      sequence: item.sequence,
      dataset_ids: item.dataset_ids,
    })),
  });
  const setId = `sha256:${sha256Hex(setJcs)}`;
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
    [
      owner.accountId,
      searchId,
      owner.credentialId,
      canonicalJson(spec),
      setId,
      canonicalJson(publishedDatasets().map((item) => item.manifest)),
    ],
  );
  const definition: StrategyDefinition = {
    ...structuredClone(R100_DEFINITION),
    strategy_id: `r${searchId.slice(7, 23)}-7`,
    responsible: owner.accountId,
    origin: { kind: 'research_engine', search_id: searchId, candidate_number: 7 },
    signals: { ...R100_DEFINITION.signals, max_entries_per_day: options.entries },
  };
  const versionId = deriveStrategyVersionId(definition);
  const summary = researchSearchSummarySchema.parse({
    ...structuredClone(RESEARCH.summary),
    search_id: searchId,
    series: spec.series.map((item, index) => ({
      ...structuredClone(RESEARCH.summary.series[index] ?? RESEARCH.summary.series[0]),
      role: item.role,
      symbol: item.symbol,
      control: item.role === 'market' ? null : ('not_approved' as const),
    })),
    finalists: [{ candidate_number: 7, strategy_version_id: versionId }],
  });
  const summaryJcs = canonicalJson(summary);
  await db.query(
    `INSERT INTO buoh_api.research_search_summaries
       (account_id, search_id, credential_id, summary_id, summary_jcs, summarized_at_utc)
     VALUES ($1, $2, $3, $4, $5, '2026-12-03T10:00:00.000Z')`,
    [owner.accountId, searchId, owner.credentialId, `sha256:${sha256Hex(summaryJcs)}`, summaryJcs],
  );
  const statistics = {
    search_id: searchId,
    series: summary.series.map((item) => ({
      role: item.role,
      symbol: item.symbol,
      train: item.statistics.train,
      validation: item.statistics.validation,
    })),
  };
  await db.query(
    `INSERT INTO buoh_api.research_search_statistics
       (account_id, search_id, outcome, code, statistics_id, statistics_jcs, computed_at_utc)
     VALUES ($1, $2, 'consistent', NULL, $3, $4, '2026-12-03T10:05:00.000Z')`,
    [
      owner.accountId,
      searchId,
      deriveResearchSearchStatisticsId(statistics),
      canonicalJson(statistics),
    ],
  );
  const latency = spec.execution.latency_ms;
  const base = {
    ...structuredClone(BACKTEST.spec),
    strategy_version_id: versionId,
    indicators_from_utc: spec.period.from_utc,
  };
  const validation = {
    ...base,
    window_from_utc: spec.windows.validation.from_utc,
    window_to_utc: spec.windows.validation.to_utc,
    execution: { latency_ms: latency, cost_scale: '1' },
  };
  const specs: Record<Key, BacktestSpec> = {
    train: backtestSpecSchema.parse({
      ...base,
      window_from_utc: spec.windows.train.from_utc,
      window_to_utc: spec.windows.train.to_utc,
      execution: { latency_ms: latency, cost_scale: '1' },
    }),
    validation: backtestSpecSchema.parse(validation),
    'cost_scale_1.5': backtestSpecSchema.parse({
      ...validation,
      execution: { latency_ms: latency, cost_scale: '1.5' },
    }),
    cost_scale_2: backtestSpecSchema.parse({
      ...validation,
      execution: { latency_ms: latency, cost_scale: '2' },
    }),
    latency_0: backtestSpecSchema.parse({
      ...validation,
      execution: { latency_ms: 0, cost_scale: '1' },
    }),
    latency_2000: backtestSpecSchema.parse({
      ...validation,
      execution: { latency_ms: 2000, cost_scale: '1' },
    }),
  };
  const ids = Object.fromEntries(
    KEY_ORDER.map((key) => [key, deriveBacktestId(specs[key])]),
  ) as Record<Key, string>;
  const encoder = new TextEncoder();
  for (const key of KEY_ORDER) {
    if (key === options.missing) {
      continue;
    }
    const text = canonicalJson(specs[key]);
    await objects.putIfAbsent(
      `permanente/${sha256Hex(text)}`,
      encoder.encode(text),
      'application/json',
    );
  }
  const validationResult = handResult(ids.validation, 4800, 'vps');
  const resultText = canonicalJson(validationResult);
  await objects.putIfAbsent(
    `permanente/${sha256Hex(resultText)}`,
    encoder.encode(resultText),
    'application/json',
  );
  for (const key of KEY_ORDER) {
    const variant = key === 'train' || key === 'validation' ? null : key;
    await db.query(
      `INSERT INTO buoh_api.research_backtests
         (account_id, backtest_id, search_id, credential_id, strategy_version_id, window_role,
          variant, result_sha256, result_logical_sha256, status, error_code, parity,
          registered_at_utc)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'completed', NULL, $10,
               '2026-12-04T10:00:00.000Z')`,
      [
        owner.accountId,
        ids[key],
        searchId,
        owner.credentialId,
        versionId,
        key === 'train' ? 'train' : 'validation',
        variant,
        key === 'validation' ? sha256Hex(resultText) : sha256Hex(ids[key]),
        deriveBacktestResultLogicalSha256(handResult(ids[key], 4800, 'vps')),
        variant === null ? 'match' : 'not_compared',
      ],
    );
  }
  const freeze = freezeOf(definition, {
    backtests: ids,
    pbo: summary.pbo,
    controls: [{ role: 'shuffled', result: 'not_approved' }],
    ...(options.demonstration === true ? { demonstration: true, neighbors: [] } : {}),
  });
  await freezeIt(owner, freeze);
  return { freeze, versionId, ids, validationFromUtc: spec.windows.validation.from_utc };
}

const freezeIt = (owner: Account, freeze: ResearchCandidateFreeze) =>
  service().freeze({ principal: owner, freeze, requestId: '00000000-0000-4000-8000-000000000501' });

const rejection = (promise: Promise<unknown>) =>
  promise.then(
    () => 'aceptado',
    (error: unknown) =>
      error instanceof ResearchFreezeRejectedError
        ? error.reason
        : error instanceof ApiRequestError
          ? error.failure.code
          : (error as Error).name,
  );

/** El orden de los backtests del trabajo del hijo. */
const orderOf = (job: ReplicaJob): string[] =>
  job.groups.flatMap((group) => group.backtests.map((item) => deriveBacktestId(item.spec)));

/** Un hijo de mentira que da, de cada backtest de su trabajo, el resultado que se le pide. */
function child(
  respond: (job: ReplicaJob) => ChildOutcome,
  jobs: ReplicaJob[] = [],
): (job: ReplicaJob) => RunningChild {
  return (job) => {
    jobs.push(job);
    return { result: Promise.resolve(respond(job)), stop: () => undefined };
  };
}

/** Los resultados de la réplica que coinciden con las repeticiones, con la validación que gana. */
function matching(from: string, cents: Partial<Record<string, number>> = {}) {
  return (job: ReplicaJob): ChildOutcome => ({
    kind: 'message',
    message: {
      kind: 'completed',
      backtests: orderOf(job).map((id, index) => ({
        result: handResult(id, cents[id] ?? 4800, 'api'),
        daily: index === 1 ? winningDaily(from) : null,
      })),
    },
  });
}

function queueWith(
  start: ((job: ReplicaJob) => RunningChild) | null,
  datasets: () => Promise<readonly ResearchStoredDataset[]> = () =>
    Promise.resolve(publishedDatasets()),
  startStatistics: ((job: StatisticsJob) => RunningChild) | null = null,
) {
  const lines: ApiLogLine[] = [];
  const queue = createEvaluationQueue({
    pool: ready(api),
    clock,
    newId,
    log: (line) => lines.push(line),
    isReady: () => true,
    startStatistics,
    reviews:
      start === null
        ? null
        : { prepare: (item) => prepareReplica(item, { objects, datasets }), start },
    schedule: () => () => undefined,
  });
  return { queue, lines };
}

async function review(owner: Account, versionId: string) {
  const { rows } = await ready(admin).query<{
    outcome: string;
    code: string | null;
    replica_id: string | null;
    replica_jcs: string | null;
    audit_event_id: string;
  }>(
    `SELECT outcome, code, replica_id, replica_jcs, audit_event_id FROM buoh_api.strategy_reviews
      WHERE account_id = $1 AND version_id = $2`,
    [owner.accountId, versionId],
  );
  return rows[0] ?? null;
}

async function attempts(owner: Account, versionId: string): Promise<number> {
  const { rows } = await ready(admin).query<{ n: number }>(
    `SELECT count(*)::int AS n FROM buoh_api.strategy_replica_attempts
      WHERE account_id = $1 AND version_id = $2`,
    [owner.accountId, versionId],
  );
  return rows[0]?.n ?? 0;
}

async function lastState(owner: Account, versionId: string) {
  const { versions } = await listStrategyVersions(ready(api), owner.accountId);
  return versions.find((item) => item.version_id === versionId)?.state.state;
}

async function lifecycle(owner: Account, versionId: string): Promise<string[][]> {
  const { rows } = await ready(admin).query<{ state: string; actor: string; reason: string }>(
    `SELECT state, actor, reason FROM buoh_api.strategy_lifecycle_events
      WHERE account_id = $1 AND version_id = $2 ORDER BY write_order`,
    [owner.accountId, versionId],
  );
  return rows.map((row) => [row.state, row.actor, row.reason]);
}

async function reviewAudit(owner: Account): Promise<AuditEvent[]> {
  const { rows } = await ready(admin).query<{ event_jcs: string }>(
    `SELECT event_jcs FROM buoh_api.audit_events
      WHERE account_id = $1 AND action = 'strategy_reviewed' ORDER BY audit_event_id`,
    [owner.accountId],
  );
  return rows.map((row) => auditEventSchema.parse(JSON.parse(row.event_jcs)));
}

async function dropAll(server: Pool): Promise<void> {
  await server.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  await server.query(`DROP ROLE IF EXISTS ${API_USER}`);
}

let pedro: Account;
let lara: Account;
let sara: Account;
let tomas: Account;
let seeds = 300;
const nextSeed = () => (seeds += 1);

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
    { ...local, database: DATABASE, password: apiPassword, sslMode: 'disable', user: API_USER },
    SERVICE_POOL_TIMEOUTS,
  );
  pedro = await account('pedro');
  lara = await account('lara');
  sara = await account('sara');
  tomas = await account('tomas');
});

afterAll(async () => {
  s3.destroy();
  await api?.end();
  await admin?.end();
  if (platform !== undefined) {
    await dropAll(platform);
    await platform.end();
  }
});

describe('la revisión técnica en la cola, contra PostgreSQL y el S3 local (ADR-0025 §6 y §10; PR 5a)', () => {
  it('sin el token api, buoh_api_lectura o el token api-investigacion, las réplicas esperan', async () => {
    const item = await frozen(tomas, nextSeed(), { entries: 7 });
    const { queue } = queueWith(null);
    await queue.drain();
    expect(await attempts(tomas, item.versionId)).toBe(0);
    expect(await review(tomas, item.versionId)).toBeNull();
    expect(await lastState(tomas, item.versionId)).toBe('draft');
    // Con el hijo, la repite, la pasa a reviewed y no la vuelve a correr.
    const jobs: ReplicaJob[] = [];
    const { queue: running } = queueWith(child(matching(item.validationFromUtc), jobs));
    await running.drain();
    await running.drain();
    expect(jobs).toHaveLength(1);
    expect(await lastState(tomas, item.versionId)).toBe('reviewed');
  });

  it('pasa a reviewed una réplica con los mismos hashes y los filtros, con su entrada y sus resultados', async () => {
    const item = await frozen(pedro, nextSeed(), { entries: 11 });
    const jobs: ReplicaJob[] = [];
    const { queue, lines } = queueWith(child(matching(item.validationFromUtc), jobs));
    await queue.drain();
    // El trabajo: los seis backtests de la misma serie, con los datasets publicados, en su orden.
    expect(jobs).toHaveLength(1);
    const job = must(jobs[0]);
    expect(orderOf(job)).toEqual(KEY_ORDER.map((key) => item.ids[key]));
    expect(job.groups).toHaveLength(1);
    expect(job.groups[0]?.datasets.map((dataset) => dataset.dataset_id)).toEqual(
      BACKTEST.spec.series.flatMap((series) => series.dataset_ids),
    );
    expect(job.groups[0]?.backtests.every((backtest) => backtest.definition !== undefined)).toBe(
      true,
    );
    const row = await review(pedro, item.versionId);
    expect(row?.outcome).toBe('passed');
    expect(row?.code).toBeNull();
    expect(row?.replica_id).toBe(`sha256:${sha256Hex(row?.replica_jcs ?? '')}`);
    const replica = JSON.parse(row?.replica_jcs ?? '{}') as {
      version_id: string;
      backtests: { key: string; logical_sha256: string; repetition_logical_sha256: string }[];
      filters: { failed: string[] };
    };
    expect(replica.version_id).toBe(item.versionId);
    expect(replica.backtests.map((backtest) => backtest.key)).toEqual(KEY_ORDER);
    expect(
      replica.backtests.every(
        (backtest) => backtest.logical_sha256 === backtest.repetition_logical_sha256,
      ),
    ).toBe(true);
    expect(replica.filters.failed).toEqual([]);
    const { rows: results } = await ready(admin).query<{ n: number }>(
      `SELECT count(*)::int AS n FROM buoh_api.strategy_replica_results
        WHERE account_id = $1 AND version_id = $2`,
      [pedro.accountId, item.versionId],
    );
    expect(results[0]?.n).toBe(6);
    expect(await lastState(pedro, item.versionId)).toBe('reviewed');
    const [entry] = await reviewAudit(pedro);
    expect(entry).toMatchObject({
      actor: 'system',
      action: 'strategy_reviewed',
      reason: 'passed',
      code: null,
      request_id: null,
    });
    expect(entry?.audit_event_id).toBe(row?.audit_event_id);
    expect(entry?.objects.map((object) => object.kind).sort()).toEqual([
      'account',
      'strategy_pre_registration',
      'strategy_replica',
      'strategy_version',
    ]);
    expect(entry?.objects.find((object) => object.kind === 'strategy_replica')?.id).toBe(
      row?.replica_id,
    );
    const { rows: events } = await ready(admin).query<{
      state: string;
      actor: string;
      reason: string;
      audit_event_id: string;
    }>(
      `SELECT state, actor, reason, audit_event_id FROM buoh_api.strategy_lifecycle_events
        WHERE account_id = $1 AND version_id = $2 ORDER BY write_order`,
      [pedro.accountId, item.versionId],
    );
    expect(events.map((event) => [event.state, event.actor, event.reason])).toEqual([
      ['draft', 'research_engine', 'frozen'],
      ['reviewed', 'system', 'passed'],
    ]);
    expect(events[1]?.audit_event_id).toBe(row?.audit_event_id);
    expect(lines).toContainEqual(
      expect.objectContaining({
        event: 'api_queue_job',
        job: 'review',
        outcome: 'passed',
        code: null,
      }),
    );
    // Las mismas reglas, ya revisadas, siguen siendo un segundo intento.
    await expect(rejection(frozen(pedro, nextSeed(), { entries: 11 }))).resolves.toBe(
      'already_frozen',
    );
  });

  it('un hash lógico distinto retira la versión con hash_mismatch, y sus reglas siguen sin admitirse', async () => {
    const item = await frozen(lara, nextSeed(), { entries: 13 });
    const { queue } = queueWith(
      child(matching(item.validationFromUtc, { [item.ids.cost_scale_2]: 4700 })),
    );
    await queue.drain();
    expect(await review(lara, item.versionId)).toMatchObject({
      outcome: 'failed',
      code: 'hash_mismatch',
    });
    expect(await lastState(lara, item.versionId)).toBe('retired');
    const [entry] = await reviewAudit(lara);
    expect(entry).toMatchObject({ reason: 'failed', code: 'hash_mismatch' });
    expect(await lifecycle(lara, item.versionId)).toEqual([
      ['draft', 'research_engine', 'frozen'],
      ['retired', 'system', 'hash_mismatch'],
    ]);
    // Otra búsqueda que congela las mismas reglas: already_frozen, con su entrada.
    await expect(rejection(frozen(lara, nextSeed(), { entries: 13 }))).resolves.toBe(
      'already_frozen',
    );
  });

  it('una réplica sin memoria la retira con out_of_memory, y sus reglas se vuelven a admitir', async () => {
    const item = await frozen(sara, nextSeed(), { entries: 17 });
    const { queue } = queueWith(child(() => ({ kind: 'out_of_memory' })));
    await queue.drain();
    const row = await review(sara, item.versionId);
    expect(row).toMatchObject({ outcome: 'failed', code: 'out_of_memory' });
    const replica = JSON.parse(row?.replica_jcs ?? '{}') as {
      backtests: { error_code: string; result_sha256: string | null }[];
    };
    expect(replica.backtests.every((backtest) => backtest.error_code === 'out_of_memory')).toBe(
      true,
    );
    expect(replica.backtests.every((backtest) => backtest.result_sha256 === null)).toBe(true);
    expect(await lastState(sara, item.versionId)).toBe('retired');
    // Su evaluación terminó sin resultado fuera de muestra con un código de REFREEZE_CODES.
    const second = await frozen(sara, nextSeed(), { entries: 17 });
    expect(second.versionId).not.toBe(item.versionId);
    expect(second.freeze.rules_id).toBe(item.freeze.rules_id);
    expect(await lastState(sara, second.versionId)).toBe('draft');
    await queueWith(child(matching(second.validationFromUtc))).queue.drain();
    expect(await lastState(sara, second.versionId)).toBe('reviewed');
    // El plazo del hijo tampoco se repite.
    const late = await frozen(sara, nextSeed(), { entries: 41 });
    await queueWith(child(() => ({ kind: 'timeout' }))).queue.drain();
    expect(await attempts(sara, late.versionId)).toBe(1);
    expect(await review(sara, late.versionId)).toMatchObject({
      outcome: 'failed',
      code: 'timeout',
    });
    expect(await lifecycle(sara, late.versionId)).toEqual([
      ['draft', 'research_engine', 'frozen'],
      ['retired', 'system', 'timeout'],
    ]);
  });

  it('un corte se repite tres veces seguidas; después espera 24 horas, otras tres, y falla con interrupted', async () => {
    const item = await frozen(tomas, nextSeed(), { entries: 19 });
    const { queue, lines } = queueWith(child(() => ({ kind: 'interrupted' })));
    await queue.drain();
    expect(await attempts(tomas, item.versionId)).toBe(3);
    expect(await review(tomas, item.versionId)).toBeNull();
    now += QUEUE_ROUND_WAIT_MS - 1;
    await queue.drain();
    expect(await attempts(tomas, item.versionId)).toBe(3);
    now += 1;
    await queue.drain();
    expect(await attempts(tomas, item.versionId)).toBe(6);
    expect(await review(tomas, item.versionId)).toMatchObject({
      outcome: 'failed',
      code: 'interrupted',
    });
    expect(
      lines.filter((line) => line.event === 'api_queue_job' && line.outcome === 'retry'),
    ).toHaveLength(6);
    // interrupted es de REFREEZE_CODES: las mismas reglas se vuelven a admitir.
    const second = await frozen(tomas, nextSeed(), { entries: 19 });
    await queueWith(child(matching(second.validationFromUtc))).queue.drain();
    expect(await lastState(tomas, second.versionId)).toBe('reviewed');
  });

  it('un BacktestSpec que falta en permanente/ o un dataset que ya no está publicado la retiran sin correr el hijo', async () => {
    const jobs: ReplicaJob[] = [];
    const missing = await frozen(lara, nextSeed(), { entries: 23, missing: 'latency_0' });
    const { queue } = queueWith(child(matching(missing.validationFromUtc), jobs));
    await queue.drain();
    expect(await review(lara, missing.versionId)).toMatchObject({
      outcome: 'failed',
      code: 'part_integrity_failed',
    });
    const gone = await frozen(lara, nextSeed(), { entries: 29 });
    const dataset = BACKTEST.spec.series[1]?.dataset_ids[0] ?? '';
    const { queue: withoutDataset } = queueWith(child(matching(gone.validationFromUtc), jobs), () =>
      Promise.resolve(publishedDatasets([dataset])),
    );
    await withoutDataset.drain();
    expect(await review(lara, gone.versionId)).toMatchObject({
      outcome: 'failed',
      code: 'data_unavailable',
    });
    expect(jobs).toEqual([]);
  });

  it('un hijo sin un mensaje válido o con R2 sin responder no deja revisión, y se repite', async () => {
    const item = await frozen(sara, nextSeed(), { entries: 31 });
    let calls = 0;
    const { queue, lines } = queueWith(
      child((job) => {
        calls += 1;
        if (calls === 1) {
          return { kind: 'message', message: { kind: 'storage_unavailable' } };
        }
        if (calls === 2) {
          // Los resultados de esos backtests, pero del VPS: no son de la réplica.
          return {
            kind: 'message',
            message: {
              kind: 'completed',
              backtests: orderOf(job).map((id) => ({
                result: handResult(id, 4800, 'vps'),
                daily: null,
              })),
            },
          };
        }
        return matching(item.validationFromUtc)(job);
      }),
    );
    await queue.drain();
    expect(await attempts(sara, item.versionId)).toBe(3);
    expect(
      lines
        .filter((line) => line.event === 'api_queue_job')
        .map((line) => ('code' in line ? line.code : null)),
    ).toEqual(['storage_unavailable', 'crashed', null]);
    expect(await review(sara, item.versionId)).toMatchObject({ outcome: 'passed' });
    // Un resultado de otro backtest tampoco vale.
    const other = await frozen(sara, nextSeed(), { entries: 43 });
    let tries = 0;
    await queueWith(
      child((job) => {
        tries += 1;
        return tries === 1
          ? {
              kind: 'message',
              message: {
                kind: 'completed',
                backtests: [{ result: handResult(other.ids.train, 1, 'api'), daily: null }],
              },
            }
          : matching(other.validationFromUtc)(job);
      }),
    ).queue.drain();
    expect(await attempts(sara, other.versionId)).toBe(2);
    expect(await review(sara, other.versionId)).toMatchObject({ outcome: 'passed' });
  });

  it('las réplicas van detrás de los estadísticos (ADR-0025 §10)', async () => {
    const ines = await account('ines');
    const item = await frozen(ines, nextSeed(), { entries: 47 });
    // Otra búsqueda de la cuenta, con su resumen y sin sus estadísticos.
    const spec = searchSpec(nextSeed());
    const searchId = deriveResearchSearchId(spec);
    await ready(admin).query(
      `INSERT INTO buoh_api.research_searches
         (account_id, search_id, credential_id, spec_jcs, dataset_set_id, manifests_jcs,
          registered_at_utc)
       SELECT account_id, $2, credential_id, $3, dataset_set_id, manifests_jcs, registered_at_utc
         FROM buoh_api.research_searches WHERE account_id = $1 LIMIT 1`,
      [ines.accountId, searchId, canonicalJson(spec)],
    );
    const summary = researchSearchSummarySchema.parse({
      ...structuredClone(RESEARCH.summary),
      search_id: searchId,
      series: spec.series.map((serie, index) => ({
        ...structuredClone(RESEARCH.summary.series[index] ?? RESEARCH.summary.series[0]),
        role: serie.role,
        symbol: serie.symbol,
        control: serie.role === 'market' ? null : ('not_approved' as const),
      })),
    });
    const summaryJcs = canonicalJson(summary);
    await ready(admin).query(
      `INSERT INTO buoh_api.research_search_summaries
         (account_id, search_id, credential_id, summary_id, summary_jcs, summarized_at_utc)
       VALUES ($1, $2, $3, $4, $5, '2026-12-03T11:00:00.000Z')`,
      [ines.accountId, searchId, ines.credentialId, `sha256:${sha256Hex(summaryJcs)}`, summaryJcs],
    );
    const started: string[] = [];
    const { queue } = queueWith(
      (job) => {
        started.push('review');
        return child(matching(item.validationFromUtc))(job);
      },
      () => Promise.resolve(publishedDatasets()),
      () => {
        started.push('statistics');
        return { result: Promise.resolve({ kind: 'out_of_memory' }), stop: () => undefined };
      },
    );
    await queue.drain();
    expect(started).toEqual(['statistics', 'review']);
    expect(await lastState(ines, item.versionId)).toBe('reviewed');
  });
});

describe('las tablas de la revisión son append-only y comprueban sus documentos (ADR-0019 §7)', () => {
  it('con el rol de la API, UPDATE, DELETE y TRUNCATE fallan con 42501; como su dueño, 23001', async () => {
    const state = (pool: Pool, text: string) =>
      pool.query(text).then(
        () => null,
        (error: unknown) => String((error as { code?: unknown }).code),
      );
    for (const table of [
      'strategy_reviews',
      'strategy_replica_results',
      'strategy_replica_attempts',
    ]) {
      const { rows } = await ready(admin).query<{ n: number }>(
        `SELECT count(*)::int AS n FROM buoh_api.${table}`,
      );
      expect(rows[0]?.n, table).toBeGreaterThan(0);
      for (const text of [
        `UPDATE buoh_api.${table} SET account_id = account_id`,
        `DELETE FROM buoh_api.${table}`,
        `TRUNCATE buoh_api.${table}`,
      ]) {
        expect(await state(ready(api), text), text).toBe('42501');
      }
      for (const text of [
        `UPDATE buoh_api.${table} SET account_id = account_id`,
        `DELETE FROM buoh_api.${table}`,
        `TRUNCATE buoh_api.${table} CASCADE`,
      ]) {
        expect(await state(ready(admin), text), text).toBe('23001');
      }
    }
  });

  it('la base no deja una revisión cuyas columnas no son las de su réplica', async () => {
    const item = await frozen(pedro, nextSeed(), { entries: 37 });
    const { rows } = await ready(admin).query<Record<string, unknown>>(
      `SELECT r.account_id, r.outcome, r.code, r.replica_id, r.replica_jcs, r.reviewed_at_utc,
              r.audit_event_id
         FROM buoh_api.strategy_reviews r WHERE r.outcome = 'passed' AND r.account_id = $1
        LIMIT 1`,
      [pedro.accountId],
    );
    const row: Record<string, unknown> = { ...(rows[0] ?? {}), version_id: item.versionId };
    const insert = (changes: Record<string, unknown>) => {
      const values = { ...row, ...changes };
      const columns = Object.keys(values);
      return ready(admin)
        .query(
          `INSERT INTO buoh_api.strategy_reviews (${columns.join(', ')})
           VALUES (${columns.map((_, index) => `$${String(index + 1)}`).join(', ')})`,
          Object.values(values),
        )
        .then(
          () => null,
          (error: unknown) => String((error as { code?: unknown }).code),
        );
    };
    const replica = JSON.parse(String(row['replica_jcs'])) as Record<string, unknown>;
    const ownJcs = canonicalJson({ ...replica, version_id: item.versionId });
    const own = { replica_jcs: ownJcs, replica_id: `sha256:${sha256Hex(ownJcs)}` };
    for (const changes of [
      // La réplica de otra versión.
      {},
      { ...own, replica_id: `sha256:${'0'.repeat(64)}` },
      { ...own, outcome: 'failed' },
      { ...own, code: 'hash_mismatch' },
      { ...own, outcome: 'failed', code: 'otro_codigo' },
      { outcome: 'failed', code: 'hash_mismatch', replica_jcs: null, replica_id: null },
      { ...own, outcome: 'failed', code: 'definition_mismatch' },
    ]) {
      expect(await insert(changes), JSON.stringify(Object.keys(changes))).toBe('23514');
    }
    // Cada código de REVIEW_FAILURE_CODES cabe en la CHECK, con su réplica o sin ella.
    const client = await ready(admin).connect();
    try {
      const attempt = async (statements: () => Promise<unknown>) => {
        await client.query('BEGIN');
        try {
          await statements();
          return null;
        } catch (error) {
          return String((error as { code?: unknown }).code);
        } finally {
          await client.query('ROLLBACK');
        }
      };
      const insertWith = (changes: Record<string, unknown>) => {
        const values = { ...row, ...changes };
        const columns = Object.keys(values);
        return client.query(
          `INSERT INTO buoh_api.strategy_reviews (${columns.join(', ')})
           VALUES (${columns.map((_, index) => `$${String(index + 1)}`).join(', ')})`,
          Object.values(values),
        );
      };
      for (const code of REVIEW_FAILURE_CODES) {
        const without = code === 'definition_mismatch' || code === 'pre_registration_incomplete';
        const changes = without
          ? { outcome: 'failed', code, replica_jcs: null, replica_id: null }
          : { ...own, outcome: 'failed', code };
        expect(await attempt(() => insertWith(changes)), code).toBeNull();
      }
      // Un resultado de más de 1 MiB, con su SHA-256.
      const big = 'x'.repeat(1024 * 1024 + 1);
      expect(
        await attempt(async () => {
          await insertWith(own);
          await client.query(
            `INSERT INTO buoh_api.strategy_replica_results
               (account_id, version_id, result_sha256, result_jcs)
             VALUES ($1, $2, $3, $4)`,
            [row['account_id'], item.versionId, sha256Hex(big), big],
          );
        }),
      ).toBe('23514');
    } finally {
      client.release();
    }
    const result = handResult(item.ids.train, 1, 'api');
    const text = canonicalJson(result);
    await expect(
      ready(admin)
        .query(
          `INSERT INTO buoh_api.strategy_replica_results (account_id, version_id, result_sha256, result_jcs)
           SELECT account_id, version_id, $1, $2 FROM buoh_api.strategy_reviews LIMIT 1`,
          ['0'.repeat(64), text],
        )
        .then(
          () => null,
          (error: unknown) => String((error as { code?: unknown }).code),
        ),
    ).resolves.toBe('23514');
  });
});

describe('el hijo de verdad (dist/cli/replica.js)', { timeout: 120_000 }, () => {
  it('con el token api y los datasets del padre, da los hashes lógicos de la repetición del VPS', async () => {
    const { datasets, reader, series } = scenario();
    for (const [key, bytes] of reader.objects) {
      await capture.putIfAbsent(key, bytes, 'application/octet-stream');
    }
    const definition = definitionWith();
    const validation = scenarioSpec(definition, series, {
      window_from_utc: at(250),
      window_to_utc: at(500),
    });
    const specs: BacktestSpec[] = [
      scenarioSpec(definition, series, { window_from_utc: at(60), window_to_utc: at(250) }),
      validation,
      { ...validation, execution: { cost_scale: '1.5', latency_ms: 1000 } },
      { ...validation, execution: { cost_scale: '1', latency_ms: 2000 } },
    ];
    const vps = await runBacktests({
      backtests: specs.map((spec) => ({ definition, spec })),
      datasets,
      environment: backtestEnvironment('vps'),
      reader,
      store: new MemoryResultStore(),
    });
    const job: ReplicaJob = {
      groups: [{ datasets, backtests: specs.map((spec) => ({ spec, definition })) }],
    };
    const running = startChild({
      script: CHILD,
      env: {
        [REPLICA_CHILD_VARIABLES.endpoint]: worker.s3.endpoint,
        [REPLICA_CHILD_VARIABLES.region]: worker.s3.region,
        [REPLICA_CHILD_VARIABLES.bucket]: worker.s3.bucket,
        [REPLICA_CHILD_VARIABLES.accessKeyId]: worker.s3.accessKeyId,
        [REPLICA_CHILD_VARIABLES.secretAccessKey]: worker.s3.secretAccessKey,
      },
      limits: REPLICA_CHILD_LIMITS,
      message: job,
    });
    const outcome = await running.result;
    expect(outcome.kind).toBe('message');
    const parsed = replicaOutcomeSchema.parse(outcome.kind === 'message' ? outcome.message : null);
    if (parsed.kind !== 'completed') {
      throw new TypeError('La réplica no terminó.');
    }
    expect(parsed.backtests.map((item) => item.result.status)).toEqual(
      specs.map(() => 'completed'),
    );
    expect(parsed.backtests.map((item) => item.result.environment.runner)).toEqual(
      specs.map(() => 'api'),
    );
    expect(parsed.backtests.map((item) => deriveBacktestResultLogicalSha256(item.result))).toEqual(
      vps.map((item) => deriveBacktestResultLogicalSha256(item.result)),
    );
    // Sin el token, no arranca.
    const without = await startChild({
      script: CHILD,
      env: {},
      limits: REPLICA_CHILD_LIMITS,
      message: job,
    }).result;
    expect(without.kind).toBe('crashed');
  });
});
