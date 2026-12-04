import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import {
  canonicalJson,
  researchViewJobResultSchema,
  sha256Hex,
  type JsonValue,
  type ResearchViewJob,
  type ResearchViewJobResult,
  type SourceEvent,
} from '@buoh/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  CACHE_STATES,
  CacheReader,
  finishViewJobs,
  runViewJobs,
  serviceResultCode,
  VIEW_JOB_FOLDERS,
} from '../src/encargo.js';
import {
  logStartInstant,
  writeDatasetView,
  writeLogEndView,
  type SavedLogView,
  type SeriesDataset,
  type ViewPart,
} from '../src/index.js';
import { A, at, B, liveProfile, Log, MemoryReader, publishLive } from './support/datasets.js';

// El encargo de la vista (ADR-0024 §9; precisión del PR 5a de ADR-0023 §14; contratos de dominio,
// «El encargo de la vista»). Lo que deja en `resultados/` es lo mismo que dan `writeDatasetView` y
// `writeLogEndView` con los mismos datasets, leídos de la caché del motor en lugar de la memoria.

const PACKAGE_ROOT = resolve(import.meta.dirname, '..');
const VERSION = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const C = '019b76da-a800-7000-8000-00000000c000';

let root: string;
let folder: string;
let cache: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'buoh-encargo-'));
  folder = join(root, 'encargos-vista');
  cache = join(root, 'cache');
  for (const name of Object.values(VIEW_JOB_FOLDERS)) {
    await mkdir(join(folder, name), { recursive: true });
  }
  await mkdir(join(cache, CACHE_STATES), { recursive: true });
});

afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

/** Un log de cinco segmentos con ticks retenidos entre datasets y al terminar, en tres datasets. */
function logSegments(): SourceEvent[][] {
  const { events } = new Log()
    .opened(A, null, at(0))
    .tick(A, 1)
    .tick(A, 2, '100.250')
    .closed(A, at(2, 500))
    .opened(B, A, at(3))
    .tick(B, 8, '100.500')
    .unavailable(B, 2, 8, at(9))
    .tick(B, 10, '100.750')
    .closed(B, at(10, 500))
    .opened(C, B, at(11))
    .tick(C, 20, '101.000');
  return [
    events.slice(0, 2),
    events.slice(2, 4),
    events.slice(4, 7),
    events.slice(7, 9),
    events.slice(9),
  ];
}

interface Published {
  readonly reader: MemoryReader;
  readonly log: [SeriesDataset, SeriesDataset, SeriesDataset];
  readonly next: SeriesDataset;
}

/** Publica el log 1 en tres datasets y el principio del log 2, y copia sus objetos a la caché. */
async function publish(): Promise<Published> {
  const reader = new MemoryReader();
  const segments = logSegments();
  const log: Published['log'] = [
    publishLive(reader, segments.slice(0, 2), { first_segment: 0, log_number: 1 }),
    publishLive(reader, segments.slice(2, 4), { first_segment: 2, log_number: 1 }),
    publishLive(reader, segments.slice(4), { first_segment: 4, log_number: 1 }),
  ];
  const second = new Log('019b76da-a800-7000-8000-2').opened(A, null, at(40)).tick(A, 41);
  const next = publishLive(reader, [second.events], { first_segment: 0, log_number: 2 });
  for (const [key, bytes] of reader.objects) {
    const path = join(cache, 'objetos', ...key.split('/'));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
  }
  return { log, next, reader };
}

function jobDataset(dataset: SeriesDataset): ResearchViewJob['datasets'][number] {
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

/** Deja un encargo en `encargos/` con su nombre, y da su SHA-256. */
async function leave(job: ResearchViewJob | Record<string, unknown>): Promise<string> {
  const bytes = canonicalJson(job as unknown as JsonValue);
  const sha256 = sha256Hex(bytes);
  await writeFile(join(folder, VIEW_JOB_FOLDERS.jobs, `${sha256}.json`), bytes);
  return sha256;
}

async function resultOf(sha256: string): Promise<ResearchViewJobResult> {
  const text = await readFile(join(folder, VIEW_JOB_FOLDERS.results, `${sha256}.json`), 'utf8');
  const value = JSON.parse(text) as JsonValue;
  expect(canonicalJson(value)).toBe(text);
  return researchViewJobResultSchema.parse(value);
}

const run = () => runViewJobs({ cache, folder, version: VERSION });

function job(changes: Partial<ResearchViewJob>): ResearchViewJob {
  return {
    datasets: [],
    next_log_first: null,
    resume: null,
    schema_version: '1.0.0',
    version: VERSION,
    ...changes,
  };
}

const refOf = (part: ViewPart) => ({
  logical_bytes: part.logical_bytes,
  logical_sha256: part.logical_sha256,
  object_bytes: part.object_bytes,
  object_sha256: part.object_sha256,
  part_index: part.part_index,
  row_count: part.row_count,
});

/** Las partes y el estado de `writeDatasetView` con los objetos en memoria: el oráculo. */
async function expected(published: Published) {
  const datasets = [];
  let saved: SavedLogView | null = null;
  for (const dataset of published.log) {
    const parts: ViewPart[] = [];
    const output: Awaited<ReturnType<typeof writeDatasetView>> = await writeDatasetView({
      dataset,
      reader: published.reader,
      saved,
      write: (part) => {
        parts.push(part);
      },
    });
    saved = output.saved;
    datasets.push({ parts, saved: Buffer.from(canonicalJson(saved as unknown as JsonValue)) });
  }
  const end: ViewPart[] = [];
  if (saved === null) {
    throw new TypeError('Falta el estado.');
  }
  await writeLogEndView({
    dataset: published.log[2],
    instant_utc: await logStartInstant(published.reader, published.next),
    reader: published.reader,
    saved,
    write: (part) => {
      end.push(part);
    },
  });
  return { datasets, end };
}

async function resultFile(name: string): Promise<Buffer> {
  return readFile(join(folder, VIEW_JOB_FOLDERS.results, name));
}

describe('un encargo de la vista', () => {
  it('escribe la vista de sus datasets y el final del log, como la vista en memoria', async () => {
    const published = await publish();
    const oracle = await expected(published);
    const sha256 = await leave(
      job({ datasets: published.log.map(jobDataset), next_log_first: jobDataset(published.next) }),
    );
    expect(await run()).toBe(1);

    const result = await resultOf(sha256);
    expect(result.status).toBe('completed');
    expect(result.datasets.map((item) => item.dataset_id)).toEqual(
      published.log.map((item) => item.dataset_id),
    );
    for (const [index, item] of result.datasets.entries()) {
      const want = oracle.datasets[index];
      expect(item.parts).toEqual(want?.parts.map(refOf));
      for (const part of want?.parts ?? []) {
        expect(await resultFile(`${part.object_sha256}.ndjson.gz`)).toEqual(
          Buffer.from(part.bytes),
        );
      }
      expect(item.saved_sha256).toBe(sha256Hex(want?.saved ?? Buffer.alloc(0)));
      expect(item.saved_bytes).toBe(want?.saved.byteLength);
      expect(await resultFile(`${item.saved_sha256}.estado.json`)).toEqual(want?.saved);
    }
    expect(result.end_parts).toEqual(oracle.end.map(refOf));
    expect(oracle.end.length).toBeGreaterThan(0);
    // El encargo sale de `encargos/` y de `en-curso/`.
    expect(await readdir(join(folder, VIEW_JOB_FOLDERS.jobs))).toEqual([]);
    expect(await readdir(join(folder, VIEW_JOB_FOLDERS.running))).toEqual([]);
  });

  it('sigue un log desde el estado que guardó la caché', async () => {
    const published = await publish();
    const oracle = await expected(published);
    const [first, second, third] = published.log;
    const head = await leave(job({ datasets: [jobDataset(first)] }));
    await run();
    const { datasets } = await resultOf(head);
    const savedSha256 = datasets[0]?.saved_sha256 ?? '';
    await writeFile(
      join(cache, CACHE_STATES, `${savedSha256}.json`),
      await resultFile(`${savedSha256}.estado.json`),
    );
    const tail = await leave(
      job({
        datasets: [jobDataset(second), jobDataset(third)],
        resume: { dataset: jobDataset(first), saved_sha256: savedSha256 },
      }),
    );
    await run();
    expect((await resultOf(tail)).datasets.map((item) => item.parts)).toEqual(
      oracle.datasets.slice(1).map((item) => item.parts.map(refOf)),
    );

    // Solo el final del log, desde el estado del último dataset.
    const lastSha256 = (await resultOf(tail)).datasets[1]?.saved_sha256 ?? '';
    await writeFile(
      join(cache, CACHE_STATES, `${lastSha256}.json`),
      await resultFile(`${lastSha256}.estado.json`),
    );
    const end = await leave(
      job({
        next_log_first: jobDataset(published.next),
        resume: { dataset: jobDataset(third), saved_sha256: lastSha256 },
      }),
    );
    await run();
    const ended = await resultOf(end);
    expect(ended.datasets).toEqual([]);
    expect(ended.end_parts).toEqual(oracle.end.map(refOf));
  });

  it('corre los encargos de uno en uno, por su nombre, y borra lo que no es un encargo', async () => {
    const published = await publish();
    const names = [
      await leave(job({ datasets: [jobDataset(published.log[0])] })),
      await leave(job({ datasets: [jobDataset(published.next)] })),
    ].sort();
    await writeFile(join(folder, VIEW_JOB_FOLDERS.jobs, 'otro.json.parcial'), 'x');
    await mkdir(join(folder, VIEW_JOB_FOLDERS.jobs, 'carpeta'));
    expect(await run()).toBe(2);
    expect(await readdir(join(folder, VIEW_JOB_FOLDERS.jobs))).toEqual([]);
    for (const name of names) {
      expect((await resultOf(name)).status).toBe('completed');
    }
    expect(await run()).toBe(0);
  });
});

describe('un encargo que falla', () => {
  async function codeOf(value: ResearchViewJob | Record<string, unknown>): Promise<string | null> {
    const sha256 = await leave(value);
    await run();
    const result = await resultOf(sha256);
    expect(result.datasets).toEqual([]);
    expect(result.end_parts).toBeNull();
    return result.error_code;
  }

  it('deja su código, sin partes', async () => {
    const published = await publish();
    const [first, second] = published.log;
    expect(await codeOf(job({ datasets: [jobDataset(first)], version: 'f'.repeat(40) }))).toBe(
      'version_unsupported',
    );
    // Un encargo que no cumple su contrato, o que pide un estado que no está en la caché.
    expect(await codeOf({ ...job({ datasets: [jobDataset(first)] }), extra: 1 })).toBe(
      'job_invalid',
    );
    expect(await codeOf(job({ datasets: [jobDataset(second)] }))).toBe('job_invalid');
    expect(
      await codeOf(
        job({
          datasets: [jobDataset(second)],
          resume: { dataset: jobDataset(first), saved_sha256: '0'.repeat(64) },
        }),
      ),
    ).toBe('job_invalid');
    // Una secuencia que no es de la captura.
    expect(
      await codeOf(job({ datasets: [{ ...jobDataset(first), sequence: 'lotes_cotizaciones' }] })),
    ).toBe('job_invalid');
    // Un objeto que no está en la caché, o un manifiesto con otro SHA-256.
    await rm(join(cache, 'objetos', 'datasets', 'sha256'), { force: true, recursive: true });
    expect(await codeOf(job({ datasets: [jobDataset(first)] }))).toBe('part_integrity_failed');
    expect(
      await codeOf(
        job({ datasets: [{ ...jobDataset(first), manifest_document_sha256: '0'.repeat(64) }] }),
      ),
    ).toBe('part_integrity_failed');
  });

  it('un encargo cuyo nombre no es el SHA-256 de su JCS no vale', async () => {
    const published = await publish();
    const bytes = Buffer.from(
      JSON.stringify(job({ datasets: [jobDataset(published.log[0])] }), null, 1),
    );
    const name = sha256Hex(bytes);
    await writeFile(join(folder, VIEW_JOB_FOLDERS.jobs, `${name}.json`), bytes);
    const other = '0'.repeat(64);
    await writeFile(
      join(folder, VIEW_JOB_FOLDERS.jobs, `${other}.json`),
      canonicalJson(job({ datasets: [jobDataset(published.log[0])] })),
    );
    await run();
    expect((await resultOf(name)).error_code).toBe('job_invalid');
    expect((await resultOf(other)).error_code).toBe('job_invalid');
  });

  it('un estado guardado que no es el del dataset de resume no vale', async () => {
    const published = await publish();
    const [first, second, third] = published.log;
    const head = await leave(job({ datasets: [jobDataset(first)] }));
    await run();
    const savedSha256 = (await resultOf(head)).datasets[0]?.saved_sha256 ?? '';
    await writeFile(
      join(cache, CACHE_STATES, `${savedSha256}.json`),
      await resultFile(`${savedSha256}.estado.json`),
    );
    // El estado es el de `first`, no el de `second`.
    expect(
      await codeOf(
        job({
          datasets: [jobDataset(third)],
          resume: { dataset: jobDataset(second), saved_sha256: savedSha256 },
        }),
      ),
    ).toBe('job_invalid');
    // El estado de `first`, con otro segmento siguiente.
    const state = JSON.parse(
      (await resultFile(`${savedSha256}.estado.json`)).toString('utf8'),
    ) as Record<string, JsonValue>;
    const moved = canonicalJson({ ...state, next_segment: 3 });
    const movedSha256 = sha256Hex(moved);
    await writeFile(join(cache, CACHE_STATES, `${movedSha256}.json`), moved);
    expect(
      await codeOf(
        job({
          datasets: [jobDataset(second)],
          resume: { dataset: jobDataset(first), saved_sha256: movedSha256 },
        }),
      ),
    ).toBe('job_invalid');
    // Un estado de la caché que no es el de su nombre.
    const wrong = sha256Hex('otro');
    await writeFile(
      join(cache, CACHE_STATES, `${wrong}.json`),
      await resultFile(`${savedSha256}.estado.json`),
    );
    expect(
      await codeOf(
        job({
          datasets: [jobDataset(second)],
          resume: { dataset: jobDataset(first), saved_sha256: wrong },
        }),
      ),
    ).toBe('job_invalid');
  });

  it('un dataset con otro perfil que su log da log_not_derivable', async () => {
    const reader = new MemoryReader();
    const segments = logSegments();
    const first = publishLive(reader, segments.slice(0, 2), { first_segment: 0, log_number: 1 });
    const other = publishLive(
      reader,
      segments.slice(2, 4),
      { first_segment: 2, log_number: 1 },
      liveProfile('synthetic-backtest-otro'),
    );
    for (const [key, bytes] of reader.objects) {
      const path = join(cache, 'objetos', ...key.split('/'));
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, bytes);
    }
    expect(await codeOf(job({ datasets: [jobDataset(first), jobDataset(other)] }))).toBe(
      'log_not_derivable',
    );
  });
});

describe('al terminar la unidad', () => {
  it('deja un resultado fallido a cada encargo en curso que no tiene el suyo', async () => {
    const running = join(folder, VIEW_JOB_FOLDERS.running);
    const [left, done] = ['1', '2'].map((digit) => digit.repeat(64));
    await writeFile(join(running, `${String(left)}.json`), '{}');
    await writeFile(join(running, `${String(done)}.json`), '{}');
    await writeFile(join(running, 'basura'), '');
    const previous = canonicalJson(fixedFailure(String(done)));
    await writeFile(join(folder, VIEW_JOB_FOLDERS.results, `${String(done)}.json`), previous);

    expect(await finishViewJobs(folder, 'oom-kill')).toBe(1);
    expect((await resultOf(String(left))).error_code).toBe('out_of_memory');
    // El que ya tenía su resultado lo conserva.
    expect(await resultFile(`${String(done)}.json`)).toEqual(Buffer.from(previous));
    expect(await readdir(running)).toEqual([]);
  });

  it('al arrancar, lo que quedó en curso de una unidad cortada sin ExecStopPost es una interrupción', async () => {
    const published = await publish();
    const left = '4'.repeat(64);
    await writeFile(join(folder, VIEW_JOB_FOLDERS.running, `${left}.json`), '{}');
    const sha256 = await leave(job({ datasets: [jobDataset(published.log[0])] }));
    await run();
    expect((await resultOf(left)).error_code).toBe('interrupted');
    expect((await resultOf(sha256)).status).toBe('completed');
    expect(await readdir(join(folder, VIEW_JOB_FOLDERS.running))).toEqual([]);
  });

  it('el código sigue a lo que dice systemd', () => {
    expect(serviceResultCode('oom-kill')).toBe('out_of_memory');
    expect(serviceResultCode('timeout')).toBe('timeout');
    expect(serviceResultCode('exit-code')).toBe('internal');
    expect(serviceResultCode('core-dump')).toBe('internal');
    // Una señal o una parada, como el reinicio de las 04:00, con el encargo a medias.
    for (const value of ['signal', 'success', 'watchdog', undefined]) {
      expect(serviceResultCode(value)).toBe('interrupted');
    }
  });
});

function fixedFailure(sha256: string): ResearchViewJobResult {
  return {
    datasets: [],
    end_parts: null,
    error_code: 'timeout',
    job_sha256: sha256,
    schema_version: '1.0.0',
    status: 'failed',
  };
}

describe('la caché del motor', () => {
  it('responde como un lector, y una clave que no es la de un objeto no está', async () => {
    await mkdir(join(cache, 'objetos', 'datasets'), { recursive: true });
    await writeFile(join(cache, 'objetos', 'datasets', 'a'), 'abc');
    await writeFile(join(cache, 'secreto'), 'x');
    const reader = new CacheReader(cache);
    expect(Buffer.from(await reader.get('datasets/a', 3)).toString()).toBe('abc');
    await expect(reader.get('datasets/a', 2)).rejects.toMatchObject({ reason: 'too_large' });
    for (const key of [
      'datasets/b',
      '../secreto',
      'datasets/../../secreto',
      '/secreto',
      'datasets',
    ]) {
      await expect(reader.get(key, 10)).rejects.toMatchObject({ reason: 'not_found' });
    }
  });
});

// Cada prueba lanza Node una o más veces: en un runner lento de CI, seis tardaron 5,8 s el
// 2026-12-03, más que los 5 s por defecto.
describe('la orden de buoh-backtest', () => {
  const CLI = resolve(PACKAGE_ROOT, 'dist/encargo-cli.js');

  function cli(args: string[], env: Record<string, string> = {}) {
    expect(existsSync(CLI), 'ejecuta antes pnpm run build').toBe(true);
    return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env, timeout: 60_000 });
  }

  it(
    'corre los encargos y, al terminar, deja el resultado de los que quedaron en curso',
    { timeout: 60_000 },
    async () => {
      const published = await publish();
      const sha256 = await leave(job({ datasets: [jobDataset(published.log[0])] }));
      const ran = cli(['correr', '--carpeta', folder, '--cache', cache, '--version', VERSION]);
      expect([ran.status, ran.stdout]).toEqual([0, '{"encargos":1}\n']);
      expect((await resultOf(sha256)).status).toBe('completed');

      const left = '3'.repeat(64);
      await writeFile(join(folder, VIEW_JOB_FOLDERS.running, `${left}.json`), '{}');
      const ended = cli(['terminar', '--carpeta', folder], { SERVICE_RESULT: 'timeout' });
      expect([ended.status, ended.stdout]).toEqual([0, '{"sin_resultado":1}\n']);
      expect((await resultOf(left)).error_code).toBe('timeout');
    },
  );

  it('sale con 2 si la orden no es válida', { timeout: 60_000 }, () => {
    for (const args of [
      [],
      ['otra'],
      ['correr', '--carpeta', folder, '--cache', cache],
      ['correr', '--carpeta', folder, '--cache', cache, '--version', '1.0.0'],
      ['terminar', '--carpeta', folder, '--carpeta', folder],
      ['terminar', '--otra', folder],
    ]) {
      expect(cli(args).status).toBe(2);
    }
  });

  it('solo importa la ruta del encargo, que no carga ningún módulo de red', async () => {
    const source = await readFile(CLI, 'utf8');
    expect([...source.matchAll(/^import .* from '([^']+)';$/gmu)].map((match) => match[1])).toEqual(
      ['./encargo.js'],
    );
  });
});
