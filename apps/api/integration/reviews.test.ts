import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  auditEventSchema,
  deriveEvidenceReportId,
  evidenceReportSchema,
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
  strategyDecisionSchema,
  strategyEvidenceSchema,
  type AuditEvent,
  type BacktestResult,
  type BacktestSpec,
  type JsonValue,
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
import type { AuthenticatedSession } from '../src/accounts/sessions.js';
import { createRateLimiter } from '../src/accounts/limits.js';
import { hotp, totpStep } from '../src/auth/totp.js';
import { ApiRequestError, StorageUnavailableError } from '../src/errors.js';
import { createUuidV7Generator } from '../src/ids.js';
import type { ApiLogLine } from '../src/log.js';
import { loadPostgresConfig, type PostgresConfig } from '../src/postgres/config.js';
import { migrate } from '../src/postgres/migrate.js';
import { createPool, SERVICE_POOL_TIMEOUTS } from '../src/postgres/pool.js';
import {
  DRIFT_CHILD_LIMITS,
  REPLICA_CHILD_LIMITS,
  startChild,
  type ChildOutcome,
  type RunningChild,
} from '../src/queue/child.js';
import { createEvaluationQueue, QUEUE_ROUND_WAIT_MS } from '../src/queue/queue.js';
import type { StatisticsJob } from '../src/research/statistics.js';
import {
  DRIFT_BASIS_FAILURES,
  driftBasisSchema,
  driftJobSchema,
  driftOutcomeSchema,
  driftStatisticsSchema,
  driftTestOf,
  type DriftJob,
  type DriftRow,
} from '../src/research/drift.js';
import type { DriftSample } from '../src/signals/reader.js';
import type { ResearchStoredDataset } from '../src/research/datasets.js';
import { ResearchFreezeRejectedError } from '../src/research/freezes.js';
import { createResearchRejectionBuffer } from '../src/research/rejections.js';
import {
  REPLICA_CHILD_VARIABLES,
  replicaOutcomeSchema,
  type ReplicaJob,
} from '../src/research/replica.js';
import { prepareReplica, type ReplicaPreparation } from '../src/research/replica-plan.js';
import {
  OUT_OF_SAMPLE_PARTS_MAX_BYTES,
  outOfSampleOutcomeSchema,
  type OutOfSampleJob,
  type OutOfSampleOutcome,
} from '../src/research/oos.js';
import { runOutOfSample } from '../src/research/oos-run.js';
import { createResearchCommandService, createResearchService } from '../src/research/service.js';
import {
  openShadowVersions,
  shadowDefinitionOf,
  StrategyDecisionRejectedError,
} from '../src/strategies/decision.js';
import { createStrategyRegistry, listStrategyVersions } from '../src/strategies/registry.js';
import { freezeOf, R100_DEFINITION } from '../test/freeze-fixture.js';

/**
 * La réplica y la revisión técnica de cada versión congelada (ADR-0025 §5, §6, §10 y §12; PR 5a de
 * su §15) contra el PostgreSQL local, sin TLS, y el S3-compatible local: la cola, que la pasa a
 * `reviewed` o la retira con su entrada `strategy_reviewed`, sus cortes y sus fallos, la excepción
 * de `already_frozen` y las tablas append-only. Las congelaciones se registran con el servicio, como
 * en integration/freezes.test.ts; el hijo es uno de mentira, que da los resultados que se le piden,
 * salvo en la última prueba, que arranca el de verdad, `dist/cli/replica.js`, con los datasets
 * sintéticos de apps/backtest y su entorno de solo lectura. Desde el PR 5b prueba también la prueba
 * fuera de muestra de cada versión revisada, con su informe y su entrada `oos_test_completed`, la
 * excepción de `already_frozen` que deja y sus tablas, con un hijo de mentira que da el resultado de
 * los datasets sintéticos y con el de verdad, `dist/cli/fuera-de-muestra.js`.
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

/**
 * Una validación de 60 días con horario y 60 operaciones que gana, en tres tramos que ganan: los de
 * la ventana de validación de las búsquedas de la prueba, como los parte la réplica (ADR-0025 §4).
 */
function winningDaily(fromUtc: string) {
  const from = Date.parse(fromUtc);
  const to = Date.parse(RESEARCH.spec.windows.validation.to_utc);
  const third = Math.floor((to - from) / (3 * 86_400_000)) * 86_400_000;
  return {
    daily_cents: Array.from({ length: 60 }, (_, day) => (day % 3 === 0 ? 40 : 100)),
    schedule_days: 60,
    trades: 60,
    subwindows: [0, 1, 2].map((index) => ({
      from_ms: from + index * third,
      to_ms: index === 2 ? to : from + (index + 1) * third,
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

/** Las horas en que podía decidir de cada backtest de mentira: 30 días. */
const VALIDATION_DECIDABLE_MS = 30 * 86_400_000;

/** Los resultados de la réplica que coinciden con las repeticiones, con la validación que gana. */
function matching(from: string, cents: Partial<Record<string, number>> = {}) {
  return (job: ReplicaJob): ChildOutcome => ({
    kind: 'message',
    message: {
      kind: 'completed',
      // El entrenamiento y la validación dan sus días, y la validación, sus operaciones (PR 5b).
      backtests: orderOf(job).map((id, index) => ({
        result: handResult(id, cents[id] ?? 4800, 'api'),
        daily: index <= 1 ? winningDaily(from) : null,
        // Las horas en que podía decidir, que usa la base de la deriva (PR 7b de ADR-0026 §13).
        decidable_ms: VALIDATION_DECIDABLE_MS,
        trade_cents: index === 1 ? [(cents[id] ?? 4800) + 500, -500] : null,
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
    outOfSample: null,
    drift: null,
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
    await waitForNoSessions(platform, DATABASE);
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
                decidable_ms: null,
                trade_cents: null,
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
                backtests: [
                  {
                    result: handResult(other.ids.train, 1, 'api'),
                    daily: null,
                    decidable_ms: null,
                    trade_cents: null,
                  },
                ],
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
      groups: [
        {
          datasets,
          backtests: specs.map((spec, index) => ({ spec, definition, trades: index === 1 })),
        },
      ],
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
    // Y las horas en que podía decidir de cada uno, que usa la base de la deriva (PR 7b de
    // ADR-0026 §13), como en el VPS.
    expect(vps.every((item) => (item.decidable_ms ?? 0) > 0)).toBe(true);
    expect(parsed.backtests.map((item) => item.decidable_ms)).toEqual(
      vps.map((item) => item.decidable_ms),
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

// --- La prueba fuera de muestra (ADR-0025 §7, §10, §11 y §12; PR 5b de su §15) ---

const OOS_CHILD = fileURLToPath(new URL('../dist/cli/fuera-de-muestra.js', import.meta.url));
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** Un dataset publicado y verificado de una secuencia, con sus ticks si es de datos. */
function liveDataset(
  sequence: string,
  ticks: { readonly from_utc: string; readonly to_utc: string } | null,
  publishedAtUtc: string,
): ResearchStoredDataset {
  const id = `sha256:${sha256Hex(`${sequence} ${publishedAtUtc}`)}`;
  return {
    dataset_id: id,
    sequence,
    log: 1,
    first_segment: 0,
    last_segment: 0,
    published_at_utc: publishedAtUtc,
    verified: true,
    ticks,
    candles: null,
    manifest: {
      dataset_id: id,
      sequence,
      log_number: 1,
      first_segment: 0,
      last_segment: 0,
      manifest_key: `manifests/${id}/0190/${'c'.repeat(64)}.json`,
      manifest_document_sha256: 'c'.repeat(64),
      manifest_object_bytes_sha256: 'd'.repeat(64),
    },
  };
}

/**
 * Los datasets de la captura en vivo de R_100 y de los lotes que cubren `[desde, hasta]`, con los
 * horarios publicados después de su fin; sin `covering`, la captura termina una hora antes.
 */
function liveDatasets(fromUtc: string, toUtc: string, covering = true): ResearchStoredDataset[] {
  const published = new Date(Date.parse(toUtc) + HOUR_MS).toISOString();
  const end = new Date(Date.parse(toUtc) + (covering ? 1 : -1) * HOUR_MS).toISOString();
  return [
    liveDataset(
      'R_100',
      { from_utc: new Date(Date.parse(fromUtc) - DAY_MS).toISOString(), to_utc: end },
      published,
    ),
    liveDataset('lotes_cotizaciones', null, published),
    liveDataset('lotes_horarios', null, published),
  ];
}

/** El resultado de la prueba con los datasets sintéticos de apps/backtest, como lo da el hijo. */
let template: Extract<OutOfSampleOutcome, { kind: 'completed' }> | undefined;
async function templateOutcome(): Promise<Extract<OutOfSampleOutcome, { kind: 'completed' }>> {
  if (template === undefined) {
    const { datasets, reader, series } = scenario();
    const definition = definitionWith();
    const outcome = await runOutOfSample(
      {
        spec: scenarioSpec(definition, series),
        definition,
        datasets,
        validation_trade_cents: [5300, -500],
      },
      reader,
    );
    if (outcome.kind !== 'completed' || outcome.result.status !== 'completed') {
      throw new TypeError('La prueba sintética no terminó.');
    }
    template = outcomeOf(outcome);
  }
  return template;
}

const outcomeOf = (value: OutOfSampleOutcome) => {
  const parsed = outOfSampleOutcomeSchema.parse(JSON.parse(JSON.stringify(value)));
  if (parsed.kind !== 'completed') {
    throw new TypeError('Falta el resultado.');
  }
  return parsed;
};

/** Lo que da el hijo de mentira de la prueba: el resultado sintético, para el backtest del trabajo. */
function asJob(
  job: OutOfSampleJob,
  base: Extract<OutOfSampleOutcome, { kind: 'completed' }>,
  overrides: Partial<Extract<OutOfSampleOutcome, { kind: 'completed' }>> = {},
): ChildOutcome {
  return {
    kind: 'message',
    message: {
      ...base,
      result: { ...base.result, backtest_id: deriveBacktestId(job.spec) },
      ...overrides,
    },
  };
}

function oosChild(
  respond: (job: OutOfSampleJob) => ChildOutcome | Promise<ChildOutcome>,
  jobs: OutOfSampleJob[] = [],
): (job: OutOfSampleJob) => RunningChild {
  return (job) => {
    jobs.push(job);
    return { result: Promise.resolve(respond(job)), stop: () => undefined };
  };
}

/** Una cola con las réplicas, que coinciden, y la prueba fuera de muestra. */
function oosQueueWith(
  start: ((job: OutOfSampleJob) => RunningChild) | null,
  datasets: () => Promise<readonly ResearchStoredDataset[]>,
  review: (job: ReplicaJob) => RunningChild = (job) => child(matching(VALIDATION_FROM))(job),
) {
  const lines: ApiLogLine[] = [];
  const queue = createEvaluationQueue({
    pool: ready(api),
    clock,
    newId,
    log: (line) => lines.push(line),
    isReady: () => true,
    startStatistics: null,
    reviews: {
      prepare: (item) =>
        prepareReplica(item, { objects, datasets: () => Promise.resolve(publishedDatasets()) }),
      start: review,
    },
    outOfSample: start === null ? null : { datasets, start },
    drift: null,
    schedule: () => () => undefined,
  });
  return { queue, lines };
}

const VALIDATION_FROM = RESEARCH.spec.windows.validation.from_utc;

interface Revised extends Frozen {
  readonly windows: {
    readonly indicators: string;
    readonly from: string;
    readonly to: string;
  };
}

/** Una versión congelada y revisada (`reviewed`), con su ventana fuera de muestra. */
async function revised(owner: Account, entries: number, demonstration = false): Promise<Revised> {
  const item = await frozen(owner, nextSeed(), { entries, demonstration });
  await queueWith(child(matching(item.validationFromUtc))).queue.drain();
  expect(await lastState(owner, item.versionId)).toBe('reviewed');
  const { rows } = await ready(admin).query<{ pre_registration_jcs: string }>(
    `SELECT pre_registration_jcs FROM buoh_api.research_freezes
      WHERE account_id = $1 AND version_id = $2`,
    [owner.accountId, item.versionId],
  );
  const pre = JSON.parse(rows[0]?.pre_registration_jcs ?? '{}') as {
    windows: {
      out_of_sample: { from_utc: string; to_utc: string };
      out_of_sample_indicators_from_utc: string;
    };
  };
  return {
    ...item,
    windows: {
      indicators: pre.windows.out_of_sample_indicators_from_utc,
      from: pre.windows.out_of_sample.from_utc,
      to: pre.windows.out_of_sample.to_utc,
    },
  };
}

async function oosRow(owner: Account, versionId: string) {
  const { rows } = await ready(admin).query<{
    outcome: string;
    code: string | null;
    result_sha256: string | null;
    result_jcs: string | null;
    report_id: string;
    report_jcs: string;
    audit_event_id: string;
  }>(
    `SELECT outcome, code, result_sha256, result_jcs, report_id, report_jcs, audit_event_id
       FROM buoh_api.strategy_oos_tests WHERE account_id = $1 AND version_id = $2`,
    [owner.accountId, versionId],
  );
  return rows[0] ?? null;
}

async function oosAttempts(owner: Account, versionId: string): Promise<number> {
  const { rows } = await ready(admin).query<{ n: number }>(
    `SELECT count(*)::int AS n FROM buoh_api.strategy_oos_attempts
      WHERE account_id = $1 AND version_id = $2`,
    [owner.accountId, versionId],
  );
  return rows[0]?.n ?? 0;
}

async function oosAudit(owner: Account): Promise<AuditEvent[]> {
  const { rows } = await ready(admin).query<{ event_jcs: string }>(
    `SELECT event_jcs FROM buoh_api.audit_events
      WHERE account_id = $1 AND action = 'oos_test_completed' ORDER BY audit_event_id`,
    [owner.accountId],
  );
  return rows.map((row) => auditEventSchema.parse(JSON.parse(row.event_jcs)));
}

const ownJobs = (jobs: readonly OutOfSampleJob[], versionId: string) =>
  jobs.filter((job) => job.spec.strategy_version_id === versionId);

describe('la prueba fuera de muestra en la cola, contra PostgreSQL (ADR-0025 §7, §10 y §11; PR 5b)', () => {
  let olga: Account;
  let pablo: Account;
  let rosa: Account;

  beforeAll(async () => {
    olga = await account('olga');
    pablo = await account('pablo');
    rosa = await account('rosa');
  });

  it('espera al fin de su ventana y a los datasets que la cubren, y guarda su resultado, sus partes, su informe y oos_test_completed', async () => {
    const item = await revised(olga, 53);
    const base = await templateOutcome();
    let covering = false;
    const jobs: OutOfSampleJob[] = [];
    const { queue, lines } = oosQueueWith(
      oosChild((job) => asJob(job, base), jobs),
      () => Promise.resolve(liveDatasets(item.windows.indicators, item.windows.to, covering)),
    );
    // Sin el token api o buoh_api_lectura, las pruebas esperan.
    now = Date.parse(item.windows.to);
    await oosQueueWith(null, () => Promise.resolve([])).queue.drain();
    expect(await oosAttempts(olga, item.versionId)).toBe(0);
    // Con la ventana abierta, no corre.
    now = Date.parse(item.windows.to) - 1;
    await queue.drain();
    expect(ownJobs(jobs, item.versionId)).toEqual([]);
    // Cerrada, sin datasets que la cubran: espera, y no los vuelve a mirar hasta una hora después.
    now = Date.parse(item.windows.to);
    await queue.drain();
    covering = true;
    now += HOUR_MS - 1;
    await queue.drain();
    expect(await oosAttempts(olga, item.versionId)).toBe(0);
    now += 1;
    await queue.drain();
    expect(await oosAttempts(olga, item.versionId)).toBe(1);
    const job = must(ownJobs(jobs, item.versionId)[0]);
    expect(ownJobs(jobs, item.versionId)).toHaveLength(1);
    // El trabajo: la ventana del registro previo, sobre la captura en vivo y los lotes, con las
    // operaciones de la validación de la réplica.
    expect(job.spec).toMatchObject({
      strategy_version_id: item.versionId,
      indicators_from_utc: item.windows.indicators,
      window_from_utc: item.windows.from,
      window_to_utc: item.windows.to,
      execution: { cost_scale: '1' },
    });
    expect(job.spec.series.map((serie) => serie.sequence)).toEqual([
      'R_100',
      'lotes_cotizaciones',
      'lotes_horarios',
    ]);
    expect(job.validation_trade_cents).toEqual([5300, -500]);
    expect(job.datasets).toHaveLength(3);
    // Lo que guarda: menos de 30 operaciones, «no validada» por muestra, con su resultado.
    const row = must(await oosRow(olga, item.versionId));
    expect(row).toMatchObject({ outcome: 'not_validated', code: 'insufficient_sample' });
    const result = backtestResultSchema.parse(JSON.parse(must(row.result_jcs)));
    expect(result.backtest_id).toBe(deriveBacktestId(job.spec));
    expect(row.result_sha256).toBe(sha256Hex(must(row.result_jcs)));
    const report = evidenceReportSchema.parse(JSON.parse(row.report_jcs));
    expect(deriveEvidenceReportId(report)).toBe(row.report_id);
    expect(canonicalJson(report)).toBe(row.report_jcs);
    expect(report).toMatchObject({
      version_id: item.versionId,
      outcome: 'not_validated',
      code: 'insufficient_sample',
      out_of_sample: { backtest_id: result.backtest_id },
      betting: { trades: must(result.metrics).trade_count, threshold: '200' },
    });
    expect(
      report.frozen_versions.filter((version) => version.version_id === item.versionId),
    ).toEqual([expect.objectContaining({ outcome: 'not_validated', code: 'insufficient_sample' })]);
    const { rows: parts } = await ready(admin).query<{
      object_sha256: string;
      object_bytes: Buffer;
    }>(
      `SELECT object_sha256, object_bytes FROM buoh_api.strategy_oos_parts
        WHERE account_id = $1 AND version_id = $2 ORDER BY object_sha256`,
      [olga.accountId, item.versionId],
    );
    expect(parts.map((part) => part.object_sha256)).toEqual(
      [...new Set(result.parts.map((part) => part.object_sha256))].sort(),
    );
    for (const part of parts) {
      expect(sha256Hex(part.object_bytes)).toBe(part.object_sha256);
    }
    const [entry] = await oosAudit(olga);
    expect(entry).toMatchObject({
      actor: 'system',
      action: 'oos_test_completed',
      reason: 'not_validated',
      code: 'insufficient_sample',
      request_id: null,
    });
    expect(entry?.audit_event_id).toBe(row.audit_event_id);
    expect(entry?.objects.map((object) => [object.kind, object.id])).toEqual([
      ['account', olga.accountId],
      ['strategy_oos_result', `sha256:${must(row.result_sha256)}`],
      ['strategy_version', item.versionId],
    ]);
    // Sigue en reviewed: la decide el propietario (ADR-0025 §11).
    expect(await lastState(olga, item.versionId)).toBe('reviewed');
    expect(lines).toContainEqual(
      expect.objectContaining({
        event: 'api_queue_job',
        job: 'oos',
        outcome: 'not_validated',
        code: 'insufficient_sample',
      }),
    );
    // Una sola vez: no la vuelve a correr.
    now += DAY_MS;
    await queue.drain();
    expect(ownJobs(jobs, item.versionId)).toHaveLength(1);
    // Las versiones retiradas en su revisión técnica no se prueban, y ninguna deja api_queue_failed.
    expect(lines.filter((line) => line.event === 'api_queue_failed')).toEqual([]);
    // Con su resultado fuera de muestra, las mismas reglas siguen siendo un segundo intento.
    await expect(rejection(frozen(olga, nextSeed(), { entries: 53 }))).resolves.toBe(
      'already_frozen',
    );
  });

  it('una de demostración termina demonstration, y el informe lo dice', async () => {
    const item = await revised(pablo, 59, true);
    const base = await templateOutcome();
    now = Date.parse(item.windows.to);
    const { queue } = oosQueueWith(
      oosChild((job) => asJob(job, base)),
      () => Promise.resolve(liveDatasets(item.windows.indicators, item.windows.to)),
    );
    await queue.drain();
    const row = must(await oosRow(pablo, item.versionId));
    expect(row).toMatchObject({ outcome: 'demonstration', code: null });
    const report = evidenceReportSchema.parse(JSON.parse(row.report_jcs));
    expect(report.limitations).toEqual(
      expect.arrayContaining(['demonstration_no_edge', 'no_neighbors', 'vps_asserted']),
    );
    expect(report.pre_registration.demonstration).toBe(true);
  });

  it('sin datasets que cubran la ventana 7 días después de su fin termina data_unavailable, y las mismas reglas se vuelven a admitir', async () => {
    const item = await revised(rosa, 61);
    const jobs: OutOfSampleJob[] = [];
    const { queue } = oosQueueWith(
      oosChild(() => ({ kind: 'crashed' }), jobs),
      () => Promise.resolve(liveDatasets(item.windows.indicators, item.windows.to, false)),
    );
    await expect(rejection(frozen(rosa, nextSeed(), { entries: 61 }))).resolves.toBe(
      'already_frozen',
    );
    now = Date.parse(item.windows.to) + 7 * DAY_MS - 1;
    await queue.drain();
    expect(await oosRow(rosa, item.versionId)).toBeNull();
    now += 1;
    await queue.drain();
    const row = must(await oosRow(rosa, item.versionId));
    expect(row).toMatchObject({
      outcome: 'not_validated',
      code: 'data_unavailable',
      result_jcs: null,
      result_sha256: null,
    });
    expect(ownJobs(jobs, item.versionId)).toEqual([]);
    expect(await oosAttempts(rosa, item.versionId)).toBe(0);
    const report = evidenceReportSchema.parse(JSON.parse(row.report_jcs));
    expect(report).toMatchObject({ out_of_sample: null, betting: null, baseline: null });
    const [entry] = await oosAudit(rosa);
    expect(entry?.objects.map((object) => object.kind)).toEqual(['account', 'strategy_version']);
    // data_unavailable es de REFREEZE_CODES: otra búsqueda puede congelar las mismas reglas.
    const second = await frozen(rosa, nextSeed(), { entries: 61 });
    expect(second.freeze.rules_id).toBe(item.freeze.rules_id);
    expect(await lastState(rosa, second.versionId)).toBe('draft');
  });

  it('un backtest fallido, la memoria del hijo y unas partes de más de 8 MiB la terminan con su código, sin resultado', async () => {
    const base = await templateOutcome();
    const failed = await revised(olga, 67);
    const memory = await revised(olga, 71);
    const large = await revised(olga, 73);
    now = Math.max(...[failed, memory, large].map((item) => Date.parse(item.windows.to)));
    const coverage = [failed, memory, large].flatMap((item) =>
      liveDatasets(item.windows.indicators, item.windows.to),
    );
    const { queue } = oosQueueWith(
      oosChild((job): ChildOutcome => {
        if (job.spec.strategy_version_id === memory.versionId) {
          return { kind: 'out_of_memory' };
        }
        if (job.spec.strategy_version_id === large.versionId) {
          return asJob(job, base, { parts: [], parts_too_large: true, statistics: null });
        }
        const id = deriveBacktestId(job.spec);
        return asJob(job, base, {
          result: {
            ...base.result,
            backtest_id: id,
            status: 'failed',
            error_code: 'series_not_contiguous',
            metrics: null,
            assumptions: null,
            parts: [],
          },
          parts: [],
          statistics: null,
        });
      }),
      () =>
        Promise.resolve(
          coverage.filter(
            (dataset, index, all) =>
              all.findIndex((other) => other.dataset_id === dataset.dataset_id) === index,
          ),
        ),
    );
    await queue.drain();
    expect(await oosRow(olga, failed.versionId)).toMatchObject({
      outcome: 'not_validated',
      code: 'series_not_contiguous',
      result_jcs: null,
    });
    expect(await oosRow(olga, memory.versionId)).toMatchObject({
      outcome: 'not_validated',
      code: 'out_of_memory',
    });
    expect(await oosRow(olga, large.versionId)).toMatchObject({
      outcome: 'not_validated',
      code: 'result_too_large',
    });
    expect(OUT_OF_SAMPLE_PARTS_MAX_BYTES).toBe(8 * 1024 * 1024);
    for (const item of [failed, memory, large]) {
      expect(await oosAttempts(olga, item.versionId)).toBe(1);
    }
  });

  it('un corte se repite tres veces seguidas; después espera 24 horas, otras tres, y falla con interrupted', async () => {
    const item = await revised(pablo, 79);
    now = Date.parse(item.windows.to);
    const jobs: OutOfSampleJob[] = [];
    const { queue } = oosQueueWith(
      oosChild(
        (job) =>
          job.spec.strategy_version_id === item.versionId
            ? { kind: 'interrupted' }
            : { kind: 'crashed' },
        jobs,
      ),
      () => Promise.resolve(liveDatasets(item.windows.indicators, item.windows.to)),
    );
    await queue.drain();
    expect(await oosAttempts(pablo, item.versionId)).toBe(3);
    now += QUEUE_ROUND_WAIT_MS - 1;
    await queue.drain();
    expect(await oosAttempts(pablo, item.versionId)).toBe(3);
    now += 1;
    await queue.drain();
    expect(await oosAttempts(pablo, item.versionId)).toBe(6);
    expect(await oosRow(pablo, item.versionId)).toMatchObject({
      outcome: 'not_validated',
      code: 'interrupted',
      result_jcs: null,
    });
  });

  it('un mensaje con partes que no son las que cita, o con R2 sin responder, no deja prueba, y se repite', async () => {
    const item = await revised(rosa, 83);
    const base = await templateOutcome();
    now = Date.parse(item.windows.to);
    let calls = 0;
    const { queue, lines } = oosQueueWith(
      oosChild((job): ChildOutcome => {
        if (job.spec.strategy_version_id !== item.versionId) {
          return { kind: 'crashed' };
        }
        calls += 1;
        if (calls === 1) {
          return { kind: 'message', message: { kind: 'storage_unavailable' } };
        }
        if (calls === 2) {
          // Unas partes del mismo tamaño, con un byte cambiado: no son las que cita.
          return asJob(job, base, {
            parts: base.parts.map((part) => {
              const bytes = Buffer.from(part.base64, 'base64');
              bytes[0] = (bytes[0] ?? 0) ^ 1;
              return { ...part, base64: bytes.toString('base64') };
            }),
          });
        }
        if (calls === 3) {
          // El resultado de otro backtest.
          return { kind: 'message', message: { ...base } };
        }
        return asJob(job, base);
      }),
      () => Promise.resolve(liveDatasets(item.windows.indicators, item.windows.to)),
    );
    // Tres intentos sin resultado: espera 24 horas desde el tercero, y el cuarto la guarda.
    await queue.drain();
    expect(await oosAttempts(rosa, item.versionId)).toBe(3);
    expect(await oosRow(rosa, item.versionId)).toBeNull();
    now += QUEUE_ROUND_WAIT_MS;
    await queue.drain();
    expect(await oosAttempts(rosa, item.versionId)).toBe(4);
    expect(
      lines
        .filter((line) => line.event === 'api_queue_job' && line.job === 'oos')
        .map((line) => [line.outcome, line.code]),
    ).toEqual(
      expect.arrayContaining([
        ['retry', 'storage_unavailable'],
        ['retry', 'crashed'],
        ['not_validated', 'insufficient_sample'],
      ]),
    );
    expect(await oosRow(rosa, item.versionId)).toMatchObject({ code: 'insufficient_sample' });
  });

  it('un resultado completo sin las horas de su ventana en que podía decidir no deja prueba, y se repite (PR 7b de ADR-0026 §13)', async () => {
    const owner = await account('zoe');
    const item = await revised(owner, 97);
    const base = await templateOutcome();
    now = Date.parse(item.windows.to);
    const { queue, lines } = oosQueueWith(
      oosChild((job): ChildOutcome =>
        job.spec.strategy_version_id === item.versionId
          ? asJob(job, base, { decidable_ms: null })
          : { kind: 'crashed' },
      ),
      () => Promise.resolve(liveDatasets(item.windows.indicators, item.windows.to)),
    );
    await queue.drain();
    expect(await oosAttempts(owner, item.versionId)).toBe(3);
    expect(await oosRow(owner, item.versionId)).toBeNull();
    expect(
      lines
        .filter((line) => line.event === 'api_queue_job' && line.job === 'oos')
        .map((line) => [line.outcome, line.code]),
    ).toEqual([
      ['retry', 'crashed'],
      ['retry', 'crashed'],
      ['retry', 'crashed'],
    ]);
  });

  it('las pruebas van detrás de las réplicas (ADR-0025 §10)', async () => {
    const tested = await revised(pablo, 89);
    // La pendiente se congela un milisegundo después: su ventana sigue abierta al probar la otra.
    now += 1;
    const pending = await frozen(pablo, nextSeed(), { entries: 97 });
    now = Date.parse(tested.windows.to);
    const started: string[] = [];
    const base = await templateOutcome();
    const { queue } = oosQueueWith(
      oosChild((job) => {
        started.push(`oos ${job.spec.strategy_version_id}`);
        return asJob(job, base);
      }),
      () => Promise.resolve(liveDatasets(tested.windows.indicators, tested.windows.to)),
      (job) => {
        started.push(`review ${job.groups[0]?.backtests[0]?.spec.strategy_version_id ?? ''}`);
        return child(matching(VALIDATION_FROM))(job);
      },
    );
    await queue.drain();
    const own = started.filter(
      (item) => item.endsWith(tested.versionId) || item.endsWith(pending.versionId),
    );
    // La réplica de la pendiente va antes que la prueba de la revisada, aunque se congeló después.
    expect(own).toEqual([`review ${pending.versionId}`, `oos ${tested.versionId}`]);
  });
});

/** La sesión del propietario de una cuenta, para el registro de estrategias. */
const sessionOf = (owner: Account): AuthenticatedSession => ({
  sessionId: newId(),
  sessionSecret: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8',
  accountId: owner.accountId,
  lastActivityMs: 0,
});

const registry = () => createStrategyRegistry({ pool: ready(api), clock, newId, engine: null });

/** Una versión revisada con su prueba fuera de muestra terminada, con el resultado sintético. */
async function tested(owner: Account, entries: number, demonstration = false): Promise<Revised> {
  const item = await revised(owner, entries, demonstration);
  const base = await templateOutcome();
  now = Date.parse(item.windows.to);
  await oosQueueWith(
    oosChild((job) => asJob(job, base)),
    () => Promise.resolve(liveDatasets(item.windows.indicators, item.windows.to)),
  ).queue.drain();
  expect(await oosRow(owner, item.versionId)).not.toBeNull();
  now += 60_000;
  return item;
}

const decisionRejectionOf = (promise: Promise<unknown>) =>
  promise.then(
    () => 'aplicada',
    (error: unknown) =>
      error instanceof StrategyDecisionRejectedError ? error.reason : (error as Error).name,
  );

async function decisionAudit(owner: Account): Promise<AuditEvent[]> {
  const { rows } = await ready(admin).query<{ event_jcs: string }>(
    `SELECT event_jcs FROM buoh_api.audit_events
      WHERE account_id = $1 AND action IN ('strategy_promoted', 'strategy_rejected')
      ORDER BY audit_event_id`,
    [owner.accountId],
  );
  return rows.map((row) => auditEventSchema.parse(JSON.parse(row.event_jcs)));
}

describe('la aprobación y el rechazo del propietario, contra PostgreSQL (ADR-0025 §11; ADR-0022 §10; PR 7)', () => {
  let irene: Account;
  let jorge: Account;

  beforeAll(async () => {
    irene = await account('irene');
    jorge = await account('jorge');
  });

  it('sin su informe espera; aprobar una de demostración crea su versión de shadow, que sigue bloqueando otra', async () => {
    const session = sessionOf(irene);
    const waiting = await revised(irene, 59, true);
    const request = (decision: 'approve' | 'reject', text: string | null = null) => ({
      session,
      versionId: waiting.versionId,
      request: { decision, text },
      requestId: '00000000-0000-4000-8000-000000000701',
    });
    // Sin su prueba fuera de muestra no hay informe, y la decisión lo espera.
    expect(
      strategyEvidenceSchema.parse(await registry().evidence(session, waiting.versionId)),
    ).toEqual({ version_id: waiting.versionId, evidence: null, decision: null });
    await expect(decisionRejectionOf(registry().decide(request('approve')))).resolves.toBe(
      'evidence_pending',
    );
    await expect(decisionRejectionOf(registry().decide(request('reject', 'No.')))).resolves.toBe(
      'evidence_pending',
    );
    // Otra cuenta no la ve.
    await expect(registry().evidence(sessionOf(jorge), waiting.versionId)).resolves.toBeNull();
    await expect(
      registry().decide({ ...request('approve'), session: sessionOf(jorge) }),
    ).resolves.toBeNull();

    const base = await templateOutcome();
    now = Date.parse(waiting.windows.to);
    await oosQueueWith(
      oosChild((job) => asJob(job, base)),
      () => Promise.resolve(liveDatasets(waiting.windows.indicators, waiting.windows.to)),
    ).queue.drain();
    const row = must(await oosRow(irene, waiting.versionId));
    expect(row.outcome).toBe('demonstration');
    now += 60_000;
    const evidence = strategyEvidenceSchema.parse(
      await registry().evidence(session, waiting.versionId),
    );
    expect(evidence.decision).toBeNull();
    expect(evidence.evidence?.report_id).toBe(row.report_id);
    expect(canonicalJson(evidence.evidence?.report ?? null)).toBe(row.report_jcs);

    const decided = strategyDecisionSchema.parse(await registry().decide(request('approve')));
    const report = evidenceReportSchema.parse(JSON.parse(row.report_jcs));
    const { rows: frozenRows } = await ready(admin).query<{ definition_jcs: string }>(
      `SELECT definition_jcs FROM buoh_api.strategy_versions
        WHERE account_id = $1 AND version_id = $2`,
      [irene.accountId, waiting.versionId],
    );
    const shadow = shadowDefinitionOf(
      JSON.parse(must(frozenRows[0]).definition_jcs) as StrategyDefinition,
      waiting.versionId,
      report.evaluation_id,
    );
    const shadowId = deriveStrategyVersionId(shadow);
    expect(decided).toEqual({
      version_id: waiting.versionId,
      decision: 'approve',
      shadow_version_id: shadowId,
      decided_at_utc: new Date(now).toISOString(),
      audit_event_id: decided.audit_event_id,
    });
    // La versión de shadow, igual salvo su modo y su referencia, en active, de la cuenta; la
    // congelada sigue en reviewed.
    const { versions } = await listStrategyVersions(ready(api), irene.accountId);
    const promoted = must(versions.find((item) => item.version_id === shadowId));
    expect(promoted.definition).toEqual(shadow);
    // La lista marca la de demostración y la versión de shadow que sale de ella (ADR-0025 §11).
    expect(promoted.demonstration).toBe(true);
    expect(versions.find((item) => item.version_id === waiting.versionId)?.demonstration).toBe(
      true,
    );
    expect(promoted.definition.promoted_from).toEqual({
      version_id: waiting.versionId,
      evaluation_id: report.evaluation_id,
    });
    expect(await lifecycle(irene, shadowId)).toEqual([['active', 'account', 'approved']]);
    expect(await lastState(irene, waiting.versionId)).toBe('reviewed');
    const [entry] = await decisionAudit(irene);
    expect(entry).toMatchObject({
      schema_version: '1.3.0',
      actor: 'account',
      action: 'strategy_promoted',
      reason: 'approved',
      text: null,
      request_id: '00000000-0000-4000-8000-000000000701',
      audit_event_id: decided.audit_event_id,
    });
    // Ordenados por clase y después por identificador, como todas las entradas.
    const versionsInOrder = [waiting.versionId, shadowId].sort();
    expect(entry?.objects.map((object) => [object.kind, object.id])).toEqual([
      ['account', irene.accountId],
      ['evidence_report', row.report_id],
      ...versionsInOrder.map((id) => ['strategy_version', id]),
    ]);
    // El informe dice la decisión, y otra ya no se aplica, ni sobre la de shadow.
    expect(
      strategyEvidenceSchema.parse(await registry().evidence(session, waiting.versionId)).decision,
    ).toEqual(decided);
    await expect(decisionRejectionOf(registry().decide(request('approve')))).resolves.toBe(
      'already_decided',
    );
    await expect(decisionRejectionOf(registry().decide(request('reject', 'No.')))).resolves.toBe(
      'already_decided',
    );
    await expect(
      decisionRejectionOf(registry().decide({ ...request('reject', 'No.'), versionId: shadowId })),
    ).resolves.toBe('already_decided');
    await expect(openShadowVersions(ready(api), irene.accountId)).resolves.toBe(1);
    // En shadow, sin retirar, la de demostración sigue impidiendo congelar otra.
    await expect(
      rejection(frozen(irene, nextSeed(), { entries: 63, demonstration: true })),
    ).resolves.toBe('demonstration_pending');
    // En pausa sigue contando en el tope; retirada (F2.9), deja de contar.
    await ready(admin).query(
      `INSERT INTO buoh_api.strategy_lifecycle_events
         (event_id, account_id, version_id, state, actor, reason, recorded_at_utc, audit_event_id)
       VALUES ($1, $2, $3, 'paused', 'account', 'owner_pause', $4, $5)`,
      [newId(), irene.accountId, shadowId, new Date(now).toISOString(), decided.audit_event_id],
    );
    await expect(openShadowVersions(ready(api), irene.accountId)).resolves.toBe(1);
    await ready(admin).query(
      `INSERT INTO buoh_api.strategy_lifecycle_events
         (event_id, account_id, version_id, state, actor, reason, recorded_at_utc, audit_event_id)
       VALUES ($1, $2, $3, 'retired', 'account', 'retired', $4, $5)`,
      [newId(), irene.accountId, shadowId, new Date(now).toISOString(), decided.audit_event_id],
    );
    await expect(openShadowVersions(ready(api), irene.accountId)).resolves.toBe(0);
  });

  it('rechazar la retira con su motivo, y una de demostración terminada deja de bloquear otra', async () => {
    const session = sessionOf(jorge);
    const demo = await tested(jorge, 67, true);
    // Terminada su prueba, sigue en reviewed y bloquea otra de demostración.
    expect(await lastState(jorge, demo.versionId)).toBe('reviewed');
    await expect(
      rejection(frozen(jorge, nextSeed(), { entries: 71, demonstration: true })),
    ).resolves.toBe('demonstration_pending');
    const decided = strategyDecisionSchema.parse(
      await registry().decide({
        session,
        versionId: demo.versionId,
        request: { decision: 'reject', text: 'Solo demuestra el motor; espero otra.' },
        requestId: '00000000-0000-4000-8000-000000000702',
      }),
    );
    expect(decided).toMatchObject({
      version_id: demo.versionId,
      decision: 'reject',
      shadow_version_id: null,
      decided_at_utc: new Date(now).toISOString(),
    });
    expect(await lifecycle(jorge, demo.versionId)).toEqual([
      ['draft', 'research_engine', 'demonstration'],
      ['reviewed', 'system', 'passed'],
      ['retired', 'account', 'rejected'],
    ]);
    const row = must(await oosRow(jorge, demo.versionId));
    const [entry] = await decisionAudit(jorge);
    expect(entry).toMatchObject({
      actor: 'account',
      action: 'strategy_rejected',
      reason: 'rejected',
      text: 'Solo demuestra el motor; espero otra.',
      request_id: '00000000-0000-4000-8000-000000000702',
      audit_event_id: decided.audit_event_id,
    });
    expect(entry?.objects.map((object) => [object.kind, object.id])).toEqual([
      ['account', jorge.accountId],
      ['evidence_report', row.report_id],
      ['strategy_version', demo.versionId],
    ]);
    expect(
      strategyEvidenceSchema.parse(await registry().evidence(session, demo.versionId)).decision,
    ).toEqual(decided);
    await expect(
      decisionRejectionOf(
        registry().decide({
          session,
          versionId: demo.versionId,
          request: { decision: 'approve', text: null },
          requestId: '00000000-0000-4000-8000-000000000703',
        }),
      ),
    ).resolves.toBe('already_decided');
    // Retirada, ya no impide congelar otra de demostración (ADR-0025 §4 y §5).
    await expect(
      rejection(frozen(jorge, nextSeed(), { entries: 73, demonstration: true })),
    ).resolves.toBe('aceptado');
  });

  it('una versión «no validada» no se aprueba, pero se rechaza', async () => {
    const session = sessionOf(jorge);
    const item = await tested(jorge, 79);
    expect(must(await oosRow(jorge, item.versionId))).toMatchObject({
      outcome: 'not_validated',
      code: 'insufficient_sample',
    });
    const decide = (decision: 'approve' | 'reject', text: string | null) =>
      registry().decide({
        session,
        versionId: item.versionId,
        request: { decision, text },
        requestId: '00000000-0000-4000-8000-000000000704',
      });
    await expect(decisionRejectionOf(decide('approve', 'Me gusta.'))).resolves.toBe(
      'not_promotable',
    );
    expect(await lastState(jorge, item.versionId)).toBe('reviewed');
    await expect(decisionRejectionOf(decide('reject', 'Muestra corta.'))).resolves.toBe('aplicada');
    expect(await lastState(jorge, item.versionId)).toBe('retired');
  });
});

const DRIFT_CHILD = fileURLToPath(new URL('../dist/cli/deriva.js', import.meta.url));

/** Una cola con la deriva: lo que registró el motor, de mentira, y la réplica para su base. */
function driftQueueWith(
  sample: (versionId: string, cutoffUtc: string) => Promise<DriftSample | null>,
  start: (job: DriftJob) => RunningChild,
  review: (job: ReplicaJob) => RunningChild = (job) => child(matching(VALIDATION_FROM))(job),
  prepare: (item: Parameters<typeof prepareReplica>[0]) => Promise<ReplicaPreparation> = (item) =>
    prepareReplica(item, { objects, datasets: () => Promise.resolve(publishedDatasets()) }),
  pool: Pool = ready(api),
) {
  const lines: ApiLogLine[] = [];
  const queue = createEvaluationQueue({
    pool,
    clock,
    newId,
    log: (line) => lines.push(line),
    isReady: () => true,
    startStatistics: null,
    reviews: { prepare, start: review },
    outOfSample: null,
    drift: { sample, start },
    schedule: () => () => undefined,
  });
  return { queue, lines };
}

/** Un hijo de mentira de la prueba diaria, que la calcula aquí (`driftTestOf`), o lo que se le pide. */
function driftChild(jobs: DriftJob[], respond?: (job: DriftJob) => ChildOutcome) {
  return (job: DriftJob): RunningChild => {
    jobs.push(job);
    const outcome = respond?.(job) ?? {
      kind: 'message' as const,
      message: JSON.parse(
        JSON.stringify({ kind: 'tested', statistics: driftTestOf(job) }),
      ) as unknown,
    };
    return { result: Promise.resolve(outcome), stop: () => undefined };
  };
}

/**
 * Lo que registró el motor de una versión de R_100 hasta un corte, de mentira: su horario de 24
 * horas cada día desde el siguiente a su activación, aplicado a las 00:05, y `trades` operaciones
 * repartidas por esos días, con su resultado.
 */
function r100Sample(
  activationMs: number,
  days: number,
  trades: number,
  cents: number,
): DriftSample {
  const first = (Math.floor(activationMs / DAY_MS) + 1) * DAY_MS;
  const rows: DriftRow[] = [];
  for (let day = 0; day < days; day += 1) {
    const start = first + day * DAY_MS;
    rows.push({
      kind: 'schedule',
      instant_ms: start + 5 * 60_000,
      date: new Date(start).toISOString().slice(0, 10),
      intervals: [[start, start + DAY_MS]],
    });
  }
  const span = days * DAY_MS - 10 * 60_000;
  return {
    activationMs,
    rows,
    trades: Array.from({ length: trades }, (_, index) => ({
      settled_ms: first + 10 * 60_000 + Math.floor((index * span) / trades),
      cents,
    })),
  };
}

async function driftRows(owner: Account, versionId: string) {
  const { rows } = await ready(admin).query<{
    test_date: string;
    outcome: string;
    reason: string | null;
    code: string | null;
    statistics_jcs: string | null;
    lifecycle_event_id: string | null;
    audit_event_id: string | null;
  }>(
    `SELECT test_date, outcome, reason, code, statistics_jcs, lifecycle_event_id, audit_event_id
       FROM buoh_api.strategy_drift_tests WHERE account_id = $1 AND version_id = $2
      ORDER BY test_date`,
    [owner.accountId, versionId],
  );
  return rows;
}

async function driftBasis(owner: Account, versionId: string) {
  const { rows } = await ready(admin).query<{
    outcome: string;
    code: string | null;
    basis_jcs: string | null;
  }>(
    `SELECT outcome, code, basis_jcs FROM buoh_api.strategy_drift_bases
      WHERE account_id = $1 AND version_id = $2`,
    [owner.accountId, versionId],
  );
  return rows[0] ?? null;
}

/** Los intentos de la deriva de una versión, de la base o de sus pruebas diarias. */
async function driftAttempts(
  owner: Account,
  versionId: string,
  kind: 'basis' | 'test',
): Promise<readonly string[]> {
  const { rows } = await ready(admin).query<{ started_at_utc: string }>(
    `SELECT started_at_utc FROM buoh_api.strategy_drift_attempts
      WHERE account_id = $1 AND version_id = $2 AND kind = $3
      ORDER BY started_at_utc, attempt_id`,
    [owner.accountId, versionId, kind],
  );
  return rows.map((row) => row.started_at_utc);
}

/**
 * Con su base fallida, la versión no se prueba nunca: ni en cuatro vueltas del mismo día, que con
 * una prueba cortada en cada una la dejarían `interrupted`, ni al día siguiente.
 */
async function neverTested(
  queue: { readonly drain: () => Promise<void> },
  owner: Account,
  versionId: string,
): Promise<void> {
  for (let round = 0; round < 4; round += 1) {
    await queue.drain();
  }
  now += DAY_MS;
  await queue.drain();
  expect(await driftAttempts(owner, versionId, 'test')).toEqual([]);
  expect(await driftRows(owner, versionId)).toEqual([]);
}

/**
 * Aprueba en la base, como `decideStrategy` pero sin la API, una versión revisada que la API no deja
 * aprobar porque quedó «no validada» y no es de demostración. Así una cuenta tiene a la vez varias
 * versiones de `shadow`, como en producción con versiones que pasan su prueba; las de demostración
 * van de una en una (`demonstration_pending`).
 */
async function approvedInTheBase(
  owner: Account,
  item: Revised,
  auditEventId: string,
): Promise<string> {
  const { rows } = await ready(admin).query<{ definition_jcs: string; report_jcs: string }>(
    `SELECT v.definition_jcs, t.report_jcs
       FROM buoh_api.strategy_versions v
       JOIN buoh_api.strategy_oos_tests t
         ON t.account_id = v.account_id AND t.version_id = v.version_id
      WHERE v.account_id = $1 AND v.version_id = $2`,
    [owner.accountId, item.versionId],
  );
  const row = must(rows[0]);
  const shadow = shadowDefinitionOf(
    JSON.parse(row.definition_jcs) as StrategyDefinition,
    item.versionId,
    evidenceReportSchema.parse(JSON.parse(row.report_jcs)).evaluation_id,
  );
  const shadowId = deriveStrategyVersionId(shadow);
  const at = new Date(now).toISOString();
  // La versión y su primer estado, en la misma transacción, como en la aprobación.
  const client = await ready(admin).connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO buoh_api.strategy_versions
         (account_id, version_id, strategy_id, semantic_version, execution_mode,
          promoted_from_version_id, definition_jcs, registered_at_utc)
       VALUES ($1, $2, $3, $4, 'shadow', $5, $6, $7)`,
      [
        owner.accountId,
        shadowId,
        shadow.strategy_id,
        shadow.semantic_version,
        item.versionId,
        canonicalJson(shadow),
        at,
      ],
    );
    await client.query(
      `INSERT INTO buoh_api.strategy_lifecycle_events
         (event_id, account_id, version_id, state, actor, reason, recorded_at_utc, audit_event_id)
       VALUES ($1, $2, $3, 'active', 'account', 'approved', $4, $5)`,
      [newId(), owner.accountId, shadowId, at, auditEventId],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  return shadowId;
}

/** Un evento del propietario en el ciclo de vida de una versión, con la hora de la cola. */
async function ownerEvent(
  owner: Account,
  versionId: string,
  state: 'active' | 'paused',
  reason: 'approved' | 'paused' | 'resumed',
  auditEventId: string,
): Promise<number> {
  await ready(admin).query(
    `INSERT INTO buoh_api.strategy_lifecycle_events
       (event_id, account_id, version_id, state, actor, reason, recorded_at_utc, audit_event_id)
     VALUES ($1, $2, $3, $4, 'account', $5, $6, $7)`,
    [newId(), owner.accountId, versionId, state, reason, new Date(now).toISOString(), auditEventId],
  );
  return now;
}

/** La versión congelada de la que sale el trabajo de una réplica. */
const replicaVersionOf = (job: ReplicaJob): string =>
  must(must(job.groups[0]).backtests[0]).spec.strategy_version_id;

/** Aprueba una versión de demostración probada y da su versión de shadow y la hora. */
async function promoted(owner: Account, entries: number) {
  const item = await tested(owner, entries, true);
  const decided = strategyDecisionSchema.parse(
    await registry().decide({
      session: sessionOf(owner),
      versionId: item.versionId,
      request: { decision: 'approve', text: null },
      requestId: '00000000-0000-4000-8000-000000000801',
    }),
  );
  return { item, shadowId: must(decided.shadow_version_id), decided };
}

describe('la deriva de cada versión en shadow, contra PostgreSQL (ADR-0025 §9 y §10; ADR-0026 §7; PR 7b)', () => {
  let valeria: Account;
  let walter: Account;

  beforeAll(async () => {
    valeria = await account('valeria');
    walter = await account('walter');
  });

  it('calcula su base una vez, prueba cada día desde el siguiente y, con una deriva, la pausa con strategy_drift_detected', async () => {
    const { item, shadowId, decided } = await promoted(valeria, 71);
    // La prueba fuera de muestra guardó las horas de su ventana en que podía decidir.
    const { rows: decidable } = await ready(admin).query<{ decidable_ms: string }>(
      `SELECT decidable_ms::text FROM buoh_api.strategy_oos_decidable
        WHERE account_id = $1 AND version_id = $2`,
      [valeria.accountId, item.versionId],
    );
    const base = await templateOutcome();
    expect(Number(must(decidable[0]).decidable_ms)).toBe(base.decidable_ms);
    expect(must(base.decidable_ms)).toBeGreaterThan(0);
    const activation = Date.parse(decided.decided_at_utc);
    const firstDay = (Math.floor(activation / DAY_MS) + 1) * DAY_MS;
    const jobs: DriftJob[] = [];
    const cutoffs: string[] = [];
    // Las horas de la entrada de la definición son de 08:00 a 20:00, de lunes a viernes: en diez
    // días pasa de las 72 horas en que podía decidir.
    let sample: DriftSample | null = r100Sample(activation, 10, 200, -500);
    const queue = driftQueueWith((versionId, cutoffUtc) => {
      // Solo la de esta prueba: las versiones de las demás cuentas esperan.
      if (versionId !== shadowId) {
        return Promise.resolve(null);
      }
      cutoffs.push(cutoffUtc);
      return Promise.resolve(sample);
    }, driftChild(jobs));

    // El mismo día de la aprobación calcula su base, pero todavía no la prueba.
    await queue.queue.drain();
    const basis = must(await driftBasis(valeria, shadowId));
    expect(basis).toMatchObject({ outcome: 'computed', code: null });
    const parsed = driftBasisSchema.parse(JSON.parse(must(basis.basis_jcs)));
    expect(parsed).toMatchObject({
      version_id: shadowId,
      frozen_version_id: item.versionId,
      validation: { trades: 2, decidable_ms: VALIDATION_DECIDABLE_MS },
      out_of_sample: { decidable_ms: base.decidable_ms },
    });
    // Las operaciones de la validación de la réplica, y después las de la prueba fuera de muestra.
    expect(parsed.trade_cents.slice(0, 2)).toEqual([5300, -500]);
    expect(parsed.trade_cents).toHaveLength(2 + parsed.out_of_sample.trades);
    // Las de la prueba fuera de muestra son las de sus partes, una por operación de su resultado,
    // que suman su resultado neto; y la base cita los dos backtests.
    expect(parsed.out_of_sample.trades).toBeGreaterThan(0);
    expect(parsed.out_of_sample.trades).toBe(must(base.result.metrics).trade_count);
    const net = must(base.result.metrics).net_result_cents;
    expect(net).not.toBe(0);
    expect(parsed.trade_cents.slice(2).reduce((sum, cents) => sum + cents, 0)).toBe(net);
    const { rows: oos } = await ready(admin).query<{ result_jcs: string }>(
      `SELECT result_jcs FROM buoh_api.strategy_oos_tests WHERE account_id = $1 AND version_id = $2`,
      [valeria.accountId, item.versionId],
    );
    const oosResult = backtestResultSchema.parse(JSON.parse(must(oos[0]).result_jcs));
    expect(parsed.out_of_sample).toMatchObject({
      backtest_id: oosResult.backtest_id,
      logical_sha256: deriveBacktestResultLogicalSha256(oosResult),
    });
    expect(parsed.validation.backtest_id).toBe(
      (await readReviewValidation(valeria, item.versionId)).validation,
    );
    // El hash lógico de la validación es el que guardó la réplica, que no es el de la prueba.
    const replica = JSON.parse(must(must(await review(valeria, item.versionId)).replica_jcs)) as {
      backtests: { key: string; logical_sha256: string }[];
    };
    const validationLogical = replica.backtests.find(
      (backtest) => backtest.key === 'validation',
    )?.logical_sha256;
    expect(parsed.validation.logical_sha256).toBe(must(validationLogical));
    expect(parsed.validation.logical_sha256).not.toBe(parsed.out_of_sample.logical_sha256);
    expect(jobs).toEqual([]);

    // Al día siguiente de diez, con 200 operaciones donde la referencia espera muchas menos.
    now = firstDay + 10 * DAY_MS + 60_000;
    await queue.queue.drain();
    expect(cutoffs.at(-1)).toBe(new Date(firstDay + 10 * DAY_MS).toISOString());
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      version_id: shadowId,
      test_date: new Date(firstDay + 10 * DAY_MS).toISOString().slice(0, 10),
      activation_ms: activation,
      resumed_ms: null,
      // Las horas y los días de la entrada de su definición, de las 08:00 a las 20:59, de lunes a
      // viernes.
      entry: {
        hours_utc: R100_DEFINITION.entry.hours_utc,
        weekdays_utc: R100_DEFINITION.entry.weekdays_utc,
      },
      reference: {
        trades: parsed.validation.trades + parsed.out_of_sample.trades,
        decidable_ms: VALIDATION_DECIDABLE_MS + must(base.decidable_ms),
        trade_cents: parsed.trade_cents,
      },
    });
    const [first] = await driftRows(valeria, shadowId);
    expect(first).toMatchObject({ outcome: 'drift', reason: 'frequency', code: null });
    const statistics = driftStatisticsSchema.parse(JSON.parse(must(first?.statistics_jcs)));
    expect(statistics).toMatchObject({ drift: 'frequency', shadow: { trades: 200 } });
    expect(statistics.frequency?.drift).toBe(true);
    // La pausa del sistema, con su entrada de auditoría.
    expect((await lifecycle(valeria, shadowId)).at(-1)).toEqual(['paused', 'system', 'drift']);
    const { rows: entries } = await ready(admin).query<{ event_jcs: string }>(
      `SELECT event_jcs FROM buoh_api.audit_events
        WHERE account_id = $1 AND action = 'strategy_drift_detected'`,
      [valeria.accountId],
    );
    const [entry] = entries.map((row) => auditEventSchema.parse(JSON.parse(row.event_jcs)));
    expect(entry).toMatchObject({
      schema_version: '1.5.0',
      actor: 'system',
      reason: 'frequency',
      request_id: null,
      audit_event_id: first?.audit_event_id,
    });
    expect(entry?.objects).toEqual([
      { kind: 'account', id: valeria.accountId },
      { kind: 'strategy_version', id: shadowId },
    ]);
    expect(queue.lines).toContainEqual(
      expect.objectContaining({ job: 'drift', outcome: 'drift', code: 'frequency', paused: true }),
    );

    // El mismo día no la vuelve a probar, y en pausa tampoco al siguiente.
    await queue.queue.drain();
    now += DAY_MS;
    await queue.queue.drain();
    expect(jobs).toHaveLength(1);

    // El propietario la reanuda: la muestra empieza de nuevo en su reanudación.
    const resumedAt = new Date(now).toISOString();
    await ready(admin).query(
      `INSERT INTO buoh_api.strategy_lifecycle_events
         (event_id, account_id, version_id, state, actor, reason, recorded_at_utc, audit_event_id)
       VALUES ($1, $2, $3, 'active', 'account', 'resumed', $4, $5)`,
      [newId(), valeria.accountId, shadowId, resumedAt, decided.audit_event_id],
    );
    // Y después la pausa y la reanuda otra vez: la muestra sigue empezando en la primera
    // reanudación tras la pausa por la deriva.
    for (const [state, reason, offset] of [
      ['paused', 'paused', 3_600_000],
      ['active', 'resumed', 7_200_000],
    ] as const) {
      await ready(admin).query(
        `INSERT INTO buoh_api.strategy_lifecycle_events
           (event_id, account_id, version_id, state, actor, reason, recorded_at_utc, audit_event_id)
         VALUES ($1, $2, $3, $4, 'account', $5, $6, $7)`,
        [
          newId(),
          valeria.accountId,
          shadowId,
          state,
          reason,
          new Date(now + offset).toISOString(),
          decided.audit_event_id,
        ],
      );
    }
    expect((await lifecycle(valeria, shadowId)).slice(-3)).toEqual([
      ['active', 'account', 'resumed'],
      ['paused', 'account', 'paused'],
      ['active', 'account', 'resumed'],
    ]);
    now += DAY_MS;
    sample = r100Sample(activation, 12, 20, -500);
    // Activa y con la prueba del día guardada, la misma vuelta no la repite, ni la siguiente. Si la
    // repitiera, la vuelta no terminaría: la parada a los 5 s la corta, para que la prueba falle en
    // lugar de colgarse.
    const guard = setTimeout(() => void queue.queue.stop(), 5_000);
    await queue.queue.drain();
    expect(jobs).toHaveLength(2);
    await queue.queue.drain();
    clearTimeout(guard);
    expect(jobs).toHaveLength(2);
    expect(jobs[1]?.resumed_ms).toBe(Date.parse(resumedAt));
    const second = must((await driftRows(valeria, shadowId)).at(-1));
    expect(second).toMatchObject({ outcome: 'no_drift', reason: null, lifecycle_event_id: null });
    // Su línea del registro dice si la pausó solo con una deriva.
    const noDrift = queue.lines.find(
      (line) =>
        line.event === 'api_queue_job' && line.job === 'drift' && line.outcome === 'no_drift',
    );
    expect(noDrift).toMatchObject({ code: null });
    expect(noDrift).not.toHaveProperty('paused');
    expect(
      driftStatisticsSchema.parse(JSON.parse(must(second.statistics_jcs))).sample_from_utc,
    ).toBe(resumedAt);

    // Sin la cadena del motor pasado el corte, espera sin intentarlo.
    now += DAY_MS;
    sample = null;
    await queue.queue.drain();
    expect(jobs).toHaveLength(2);
    const { rows: attemptRows } = await ready(admin).query<{ n: number }>(
      `SELECT count(*)::int AS n FROM buoh_api.strategy_drift_attempts
        WHERE account_id = $1 AND version_id = $2 AND kind = 'test'`,
      [valeria.accountId, shadowId],
    );
    expect(must(attemptRows[0]).n).toBe(2);
    expect(await lastState(valeria, shadowId)).toBe('active');
  });

  it('el plazo del hijo deja la prueba del día fallida, sin pausa; tres cortes el mismo día, interrupted', async () => {
    const { shadowId, decided } = await promoted(walter, 73);
    const activation = Date.parse(decided.decided_at_utc);
    const firstDay = (Math.floor(activation / DAY_MS) + 1) * DAY_MS;
    const sample = (versionId: string) =>
      Promise.resolve(versionId === shadowId ? r100Sample(activation, 4, 200, -500) : null);
    now = firstDay + 4 * DAY_MS + 60_000;
    const jobs: DriftJob[] = [];
    await driftQueueWith(
      sample,
      driftChild(jobs, () => ({ kind: 'timeout' })),
    ).queue.drain();
    expect((await driftRows(walter, shadowId)).at(-1)).toMatchObject({
      outcome: 'failed',
      code: 'timeout',
      statistics_jcs: null,
      lifecycle_event_id: null,
    });
    expect(await lastState(walter, shadowId)).toBe('active');
    // Al día siguiente, tres cortes seguidos, y la prueba del día falla con interrupted.
    now += DAY_MS;
    const cuts = driftQueueWith(
      sample,
      driftChild(jobs, () => ({ kind: 'interrupted' })),
    );
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await cuts.queue.drain();
    }
    expect((await driftRows(walter, shadowId)).at(-1)).toMatchObject({
      outcome: 'failed',
      code: 'interrupted',
    });
    expect(jobs).toHaveLength(4);
  });

  it('una deriva de una versión que el propietario pausó mientras corría el hijo se guarda sin pausarla otra vez', async () => {
    const owner = await account('yago');
    const { shadowId, decided } = await promoted(owner, 83);
    const activation = Date.parse(decided.decided_at_utc);
    const firstDay = (Math.floor(activation / DAY_MS) + 1) * DAY_MS;
    now = firstDay + 10 * DAY_MS + 60_000;
    const lines = driftQueueWith(
      (versionId) =>
        Promise.resolve(versionId === shadowId ? r100Sample(activation, 10, 200, -500) : null),
      (job) => ({
        result: (async (): Promise<ChildOutcome> => {
          // La pausa del propietario llega antes de que la cola guarde la prueba.
          await ready(admin).query(
            `INSERT INTO buoh_api.strategy_lifecycle_events
               (event_id, account_id, version_id, state, actor, reason, recorded_at_utc, audit_event_id)
             VALUES ($1, $2, $3, 'paused', 'account', 'paused', $4, $5)`,
            [
              newId(),
              owner.accountId,
              shadowId,
              new Date(now).toISOString(),
              decided.audit_event_id,
            ],
          );
          return {
            kind: 'message',
            message: JSON.parse(
              JSON.stringify({ kind: 'tested', statistics: driftTestOf(job) }),
            ) as unknown,
          };
        })(),
        stop: () => undefined,
      }),
    );
    await lines.queue.drain();
    expect((await driftRows(owner, shadowId)).at(-1)).toMatchObject({
      outcome: 'drift',
      reason: 'frequency',
      lifecycle_event_id: null,
      audit_event_id: null,
    });
    expect((await lifecycle(owner, shadowId)).at(-1)).toEqual(['paused', 'account', 'paused']);
    const { rows: entries } = await ready(admin).query<{ n: number }>(
      `SELECT count(*)::int AS n FROM buoh_api.audit_events
        WHERE account_id = $1 AND action = 'strategy_drift_detected'`,
      [owner.accountId],
    );
    expect(must(entries[0]).n).toBe(0);
    expect(lines.lines).toContainEqual(
      expect.objectContaining({ job: 'drift', outcome: 'drift', paused: false }),
    );
  });

  it('una validación repetida que no sale como la de la réplica deja la base fallida, y sin pruebas', async () => {
    const owner = await account('ximena');
    const { item, shadowId, decided } = await promoted(owner, 79);
    const validation = must((await readReviewValidation(owner, item.versionId)).validation);
    const jobs: DriftJob[] = [];
    now = (Math.floor(Date.parse(decided.decided_at_utc) / DAY_MS) + 5) * DAY_MS + 60_000;
    const { queue } = driftQueueWith(
      (versionId) =>
        Promise.resolve(
          versionId === shadowId
            ? r100Sample(Date.parse(decided.decided_at_utc), 4, 10, 100)
            : null,
        ),
      driftChild(jobs),
      (job) => child(matching(VALIDATION_FROM, { [validation]: 1 }))(job),
    );
    await queue.drain();
    expect(await driftBasis(owner, shadowId)).toMatchObject({
      outcome: 'failed',
      code: 'basis_mismatch',
      basis_jcs: null,
    });
    await neverTested(queue, owner, shadowId);
    expect(jobs).toEqual([]);
  });

  it('una prueba fuera de muestra sin sus horas, como las terminadas antes del PR 7b, deja la base fallida con out_of_sample_unavailable, y sin pruebas', async () => {
    const owner = await account('zacarias');
    // Como antes del PR 7b: la prueba fuera de muestra de esta cuenta no guarda sus horas.
    await ready(admin).query(
      `CREATE FUNCTION buoh_api.prueba_sin_horas() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
           IF NEW.account_id = ${pg.escapeLiteral(owner.accountId)} THEN RETURN NULL; END IF;
           RETURN NEW;
         END $$`,
    );
    await ready(admin).query(
      `CREATE TRIGGER prueba_sin_horas BEFORE INSERT ON buoh_api.strategy_oos_decidable
         FOR EACH ROW EXECUTE FUNCTION buoh_api.prueba_sin_horas()`,
    );
    let approved: Awaited<ReturnType<typeof promoted>>;
    try {
      approved = await promoted(owner, 89);
    } finally {
      await ready(admin).query('DROP TRIGGER prueba_sin_horas ON buoh_api.strategy_oos_decidable');
      await ready(admin).query('DROP FUNCTION buoh_api.prueba_sin_horas()');
    }
    const { item, shadowId, decided } = approved;
    const { rows: decidable } = await ready(admin).query<{ n: number }>(
      `SELECT count(*)::int AS n FROM buoh_api.strategy_oos_decidable
        WHERE account_id = $1 AND version_id = $2`,
      [owner.accountId, item.versionId],
    );
    expect(must(decidable[0]).n).toBe(0);
    const activation = Date.parse(decided.decided_at_utc);
    const jobs: DriftJob[] = [];
    const queue = driftQueueWith(
      (versionId) =>
        Promise.resolve(versionId === shadowId ? r100Sample(activation, 4, 200, -500) : null),
      driftChild(jobs),
    );
    now = (Math.floor(activation / DAY_MS) + 5) * DAY_MS + 60_000;
    await queue.queue.drain();
    expect(await driftBasis(owner, shadowId)).toMatchObject({
      outcome: 'failed',
      code: 'out_of_sample_unavailable',
      basis_jcs: null,
    });
    // Ni ese día ni el siguiente la prueba: la versión queda sin pruebas de deriva.
    await neverTested(queue.queue, owner, shadowId);
    expect(jobs).toEqual([]);
    expect(queue.lines).toContainEqual(
      expect.objectContaining({
        job: 'drift_basis',
        outcome: 'failed',
        code: 'out_of_sample_unavailable',
      }),
    );
  });

  it('una base cuyo hijo se corta se intenta tres veces, espera 24 horas desde el tercero, otras tres, y queda fallida con interrupted', async () => {
    const owner = await account('zaida');
    const { shadowId, decided } = await promoted(owner, 91);
    const activation = Date.parse(decided.decided_at_utc);
    const jobs: DriftJob[] = [];
    // Cada corte llega un minuto después de empezar, así que cada intento empieza en otro minuto.
    const { queue } = driftQueueWith(
      (versionId) =>
        Promise.resolve(versionId === shadowId ? r100Sample(activation, 4, 10, 100) : null),
      driftChild(jobs),
      () => {
        now += 60_000;
        return { result: Promise.resolve({ kind: 'interrupted' as const }), stop: () => undefined };
      },
    );
    await queue.drain();
    const first = await driftAttempts(owner, shadowId, 'basis');
    expect(first.map((at) => Date.parse(at) - Date.parse(must(first[0])))).toEqual([
      0, 60_000, 120_000,
    ]);
    expect(await driftBasis(owner, shadowId)).toBeNull();
    // Un milisegundo antes de las 24 horas desde el tercero, no lo vuelve a intentar.
    const third = Date.parse(must(first[2]));
    now = third + QUEUE_ROUND_WAIT_MS - 1;
    await queue.drain();
    expect(await driftAttempts(owner, shadowId, 'basis')).toHaveLength(3);
    now = third + QUEUE_ROUND_WAIT_MS;
    await queue.drain();
    expect(await driftAttempts(owner, shadowId, 'basis')).toHaveLength(6);
    expect(await driftBasis(owner, shadowId)).toMatchObject({
      outcome: 'failed',
      code: 'interrupted',
      basis_jcs: null,
    });
    await neverTested(queue, owner, shadowId);
    expect(jobs).toEqual([]);
  });

  it('con tres versiones de shadow a la vez en una cuenta, cada una tiene su base, sus intentos, su estado, su reanudación y su prueba', async () => {
    const owner = await account('xenia');
    // A, de demostración, por la API; C y B, «no validadas», aprobadas en la base, en ese orden.
    const a = await promoted(owner, 101);
    const audit = a.decided.audit_event_id;
    const itemC = await tested(owner, 103);
    const c = await approvedInTheBase(owner, itemC, audit);
    // La prueba fuera de muestra de B guarda una hora más, para distinguir la suya de las otras.
    await ready(admin).query(
      `CREATE FUNCTION buoh_api.horas_de_b() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
           IF NEW.account_id = ${pg.escapeLiteral(owner.accountId)} THEN
             NEW.decidable_ms := NEW.decidable_ms + 3600000;
           END IF;
           RETURN NEW;
         END $$`,
    );
    await ready(admin).query(
      `CREATE TRIGGER horas_de_b BEFORE INSERT ON buoh_api.strategy_oos_decidable
         FOR EACH ROW EXECUTE FUNCTION buoh_api.horas_de_b()`,
    );
    let itemB: Revised;
    try {
      itemB = await tested(owner, 107);
    } finally {
      await ready(admin).query('DROP TRIGGER horas_de_b ON buoh_api.strategy_oos_decidable');
      await ready(admin).query('DROP FUNCTION buoh_api.horas_de_b()');
    }
    const b = await approvedInTheBase(owner, itemB, audit);
    const activationB = now;
    const base = await templateOutcome();

    // Las bases: la réplica de C se corta siempre, y la de B, sus tres primeras veces. En la primera
    // vuelta, cada corte llega un minuto después de empezar, así que cada intento tiene su hora.
    const samples = new Map<string, DriftSample>();
    const jobs: DriftJob[] = [];
    let cutsOfB = 0;
    let advance = true;
    let cutA = false;
    const { queue } = driftQueueWith(
      (versionId) => Promise.resolve(samples.get(versionId) ?? null),
      driftChild(jobs, (job): ChildOutcome =>
        job.version_id === a.shadowId && cutA
          ? { kind: 'interrupted' }
          : {
              kind: 'message',
              message: JSON.parse(
                JSON.stringify({ kind: 'tested', statistics: driftTestOf(job) }),
              ) as unknown,
            },
      ),
      (job) => {
        const frozenId = replicaVersionOf(job);
        if (frozenId === itemC.versionId || (frozenId === itemB.versionId && cutsOfB < 3)) {
          cutsOfB += frozenId === itemB.versionId ? 1 : 0;
          now += advance ? 60_000 : 0;
          return {
            result: Promise.resolve({ kind: 'interrupted' as const }),
            stop: () => undefined,
          };
        }
        return child(matching(VALIDATION_FROM))(job);
      },
    );
    await queue.drain();
    advance = false;
    expect(await driftBasis(owner, a.shadowId)).toMatchObject({ outcome: 'computed' });
    expect(await driftAttempts(owner, c, 'basis')).toHaveLength(3);
    const attemptsOfB = await driftAttempts(owner, b, 'basis');
    expect(attemptsOfB).toHaveLength(3);
    expect(await driftBasis(owner, c)).toBeNull();
    expect(await driftBasis(owner, b)).toBeNull();
    // Un milisegundo antes de las 24 horas desde el tercer intento de B: C ya vuelve a intentarlo, y
    // queda `interrupted`; B sigue esperando.
    const thirdOfB = Date.parse(must(attemptsOfB[2]));
    now = thirdOfB + QUEUE_ROUND_WAIT_MS - 1;
    await queue.drain();
    expect(await driftBasis(owner, c)).toMatchObject({ outcome: 'failed', code: 'interrupted' });
    expect(await driftAttempts(owner, c, 'basis')).toHaveLength(6);
    expect(await driftAttempts(owner, b, 'basis')).toHaveLength(3);
    now = thirdOfB + QUEUE_ROUND_WAIT_MS;
    await queue.drain();
    expect(await driftAttempts(owner, b, 'basis')).toHaveLength(4);
    // Cada base es la de su versión congelada, con las horas de su prueba fuera de muestra.
    for (const [versionId, item, extra] of [
      [a.shadowId, a.item, 0],
      [b, itemB, 3_600_000],
    ] as const) {
      const basis = driftBasisSchema.parse(
        JSON.parse(must(must(await driftBasis(owner, versionId)).basis_jcs)),
      );
      expect(basis).toMatchObject({
        version_id: versionId,
        frozen_version_id: item.versionId,
        out_of_sample: { decidable_ms: must(base.decidable_ms) + extra },
      });
    }

    // El día siguiente, con B en pausa por el propietario, que es el último evento de la cuenta: A
    // se prueba, da deriva y se pausa.
    const day = (Math.floor(now / DAY_MS) + 1) * DAY_MS;
    await ownerEvent(owner, b, 'paused', 'paused', audit);
    const activationA = Date.parse(a.decided.decided_at_utc);
    // Los días con horario desde el siguiente a la activación hasta el corte.
    const daysOf = (activation: number, cutoff: number) =>
      Math.floor(cutoff / DAY_MS) - Math.floor(activation / DAY_MS) - 1;
    samples.set(a.shadowId, r100Sample(activationA, daysOf(activationA, day), 600, -500));
    now = day + 60_000;
    await queue.drain();
    expect((await driftRows(owner, a.shadowId)).at(-1)).toMatchObject({
      test_date: new Date(day).toISOString().slice(0, 10),
      outcome: 'drift',
    });
    expect((await lifecycle(owner, a.shadowId)).at(-1)).toEqual(['paused', 'system', 'drift']);
    expect(await driftRows(owner, b)).toEqual([]);
    expect(await driftRows(owner, c)).toEqual([]);

    // El propietario reanuda B y después A. Al día siguiente, el hijo de A se corta tres veces, y
    // B se prueba con su base, sin reanudación tras una pausa por deriva.
    now += 60_000;
    await ownerEvent(owner, b, 'active', 'resumed', audit);
    now += 60_000;
    const resumedA = await ownerEvent(owner, a.shadowId, 'active', 'resumed', audit);
    const next = day + DAY_MS;
    samples.set(a.shadowId, r100Sample(activationA, daysOf(activationA, next), 20, -500));
    samples.set(b, r100Sample(activationB, daysOf(activationB, next), 20, -500));
    cutA = true;
    jobs.length = 0;
    now = next + 60_000;
    await queue.drain();
    const testDate = new Date(next).toISOString().slice(0, 10);
    expect(jobs.filter((job) => job.version_id === a.shadowId)).toHaveLength(3);
    expect(jobs.find((job) => job.version_id === a.shadowId)?.resumed_ms).toBe(resumedA);
    expect((await driftRows(owner, a.shadowId)).at(-1)).toMatchObject({
      test_date: testDate,
      outcome: 'failed',
      code: 'interrupted',
    });
    const jobOfB = must(jobs.find((job) => job.version_id === b));
    expect(jobOfB.resumed_ms).toBeNull();
    expect(jobOfB.reference.decidable_ms).toBe(
      VALIDATION_DECIDABLE_MS + must(base.decidable_ms) + 3_600_000,
    );
    const [testOfB] = await driftRows(owner, b);
    expect(testOfB).toMatchObject({ test_date: testDate, code: null });
    expect(testOfB?.outcome).not.toBe('failed');
    expect(driftStatisticsSchema.parse(JSON.parse(must(testOfB?.statistics_jcs))).version_id).toBe(
      b,
    );
    expect(await driftRows(owner, c)).toEqual([]);
  });

  it('la base: R2 sin responder y un hijo sin un mensaje válido no la dejan y se repiten; los datos que faltan, la memoria y el plazo del hijo y una validación sin sus horas la dejan fallida con su código', async () => {
    const yolanda = await account('yolanda');
    const retried = await promoted(yolanda, 109);
    const yasmin = await account('yasmin');
    const missing = await promoted(yasmin, 113);
    const yeray = await account('yeray');
    const heavy = await promoted(yeray, 127);
    const yael = await account('yael');
    const hourless = await promoted(yael, 139);
    const ygor = await account('ygor');
    const slow = await promoted(ygor, 157);
    let unavailable = 0;
    let invalid = 0;
    const jobs: DriftJob[] = [];
    const { queue, lines } = driftQueueWith(
      () => Promise.resolve(null),
      driftChild(jobs),
      (job) => {
        const frozenId = replicaVersionOf(job);
        if (frozenId === heavy.item.versionId) {
          return {
            result: Promise.resolve({ kind: 'out_of_memory' as const }),
            stop: () => undefined,
          };
        }
        if (frozenId === slow.item.versionId) {
          return { result: Promise.resolve({ kind: 'timeout' as const }), stop: () => undefined };
        }
        if (frozenId === retried.item.versionId && invalid < 2) {
          invalid += 1;
          // Un mensaje que no vale, y R2 sin responder en el hijo.
          const message = invalid === 1 ? { kind: 'completed' } : { kind: 'storage_unavailable' };
          return {
            result: Promise.resolve({ kind: 'message' as const, message }),
            stop: () => undefined,
          };
        }
        if (frozenId === hourless.item.versionId) {
          // Una validación repetida sin sus horas en que podía decidir.
          const outcome = matching(VALIDATION_FROM)(job);
          const message =
            outcome.kind === 'message' ? (outcome.message as { backtests: object[] }) : null;
          return {
            result: Promise.resolve({
              kind: 'message' as const,
              message: {
                kind: 'completed',
                backtests: must(message).backtests.map((item) => ({ ...item, decidable_ms: null })),
              },
            }),
            stop: () => undefined,
          };
        }
        return child(matching(VALIDATION_FROM))(job);
      },
      (item) => {
        if (item.versionId === retried.item.versionId && unavailable === 0) {
          unavailable += 1;
          return Promise.reject(new StorageUnavailableError('timeout'));
        }
        if (item.versionId === missing.item.versionId) {
          return Promise.resolve({ kind: 'failed', code: 'data_unavailable' });
        }
        return prepareReplica(item, {
          objects,
          datasets: () => Promise.resolve(publishedDatasets()),
        });
      },
    );
    await queue.drain();
    // R2 sin responder, en el padre y en el hijo, y el mensaje que no vale: tres intentos sin base,
    // como tres cortes; 24 horas después, el cuarto la calcula.
    expect(await driftAttempts(yolanda, retried.shadowId, 'basis')).toHaveLength(3);
    expect(await driftBasis(yolanda, retried.shadowId)).toBeNull();
    // Lo demás no se repite: un intento, y la base fallida con su código.
    expect(await driftAttempts(yasmin, missing.shadowId, 'basis')).toHaveLength(1);
    expect(await driftBasis(yasmin, missing.shadowId)).toMatchObject({
      outcome: 'failed',
      code: 'data_unavailable',
    });
    expect(await driftAttempts(yeray, heavy.shadowId, 'basis')).toHaveLength(1);
    expect(await driftBasis(yeray, heavy.shadowId)).toMatchObject({
      outcome: 'failed',
      code: 'out_of_memory',
    });
    expect(await driftBasis(yael, hourless.shadowId)).toMatchObject({
      outcome: 'failed',
      code: 'basis_mismatch',
    });
    expect(await driftAttempts(ygor, slow.shadowId, 'basis')).toHaveLength(1);
    expect(await driftBasis(ygor, slow.shadowId)).toMatchObject({
      outcome: 'failed',
      code: 'timeout',
    });
    now += QUEUE_ROUND_WAIT_MS;
    await queue.drain();
    expect(await driftAttempts(yolanda, retried.shadowId, 'basis')).toHaveLength(4);
    expect(await driftBasis(yolanda, retried.shadowId)).toMatchObject({ outcome: 'computed' });
    expect(
      lines
        .filter((line) => line.event === 'api_queue_job' && line.job === 'drift_basis')
        .map((line) => [line.outcome, line.code]),
    ).toEqual([
      ['retry', 'storage_unavailable'],
      ['retry', 'crashed'],
      ['retry', 'storage_unavailable'],
      ['failed', 'data_unavailable'],
      ['failed', 'out_of_memory'],
      ['failed', 'basis_mismatch'],
      ['failed', 'timeout'],
      ['computed', null],
    ]);
    expect(jobs).toEqual([]);
  });

  it('una prueba con un mensaje de otra versión, de otro día o que no vale no deja fila y se repite; una versión cuya muestra falla se salta hasta la vuelta siguiente', async () => {
    const yuri = await account('yuri');
    const u = await promoted(yuri, 131);
    const yves = await account('yves');
    const v = await promoted(yves, 137);
    const activations = new Map([
      [u.shadowId, Date.parse(u.decided.decided_at_utc)],
      [v.shadowId, Date.parse(v.decided.decided_at_utc)],
    ]);
    let failing = true;
    let answers = 0;
    const jobs: DriftJob[] = [];
    const { queue, lines } = driftQueueWith(
      (versionId, cutoffUtc) => {
        const activation = activations.get(versionId);
        if (activation === undefined) {
          return Promise.resolve(null);
        }
        if (versionId === u.shadowId && failing) {
          return Promise.reject(new TypeError('Una fila que no cumple su contrato.'));
        }
        const cutoff = Date.parse(cutoffUtc);
        const days = Math.floor(cutoff / DAY_MS) - Math.floor(activation / DAY_MS) - 1;
        return Promise.resolve(r100Sample(activation, days, 20, -500));
      },
      driftChild(jobs, (job): ChildOutcome => {
        const statistics = driftTestOf(job);
        if (job.version_id !== u.shadowId) {
          return {
            kind: 'message',
            message: JSON.parse(JSON.stringify({ kind: 'tested', statistics })) as unknown,
          };
        }
        answers += 1;
        const message =
          answers === 1
            ? { kind: 'tested', statistics: { ...statistics, version_id: v.shadowId } }
            : answers === 2
              ? { kind: 'tested', statistics: { ...statistics, test_date: '2000-01-01' } }
              : { kind: 'tested' };
        return { kind: 'message', message: JSON.parse(JSON.stringify(message)) as unknown };
      }),
    );
    // Cada vuelta termina. Si la cola no saltara una versión cuya muestra falla, repetiría su fallo
    // sin final: la parada a los 5 s la corta, para que la prueba falle en lugar de colgarse.
    const drainOnce = async () => {
      const guard = setTimeout(() => void queue.stop(), 5_000);
      await queue.drain();
      clearTimeout(guard);
    };
    // Las dos bases, el mismo día de la última aprobación.
    await drainOnce();
    const day = (Math.floor(now / DAY_MS) + 1) * DAY_MS;
    const testDate = new Date(day).toISOString().slice(0, 10);
    now = day + 60_000;
    // La muestra de u falla: la cola la salta en esta vuelta, sigue con v y termina.
    const failedFrom = lines.length;
    await drainOnce();
    const failures = lines.slice(failedFrom).filter((line) => line.event === 'api_queue_failed');
    expect(failures.length).toBe(1);
    expect(failures[0]).toEqual({ event: 'api_queue_failed', error: 'TypeError' });
    expect(await driftAttempts(yuri, u.shadowId, 'test')).toEqual([]);
    expect(await driftRows(yuri, u.shadowId)).toEqual([]);
    expect((await driftRows(yves, v.shadowId)).map((row) => row.test_date)).toEqual([testDate]);
    // En la vuelta siguiente, el hijo de u contesta con la prueba de v, con la de otro día y con
    // un mensaje que no vale: tres intentos sin fila, y la prueba del día queda `interrupted`.
    failing = false;
    const before = lines.length;
    await drainOnce();
    expect(
      lines
        .slice(before)
        .filter((line) => line.event === 'api_queue_job' && line.job === 'drift')
        .map((line) => [line.outcome, line.code]),
    ).toEqual([
      ['retry', 'crashed'],
      ['retry', 'crashed'],
      ['retry', 'crashed'],
      ['failed', 'interrupted'],
    ]);
    expect(await driftRows(yuri, u.shadowId)).toEqual([
      expect.objectContaining({ test_date: testDate, outcome: 'failed', code: 'interrupted' }),
    ]);
    expect(await driftRows(yves, v.shadowId)).toHaveLength(1);
  });

  it('pararla mientras guarda el intento de la base o de la prueba no arranca el hijo; y si otra API ya guardó la base o la prueba del día, no guarda otra ni la pausa', async () => {
    const zenon = await account('zenon');
    const z = await promoted(zenon, 149);
    const zoila = await account('zoila');
    const o = await promoted(zoila, 151);
    const activation = Date.parse(z.decided.decided_at_utc);
    // La parada llega con el INSERT del intento ya pedido y antes de su respuesta.
    const stopOn = (kind: 'basis' | 'test') => {
      const pool = ready(api);
      const holder: {
        queue: { stop: () => Promise<void> } | null;
        stopping: Promise<void> | null;
      } = { queue: null, stopping: null };
      const wrapped = {
        query: (text: string, values?: unknown[]) => {
          const result = pool.query(text, values);
          if (
            text.includes('INSERT INTO buoh_api.strategy_drift_attempts') &&
            values?.[1] === zenon.accountId &&
            values[3] === kind
          ) {
            holder.stopping = must(holder.queue).stop();
          }
          return result;
        },
        connect: () => pool.connect(),
      } as unknown as Pool;
      return { holder, wrapped };
    };
    let replicas = 0;
    const jobs: DriftJob[] = [];
    // Sin muestras mientras se calculan las bases; después, la de z, con deriva.
    let open = false;
    const sample = (versionId: string, cutoffUtc: string) => {
      const days = Math.floor(Date.parse(cutoffUtc) / DAY_MS) - Math.floor(activation / DAY_MS) - 1;
      return Promise.resolve(
        open && versionId === z.shadowId ? r100Sample(activation, days, 200, -500) : null,
      );
    };
    const basis = stopOn('basis');
    const first = driftQueueWith(
      sample,
      driftChild(jobs),
      (job) => {
        replicas += replicaVersionOf(job) === z.item.versionId ? 1 : 0;
        return child(matching(VALIDATION_FROM))(job);
      },
      undefined,
      basis.wrapped,
    );
    basis.holder.queue = first.queue;
    await first.queue.drain();
    await basis.holder.stopping;
    expect(basis.holder.stopping).not.toBeNull();
    expect(replicas).toBe(0);
    expect(await driftAttempts(zenon, z.shadowId, 'basis')).toHaveLength(1);
    expect(await driftBasis(zenon, z.shadowId)).toBeNull();

    // Otra API guarda la base de o mientras corre su hijo: la cola no guarda otra.
    const { queue, lines } = driftQueueWith(sample, driftChild(jobs), (job) => {
      if (replicaVersionOf(job) === o.item.versionId) {
        return {
          result: ready(admin)
            .query(
              `INSERT INTO buoh_api.strategy_drift_bases
                 (account_id, version_id, outcome, code, computed_at_utc)
               VALUES ($1, $2, 'failed', 'timeout', $3)`,
              [zoila.accountId, o.shadowId, new Date(now).toISOString()],
            )
            .then(() => matching(VALIDATION_FROM)(job)),
          stop: () => undefined,
        };
      }
      return child(matching(VALIDATION_FROM))(job);
    });
    await queue.drain();
    expect(await driftBasis(zenon, z.shadowId)).toMatchObject({ outcome: 'computed' });
    expect(await driftBasis(zoila, o.shadowId)).toMatchObject({
      outcome: 'failed',
      code: 'timeout',
    });
    expect(lines).not.toContainEqual(expect.objectContaining({ event: 'api_queue_failed' }));

    // Al día siguiente, la parada con el intento de la prueba no arranca su hijo.
    const day = (Math.floor(now / DAY_MS) + 1) * DAY_MS;
    now = day + 60_000;
    open = true;
    const test = stopOn('test');
    const second = driftQueueWith(sample, driftChild(jobs), undefined, undefined, test.wrapped);
    test.holder.queue = second.queue;
    await second.queue.drain();
    await test.holder.stopping;
    expect(test.holder.stopping).not.toBeNull();
    expect(jobs).toEqual([]);
    expect(await driftAttempts(zenon, z.shadowId, 'test')).toHaveLength(1);
    expect(await driftRows(zenon, z.shadowId)).toEqual([]);

    // Otra API guarda la prueba del día mientras corre el hijo: la cola no guarda otra ni pausa la
    // versión, aunque su prueba dé deriva.
    const testDate = new Date(day).toISOString().slice(0, 10);
    const other = driftQueueWith(
      sample,
      driftChild(jobs, (job): ChildOutcome => {
        const statistics = driftTestOf(job);
        return {
          kind: 'message',
          message: JSON.parse(JSON.stringify({ kind: 'tested', statistics })) as unknown,
        };
      }),
    );
    const racing = driftQueueWith(sample, (job) => ({
      result: ready(admin)
        .query(
          `INSERT INTO buoh_api.strategy_drift_tests
             (account_id, version_id, test_date, outcome, statistics_jcs, completed_at_utc)
           VALUES ($1, $2, $3, 'no_drift', $4, $5)`,
          [
            zenon.accountId,
            z.shadowId,
            testDate,
            canonicalJson(driftTestOf(job) as unknown as JsonValue),
            new Date(now).toISOString(),
          ],
        )
        .then((): ChildOutcome => ({
          kind: 'message',
          message: JSON.parse(
            JSON.stringify({ kind: 'tested', statistics: driftTestOf(job) }),
          ) as unknown,
        })),
      stop: () => undefined,
    }));
    await racing.queue.drain();
    expect(await driftRows(zenon, z.shadowId)).toEqual([
      expect.objectContaining({
        test_date: testDate,
        outcome: 'no_drift',
        lifecycle_event_id: null,
      }),
    ]);
    expect(await lastState(zenon, z.shadowId)).toBe('active');
    const { rows: entries } = await ready(admin).query<{ n: number }>(
      `SELECT count(*)::int AS n FROM buoh_api.audit_events
        WHERE account_id = $1 AND action = 'strategy_drift_detected'`,
      [zenon.accountId],
    );
    expect(must(entries[0]).n).toBe(0);
    expect(racing.lines).toContainEqual(
      expect.objectContaining({ job: 'drift', outcome: 'drift', paused: false }),
    );
    await other.queue.drain();
    expect(await driftRows(zenon, z.shadowId)).toHaveLength(1);
  });

  it('tras una segunda pausa por la deriva, la muestra empieza en la reanudación que la sigue', async () => {
    const ulises = await account('ulises');
    const { shadowId, decided } = await promoted(ulises, 167);
    const activation = Date.parse(decided.decided_at_utc);
    const firstDay = (Math.floor(activation / DAY_MS) + 1) * DAY_MS;
    const jobs: DriftJob[] = [];
    let sample: DriftSample = r100Sample(activation, 10, 200, -500);
    const queue = driftQueueWith(
      (versionId) => Promise.resolve(versionId === shadowId ? sample : null),
      driftChild(jobs),
    );
    const paused = ['paused', 'system', 'drift'];
    // La base el día de la aprobación, y la primera pausa por la deriva el día 10.
    await queue.queue.drain();
    now = firstDay + 10 * DAY_MS + 60_000;
    await queue.queue.drain();
    expect((await lifecycle(ulises, shadowId)).at(-1)).toEqual(paused);
    // El propietario la reanuda el día 11, y el 12 la segunda deriva, con 20 operaciones al día.
    now = firstDay + 11 * DAY_MS + 60_000;
    const first = await ownerEvent(ulises, shadowId, 'active', 'resumed', decided.audit_event_id);
    const busy = r100Sample(activation, 40, 800, -500);
    sample = busy;
    now = firstDay + 12 * DAY_MS + 60_000;
    await queue.queue.drain();
    expect(jobs.at(-1)?.resumed_ms).toBe(first);
    expect((await lifecycle(ulises, shadowId)).at(-1)).toEqual(paused);
    // En pausa no opera. La reanuda el día 13, y el 14 la muestra empieza en esa reanudación, sin
    // las operaciones de antes de la segunda pausa.
    sample = { ...busy, trades: busy.trades.filter((trade) => trade.settled_ms < now - 60_000) };
    now = firstDay + 13 * DAY_MS + 60_000;
    const second = await ownerEvent(ulises, shadowId, 'active', 'resumed', decided.audit_event_id);
    now = firstDay + 14 * DAY_MS + 60_000;
    await queue.queue.drain();
    expect(jobs).toHaveLength(3);
    expect(jobs.at(-1)?.resumed_ms).toBe(second);
    const last = must((await driftRows(ulises, shadowId)).at(-1));
    expect(last).toMatchObject({ outcome: 'no_drift', lifecycle_event_id: null });
    expect(driftStatisticsSchema.parse(JSON.parse(must(last.statistics_jcs))).sample_from_utc).toBe(
      new Date(second).toISOString(),
    );
    expect((await lifecycle(ulises, shadowId)).at(-1)).toEqual(['active', 'account', 'resumed']);
  });

  it('una versión de shadow retirada antes de su base no la calcula ni se prueba', async () => {
    const wanda = await account('wanda');
    const { shadowId, decided } = await promoted(wanda, 179);
    await ready(admin).query(
      `INSERT INTO buoh_api.strategy_lifecycle_events
         (event_id, account_id, version_id, state, actor, reason, recorded_at_utc, audit_event_id)
       VALUES ($1, $2, $3, 'retired', 'account', 'retired', $4, $5)`,
      [newId(), wanda.accountId, shadowId, new Date(now).toISOString(), decided.audit_event_id],
    );
    const activation = Date.parse(decided.decided_at_utc);
    const jobs: DriftJob[] = [];
    const { queue } = driftQueueWith(
      (versionId) =>
        Promise.resolve(versionId === shadowId ? r100Sample(activation, 10, 200, -500) : null),
      driftChild(jobs),
    );
    await queue.drain();
    now = (Math.floor(activation / DAY_MS) + 11) * DAY_MS + 60_000;
    await queue.drain();
    expect(await driftAttempts(wanda, shadowId, 'basis')).toEqual([]);
    expect(await driftBasis(wanda, shadowId)).toBeNull();
    expect(jobs.filter((job) => job.version_id === shadowId)).toEqual([]);
    expect(await driftRows(wanda, shadowId)).toEqual([]);
  });

  it('la deriva va detrás de los estadísticos (precisión de ADR-0026 §7 en ADR-0025 §10)', async () => {
    const wilma = await account('wilma');
    const { item, shadowId } = await promoted(wilma, 199);
    // Una búsqueda de la cuenta con su resumen y sin sus estadísticos, como la de las réplicas
    // detrás de los estadísticos, mientras la versión de shadow espera su base.
    const spec = searchSpec(nextSeed());
    const searchId = deriveResearchSearchId(spec);
    await ready(admin).query(
      `INSERT INTO buoh_api.research_searches
         (account_id, search_id, credential_id, spec_jcs, dataset_set_id, manifests_jcs,
          registered_at_utc)
       SELECT account_id, $2, credential_id, $3, dataset_set_id, manifests_jcs, registered_at_utc
         FROM buoh_api.research_searches WHERE account_id = $1 LIMIT 1`,
      [wilma.accountId, searchId, canonicalJson(spec)],
    );
    const summaryJcs = canonicalJson(
      researchSearchSummarySchema.parse({
        ...structuredClone(RESEARCH.summary),
        search_id: searchId,
        series: spec.series.map((serie, index) => ({
          ...structuredClone(RESEARCH.summary.series[index] ?? RESEARCH.summary.series[0]),
          role: serie.role,
          symbol: serie.symbol,
          control: serie.role === 'market' ? null : ('not_approved' as const),
        })),
      }),
    );
    await ready(admin).query(
      `INSERT INTO buoh_api.research_search_summaries
         (account_id, search_id, credential_id, summary_id, summary_jcs, summarized_at_utc)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        wilma.accountId,
        searchId,
        wilma.credentialId,
        `sha256:${sha256Hex(summaryJcs)}`,
        summaryJcs,
        new Date(now).toISOString(),
      ],
    );
    const started: string[] = [];
    const queue = createEvaluationQueue({
      pool: ready(api),
      clock,
      newId,
      log: () => undefined,
      isReady: () => true,
      startStatistics: (job) => {
        started.push(job.search_id);
        return { result: Promise.resolve({ kind: 'out_of_memory' }), stop: () => undefined };
      },
      reviews: {
        prepare: (ready) =>
          prepareReplica(ready, { objects, datasets: () => Promise.resolve(publishedDatasets()) }),
        start: (job) => {
          started.push(replicaVersionOf(job));
          return child(matching(VALIDATION_FROM))(job);
        },
      },
      outOfSample: null,
      drift: { sample: () => Promise.resolve(null), start: driftChild([]) },
      schedule: () => () => undefined,
    });
    await queue.drain();
    expect(started.filter((id) => id === searchId || id === item.versionId)).toEqual([
      searchId,
      item.versionId,
    ]);
    expect(await driftBasis(wilma, shadowId)).toMatchObject({ outcome: 'computed' });
  });

  it('la deriva va antes que las réplicas (precisión de ADR-0026 §7 en ADR-0025 §10)', async () => {
    const vera = await account('vera');
    const { item, shadowId } = await promoted(vera, 173);
    // Una versión congelada después, que espera su réplica mientras la de shadow espera su base.
    const pending = await frozen(vera, nextSeed(), { entries: 59 });
    const started: string[] = [];
    const { queue } = driftQueueWith(
      () => Promise.resolve(null),
      driftChild([]),
      (job) => {
        const versionId = replicaVersionOf(job);
        started.push(versionId);
        return child(
          matching(versionId === pending.versionId ? pending.validationFromUtc : VALIDATION_FROM),
        )(job);
      },
    );
    await queue.drain();
    expect(
      started.filter(
        (versionId) => versionId === item.versionId || versionId === pending.versionId,
      ),
    ).toEqual([item.versionId, pending.versionId]);
    expect(await driftBasis(vera, shadowId)).toMatchObject({ outcome: 'computed' });
    expect(await lastState(vera, pending.versionId)).toBe('reviewed');
  });

  it('pararla con el hijo de la base o de la prueba en curso no guarda lo que da, y la vuelta siguiente lo repite', async () => {
    const xavier = await account('xavier');
    const x = await promoted(xavier, 191);
    const activation = Date.parse(x.decided.decided_at_utc);
    const firstDay = (Math.floor(activation / DAY_MS) + 1) * DAY_MS;
    const sample = (versionId: string) =>
      Promise.resolve(versionId === x.shadowId ? r100Sample(activation, 10, 200, -500) : null);
    // La parada llega mientras corre el hijo, que termina igual, con lo que calculó.
    const holder: { queue: { stop: () => Promise<void> } | null } = { queue: null };
    const stops: Promise<void>[] = [];
    const stoppedWith = (outcome: () => ChildOutcome): RunningChild => ({
      result: Promise.resolve().then(() => {
        stops.push(must(holder.queue).stop());
        return outcome();
      }),
      stop: () => undefined,
    });
    const tested = (job: DriftJob): ChildOutcome => ({
      kind: 'message',
      message: JSON.parse(
        JSON.stringify({ kind: 'tested', statistics: driftTestOf(job) }),
      ) as unknown,
    });
    const basis = driftQueueWith(sample, driftChild([]), (job) =>
      replicaVersionOf(job) === x.item.versionId
        ? stoppedWith(() => matching(VALIDATION_FROM)(job))
        : child(matching(VALIDATION_FROM))(job),
    );
    holder.queue = basis.queue;
    await basis.queue.drain();
    await Promise.all(stops);
    expect(stops).toHaveLength(1);
    expect(await driftAttempts(xavier, x.shadowId, 'basis')).toHaveLength(1);
    expect(await driftBasis(xavier, x.shadowId)).toBeNull();
    expect(basis.lines).toContainEqual(
      expect.objectContaining({ job: 'drift_basis', outcome: 'retry', code: 'interrupted' }),
    );
    await driftQueueWith(sample, driftChild([])).queue.drain();
    expect(await driftAttempts(xavier, x.shadowId, 'basis')).toHaveLength(2);
    expect(await driftBasis(xavier, x.shadowId)).toMatchObject({ outcome: 'computed' });

    // El día 10, lo mismo con el hijo de la prueba, que daría deriva.
    now = firstDay + 10 * DAY_MS + 60_000;
    const test = driftQueueWith(sample, (job) =>
      job.version_id === x.shadowId ? stoppedWith(() => tested(job)) : driftChild([])(job),
    );
    holder.queue = test.queue;
    await test.queue.drain();
    await Promise.all(stops);
    expect(stops).toHaveLength(2);
    expect(await driftAttempts(xavier, x.shadowId, 'test')).toHaveLength(1);
    expect(await driftRows(xavier, x.shadowId)).toEqual([]);
    expect(await lastState(xavier, x.shadowId)).toBe('active');
    expect(test.lines).toContainEqual(
      expect.objectContaining({ job: 'drift', outcome: 'retry', code: 'interrupted' }),
    );
    await driftQueueWith(sample, driftChild([])).queue.drain();
    expect(await driftAttempts(xavier, x.shadowId, 'test')).toHaveLength(2);
    expect(await driftRows(xavier, x.shadowId)).toEqual([
      expect.objectContaining({ outcome: 'drift', reason: 'frequency' }),
    ]);
  });

  it('sin la réplica, la cola no calcula la base de ninguna versión ni falla', async () => {
    const yara = await account('yara');
    const y = await promoted(yara, 193);
    const lines: ApiLogLine[] = [];
    const queue = createEvaluationQueue({
      pool: ready(api),
      clock,
      newId,
      log: (line) => lines.push(line),
      isReady: () => true,
      startStatistics: null,
      reviews: null,
      outOfSample: null,
      drift: { sample: () => Promise.resolve(null), start: driftChild([]) },
      schedule: () => () => undefined,
    });
    await queue.drain();
    expect(await driftAttempts(yara, y.shadowId, 'basis')).toEqual([]);
    expect(await driftBasis(yara, y.shadowId)).toBeNull();
    expect(lines).not.toContainEqual(expect.objectContaining({ event: 'api_queue_failed' }));
  });

  it('reanudada el mismo día de su prueba, después del corte, la prueba de ese día mira una muestra vacía', async () => {
    const zara = await account('zara');
    const { shadowId, decided } = await promoted(zara, 197);
    const activation = Date.parse(decided.decided_at_utc);
    const firstDay = (Math.floor(activation / DAY_MS) + 1) * DAY_MS;
    const sample = (versionId: string) =>
      Promise.resolve(versionId === shadowId ? r100Sample(activation, 12, 200, -500) : null);
    const queue = driftQueueWith(sample, driftChild([]));
    await queue.queue.drain();
    now = firstDay + 10 * DAY_MS + 60_000;
    await queue.queue.drain();
    expect((await lifecycle(zara, shadowId)).at(-1)).toEqual(['paused', 'system', 'drift']);
    // El día 11, en pausa, no se prueba; el propietario la reanuda a las 10:00 y la cola corre después.
    now = firstDay + 11 * DAY_MS + 60_000;
    await queue.queue.drain();
    now = firstDay + 11 * DAY_MS + 10 * 3_600_000;
    await ownerEvent(zara, shadowId, 'active', 'resumed', decided.audit_event_id);
    now += 60_000;
    await queue.queue.drain();
    const cutoff = new Date(firstDay + 11 * DAY_MS).toISOString();
    const last = must((await driftRows(zara, shadowId)).at(-1));
    expect(last).toMatchObject({ test_date: cutoff.slice(0, 10), outcome: 'no_drift' });
    const statistics = driftStatisticsSchema.parse(JSON.parse(must(last.statistics_jcs)));
    expect(statistics.sample_from_utc).toBe(cutoff);
    expect(statistics.shadow).toEqual({ trades: 0, decidable_ms: 0, net_result_cents: 0 });
    expect(queue.lines).not.toContainEqual(expect.objectContaining({ event: 'api_queue_failed' }));
  });

  it('pararla mientras prepara la base no arranca el hijo de la réplica, y la vuelta siguiente la calcula', async () => {
    const zulema = await account('zulema');
    const u = await promoted(zulema, 163);
    let replicas = 0;
    const replicaChild = (job: ReplicaJob) => {
      replicas += replicaVersionOf(job) === u.item.versionId ? 1 : 0;
      return child(matching(VALIDATION_FROM))(job);
    };
    const prepare = (item: Parameters<typeof prepareReplica>[0]) =>
      prepareReplica(item, { objects, datasets: () => Promise.resolve(publishedDatasets()) });
    // La parada llega mientras se prepara la base de u, después de guardar su intento.
    const holder: {
      queue: { stop: () => Promise<void> } | null;
      stopping: Promise<void> | null;
    } = { queue: null, stopping: null };
    const first = driftQueueWith(
      () => Promise.resolve(null),
      driftChild([]),
      replicaChild,
      async (item) => {
        const preparation = await prepare(item);
        if (item.versionId === u.item.versionId) {
          holder.stopping = must(holder.queue).stop();
        }
        return preparation;
      },
    );
    holder.queue = first.queue;
    await first.queue.drain();
    await holder.stopping;
    expect(holder.stopping).not.toBeNull();
    expect(replicas).toBe(0);
    expect(await driftAttempts(zulema, u.shadowId, 'basis')).toHaveLength(1);
    expect(await driftBasis(zulema, u.shadowId)).toBeNull();

    const second = driftQueueWith(
      () => Promise.resolve(null),
      driftChild([]),
      replicaChild,
      prepare,
    );
    await second.queue.drain();
    expect(replicas).toBe(1);
    expect(await driftAttempts(zulema, u.shadowId, 'basis')).toHaveLength(2);
    expect(await driftBasis(zulema, u.shadowId)).toMatchObject({ outcome: 'computed' });
  });

  it('las tablas de la deriva son append-only y comprueban sus filas', async () => {
    const { rows } = await ready(admin).query<{ account_id: string; version_id: string }>(
      `SELECT account_id, version_id FROM buoh_api.strategy_drift_tests LIMIT 1`,
    );
    const row = must(rows[0]);
    for (const statement of [
      'UPDATE buoh_api.strategy_drift_tests SET code = NULL',
      'DELETE FROM buoh_api.strategy_drift_bases',
      'TRUNCATE buoh_api.strategy_drift_attempts',
      'DELETE FROM buoh_api.strategy_oos_decidable',
    ]) {
      await expect(ready(api).query(statement), statement).rejects.toMatchObject({
        code: '42501',
      });
    }
    // Cada comprobación de la migración 0013, en los dos sentidos de las que son una equivalencia:
    // las filas en regla entran y, con una o dos columnas cambiadas, no, con 23514. Cada inserción
    // va en una transacción que se deshace.
    const { rows: audits } = await ready(admin).query<{ audit_event_id: string }>(
      `SELECT audit_event_id FROM buoh_api.audit_events WHERE account_id = $1 LIMIT 1`,
      [row.account_id],
    );
    const { rows: events } = await ready(admin).query<{ event_id: string }>(
      `SELECT event_id FROM buoh_api.strategy_lifecycle_events WHERE account_id = $1 LIMIT 1`,
      [row.account_id],
    );
    const { rows: untimed } = await ready(admin).query<{ account_id: string; version_id: string }>(
      `SELECT t.account_id, t.version_id FROM buoh_api.strategy_oos_tests t
        WHERE NOT EXISTS (SELECT 1 FROM buoh_api.strategy_oos_decidable d
                           WHERE d.account_id = t.account_id AND d.version_id = t.version_id)
        LIMIT 1`,
    );
    const { rows: unbased } = await ready(admin).query<{ account_id: string; version_id: string }>(
      `SELECT v.account_id, v.version_id FROM buoh_api.strategy_versions v
        WHERE NOT EXISTS (SELECT 1 FROM buoh_api.strategy_drift_bases b
                           WHERE b.account_id = v.account_id AND b.version_id = v.version_id)
        LIMIT 1`,
    );
    const at = '2030-01-01T00:01:00.000Z';
    const day = '2030-01-02';
    const statistics = canonicalJson({ test_date: day });
    const pause = {
      lifecycle_event_id: must(events[0]).event_id,
      audit_event_id: must(audits[0]).audit_event_id,
    };
    const decidable = { ...must(untimed[0]), decidable_ms: 0 };
    const testAttempt = {
      attempt_id: newId(),
      account_id: row.account_id,
      version_id: row.version_id,
      kind: 'test',
      test_date: day,
      started_at_utc: at,
    };
    const basisAttempt = { ...testAttempt, kind: 'basis', test_date: null };
    const unbasedVersion = must(unbased[0]);
    const computed = {
      ...unbasedVersion,
      outcome: 'computed',
      code: null,
      basis_jcs: canonicalJson({ version_id: unbasedVersion.version_id }),
      computed_at_utc: at,
    };
    const failedBasis = { ...computed, outcome: 'failed', code: 'timeout', basis_jcs: null };
    const noDrift = {
      account_id: row.account_id,
      version_id: row.version_id,
      test_date: day,
      outcome: 'no_drift',
      reason: null,
      code: null,
      statistics_jcs: statistics,
      lifecycle_event_id: null,
      audit_event_id: null,
      completed_at_utc: at,
    };
    const paused = { ...noDrift, outcome: 'drift', reason: 'frequency', ...pause };
    const failedTest = { ...noDrift, outcome: 'failed', code: 'timeout', statistics_jcs: null };
    const cases: {
      readonly table: string;
      readonly valid: readonly Record<string, unknown>[];
      readonly rejected: readonly (readonly [Record<string, unknown>, Record<string, unknown>])[];
    }[] = [
      {
        table: 'strategy_oos_decidable',
        valid: [decidable],
        // Unas horas negativas.
        rejected: [[decidable, { decidable_ms: -1 }]],
      },
      {
        table: 'strategy_drift_attempts',
        valid: [testAttempt, basisAttempt],
        rejected: [
          // Otra clase, un día o un instante mal escritos, una prueba sin su día y una base con él.
          [basisAttempt, { kind: 'replica' }],
          [testAttempt, { test_date: '2030-1-2' }],
          [testAttempt, { started_at_utc: '2030-01-01T00:01:00Z' }],
          [testAttempt, { test_date: null }],
          [basisAttempt, { test_date: day }],
        ],
      },
      {
        table: 'strategy_drift_bases',
        valid: [computed, ...DRIFT_BASIS_FAILURES.map((code) => ({ ...failedBasis, code }))],
        rejected: [
          // Otro resultado u otro código, un JCS de más de 16 MiB y un instante mal escrito.
          [computed, { outcome: 'pending' }],
          [failedBasis, { code: 'crashed' }],
          [
            computed,
            {
              basis_jcs: canonicalJson({
                padding: 'x'.repeat(16 * 1024 * 1024),
                version_id: unbasedVersion.version_id,
              }),
            },
          ],
          [computed, { computed_at_utc: '2030-01-01T00:01:00Z' }],
          // Un fallo sin código o un código sin fallo, una base calculada sin su JCS o una fallida
          // con él, y el JCS de otra versión.
          [failedBasis, { code: null }],
          [computed, { code: 'timeout' }],
          [computed, { basis_jcs: null }],
          [failedBasis, { basis_jcs: computed.basis_jcs }],
          [computed, { basis_jcs: canonicalJson({ version_id: `sha256:${'0'.repeat(64)}` }) }],
        ],
      },
      {
        table: 'strategy_drift_tests',
        valid: [
          noDrift,
          paused,
          { ...paused, reason: 'result' },
          { ...paused, lifecycle_event_id: null, audit_event_id: null },
          ...['interrupted', 'out_of_memory', 'timeout'].map((code) => ({ ...failedTest, code })),
        ],
        rejected: [
          // Un día mal escrito, con su JCS; otro resultado, otro motivo u otro código; un JCS de
          // más de 64 KiB y un instante mal escrito.
          [
            noDrift,
            { test_date: '2030-1-2', statistics_jcs: canonicalJson({ test_date: '2030-1-2' }) },
          ],
          [noDrift, { outcome: 'paused' }],
          [paused, { reason: 'volume' }],
          [failedTest, { code: 'crashed' }],
          [
            noDrift,
            { statistics_jcs: canonicalJson({ padding: 'x'.repeat(65_536), test_date: day }) },
          ],
          [noDrift, { completed_at_utc: '2030-01-01T00:01:00Z' }],
          // Una deriva sin motivo o un motivo sin deriva, un fallo sin código o un código sin
          // fallo, un fallo con su JCS o una prueba sin él.
          [paused, { reason: null }],
          [noDrift, { reason: 'frequency' }],
          [failedTest, { code: null }],
          [noDrift, { code: 'timeout' }],
          [failedTest, { statistics_jcs: statistics }],
          [noDrift, { statistics_jcs: null }],
          // Un evento del ciclo de vida sin su entrada de auditoría o al revés, una pausa sin
          // deriva y el JCS de otro día.
          [paused, { audit_event_id: null }],
          [paused, { lifecycle_event_id: null }],
          [noDrift, pause],
          [failedTest, pause],
          [noDrift, { statistics_jcs: canonicalJson({ test_date: '2030-01-03' }) }],
        ],
      },
    ];
    const client = await ready(admin).connect();
    try {
      const insert = async (table: string, values: Record<string, unknown>) => {
        const columns = Object.keys(values);
        await client.query('BEGIN');
        try {
          await client.query(
            `INSERT INTO buoh_api.${table} (${columns.join(', ')})
             VALUES (${columns.map((_, index) => `$${String(index + 1)}`).join(', ')})`,
            Object.values(values),
          );
          return null;
        } catch (error) {
          return String((error as { code?: unknown }).code);
        } finally {
          await client.query('ROLLBACK');
        }
      };
      for (const { table, valid, rejected } of cases) {
        for (const [index, values] of valid.entries()) {
          expect(await insert(table, values), `${table}, en regla ${String(index)}`).toBeNull();
        }
        for (const [index, [values, changes]] of rejected.entries()) {
          expect(
            await insert(table, { ...values, ...changes }),
            `${table}, ${String(index)}: ${Object.keys(changes).join(', ')}`,
          ).toBe('23514');
        }
      }
    } finally {
      client.release();
    }
  });

  it('el hijo compilado, con un entorno vacío y sus límites, da la prueba de driftTestOf, y sin un trabajo válido sale sin mensaje', async () => {
    const vectors = JSON.parse(
      readFileSync(
        new URL('../../../test-vectors/evaluation-drift/v1/drift.json', import.meta.url),
        'utf8',
      ),
    ) as { readonly cases: readonly { readonly name: string; readonly job: unknown }[] };
    const job = driftJobSchema.parse(
      must(vectors.cases.find((vector) => vector.name === 'frecuencia-y-resultado')).job,
    );
    const outcome = await startChild({
      script: DRIFT_CHILD,
      env: {},
      limits: DRIFT_CHILD_LIMITS,
      message: job,
    }).result;
    expect(outcome.kind).toBe('message');
    const parsed = driftOutcomeSchema.parse(outcome.kind === 'message' ? outcome.message : null);
    expect(parsed.statistics).toEqual(driftTestOf(job));
    expect(parsed.statistics.drift).toBe('frequency');
    const invalid = await startChild({
      script: DRIFT_CHILD,
      env: {},
      limits: DRIFT_CHILD_LIMITS,
      message: { ...job, cutoff_ms: -1 },
    }).result;
    expect(invalid.kind).toBe('crashed');
  });
});

/** La validación de la réplica de una versión, por su identidad de backtest. */
async function readReviewValidation(owner: Account, versionId: string) {
  const { rows } = await ready(admin).query<{ freeze_jcs: string }>(
    `SELECT freeze_jcs FROM buoh_api.research_freezes WHERE account_id = $1 AND version_id = $2`,
    [owner.accountId, versionId],
  );
  const freeze = JSON.parse(must(rows[0]).freeze_jcs) as ResearchCandidateFreeze;
  return { validation: freeze.backtests.validation };
}

describe('las tablas de la prueba fuera de muestra son append-only y comprueban sus documentos (ADR-0019 §7)', () => {
  it('con el rol de la API, UPDATE, DELETE y TRUNCATE fallan con 42501; como su dueño, 23001', async () => {
    const state = (pool: Pool, text: string) =>
      pool.query(text).then(
        () => null,
        (error: unknown) => String((error as { code?: unknown }).code),
      );
    for (const table of ['strategy_oos_tests', 'strategy_oos_parts', 'strategy_oos_attempts']) {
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

  it('la base no deja una prueba cuyas columnas no son las de su informe o de su resultado', async () => {
    const owner = await account('sonia');
    const first = await revised(owner, 101);
    now = Date.parse(first.windows.to);
    const base = await templateOutcome();
    await oosQueueWith(
      oosChild((job) => asJob(job, base)),
      () => Promise.resolve(liveDatasets(first.windows.indicators, first.windows.to)),
    ).queue.drain();
    // Otra versión revisada de la cuenta, con su ventana abierta, sin prueba.
    await revised(owner, 103);
    const { rows } = await ready(admin).query<Record<string, unknown>>(
      `SELECT t.account_id, t.version_id, t.outcome, t.code, t.result_sha256, t.result_jcs,
              t.report_id, t.report_jcs, t.completed_at_utc, t.audit_event_id
         FROM buoh_api.strategy_oos_tests t
        WHERE t.result_jcs IS NOT NULL AND t.account_id = $1 LIMIT 1`,
      [owner.accountId],
    );
    const row = must(rows[0]);
    // Otra versión revisada de la misma cuenta, sin prueba.
    const { rows: others } = await ready(admin).query<{ version_id: string }>(
      `SELECT r.version_id FROM buoh_api.strategy_reviews r
        WHERE r.account_id = $1 AND r.outcome = 'passed'
          AND NOT EXISTS (SELECT 1 FROM buoh_api.strategy_oos_tests t
                           WHERE t.account_id = r.account_id AND t.version_id = r.version_id)
        LIMIT 1`,
      [row['account_id']],
    );
    const versionId = must(others[0]).version_id;
    const report = JSON.parse(String(row['report_jcs'])) as Record<string, unknown>;
    const ownJcs = canonicalJson({ ...report, version_id: versionId });
    const own = {
      version_id: versionId,
      report_jcs: ownJcs,
      report_id: `sha256:${sha256Hex(ownJcs)}`,
    };
    const insert = (changes: Record<string, unknown>) => {
      const values = { ...row, ...changes };
      const columns = Object.keys(values);
      return ready(admin)
        .query(
          `INSERT INTO buoh_api.strategy_oos_tests (${columns.join(', ')})
           VALUES (${columns.map((_, index) => `$${String(index + 1)}`).join(', ')})`,
          Object.values(values),
        )
        .then(
          () => null,
          (error: unknown) => String((error as { code?: unknown }).code),
        );
    };
    for (const changes of [
      // El informe de otra versión.
      { version_id: versionId },
      { ...own, report_id: `sha256:${'0'.repeat(64)}` },
      { ...own, outcome: 'passed' },
      { ...own, code: 'betting_invalid' },
      { ...own, code: 'otro_codigo' },
      { ...own, result_sha256: '0'.repeat(64) },
      { ...own, result_jcs: null, result_sha256: null },
      { ...own, code: 'data_unavailable' },
    ]) {
      expect(await insert(changes), JSON.stringify(Object.keys(changes))).toBe('23514');
    }
  });
});

describe('el hijo de verdad (dist/cli/fuera-de-muestra.js)', { timeout: 120_000 }, () => {
  it('con el token api y los datasets del padre, da el resultado, las partes y la estadística de la prueba', async () => {
    const { datasets, reader, series } = scenario();
    for (const [key, bytes] of reader.objects) {
      await capture.putIfAbsent(key, bytes, 'application/octet-stream');
    }
    const definition = definitionWith();
    const job: OutOfSampleJob = {
      spec: scenarioSpec(definition, series),
      definition,
      datasets,
      validation_trade_cents: [5300, -500],
    };
    const running = startChild({
      script: OOS_CHILD,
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
    const parsed = outcomeOf(
      outOfSampleOutcomeSchema.parse(outcome.kind === 'message' ? outcome.message : null),
    );
    // Lo mismo que la prueba en este proceso, con los mismos datasets de la memoria.
    const expected = outcomeOf(await runOutOfSample(job, reader));
    expect(parsed.result.environment.runner).toBe('api');
    expect(deriveBacktestResultLogicalSha256(parsed.result)).toBe(
      deriveBacktestResultLogicalSha256(expected.result),
    );
    expect(parsed.statistics).toEqual(expected.statistics);
    expect(parsed.parts.map((part) => part.object_sha256)).toEqual(
      expected.parts.map((part) => part.object_sha256),
    );
    const without = await startChild({
      script: OOS_CHILD,
      env: {},
      limits: REPLICA_CHILD_LIMITS,
      message: job,
    }).result;
    expect(without.kind).toBe('crashed');
  });
});
