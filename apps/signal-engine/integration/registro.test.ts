import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';

import { canonicalJson, deriveStrategyVersionId, type StrategyDefinition } from '@buoh/contracts';
import { loadConfig, migrateDatasets } from '@buoh/market-data-worker';
import pg, { type Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  checkActivation,
  connectionOptions,
  PostgresDatasetCatalog,
  PostgresStrategyRegistry,
} from '../src/servicio.js';
import { definition } from '../test/support/engine.js';

/**
 * Lo que lee el motor de la API y de `buoh_datasets` (ADR-0026 §2 y §10; PR 3b2 de su §13), contra
 * PostgreSQL local: el registro de estrategias, con las migraciones de `apps/api`, y el informe de
 * la versión congelada; los datasets publicados, con las de `buoh_datasets`; y la conexión con
 * `require`, que nunca sigue sin cifrar. El superusuario hace de la API y de `buoh-operaciones`: crea
 * las tablas, escribe las filas y le da a un rol de prueba lo que tendrá el del motor (precisión del
 * PR 3b2 de ADR-0026 §10): `SELECT` en `strategy_versions`, `strategy_lifecycle_events` y
 * `strategy_oos_tests`, y en `buoh_datasets`. Las filas de la API se escriben con los disparadores
 * apagados (`session_replication_role = replica`), porque la cadena de la congelación, la revisión y
 * la prueba fuera de muestra que piden no es lo que se prueba; sus restricciones `CHECK` sí se
 * cumplen. El informe es el de un vector sintético de `test-vectors/evaluation-oos/v1`.
 */
const DATABASE = 'buoh_integration_registro';
const ENGINE_USER = 'buoh_integration_registro_motor';
const enginePassword = randomBytes(24).toString('hex');
const ACCOUNT = definition().responsible;

const worker = loadConfig({ ...process.env, BUOH_DEPLOYMENT_ENVIRONMENT: 'test' });
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

const vector = (
  JSON.parse(
    readFileSync(
      new URL('../../../test-vectors/evaluation-oos/v1/oos.json', import.meta.url),
      'utf8',
    ),
  ) as { cases: { expected: { report: Record<string, unknown>; report_id: string } }[] }
).cases[1];
if (vector === undefined) {
  throw new TypeError('Falta el vector del informe.');
}
const report = vector.expected.report;
const REPORT_ID = vector.expected.report_id;
const reportJcs = canonicalJson(report as never);

const strategy: StrategyDefinition = {
  ...definition(),
  execution_mode: 'shadow',
  promoted_from: {
    evaluation_id: String(report['evaluation_id']),
    version_id: String(report['version_id']),
  },
};

let platform: Pool | undefined;
let admin: Pool | undefined;
let engine: Pool | undefined;

function ready<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new TypeError('beforeAll no terminó.');
  }
  return value;
}

beforeAll(async () => {
  platform = new pg.Pool({ ...worker.postgres, max: 1 });
  await platform.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  await platform.query(`DROP ROLE IF EXISTS ${ENGINE_USER}`);
  await platform.query(
    `CREATE ROLE ${ENGINE_USER} LOGIN PASSWORD ${pg.escapeLiteral(enginePassword)}`,
  );
  await platform.query(`CREATE DATABASE ${DATABASE}`);
  admin = new pg.Pool({ ...worker.postgres, database: DATABASE, max: 2 });
  admin.on('error', () => undefined);
  // Las migraciones de la API, en su orden, en su esquema, como las aplica `db:migrate`.
  const directory = new URL('../../api/migrations/', import.meta.url);
  const client = await admin.connect();
  try {
    await client.query('BEGIN');
    await client.query('CREATE SCHEMA buoh_api');
    await client.query('SET LOCAL search_path TO buoh_api');
    for (const name of readdirSync(directory)
      .filter((item) => item.endsWith('.sql'))
      .sort()) {
      await client.query(readFileSync(new URL(name, directory), 'utf8'));
    }
    await client.query('COMMIT');
  } finally {
    client.release();
  }
  await migrateDatasets(admin);
  await admin.query(`GRANT USAGE ON SCHEMA buoh_api, buoh_datasets TO ${ENGINE_USER}`);
  await admin.query(
    `GRANT SELECT ON buoh_api.strategy_versions, buoh_api.strategy_lifecycle_events,
       buoh_api.strategy_oos_tests TO ${ENGINE_USER}`,
  );
  await admin.query(`GRANT SELECT ON ALL TABLES IN SCHEMA buoh_datasets TO ${ENGINE_USER}`);
  engine = new pg.Pool({
    ...connectionOptions({
      database: DATABASE,
      host: worker.postgres.host,
      password: enginePassword,
      port: worker.postgres.port,
      sslMode: 'disable',
      user: ENGINE_USER,
    }),
    max: 2,
  });
  engine.on('error', () => undefined);
});

afterAll(async () => {
  await engine?.end();
  await admin?.end();
  if (platform !== undefined) {
    await platform.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await platform.query(`DROP ROLE IF EXISTS ${ENGINE_USER}`);
    await platform.end();
  }
});

/** Escribe la versión de `shadow`, sus eventos y el informe de su congelada, como la API. */
async function writeRegistry(events: readonly { state: string; at: string }[]): Promise<void> {
  const client = await ready(admin).connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL session_replication_role = replica');
    await client.query(
      `INSERT INTO buoh_api.strategy_versions
         (account_id, version_id, strategy_id, semantic_version, execution_mode,
          promoted_from_version_id, definition_jcs, registered_at_utc)
       VALUES ($1, $2, $3, $4, 'shadow', $5, $6, $7)`,
      [
        ACCOUNT,
        deriveStrategyVersionId(strategy),
        strategy.strategy_id,
        strategy.semantic_version,
        strategy.promoted_from?.version_id,
        canonicalJson(strategy),
        '2027-02-04T00:00:00.000Z',
      ],
    );
    let index = 0;
    for (const item of events) {
      index += 1;
      const suffix = index.toString(16).padStart(12, '0');
      await client.query(
        `INSERT INTO buoh_api.strategy_lifecycle_events
           (event_id, account_id, version_id, state, actor, reason, recorded_at_utc, audit_event_id)
         VALUES ($1, $2, $3, $4, 'account', 'approved', $5, $6)`,
        [
          `019b76da-a800-7000-8000-e${suffix.slice(1)}`,
          ACCOUNT,
          deriveStrategyVersionId(strategy),
          item.state,
          item.at,
          `019b76da-a800-7000-8000-a${suffix.slice(1)}`,
        ],
      );
    }
    const outOfSample = report['out_of_sample'] as { backtest_id: string };
    const result = canonicalJson({ backtest_id: outOfSample.backtest_id });
    await client.query(
      `INSERT INTO buoh_api.strategy_oos_tests
         (account_id, version_id, outcome, code, result_sha256, result_jcs, report_id, report_jcs,
          completed_at_utc, audit_event_id)
       VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8, $9)`,
      [
        ACCOUNT,
        report['version_id'],
        report['outcome'],
        sha256(result),
        result,
        REPORT_ID,
        reportJcs,
        '2027-02-03T13:00:00.000Z',
        '019b76da-a800-7000-8000-0000000f0001',
      ],
    );
    await client.query('COMMIT');
  } finally {
    client.release();
  }
}

describe('el registro de estrategias de la API (ADR-0026 §2; PR 3b2)', () => {
  it('lee cada versión de shadow con sus eventos en su orden, y el informe de su congelada', async () => {
    await writeRegistry([
      { at: '2027-02-04T00:00:00.000Z', state: 'active' },
      { at: '2027-02-04T01:00:00.000Z', state: 'paused' },
    ]);
    const registry = new PostgresStrategyRegistry(ready(engine));
    const [version, ...others] = await registry.shadowVersions();
    expect(others).toEqual([]);
    expect(version).toMatchObject({
      account_id: ACCOUNT,
      definition_jcs: canonicalJson(strategy),
      promoted_from_version_id: report['version_id'],
      version_id: deriveStrategyVersionId(strategy),
    });
    expect(version?.events.map((item) => [item.state, item.actor, item.recorded_at_utc])).toEqual([
      ['active', 'account', '2027-02-04T00:00:00.000Z'],
      ['paused', 'account', '2027-02-04T01:00:00.000Z'],
    ]);
    expect(version?.events[0]?.audit_event_id).toBe('019b76da-a800-7000-8000-a00000000001');
    const evidence = await registry.evidence(ACCOUNT, String(report['version_id']));
    expect(evidence).toEqual({ report_id: REPORT_ID, report_jcs: reportJcs });
    if (version === undefined) {
      throw new TypeError('sin versión');
    }
    expect(checkActivation(version, evidence)).not.toHaveProperty('rejected');
    expect(await registry.evidence(ACCOUNT, `sha256:${'0'.repeat(64)}`)).toBeNull();
  });

  it('el rol del motor no lee las demás tablas de la API ni escribe en ellas', async () => {
    for (const sql of [
      'SELECT 1 FROM buoh_api.accounts',
      'SELECT 1 FROM buoh_api.audit_events',
      'SELECT 1 FROM buoh_api.research_freezes',
      'DELETE FROM buoh_api.strategy_lifecycle_events',
    ]) {
      await expect(ready(engine).query(sql), sql).rejects.toMatchObject({ code: '42501' });
    }
  });
});

describe('los datasets publicados de buoh_datasets (ADR-0026 §2; PR 3b2)', () => {
  it('da los de las secuencias pedidas con su publicación activa en su entorno, con su perfil, su esquema y sus instantes', async () => {
    const insert = async (input: {
      sequence: string;
      log: number;
      first: number;
      environment: string;
      state: string;
      schema: string;
    }) => {
      const core = canonicalJson({
        event_time_from_utc: '2027-01-01T00:00:00.000Z',
        event_time_to_utc: '2027-01-01T06:00:00.000Z',
        quality_profile_sha256: 'a'.repeat(64),
        sequence: input.sequence,
        source_schema_sha256: input.schema,
        first: input.first,
        environment: input.environment,
      });
      const datasetId = `sha256:${sha256(core)}`;
      const publication = randomUuid();
      await ready(admin).query(
        `INSERT INTO buoh_datasets.datasets (dataset_id, state, source, manifest_core_jcs)
         VALUES ($1, 'published', 'deriv_options', $2)`,
        [datasetId, core],
      );
      await ready(admin).query(
        `INSERT INTO buoh_datasets.published_manifest_records
           (publication_id, deployment_environment, dataset_id, schema_version,
            manifest_document_sha256, manifest_object_uri, manifest_object_bytes_sha256,
            published_at_utc, state)
         VALUES ($1, $2, $3, '1.0.0', $4, $5, $6, '2027-01-01T06:30:00.000Z', $7)`,
        [
          publication,
          input.environment,
          datasetId,
          'b'.repeat(64),
          `s3://buoh-captura/datasets/manifests/${datasetId}/${publication}/${'b'.repeat(64)}.json`,
          'c'.repeat(64),
          input.state,
        ],
      );
      await ready(admin).query(
        `INSERT INTO buoh_datasets.dataset_log_ranges
           (dataset_id, publication_id, log_number, first_segment, last_segment, clean,
            pending_continuity_symbols, open_condition_types, sequence)
         VALUES ($1, $2, $3, $4, $4, true, '{}', '{}', $5)`,
        [datasetId, publication, input.log, input.first, input.sequence],
      );
      return datasetId;
    };
    const wanted = await insert({
      environment: 'production',
      first: 0,
      log: 3,
      schema: 'd'.repeat(64),
      sequence: 'R_100',
      state: 'active',
    });
    await insert({
      environment: 'test',
      first: 1,
      log: 3,
      schema: 'd'.repeat(64),
      sequence: 'R_100',
      state: 'active',
    });
    await insert({
      environment: 'production',
      first: 0,
      log: 3,
      schema: 'e'.repeat(64),
      sequence: 'frxXAUUSD',
      state: 'active',
    });
    const catalog = new PostgresDatasetCatalog(ready(engine), 'production');
    expect(await catalog.published(['R_100', 'lotes_horarios'])).toEqual([
      {
        dataset_id: wanted,
        event_from_ms: Date.parse('2027-01-01T00:00:00.000Z'),
        event_to_ms: Date.parse('2027-01-01T06:00:00.000Z'),
        first_segment: 0,
        last_segment: 0,
        log_number: 3,
        manifest: {
          manifest_document_sha256: 'b'.repeat(64),
          manifest_key: expect.stringMatching(/^datasets\/manifests\/sha256:/u) as string,
          manifest_object_bytes_sha256: 'c'.repeat(64),
        },
        published_at_ms: Date.parse('2027-01-01T06:30:00.000Z'),
        quality_profile_sha256: 'a'.repeat(64),
        sequence: 'R_100',
        source_schema_sha256: 'd'.repeat(64),
      },
    ]);
  });
});

describe('la conexión con require (ADR-0018 §9 y ADR-0026 §10)', () => {
  it('va cifrada si el servidor admite TLS, y si no, no se abre', async () => {
    const { rows } = await ready(admin).query<{ ssl: string }>('SHOW ssl');
    const client = new pg.Client(
      connectionOptions({
        database: DATABASE,
        host: worker.postgres.host,
        password: enginePassword,
        port: worker.postgres.port,
        sslMode: 'require',
        user: ENGINE_USER,
      }),
    );
    client.on('error', () => undefined);
    if (rows[0]?.ssl === 'on') {
      await client.connect();
      const { rows: own } = await client.query<{ ssl: boolean }>(
        'SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid = pg_catalog.pg_backend_pid()',
      );
      expect(own[0]?.ssl).toBe(true);
      await client.end();
    } else {
      await expect(client.connect()).rejects.toThrow(/SSL/u);
    }
  });
});

function randomUuid(): string {
  const hex = randomBytes(16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20)}`;
}
