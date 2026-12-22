import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import {
  canonicalJson,
  deriveBacktestId,
  deriveStrategyVersionId,
  researchBacktestJobResultSchema,
  sha256Hex,
  type BacktestSpec,
  type JsonValue,
  type ResearchBacktestJob,
  type ResearchBacktestJobResult,
  type StrategyDefinition,
} from '@buoh/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { backtestEnvironment } from '../src/ejecutar.js';
import { finishJobs, JOB_FOLDERS, runJobs } from '../src/encargo.js';
import { expectedMaxSharpe, familyVariance, fixed6 } from '../src/estadistica/index.js';
import { MemoryResultStore, runBacktests, type SeriesDataset } from '../src/index.js';
import { FolderResultStore } from '../src/repeticion.js';
import { at } from './support/datasets.js';
import { definitionWith, scenario, type Scenario } from './support/scenario.js';

// El encargo de la repetición (ADR-0024 §9; precisión del PR 5b de su §12; contratos de dominio,
// «El encargo de la repetición»). Lo que deja en `resultados/` es lo mismo que da `runBacktests` con
// los mismos datasets, leídos de la caché del motor en lugar de la memoria.

const VERSION = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

let root: string;
let folder: string;
let cache: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'buoh-repeticion-'));
  folder = join(root, 'encargos');
  cache = join(root, 'cache');
  for (const name of Object.values(JOB_FOLDERS)) {
    await mkdir(join(folder, name), { recursive: true });
  }
});

afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

/** Copia los objetos del escenario a la caché del motor, como los deja `ObjectCache`. */
async function toCache(reader: Scenario['reader']): Promise<void> {
  for (const [key, bytes] of reader.objects) {
    const path = join(cache, 'objetos', ...key.split('/'));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
  }
}

function jobDataset(dataset: SeriesDataset): ResearchBacktestJob['datasets'][number] {
  return {
    dataset_id: dataset.dataset_id,
    first_segment: dataset.first_segment,
    last_segment: dataset.last_segment,
    log_number: dataset.log_number,
    manifest_document_sha256: dataset.manifest.manifest_document_sha256,
    manifest_key: dataset.manifest.manifest_key,
    manifest_object_bytes_sha256: dataset.manifest.manifest_object_bytes_sha256,
    sequence: dataset.sequence,
  };
}

type JobSpec = ResearchBacktestJob['backtests'][number]['spec'];

function jobSpec(definition: StrategyDefinition, overrides: Partial<JobSpec> = {}): JobSpec {
  return {
    execution: { cost_scale: '1', latency_ms: 1000 },
    indicators_from_utc: at(0),
    schema_version: '1.0.0',
    strategy_version_id: deriveStrategyVersionId(definition),
    versions: {
      backtest: 'backtest-1.0.0',
      data_view: 'data-view-1.0.0',
      strategy_evaluator: 'strategy-evaluator-1.0.0',
      strategy_host: 'strategy-host-1.0.0',
    },
    window_from_utc: at(60),
    window_to_utc: at(300),
    ...overrides,
  };
}

/** Un entrenamiento, una validación y su variante de costos, de la misma finalista. */
function jobOf(world: Scenario, specs?: JobSpec[]): ResearchBacktestJob {
  const definition = definitionWith();
  return {
    backtests: (
      specs ?? [
        jobSpec(definition),
        jobSpec(definition, { window_from_utc: at(300), window_to_utc: at(560) }),
        jobSpec(definition, {
          execution: { cost_scale: '1.5', latency_ms: 1000 },
          window_from_utc: at(300),
          window_to_utc: at(560),
        }),
      ]
    ).map((spec) => ({ definition, spec })),
    datasets: world.datasets.map(jobDataset),
    schema_version: '1.0.0',
    version: VERSION,
  };
}

async function leave(job: unknown): Promise<string> {
  const bytes = canonicalJson(job as JsonValue);
  const sha256 = sha256Hex(bytes);
  await writeFile(join(folder, JOB_FOLDERS.jobs, `${sha256}.json`), bytes);
  return sha256;
}

async function resultOf(sha256: string): Promise<ResearchBacktestJobResult> {
  const text = await readFile(join(folder, JOB_FOLDERS.results, `${sha256}.json`), 'utf8');
  const value = JSON.parse(text) as JsonValue;
  expect(canonicalJson(value)).toBe(text);
  return researchBacktestJobResultSchema.parse(value);
}

const run = () => runJobs({ cache, folder, version: VERSION });

/** El oráculo: `runBacktests` con los objetos en memoria y el mismo entorno. */
async function expected(world: Scenario, job: ResearchBacktestJob) {
  const store = new MemoryResultStore();
  const series: BacktestSpec['series'] = world.series;
  const outputs = await runBacktests({
    backtests: job.backtests.map(({ definition, spec }) => ({
      definition,
      spec: { ...spec, series },
    })),
    datasets: world.datasets,
    environment: backtestEnvironment('vps'),
    reader: world.reader,
    store,
  });
  return { outputs, store };
}

// Publican y leen datasets enteros, como las pruebas del backtest.
describe('un encargo de la repetición', { timeout: 60_000 }, () => {
  it('deja el resultado de cada backtest y sus partes, como runBacktests en memoria', async () => {
    const world = scenario();
    await toCache(world.reader);
    const job = jobOf(world);
    const oracle = await expected(world, job);
    const sha256 = await leave(job);
    expect(await run()).toBe(1);

    const result = await resultOf(sha256);
    expect(result.status).toBe('completed');
    expect(result.backtests.map((item) => item.backtest_id)).toEqual(
      job.backtests.map(({ spec }) => deriveBacktestId({ ...spec, series: world.series })),
    );
    const parts = new Set<string>();
    result.backtests.forEach((item, index) => {
      const output = oracle.outputs[index];
      expect(output?.result.status).toBe('completed');
      expect(item.result_sha256).toBe(sha256Hex(output?.manifest_bytes ?? new Uint8Array()));
      expect(item.result_bytes).toBe(output?.manifest_bytes.byteLength);
      for (const part of output?.result.parts ?? []) {
        parts.add(part.object_sha256);
      }
    });
    expect(parts.size).toBeGreaterThan(0);
    for (const [index, item] of result.backtests.entries()) {
      const bytes = await readFile(
        join(folder, JOB_FOLDERS.results, `${item.result_sha256}.resultado.json`),
      );
      expect(Buffer.from(bytes)).toEqual(Buffer.from(oracle.outputs[index]?.manifest_bytes ?? []));
    }
    for (const name of parts) {
      const bytes = await readFile(join(folder, JOB_FOLDERS.results, `${name}.ndjson.gz`));
      expect(Buffer.from(bytes)).toEqual(Buffer.from(oracle.store.objects.get(name) ?? []));
    }
    // Nada más: ni partes a medias, ni el encargo en curso.
    expect((await readdir(join(folder, JOB_FOLDERS.results))).sort()).toEqual(
      [
        `${sha256}.json`,
        ...result.backtests.map((item) => `${item.result_sha256}.resultado.json`),
        ...[...parts].map((name) => `${name}.ndjson.gz`),
      ].sort(),
    );
    expect(await readdir(join(folder, JOB_FOLDERS.running))).toEqual([]);
  });

  it('el fallo de un backtest o de los datos queda en su BacktestResult, no en el encargo', async () => {
    const world = scenario();
    await toCache(world.reader);
    const definition = definitionWith();
    const job = jobOf(world, [
      jobSpec(definition),
      jobSpec(definition, { window_to_utc: at(900) }),
    ]);
    const sha256 = await leave(job);
    await run();
    const result = await resultOf(sha256);
    expect(result.status).toBe('completed');
    const codes = [];
    for (const item of result.backtests) {
      const text = await readFile(
        join(folder, JOB_FOLDERS.results, `${item.result_sha256}.resultado.json`),
        'utf8',
      );
      codes.push((JSON.parse(text) as { error_code: string | null }).error_code);
    }
    expect(codes).toEqual([null, 'window_outside_series']);

    // Sin un objeto de la serie en la caché, el backtest falla con su código, y el encargo termina.
    const key = world.datasets[1]?.manifest.manifest_key ?? '';
    await rm(join(cache, 'objetos', ...key.split('/')));
    const other = await leave({ ...job, backtests: job.backtests.slice(0, 1) });
    await run();
    const missing = await resultOf(other);
    expect(missing.status).toBe('completed');
    const [item] = missing.backtests;
    const text = await readFile(
      join(folder, JOB_FOLDERS.results, `${item?.result_sha256 ?? ''}.resultado.json`),
      'utf8',
    );
    expect(JSON.parse(text)).toMatchObject({ error_code: 'part_integrity_failed', parts: [] });
  });
});

const FAMILY = { count: 50, sum_micros: '1000000', sum_squares_micros: '500000000000' };

/**
 * Un encargo 1.1.0 con los filtros de una finalista (precisión del PR 6a de ADR-0025 §15): su
 * validación, sus dos variantes que deciden y una vecina, con otro `n`.
 */
function filtersJob(world: Scenario): Extract<ResearchBacktestJob, { schema_version: '1.1.0' }> {
  const definition = definitionWith();
  const neighbor: StrategyDefinition = {
    ...definition,
    // La duración del contrato, el valor anterior de su lista.
    contract: { ...definition.contract, max_duration_ms: 30_000 } as StrategyDefinition['contract'],
  };
  const window = { window_from_utc: at(300), window_to_utc: at(560) };
  const base = jobOf(world);
  return {
    ...base,
    backtests: [
      { definition, spec: jobSpec(definition, window) },
      {
        definition,
        spec: jobSpec(definition, {
          ...window,
          execution: { cost_scale: '1.5', latency_ms: 1000 },
        }),
      },
      {
        definition,
        spec: jobSpec(definition, { ...window, execution: { cost_scale: '1', latency_ms: 2000 } }),
      },
      { definition: neighbor, spec: jobSpec(neighbor, window) },
    ],
    filters: {
      candidates: [{ 'cost_scale_1.5': 1, latency_2000: 2, neighbors: [3], validation: 0 }],
      family: { n: 100, statistics: FAMILY },
    },
    schema_version: '1.1.0',
  };
}

describe('un encargo de la repetición con filtros (versión 1.1.0)', { timeout: 60_000 }, () => {
  it('da de cada finalista lo que calcula la estadística sobre sus backtests', async () => {
    const world = scenario();
    await toCache(world.reader);
    const job = filtersJob(world);
    const oracle = await expected(world, job);
    const sha256 = await leave(job);
    await run();
    const result = await resultOf(sha256);
    expect(result.schema_version).toBe('1.1.0');
    expect(result.status).toBe('completed');
    const [validation, costs, latency, neighbor] = oracle.outputs;
    const net = (output: (typeof oracle.outputs)[number] | undefined) =>
      output?.result.metrics?.net_result_cents ?? null;
    // Los resultados diarios suman el resultado neto, y el escenario dura un solo día con horario.
    expect(validation?.daily?.daily_cents.reduce((total, cents) => total + cents, 0)).toBe(
      net(validation),
    );
    expect(validation?.daily).toMatchObject({
      schedule_days: 1,
      subwindows: null,
      trades: validation?.result.metrics?.trade_count,
    });
    expect('filters' in result ? result.filters : undefined).toEqual([
      {
        backtest_id: validation?.result.backtest_id,
        // Un solo día: sin Sharpe, sin tramos y sin muestra; la vecina y las variantes, por su signo.
        daily_sharpe: { days: 1, kurtosis: null, sharpe: null, skewness: null },
        deflated_sharpe: {
          expected_max: fixed6(expectedMaxSharpe(100, familyVariance(FAMILY) ?? NaN)),
          n: 100,
          value: null,
          variance: '0.009796',
        },
        failed: [
          ...((net(costs) ?? 0) > 0 && (net(latency) ?? 0) > 0 ? [] : ['costs_and_latency']),
          'deflated_sharpe',
          'min_sample',
          ...((net(neighbor) ?? 0) > 0 ? [] : ['neighbors']),
          'subwindows',
        ],
        neighbors: [
          {
            strategy_version_id: job.backtests[3]?.spec.strategy_version_id,
            validation_net_result_cents: net(neighbor),
          },
        ],
        sample: { schedule_days: 1, trades: validation?.result.metrics?.trade_count },
        subwindows: null,
        variants: { 'cost_scale_1.5': net(costs), latency_2000: net(latency) },
      },
    ]);
    // Cada cifra es la de su backtest: ninguna se confunde con otra.
    expect(new Set([net(validation), net(costs), net(latency), net(neighbor)]).size).toBe(4);
  });

  it('sin filtros, o con su validación fallida, los da como corresponde', async () => {
    const world = scenario();
    await toCache(world.reader);
    const job = filtersJob(world);
    const without = await leave({ ...job, filters: null });
    const backtests = job.backtests.map((item) => ({
      ...item,
      spec: { ...item.spec, window_to_utc: at(900) },
    }));
    const failing = await leave({ ...job, backtests });
    await run();
    const plain = await resultOf(without);
    expect(plain).toMatchObject({ filters: null, schema_version: '1.1.0', status: 'completed' });
    const failed = await resultOf(failing);
    expect('filters' in failed ? failed.filters : undefined).toEqual([
      expect.objectContaining({
        daily_sharpe: null,
        failed: ['costs_and_latency', 'deflated_sharpe', 'min_sample', 'neighbors', 'subwindows'],
        neighbors: [expect.objectContaining({ validation_net_result_cents: null })],
        sample: null,
        subwindows: null,
        variants: { 'cost_scale_1.5': null, latency_2000: null },
      }),
    ]);
  });

  it('uno que falla entero da su código en su versión, sin filtros', async () => {
    const world = scenario();
    const job = filtersJob(world);
    const other = await leave({ ...job, version: 'b'.repeat(40) });
    const invalid = await leave({
      ...job,
      filters: { ...job.filters, candidates: [{ ...job.filters?.candidates[0], validation: 9 }] },
    });
    await run();
    expect(await resultOf(other)).toEqual({
      backtests: [],
      error_code: 'version_unsupported',
      filters: null,
      job_sha256: other,
      schema_version: '1.1.0',
      status: 'failed',
    });
    expect(await resultOf(invalid)).toMatchObject({ error_code: 'job_invalid', filters: null });

    // El que deja `terminar` a uno que quedó en curso, también.
    const bytes = canonicalJson(job);
    const sha256 = sha256Hex(bytes);
    await writeFile(join(folder, JOB_FOLDERS.running, `${sha256}.json`), bytes);
    expect(await finishJobs(folder, 'timeout')).toBe(1);
    expect(await resultOf(sha256)).toMatchObject({
      error_code: 'timeout',
      filters: null,
      schema_version: '1.1.0',
    });
  });
});

describe('un encargo de la repetición que falla entero', { timeout: 60_000 }, () => {
  it('deja su código con el contrato de la repetición, sin backtests', async () => {
    const world = scenario();
    const job = jobOf(world);
    const other = await leave({ ...job, version: 'b'.repeat(40) });
    const mismatch = await leave({
      ...job,
      backtests: [
        { ...job.backtests[0], definition: definitionWith({ quality_profile_id: 'otro-perfil' }) },
      ],
    });
    const malformed = await leave({ backtests: 'x', version: VERSION });
    // La versión se mira antes que el contrato: el de otra versión puede ser otro.
    const newer = await leave({ backtests: [{ otro: 1 }], version: 'c'.repeat(40) });
    expect(await run()).toBe(4);
    expect((await resultOf(newer)).error_code).toBe('version_unsupported');
    expect(await resultOf(other)).toEqual({
      backtests: [],
      error_code: 'version_unsupported',
      job_sha256: other,
      schema_version: '1.0.0',
      status: 'failed',
    });
    expect((await resultOf(mismatch)).error_code).toBe('job_invalid');
    expect((await resultOf(malformed)).error_code).toBe('job_invalid');
  });

  it('uno ilegible, o que pasa de 16 MiB, también recibe el resultado de la repetición', async () => {
    const garbage = Buffer.from('{"backtests":x');
    const unreadable = sha256Hex(garbage);
    await writeFile(join(folder, JOB_FOLDERS.jobs, `${unreadable}.json`), garbage);
    const big = Buffer.concat([Buffer.from('{"backtests":'), Buffer.alloc(16 * 1024 * 1024)]);
    const large = sha256Hex(big);
    await writeFile(join(folder, JOB_FOLDERS.jobs, `${large}.json`), big);
    expect(await run()).toBe(2);
    expect((await resultOf(unreadable)).error_code).toBe('job_invalid');
    expect((await resultOf(large)).error_code).toBe('job_invalid');
  });

  it('uno que quedó en curso recibe el código de systemd, o interrupted al arrancar', async () => {
    const world = scenario();
    const bytes = canonicalJson(jobOf(world));
    const sha256 = sha256Hex(bytes);
    await writeFile(join(folder, JOB_FOLDERS.running, `${sha256}.json`), bytes);
    expect(await finishJobs(folder, 'oom-kill')).toBe(1);
    expect((await resultOf(sha256)).error_code).toBe('out_of_memory');

    await rm(join(folder, JOB_FOLDERS.results, `${sha256}.json`));
    await writeFile(join(folder, JOB_FOLDERS.running, `${sha256}.json`), bytes);
    expect(await run()).toBe(1);
    expect((await resultOf(sha256)).error_code).toBe('interrupted');
  });
});

describe('las partes en la carpeta de los resultados', () => {
  it('se escriben en su orden, pasan a su nombre al cerrarlas y no dejan nada al abandonarlas', async () => {
    const results = join(folder, JOB_FOLDERS.results);
    const store = new FolderResultStore(results);
    const kept = store.openPart();
    const dropped = store.openPart();
    const chunks = Array.from({ length: 50 }, (_, index) =>
      Buffer.from(`miembro ${String(index)};`),
    );
    // Sin esperar a cada una, como `PartSequence`: no pueden adelantarse.
    const writes = chunks.map((chunk) => Promise.resolve(kept.write(chunk)));
    void dropped.write(Buffer.from('nada'));
    await Promise.all(writes);
    await kept.close('a'.repeat(64));
    await dropped.abort();
    await store.discard();
    expect(await readdir(results)).toEqual([`${'a'.repeat(64)}.ndjson.gz`]);
    expect(await readFile(join(results, `${'a'.repeat(64)}.ndjson.gz`))).toEqual(
      Buffer.concat(chunks),
    );
  });

  it('un error al abrir o escribir sale al cerrar la parte, sin quedar sin atender', async () => {
    const store = new FolderResultStore(join(folder, 'no-existe'));
    const part = store.openPart();
    await part.write(Buffer.from('a'));
    await expect(Promise.resolve(part.close('b'.repeat(64)))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    const other = store.openPart();
    void other.write(Buffer.from('a'));
    await other.abort();
    await store.discard();

    // Una escritura que falla, con la carpeta en su sitio: la parte no queda, ni a medias.
    const results = join(folder, JOB_FOLDERS.results);
    const working = new FolderResultStore(results);
    const failing = working.openPart();
    await failing.write(Buffer.from('a'));
    await failing.write({} as Uint8Array);
    await failing.write(Buffer.from('b'));
    await expect(Promise.resolve(failing.close('c'.repeat(64)))).rejects.toBeInstanceOf(Error);
    await working.discard();
    expect(await readdir(results)).toEqual([]);
  });

  it('al cortarse un encargo, las abiertas se borran', async () => {
    const results = join(folder, JOB_FOLDERS.results);
    const store = new FolderResultStore(results);
    await store.openPart().write(Buffer.from('a medias'));
    await store.discard();
    expect(await readdir(results)).toEqual([]);
  });
});

describe('la orden de buoh-backtest', () => {
  it('corre un encargo de la repetición desde la caché', { timeout: 60_000 }, async () => {
    const cli = resolve(import.meta.dirname, '..', 'dist/encargo-cli.js');
    expect(existsSync(cli), 'ejecuta antes pnpm run build').toBe(true);
    const world = scenario();
    await toCache(world.reader);
    const sha256 = await leave(jobOf(world));
    const ran = spawnSync(
      process.execPath,
      [cli, 'correr', '--carpeta', folder, '--cache', cache, '--version', VERSION],
      { encoding: 'utf8', env: {}, timeout: 60_000 },
    );
    expect([ran.status, ran.stdout]).toEqual([0, '{"encargos":1}\n']);
    const result = await resultOf(sha256);
    expect(result.status).toBe('completed');
    expect(result.backtests).toHaveLength(3);
  });
});
