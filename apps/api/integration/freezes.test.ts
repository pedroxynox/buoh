import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  auditEventSchema,
  backtestResultSchema,
  backtestSpecSchema,
  canonicalJson,
  deriveBacktestId,
  deriveResearchFreezeId,
  deriveResearchSearchId,
  deriveResearchSearchStatisticsId,
  deriveStrategyPreRegistrationId,
  deriveStrategyRulesId,
  deriveStrategyVersionId,
  deriveTickVersion,
  researchCandidateFreezeSchema,
  researchConfirmationSummarySchema,
  researchSearchSpecSchema,
  researchSearchSummarySchema,
  sha256Hex,
  strategyPreRegistrationSchema,
  type AuditEvent,
  type BacktestResult,
  type BacktestSpec,
  type LinkSecret,
  type ResearchCandidateFreeze,
  type ResearchSearchSpec,
  type ResearchSearchSummary,
  type StrategyDefinition,
  type StrategyPreRegistration,
} from '@buoh/contracts';
import { loadConfig } from '@buoh/market-data-worker';
import { createS3Client, S3ObjectStore } from '@buoh/market-data-worker/lectura';
import pg, { type Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createAccountService } from '../src/accounts/links.js';
import { createRateLimiter } from '../src/accounts/limits.js';
import { hotp, totpStep } from '../src/auth/totp.js';
import { ApiRequestError } from '../src/errors.js';
import { createUuidV7Generator } from '../src/ids.js';
import { loadPostgresConfig, type PostgresConfig } from '../src/postgres/config.js';
import { migrate } from '../src/postgres/migrate.js';
import { createPool, SERVICE_POOL_TIMEOUTS } from '../src/postgres/pool.js';
import { ResearchFreezeRejectedError } from '../src/research/freezes.js';
import { createResearchRejectionBuffer } from '../src/research/rejections.js';
import {
  createResearchCommandService,
  createResearchService,
  RESEARCH_FREEZES_PER_WEEK,
} from '../src/research/service.js';
import type { ResearchObjects } from '../src/research/summaries.js';
import { listStrategyVersions } from '../src/strategies/registry.js';
import { confirmationFixture } from '../test/confirmation-fixture.js';
import { freezeOf, GOLD_DEFINITION, R100_DEFINITION } from '../test/freeze-fixture.js';

/**
 * La congelación de las candidatas del motor (ADR-0025 §5 y §7; PR 4b de su §15) contra el
 * PostgreSQL local, sin TLS, y las repeticiones de la validación contra el S3-compatible local: la
 * versión en `draft`, el registro previo, sus rechazos con su auditoría, los topes y las tablas
 * append-only. Las búsquedas, sus resúmenes, sus estadísticos y sus repeticiones se insertan como
 * los dejan sus registros, que se prueban en integration/research.test.ts e integration/family.test.ts.
 *
 * Los objetos van en un prefijo aleatorio del bucket de las pruebas. Los roles son de todo el
 * servidor: la prueba borra los suyos y su base al empezar y al terminar. Las contraseñas y las
 * claves son aleatorias y nunca se escriben.
 */
const DATABASE = 'buoh_integration_api_congelaciones';
const API_USER = 'buoh_integration_api_congelaciones_api';
const apiPassword = randomBytes(24).toString('hex');
const KEYS = {
  passwordPepper: randomBytes(32),
  totpKey: randomBytes(32),
  tokenKey: randomBytes(32),
};
const HASH = `$argon2id$v=19$m=19456,t=2,p=1$${'A'.repeat(22)}$${'A'.repeat(43)}`;
/** Un miércoles: la semana UTC empezó el lunes 2026-12-21. */
const NOW = Date.parse('2026-12-23T12:00:00.000Z');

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
  `congelaciones-${randomBytes(8).toString('hex')}/`,
);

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

let now = NOW;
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

/** Da de alta `username`, sin el coste de Argon2id, y le crea la credencial del motor. */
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

const service = (objectStore: ResearchObjects | null = objects) =>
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
    objects: objectStore,
  });

/** La especificación del ejemplo, del oro o de R_100, con su semilla. */
function specOf(symbol: 'frxXAUUSD' | 'R_100', seed: number): ResearchSearchSpec {
  const base = structuredClone(RESEARCH.spec);
  const series =
    symbol === 'frxXAUUSD'
      ? base.series
      : base.series.slice(0, 2).map((item) => ({
          ...item,
          symbol: 'R_100' as const,
          sequences: ['R_100', 'lotes_cotizaciones', 'lotes_historia_r_100', 'lotes_horarios'],
        }));
  return researchSearchSpecSchema.parse({
    ...base,
    market:
      symbol === 'frxXAUUSD'
        ? base.market
        : { ...base.market, symbol: 'R_100', quality_profile_id: 'deriv_options-v1-r_100' },
    grammar:
      symbol === 'frxXAUUSD' || base.grammar.multiplier === null
        ? base.grammar
        : { ...base.grammar, multiplier: { ...base.grammar.multiplier, multipliers: [100, 200] } },
    seed: String(seed),
    series,
  });
}

interface Prepared {
  readonly spec: ResearchSearchSpec;
  readonly searchId: string;
  readonly freeze: ResearchCandidateFreeze;
}

/**
 * Una búsqueda de la cuenta como la dejan sus registros: su especificación, su resumen con la
 * finalista 7, sus estadísticos `consistent` (salvo con `statistics: false`), las seis repeticiones
 * de la finalista y, en `permanente/`, el `BacktestSpec` y el resultado de la de la validación
 * (salvo con `write: false`). La definición varía `max_entries_per_day` con la semilla, para que
 * cada búsqueda congele otras reglas, salvo con `entries`.
 */
async function prepare(
  owner: Account,
  symbol: 'frxXAUUSD' | 'R_100',
  seed: number,
  options: {
    readonly statistics?: boolean;
    readonly write?: boolean;
    readonly entries?: number;
    readonly demonstration?: boolean;
    readonly strategyId?: string;
  } = {},
): Promise<Prepared> {
  const spec = specOf(symbol, seed);
  const searchId = deriveResearchSearchId(spec);
  const db = ready(admin);
  const setJcs = canonicalJson({
    schema_version: '1.0.0',
    series: [{ sequence: symbol, dataset_ids: [`sha256:${'d'.repeat(64)}`] }],
  });
  const setId = `sha256:${sha256Hex(setJcs)}`;
  // Un manifiesto válido, como los de integration/family.test.ts: la congelación no lo lee.
  const manifestsJcs = canonicalJson([
    {
      dataset_id: `sha256:${'d'.repeat(64)}`,
      sequence: symbol,
      log_number: 1,
      first_segment: 0,
      last_segment: 0,
      manifest_key: `manifests/sha256:${'d'.repeat(64)}/0190/${'a'.repeat(64)}.json`,
      manifest_document_sha256: 'a'.repeat(64),
      manifest_object_bytes_sha256: 'b'.repeat(64),
    },
  ]);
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
    [owner.accountId, searchId, owner.credentialId, canonicalJson(spec), setId, manifestsJcs],
  );
  const base = symbol === 'frxXAUUSD' ? GOLD_DEFINITION : R100_DEFINITION;
  const definition: StrategyDefinition = {
    ...structuredClone(base),
    strategy_id: options.strategyId ?? `b${searchId.slice(7, 23)}-7`,
    responsible: owner.accountId,
    origin: { kind: 'research_engine', search_id: searchId, candidate_number: 7 },
    signals: { ...base.signals, max_entries_per_day: options.entries ?? 1 + (seed % 500) },
  };
  const versionId = deriveStrategyVersionId(definition);
  const summarySeries = spec.series.map((item, index) => ({
    ...structuredClone(RESEARCH.summary.series[index] ?? RESEARCH.summary.series[0]),
    role: item.role,
    symbol: item.symbol,
    control: item.role === 'market' ? null : ('not_approved' as const),
  }));
  const summary = researchSearchSummarySchema.parse({
    ...structuredClone(RESEARCH.summary),
    search_id: searchId,
    series: summarySeries,
    finalists: [{ candidate_number: 7, strategy_version_id: versionId }],
  });
  const summaryJcs = canonicalJson(summary);
  await db.query(
    `INSERT INTO buoh_api.research_search_summaries
       (account_id, search_id, credential_id, summary_id, summary_jcs, summarized_at_utc)
     VALUES ($1, $2, $3, $4, $5, '2026-12-03T10:00:00.000Z')`,
    [owner.accountId, searchId, owner.credentialId, `sha256:${sha256Hex(summaryJcs)}`, summaryJcs],
  );
  if (options.statistics !== false) {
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
  }
  // La repetición de la validación, con su BacktestSpec y su resultado en permanente/.
  const validationSpec = backtestSpecSchema.parse({
    ...structuredClone(BACKTEST.spec),
    strategy_version_id: versionId,
    indicators_from_utc: spec.period.from_utc,
    window_from_utc: spec.windows.validation.from_utc,
    window_to_utc: spec.windows.validation.to_utc,
  });
  const validationId = deriveBacktestId(validationSpec);
  const result = backtestResultSchema.parse({
    ...structuredClone(BACKTEST.result),
    backtest_id: validationId,
  });
  const specText = canonicalJson(validationSpec);
  const resultText = canonicalJson(result);
  if (options.write !== false) {
    const encoder = new TextEncoder();
    await objects.putIfAbsent(
      `permanente/${sha256Hex(specText)}`,
      encoder.encode(specText),
      'application/json',
    );
    await objects.putIfAbsent(
      `permanente/${sha256Hex(resultText)}`,
      encoder.encode(resultText),
      'application/json',
    );
  }
  const otherId = (key: string) =>
    `sha256:${sha256Hex(`${searchId} ${key} ${String(seed)}`)}` as const;
  const backtests = {
    train: otherId('train'),
    validation: validationId,
    'cost_scale_1.5': otherId('cost_scale_1.5'),
    cost_scale_2: otherId('cost_scale_2'),
    latency_0: otherId('latency_0'),
    latency_2000: otherId('latency_2000'),
  };
  for (const [key, id] of Object.entries(backtests)) {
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
        id,
        searchId,
        owner.credentialId,
        versionId,
        key === 'train' ? 'train' : 'validation',
        variant,
        id === validationId ? sha256Hex(resultText) : sha256Hex(id),
        sha256Hex(`lógico ${id}`),
        variant === null ? 'match' : 'not_compared',
      ],
    );
  }
  const freeze = freezeOf(definition, {
    backtests,
    pbo: summary.pbo,
    controls: summary.series.slice(1).map((item) => ({
      role: item.role === 'r_100' ? 'r_100' : 'shuffled',
      result: 'not_approved' as const,
    })),
    ...(options.demonstration === true ? { demonstration: true, neighbors: [] } : {}),
  });
  return { spec, searchId, freeze };
}

interface PreparedConfirmation {
  readonly searchId: string;
  readonly confirmationId: string;
  readonly tickSetId: string;
  readonly freeze: ResearchCandidateFreeze;
}

/**
 * Una búsqueda del oro en velas con su resumen y sus estadísticos `consistent`, y su confirmación en
 * ticks (ADR-0033 §3 y §4), como las dejan sus registros: sus finalistas son las definiciones en
 * velas de `confirmationFixture`, con su origen en esta búsqueda, y las filas del resumen de la
 * confirmación, sus versiones en ticks. Salvo con `summary: false`, la confirmación tiene su resumen
 * y las seis repeticiones de la versión en ticks de la finalista 3, con su confirmación, y la de la
 * validación, en `permanente/`. Las ventanas son de 2024, para que ninguna otra búsqueda de la
 * prueba entre en sus familias.
 */
async function prepareConfirmed(
  owner: Account,
  seed: number,
  options: { readonly summary?: boolean; readonly outcome?: 'completed' | 'interrupted' } = {},
): Promise<PreparedConfirmation> {
  const fixture = confirmationFixture({
    period: { from_utc: '2023-12-26T00:00:00.000Z', to_utc: '2024-12-28T00:00:00.000Z' },
    train: { from_utc: '2024-01-02T00:00:00.000Z', to_utc: '2024-09-29T00:00:00.000Z' },
    validation: { from_utc: '2024-09-29T00:00:00.000Z', to_utc: '2024-12-28T00:00:00.000Z' },
    seed: String(seed),
  });
  const { search, searchId, spec, confirmationId } = fixture;
  const db = ready(admin);
  // Un conjunto de una secuencia con su manifiesto, como en `prepare`: la congelación no los lee.
  const setOf = async (sequence: string) => {
    const datasetId = `sha256:${sha256Hex(`${sequence} ${String(seed)}`)}`;
    const setJcs = canonicalJson({
      schema_version: '1.0.0',
      series: [{ sequence, dataset_ids: [datasetId] }],
    });
    const setId = `sha256:${sha256Hex(setJcs)}`;
    await db.query(
      `INSERT INTO buoh_api.research_dataset_sets (dataset_set_id, set_jcs) VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [setId, setJcs],
    );
    const manifestsJcs = canonicalJson([
      {
        dataset_id: datasetId,
        sequence,
        log_number: 1,
        first_segment: 0,
        last_segment: 0,
        manifest_key: `manifests/${datasetId}/0190/${'a'.repeat(64)}.json`,
        manifest_document_sha256: 'a'.repeat(64),
        manifest_object_bytes_sha256: 'b'.repeat(64),
      },
    ]);
    return { setId, manifestsJcs };
  };
  const candleSet = await setOf('lotes_velas');
  const tickSet = await setOf('frxXAUUSD');
  const tickSetId = tickSet.setId;
  await db.query(
    `INSERT INTO buoh_api.research_searches
       (account_id, search_id, credential_id, spec_jcs, dataset_set_id, manifests_jcs,
        registered_at_utc)
     VALUES ($1, $2, $3, $4, $5, $6, '2024-12-29T10:00:00.000Z')`,
    [
      owner.accountId,
      searchId,
      owner.credentialId,
      canonicalJson(search),
      candleSet.setId,
      candleSet.manifestsJcs,
    ],
  );
  // Las finalistas, con su origen en la búsqueda, y sus versiones en ticks.
  const candles = fixture.candles.map((definition, index) => ({
    ...structuredClone(definition),
    strategy_id: `b${searchId.slice(7, 23)}-${String(index)}`,
    responsible: owner.accountId,
    origin: {
      kind: 'research_engine' as const,
      search_id: searchId,
      candidate_number: fixture.searchSummary.finalists[index]?.candidate_number ?? 0,
    },
  }));
  const ticks = candles.map((definition) => deriveTickVersion(definition));
  const searchSummary = researchSearchSummarySchema.parse({
    ...fixture.searchSummary,
    finalists: candles.map((definition) => ({
      candidate_number: definition.origin.candidate_number,
      strategy_version_id: deriveStrategyVersionId(definition),
    })),
  });
  const summaryJcs = canonicalJson(searchSummary);
  await db.query(
    `INSERT INTO buoh_api.research_search_summaries
       (account_id, search_id, credential_id, summary_id, summary_jcs, summarized_at_utc)
     VALUES ($1, $2, $3, $4, $5, '2024-12-30T10:00:00.000Z')`,
    [owner.accountId, searchId, owner.credentialId, `sha256:${sha256Hex(summaryJcs)}`, summaryJcs],
  );
  const statistics = {
    search_id: searchId,
    series: searchSummary.series.map((item) => ({
      role: item.role,
      symbol: item.symbol,
      train: item.statistics.train,
      validation: item.statistics.validation,
    })),
  };
  await db.query(
    `INSERT INTO buoh_api.research_search_statistics
       (account_id, search_id, outcome, code, statistics_id, statistics_jcs, computed_at_utc)
     VALUES ($1, $2, 'consistent', NULL, $3, $4, '2024-12-30T10:05:00.000Z')`,
    [
      owner.accountId,
      searchId,
      deriveResearchSearchStatisticsId(statistics),
      canonicalJson(statistics),
    ],
  );
  await db.query(
    `INSERT INTO buoh_api.research_confirmations
       (account_id, confirmation_id, search_id, credential_id, spec_jcs, dataset_set_id,
        manifests_jcs, registered_at_utc)
     VALUES ($1, $2, $3, $4, $5, $6, $7, '2024-12-30T11:00:00.000Z')`,
    [
      owner.accountId,
      confirmationId,
      searchId,
      owner.credentialId,
      canonicalJson(spec),
      tickSetId,
      tickSet.manifestsJcs,
    ],
  );
  const version = ticks[0];
  if (version === undefined) {
    throw new TypeError('Falta la finalista.');
  }
  const versionId = deriveStrategyVersionId(version);
  const otherId = (key: string) =>
    `sha256:${sha256Hex(`${confirmationId} ${key} ${String(seed)}`)}` as const;
  const validationSpec = backtestSpecSchema.parse({
    ...structuredClone(BACKTEST.spec),
    strategy_version_id: versionId,
    indicators_from_utc: search.period.from_utc,
    window_from_utc: search.windows.validation.from_utc,
    window_to_utc: search.windows.validation.to_utc,
  });
  const validationId = deriveBacktestId(validationSpec);
  const backtests = {
    train: otherId('train'),
    validation: validationId,
    'cost_scale_1.5': otherId('cost_scale_1.5'),
    cost_scale_2: otherId('cost_scale_2'),
    latency_0: otherId('latency_0'),
    latency_2000: otherId('latency_2000'),
  };
  if (options.summary !== false) {
    const summary = researchConfirmationSummarySchema.parse({
      ...fixture.summary,
      outcome: options.outcome ?? 'completed',
      finalists: fixture.summary.finalists.map((row, index) => ({
        ...row,
        strategy_version_id: deriveStrategyVersionId(ticks[index] ?? version),
      })),
    });
    const text = canonicalJson(summary);
    await db.query(
      `INSERT INTO buoh_api.research_confirmation_summaries
         (account_id, confirmation_id, credential_id, summary_id, summary_jcs, statistics,
          summarized_at_utc)
       VALUES ($1, $2, $3, $4, $5, 'consistent', '2024-12-30T16:00:00.000Z')`,
      [owner.accountId, confirmationId, owner.credentialId, `sha256:${sha256Hex(text)}`, text],
    );
    const result = backtestResultSchema.parse({
      ...structuredClone(BACKTEST.result),
      backtest_id: validationId,
    });
    const specText = canonicalJson(validationSpec);
    const resultText = canonicalJson(result);
    const encoder = new TextEncoder();
    await objects.putIfAbsent(
      `permanente/${sha256Hex(specText)}`,
      encoder.encode(specText),
      'application/json',
    );
    await objects.putIfAbsent(
      `permanente/${sha256Hex(resultText)}`,
      encoder.encode(resultText),
      'application/json',
    );
    for (const [key, id] of Object.entries(backtests)) {
      const variant = key === 'train' || key === 'validation' ? null : key;
      await db.query(
        `INSERT INTO buoh_api.research_backtests
           (account_id, backtest_id, search_id, confirmation_id, credential_id,
            strategy_version_id, window_role, variant, result_sha256, result_logical_sha256,
            status, error_code, parity, registered_at_utc)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'completed', NULL, $11,
                 '2024-12-31T10:00:00.000Z')`,
        [
          owner.accountId,
          id,
          searchId,
          confirmationId,
          owner.credentialId,
          versionId,
          key === 'train' ? 'train' : 'validation',
          variant,
          id === validationId ? sha256Hex(resultText) : sha256Hex(id),
          sha256Hex(`lógico ${id}`),
          variant === null ? 'match' : 'not_compared',
        ],
      );
    }
  }
  const freeze = freezeOf(version, {
    confirmation_id: confirmationId,
    candle_validation: { metric_micros: 184_250, trade_count: 212 },
    backtests,
    pbo: searchSummary.pbo,
    controls: [{ role: 'shuffled', result: 'not_approved' }],
  });
  return { searchId, confirmationId, tickSetId, freeze };
}

const reason = (promise: Promise<unknown>) =>
  promise.then(
    (value) => (value === null ? 'null' : 'aceptado'),
    (error: unknown) =>
      error instanceof ResearchFreezeRejectedError
        ? error.reason
        : error instanceof ApiRequestError
          ? error.failure.code
          : (error as Error).name,
  );

async function freezeAudit(owner: Account): Promise<AuditEvent[]> {
  const { rows } = await ready(admin).query<{ event_jcs: string }>(
    `SELECT event_jcs FROM buoh_api.audit_events
      WHERE account_id = $1
        AND action IN ('research_candidate_frozen', 'research_freeze_rejected')
      ORDER BY audit_event_id`,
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
let nora: Account;
let seeds = 100;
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
  nora = await account('nora');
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

describe('la congelación contra PostgreSQL y el S3 local (ADR-0025 §5 y §7; PR 4b)', () => {
  it('registra la versión en draft, el registro previo y su entrada; la misma devuelve la registrada', async () => {
    now = NOW;
    const { spec, searchId, freeze } = await prepare(pedro, 'frxXAUUSD', nextSeed());
    const freezeId = deriveResearchFreezeId(freeze);
    const result = await service().freeze({
      principal: pedro,
      freeze,
      requestId: '00000000-0000-4000-8000-000000000401',
    });
    expect(result?.created).toBe(true);
    const registration = result?.registration;
    // 2 operaciones en los 112 días de la validación: D = 56, el máximo.
    expect(registration).toMatchObject({
      search_id: searchId,
      candidate_number: 7,
      freeze_id: freezeId,
      version_id: freeze.strategy_version_id,
      frozen_at_utc: '2026-12-23T12:00:00.000Z',
      out_of_sample: {
        from_utc: '2026-12-23T12:00:00.000Z',
        to_utc: '2027-02-17T12:00:00.000Z',
        days: 56,
      },
      demonstration: false,
    });
    const { rows } = await ready(admin).query<{
      pre_registration_jcs: string;
      pre_registration_id: string;
      evaluation_id: string;
      credential_id: string;
      freeze_jcs: string;
    }>(
      `SELECT pre_registration_jcs, pre_registration_id, evaluation_id, credential_id, freeze_jcs
         FROM buoh_api.research_freezes WHERE freeze_id = $1`,
      [freezeId],
    );
    const row = rows[0];
    expect(row?.credential_id).toBe(pedro.credentialId);
    expect(row?.freeze_jcs).toBe(canonicalJson(freeze));
    const record = strategyPreRegistrationSchema.parse(JSON.parse(row?.pre_registration_jcs ?? ''));
    expect(canonicalJson(record)).toBe(row?.pre_registration_jcs);
    expect(deriveStrategyPreRegistrationId(record)).toBe(registration?.pre_registration_id);
    expect(record).toMatchObject({
      evaluation_id: registration?.evaluation_id,
      registered_at_utc: '2026-12-23T12:00:00.000Z',
      strategy: {
        strategy_id: freeze.definition.strategy_id,
        semantic_version: '1.0.0',
        version_id: freeze.strategy_version_id,
        rules_id: deriveStrategyRulesId(freeze.definition),
        responsible: pedro.accountId,
      },
      origin: { search_id: searchId, candidate_number: 7, freeze_id: freezeId },
      universe: { source: 'deriv_options', symbol: 'frxXAUUSD', data: 'ticks' },
      windows: {
        train: spec.windows.train,
        validation: spec.windows.validation,
        out_of_sample_indicators_from_utc: '2026-12-16T12:00:00.000Z',
      },
      validation_trades: 2,
      execution: { latency_ms: 1000, cost_scale: '1' },
      family: {
        // La búsqueda sola en su familia: 40 registradas, 2 medidas.
        validation: { n: 40, statistics: RESEARCH.summary.series[0]?.statistics.validation },
        train: { n: 50002, statistics: RESEARCH.summary.series[0]?.statistics.train },
        source: 'recomputed',
      },
      promotion: { min_trades: 30, wealth_threshold: '200', net_result: 'positive' },
      demonstration: false,
    });
    // La versión en draft, con el motor como autor, en el registro de estrategias, y no es de
    // demostración, como su congelación.
    const { versions } = await listStrategyVersions(ready(api), pedro.accountId);
    expect(versions.map((item) => [item.version_id, item.state.state, item.demonstration])).toEqual(
      [[freeze.strategy_version_id, 'draft', false]],
    );
    const { rows: events } = await ready(admin).query<{
      state: string;
      actor: string;
      reason: string;
      audit_event_id: string;
    }>(
      `SELECT state, actor, reason, audit_event_id FROM buoh_api.strategy_lifecycle_events
        WHERE version_id = $1`,
      [freeze.strategy_version_id],
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ state: 'draft', actor: 'research_engine', reason: 'frozen' });
    const audit = await freezeAudit(pedro);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      schema_version: '1.3.0',
      audit_event_id: events[0]?.audit_event_id,
      occurred_at_utc: '2026-12-23T12:00:00.000Z',
      actor: 'research_engine',
      action: 'research_candidate_frozen',
      reason: 'frozen',
      request_id: '00000000-0000-4000-8000-000000000401',
    });
    expect(audit[0]?.objects).toEqual([
      { kind: 'account', id: pedro.accountId },
      { kind: 'research_candidate_freeze', id: freezeId },
      { kind: 'research_search', id: searchId },
      { kind: 'strategy_pre_registration', id: registration?.pre_registration_id },
      { kind: 'strategy_version', id: freeze.strategy_version_id },
    ]);

    // La misma, más tarde y sin el token: la registrada, sin otra entrada ni leer R2.
    now = NOW + 3_600_000;
    expect(
      await service(null).freeze({
        principal: pedro,
        freeze,
        requestId: '00000000-0000-4000-8000-000000000402',
      }),
    ).toEqual({ created: false, registration });
    expect(await freezeAudit(pedro)).toHaveLength(1);
    // Otra congelación de la misma candidata, con otras vecinas: las mismas reglas.
    expect(
      await reason(
        service().freeze({
          principal: pedro,
          freeze: freezeOf(freeze.definition, {
            ...freeze,
            neighbors: [
              { strategy_version_id: `sha256:${'7'.repeat(64)}`, validation_net_result_cents: 1 },
            ],
          }),
          requestId: '00000000-0000-4000-8000-000000000403',
        }),
      ),
    ).toBe('already_frozen');
    const after = await freezeAudit(pedro);
    expect(after).toHaveLength(2);
    expect(after[1]).toMatchObject({
      schema_version: '1.3.0',
      action: 'research_freeze_rejected',
      reason: 'already_frozen',
      request_id: '00000000-0000-4000-8000-000000000403',
    });
    expect(after[1]?.objects).toEqual([
      { kind: 'account', id: pedro.accountId },
      { kind: 'research_search', id: searchId },
      { kind: 'strategy_rules', id: freeze.rules_id },
    ]);
  });

  it('las mismas reglas desde otra búsqueda son already_frozen, con su entrada', async () => {
    now = NOW;
    const first = await prepare(lara, 'R_100', nextSeed(), { entries: 77 });
    expect(
      await reason(
        service().freeze({
          principal: lara,
          freeze: first.freeze,
          requestId: '00000000-0000-4000-8000-000000000404',
        }),
      ),
    ).toBe('aceptado');
    const second = await prepare(lara, 'R_100', nextSeed(), { entries: 77 });
    expect(second.freeze.rules_id).toBe(first.freeze.rules_id);
    expect(
      await reason(
        service().freeze({
          principal: lara,
          freeze: second.freeze,
          requestId: '00000000-0000-4000-8000-000000000405',
        }),
      ),
    ).toBe('already_frozen');
    const audit = await freezeAudit(lara);
    expect(audit.map((event) => [event.action, event.reason])).toEqual([
      ['research_candidate_frozen', 'frozen'],
      ['research_freeze_rejected', 'already_frozen'],
    ]);
  });

  it('una familia pendiente deja su entrada; lo que no audita ADR-0025 §12 no deja nada ni registra nada', async () => {
    now = NOW;
    const pending = await prepare(sara, 'R_100', nextSeed(), { statistics: false });
    expect(
      await reason(
        service().freeze({
          principal: sara,
          freeze: pending.freeze,
          requestId: '00000000-0000-4000-8000-000000000406',
        }),
      ),
    ).toBe('family_pending');
    expect((await freezeAudit(sara)).map((event) => event.reason)).toEqual(['family_pending']);

    // Sin los documentos de la validación en permanente/: backtest_invalid.
    const unwritten = await prepare(sara, 'R_100', nextSeed(), { write: false });
    expect(
      await reason(
        service().freeze({
          principal: sara,
          freeze: unwritten.freeze,
          requestId: '00000000-0000-4000-8000-000000000407',
        }),
      ),
    ).toBe('backtest_invalid');
    // Antes de terminar la validación, la ventana se solaparía. Del oro: la familia de R_100 de
    // la cuenta tiene la búsqueda pendiente.
    const early = await prepare(sara, 'frxXAUUSD', nextSeed());
    now = Date.parse(early.spec.windows.validation.to_utc) - 1;
    expect(
      await reason(
        service().freeze({
          principal: sara,
          freeze: early.freeze,
          requestId: '00000000-0000-4000-8000-000000000408',
        }),
      ),
    ).toBe('window_overlap');
    now = NOW;
    // Una PBO que no es la del resumen.
    expect(
      await reason(
        service().freeze({
          principal: sara,
          freeze: freezeOf(early.freeze.definition, { ...early.freeze, pbo: '0.100000' }),
          requestId: '00000000-0000-4000-8000-000000000409',
        }),
      ),
    ).toBe('summary_mismatch');
    expect((await freezeAudit(sara)).map((event) => event.reason)).toEqual(['family_pending']);
    const { rows } = await ready(admin).query<{ n: number }>(
      `SELECT (SELECT count(*)::int FROM buoh_api.research_freezes WHERE account_id = $1)
            + (SELECT count(*)::int FROM buoh_api.strategy_versions WHERE account_id = $1) AS n`,
      [sara.accountId],
    );
    expect(rows[0]?.n).toBe(0);
  });

  it('sin la búsqueda en la cuenta, null; una definición de otra cuenta o un strategy_id tomado, invalid_request; sin el token, not_ready', async () => {
    now = NOW;
    const prepared = await prepare(pedro, 'R_100', nextSeed());
    expect(
      await reason(
        service().freeze({
          principal: lara,
          freeze: prepared.freeze,
          requestId: '00000000-0000-4000-8000-000000000410',
        }),
      ),
    ).toBe('invalid_request');
    const foreign = freezeOf({ ...prepared.freeze.definition, responsible: lara.accountId });
    expect(
      await reason(
        service().freeze({
          principal: lara,
          freeze: foreign,
          requestId: '00000000-0000-4000-8000-000000000411',
        }),
      ),
    ).toBe('null');
    expect(
      await reason(
        service(null).freeze({
          principal: pedro,
          freeze: prepared.freeze,
          requestId: '00000000-0000-4000-8000-000000000412',
        }),
      ),
    ).toBe('not_ready');
    expect(
      await reason(
        service().freeze({
          principal: pedro,
          freeze: prepared.freeze,
          requestId: '00000000-0000-4000-8000-000000000413',
        }),
      ),
    ).toBe('aceptado');
    // Otras reglas con el strategy_id de la versión ya congelada.
    const taken = await prepare(pedro, 'R_100', nextSeed(), {
      strategyId: prepared.freeze.definition.strategy_id,
    });
    expect(
      await reason(
        service().freeze({
          principal: pedro,
          freeze: taken.freeze,
          requestId: '00000000-0000-4000-8000-000000000414',
        }),
      ),
    ).toBe('invalid_request');
  });
});

describe('la congelación de una finalista confirmada en ticks (ADR-0033 §6; PR 3c1 de su §9)', () => {
  it('registra la versión en ticks con la serie de su confirmación y las dos familias', async () => {
    now = NOW;
    const { searchId, confirmationId, tickSetId, freeze } = await prepareConfirmed(
      nora,
      nextSeed(),
    );
    const result = await service().freeze({
      principal: nora,
      freeze,
      requestId: '00000000-0000-4000-8000-000000000451',
    });
    expect(result?.created).toBe(true);
    expect(result?.registration).toMatchObject({
      search_id: searchId,
      candidate_number: 3,
      version_id: freeze.strategy_version_id,
      demonstration: false,
    });
    const { rows } = await ready(admin).query<{ pre_registration_jcs: string; freeze_jcs: string }>(
      `SELECT pre_registration_jcs, freeze_jcs FROM buoh_api.research_freezes
        WHERE freeze_id = $1`,
      [deriveResearchFreezeId(freeze)],
    );
    expect(rows[0]?.freeze_jcs).toBe(canonicalJson(freeze));
    const record = strategyPreRegistrationSchema.parse(
      JSON.parse(rows[0]?.pre_registration_jcs ?? ''),
    );
    const family = await service().family({ principal: nora, searchId: confirmationId });
    if (family === null || !('confirmation_id' in family)) {
      throw new TypeError('Falta la familia unida.');
    }
    expect(record).toMatchObject({
      origin: { search_id: searchId, candidate_number: 3 },
      universe: { source: 'deriv_options', symbol: 'frxXAUUSD', data: 'ticks' },
      dataset_set_id: tickSetId,
      family: {
        validation: family.union.validation,
        train: family.union.train,
        source: 'recomputed',
      },
      confirmation: {
        confirmation_id: confirmationId,
        candles: { validation: family.candles.validation, train: family.candles.train },
        ticks: { validation: family.ticks.validation, train: family.ticks.train },
      },
    });
    // La búsqueda en velas y la confirmación, cada una en su familia.
    expect(family.candles.searches.map((item) => item.search_id)).toEqual([searchId]);
    expect(family.ticks.searches.map((item) => item.search_id)).toEqual([confirmationId]);
  });

  it('sin la confirmación en la cuenta o de otra búsqueda, null; sin su resumen, rechazada', async () => {
    now = NOW;
    const first = await prepareConfirmed(nora, nextSeed());
    const other = await prepareConfirmed(nora, nextSeed());
    const request = '00000000-0000-4000-8000-000000000452';
    expect(
      await reason(service().freeze({ principal: lara, freeze: first.freeze, requestId: request })),
    ).toBe('invalid_request');
    expect(
      await reason(
        service().freeze({
          principal: nora,
          freeze: { ...first.freeze, confirmation_id: other.confirmationId },
          requestId: request,
        }),
      ),
    ).toBe('null');
    expect(
      await reason(
        service().freeze({
          principal: nora,
          freeze: { ...first.freeze, confirmation_id: `sha256:${'e'.repeat(64)}` },
          requestId: request,
        }),
      ),
    ).toBe('null');
    const unsummarized = await prepareConfirmed(nora, nextSeed(), { summary: false });
    expect(
      await reason(
        service().freeze({ principal: nora, freeze: unsummarized.freeze, requestId: request }),
      ),
    ).toBe('confirmation_not_summarized');
    const interrupted = await prepareConfirmed(nora, nextSeed(), { outcome: 'interrupted' });
    expect(
      await reason(
        service().freeze({ principal: nora, freeze: interrupted.freeze, requestId: request }),
      ),
    ).toBe('confirmation_interrupted');
    // La misma versión en ticks sin citar su confirmación, con el control de R_100 que pide el
    // contrato a una del oro: no es una finalista de la búsqueda en velas.
    const plain = { ...first.freeze } as Partial<ResearchCandidateFreeze>;
    delete plain.confirmation_id;
    delete plain.candle_validation;
    expect(
      await reason(
        service().freeze({
          principal: nora,
          freeze: researchCandidateFreezeSchema.parse({
            ...plain,
            controls: [
              { role: 'shuffled', result: 'not_approved' },
              { role: 'r_100', result: 'not_approved' },
            ],
          }),
          requestId: request,
        }),
      ),
    ).toBe('not_a_finalist');
  });
});

describe('los topes de la congelación (ADR-0025 §4, §5 y §7; ADR-0023 §5)', () => {
  it('comprueba y registra con el bloqueo de la investigación de la cuenta, así que dos no se cruzan en sus topes', async () => {
    const owner = await account('bloqueo');
    now = NOW;
    const prepared = await prepare(owner, 'R_100', nextSeed());
    // Otra transacción con el bloqueo de la cuenta (lockAccountResearch): la congelación espera.
    const holder = await ready(admin).connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [
        4_100_023,
        owner.accountId,
      ]);
      let settled = false;
      const pending = service()
        .freeze({
          principal: owner,
          freeze: prepared.freeze,
          requestId: '00000000-0000-4000-8000-000000000430',
        })
        .finally(() => {
          settled = true;
        });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(settled).toBe(false);
      await holder.query('COMMIT');
      expect(await reason(pending)).toBe('aceptado');
    } finally {
      holder.release();
    }
  });

  it('una de demostración a la vez; 10 versiones abiertas por símbolo; 20 congelaciones por semana UTC', async () => {
    const owner = await account('topes');
    now = NOW;
    const demo = await prepare(owner, 'frxXAUUSD', nextSeed(), { demonstration: true });
    expect(
      await service().freeze({
        principal: owner,
        freeze: demo.freeze,
        requestId: '00000000-0000-4000-8000-000000000420',
      }),
    ).toMatchObject({ created: true, registration: { demonstration: true } });
    const pre = await ready(admin).query<{ pre_registration_jcs: string }>(
      'SELECT pre_registration_jcs FROM buoh_api.research_freezes WHERE account_id = $1',
      [owner.accountId],
    );
    expect(JSON.parse(pre.rows[0]?.pre_registration_jcs ?? '')).toMatchObject({
      promotion: null,
      demonstration: true,
    });
    const another = await prepare(owner, 'R_100', nextSeed(), { demonstration: true });
    expect(
      await reason(
        service().freeze({
          principal: owner,
          freeze: another.freeze,
          requestId: '00000000-0000-4000-8000-000000000421',
        }),
      ),
    ).toBe('demonstration_pending');

    // Nueve más del oro, a lo largo de la semana: diez abiertas.
    for (let index = 0; index < 9; index += 1) {
      now = NOW + index * 60_000;
      const item = await prepare(owner, 'frxXAUUSD', nextSeed());
      expect(
        await reason(
          service().freeze({
            principal: owner,
            freeze: item.freeze,
            requestId: '00000000-0000-4000-8000-000000000422',
          }),
        ),
        String(index),
      ).toBe('aceptado');
    }
    const eleventh = await prepare(owner, 'frxXAUUSD', nextSeed());
    expect(
      await reason(
        service().freeze({
          principal: owner,
          freeze: eleventh.freeze,
          requestId: '00000000-0000-4000-8000-000000000423',
        }),
      ),
    ).toBe('too_many_open');
    // Diez de R_100: veinte en la semana.
    for (let index = 0; index < 10; index += 1) {
      const item = await prepare(owner, 'R_100', nextSeed());
      expect(
        await reason(
          service().freeze({
            principal: owner,
            freeze: item.freeze,
            requestId: '00000000-0000-4000-8000-000000000424',
          }),
        ),
        String(index),
      ).toBe('aceptado');
    }
    const { rows } = await ready(admin).query<{ n: number }>(
      'SELECT count(*)::int AS n FROM buoh_api.research_freezes WHERE account_id = $1',
      [owner.accountId],
    );
    expect(rows[0]?.n).toBe(RESEARCH_FREEZES_PER_WEEK);
    // Con la semana llena, un segundo intento de las mismas reglas sigue siendo already_frozen, con
    // su entrada: el tope semanal va después de las comprobaciones.
    expect(
      await reason(
        service().freeze({
          principal: owner,
          freeze: freezeOf(demo.freeze.definition, { ...demo.freeze, mechanism: 'hour_of_day' }),
          requestId: '00000000-0000-4000-8000-000000000425',
        }),
      ),
    ).toBe('already_frozen');
    // Una versión del oro retirada en su revisión técnica deja de contar en su tope (ADR-0025 §7):
    // la 21.ª de la semana pasa sus comprobaciones y es limit_reached.
    const { rows: retired } = await ready(admin).query<{
      version_id: string;
      audit_event_id: string;
    }>(
      `SELECT f.version_id, e.audit_event_id
         FROM buoh_api.research_freezes f
         JOIN buoh_api.strategy_lifecycle_events e
           ON e.account_id = f.account_id AND e.version_id = f.version_id
        WHERE f.account_id = $1 AND f.symbol = 'frxXAUUSD' AND NOT f.demonstration
        ORDER BY f.frozen_at_utc LIMIT 1`,
      [owner.accountId],
    );
    await ready(admin).query(
      `INSERT INTO buoh_api.strategy_lifecycle_events
         (event_id, account_id, version_id, state, actor, reason, recorded_at_utc, audit_event_id)
       VALUES ($1, $2, $3, 'retired', 'system', 'hash_mismatch', '2026-12-24T00:00:00.000Z', $4)`,
      [newId(), owner.accountId, retired[0]?.version_id, retired[0]?.audit_event_id],
    );
    const extra = await prepare(owner, 'frxXAUUSD', nextSeed());
    now = Date.parse('2026-12-27T23:59:59.999Z');
    expect(
      await reason(
        service().freeze({
          principal: owner,
          freeze: extra.freeze,
          requestId: '00000000-0000-4000-8000-000000000426',
        }),
      ),
    ).toBe('limit_reached');
    // El lunes siguiente, la semana es otra.
    now = Date.parse('2026-12-28T00:00:00.000Z');
    expect(
      await reason(
        service().freeze({
          principal: owner,
          freeze: extra.freeze,
          requestId: '00000000-0000-4000-8000-000000000427',
        }),
      ),
    ).toBe('aceptado');
    const audit = await freezeAudit(owner);
    expect(
      audit
        .filter((event) => event.action === 'research_freeze_rejected')
        .map((event) => event.reason),
    ).toEqual(['demonstration_pending', 'too_many_open', 'already_frozen']);
  });
});

describe('la tabla de las congelaciones es append-only y comprueba sus documentos (ADR-0019 §7)', () => {
  it('con el rol de la API, UPDATE, DELETE, TRUNCATE y el DDL fallan con 42501; como su dueño, 23001', async () => {
    const state = (pool: Pool, text: string) =>
      pool.query(text).then(
        () => null,
        (error: unknown) => String((error as { code?: unknown }).code),
      );
    const { rows } = await ready(admin).query<{ n: number }>(
      'SELECT count(*)::int AS n FROM buoh_api.research_freezes',
    );
    expect(rows[0]?.n).toBeGreaterThan(0);
    for (const text of [
      'UPDATE buoh_api.research_freezes SET frozen_at_utc = frozen_at_utc',
      'DELETE FROM buoh_api.research_freezes',
      'TRUNCATE buoh_api.research_freezes',
      'ALTER TABLE buoh_api.research_freezes ADD COLUMN intrusa int',
      'DROP TABLE buoh_api.research_freezes',
    ]) {
      expect(await state(ready(api), text), text).toBe('42501');
    }
    for (const text of [
      'UPDATE buoh_api.research_freezes SET frozen_at_utc = frozen_at_utc',
      'DELETE FROM buoh_api.research_freezes',
      'TRUNCATE buoh_api.research_freezes CASCADE',
    ]) {
      expect(await state(ready(admin), text), text).toBe('23001');
    }
  });

  it('la base no deja una fila cuyas columnas no son las de sus documentos', async () => {
    const { rows } = await ready(admin).query<Record<string, unknown>>(
      `SELECT account_id, freeze_id, credential_id, search_id, candidate_number, version_id,
              rules_id, symbol, demonstration, freeze_jcs, evaluation_id, pre_registration_id,
              pre_registration_jcs, frozen_at_utc, out_of_sample_to_utc
         FROM buoh_api.research_freezes ORDER BY frozen_at_utc LIMIT 1`,
    );
    const row = rows[0] ?? {};
    const insert = (changes: Record<string, unknown>) => {
      const values = { ...row, ...changes };
      const columns = Object.keys(values);
      return ready(admin)
        .query(
          `INSERT INTO buoh_api.research_freezes (${columns.join(', ')})
           VALUES (${columns.map((_, index) => `$${String(index + 1)}`).join(', ')})`,
          Object.values(values),
        )
        .then(
          () => null,
          (error: unknown) => String((error as { code?: unknown }).code),
        );
    };
    // La misma congelación otra vez: su clave.
    expect(await insert({})).toBe('23505');
    const fresh = { evaluation_id: newId() };
    /** Otro registro previo, con su identidad y la evaluación nueva, para una sola CHECK. */
    const preRegistrationWith = (
      change: (record: StrategyPreRegistration) => void,
      evaluation: string,
    ) => {
      const record = strategyPreRegistrationSchema.parse(
        JSON.parse(String(row['pre_registration_jcs'])),
      );
      record.evaluation_id = evaluation;
      change(record);
      const jcs = canonicalJson(record);
      return { pre_registration_jcs: jcs, pre_registration_id: `sha256:${sha256Hex(jcs)}` };
    };
    // Con otra evaluación y su identidad, el registro previo pasa sus CHECK: solo la clave lo frena.
    expect(
      await insert({ ...fresh, ...preRegistrationWith(() => undefined, fresh.evaluation_id) }),
    ).toBe('23505');
    for (const changes of [
      { freeze_id: `sha256:${'0'.repeat(64)}` },
      { pre_registration_id: `sha256:${'0'.repeat(64)}` },
      { symbol: row['symbol'] === 'R_100' ? 'frxXAUUSD' : 'R_100' },
      { rules_id: `sha256:${'0'.repeat(64)}` },
      { demonstration: row['demonstration'] !== true },
      { out_of_sample_to_utc: '2030-01-01T00:00:00.000Z' },
      { frozen_at_utc: '2026-12-23T12:00:00.001Z' },
      preRegistrationWith((record) => {
        record.origin.candidate_number += 1;
      }, fresh.evaluation_id),
    ]) {
      expect(await insert({ ...changes, ...fresh }), JSON.stringify(changes)).toBe('23514');
    }
  });
});
