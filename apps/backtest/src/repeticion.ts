/**
 * El encargo de la repetición en el VPS (ADR-0024 §9, «Encargos»; precisión del PR 5b de su §12;
 * contratos de dominio, «El encargo de la repetición»): repite de 1 a 50 backtests de la misma serie
 * con `runBacktests`, con los objetos de la caché del motor, y deja en `resultados/` las partes de
 * cada uno (`<SHA-256 del gzip>.ndjson.gz`) y su manifiesto (`<SHA-256>.resultado.json`, su JCS),
 * cada archivo con otro nombre antes de ponerlo en el suyo. Lo corre `encargo.ts`, que toma los
 * encargos y escribe el resultado del encargo. Un encargo 1.1.0 con filtros da también, de cada
 * finalista, los de ADR-0025 §4 (precisión del PR 6a de ADR-0025 §15 en ADR-0024 §12), calculados
 * con `@buoh/backtest/estadistica` sobre lo que dio cada backtest.
 *
 * Desde el PR que reparte el encargo en hilos (precisión de ADR-0024 §9), los backtests de un
 * encargo con varias finalistas van en varios recorridos a la vez, cada uno en un hilo de Node
 * (`repeticion-hilo.ts`), como mucho `JOB_WORKERS`: cada finalista va entera en el mismo recorrido,
 * con sus variantes (ADR-0024 §6) y sus vecinas (ADR-0025 §4), y cada backtest da el mismo resultado
 * que si corriera solo (ADR-0024 §1), así que lo que queda en `resultados/` es lo mismo que con un
 * solo recorrido. Un hilo que falla, también si pasa de sus topes de V8, hace repetir el encargo en
 * un solo recorrido, en este hilo, como antes, con un aviso en el registro de la unidad.
 */
import { open, readdir, rename, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { threadId, Worker, type ResourceLimits } from 'node:worker_threads';

import {
  researchBacktestJobSpecs,
  sha256Hex,
  type ResearchBacktestJob,
  type ResearchBacktestJobFilters,
  type ResearchBacktestJobResult,
  type ResearchCandidateFilters,
} from '@buoh/contracts';

import { backtestEnvironment } from './ejecutar.js';
import { candidateFilters } from './estadistica/filtros.js';
import { fixed6 } from './estadistica/redondeo.js';
import { checkBacktestRequests, runBacktests, type BacktestRequest } from './execute.js';
import type { ObjectReader } from './parts.js';
import type { ResultPartWriter, ResultStore } from './result.js';
import type { BacktestEnvironment, BacktestOutput } from './run.js';
import type { SeriesDataset } from './series.js';

/**
 * Los recorridos de un encargo a la vez, como mucho: uno por finalista de un encargo con filtros, que
 * lleva tres, y uno de los 4 vCores del VPS del motor libre (ADR-0024 §9).
 */
export const JOB_WORKERS = 3;

/**
 * Los topes de V8 de cada hilo (`resourceLimits` de `Worker`): con los tres y el proceso, la memoria
 * queda lejos del `MemoryMax=512M` de `buoh-backtest`, que cuenta también la caché de páginas
 * (ADR-0024 §9). En local, lo que sigue vivo en un recorrido de 13 backtests se queda en unos 30 MiB,
 * menos de la mitad del tope, con 3 a 20 días.
 */
export const JOB_WORKER_LIMITS: Readonly<ResourceLimits> = {
  maxOldGenerationSizeMb: 64,
  maxYoungGenerationSizeMb: 12,
};

/** El código del aviso de un encargo que, tras fallar un hilo, va en un solo recorrido. */
export const JOB_SINGLE_PASS_WARNING = 'BUOH_ENCARGO_EN_UN_RECORRIDO';

/** El módulo de cada hilo, compilado junto a este. */
const WORKER_URL = new URL('./repeticion-hilo.js', import.meta.url);

/** Una parte abierta: su archivo, cuando se abre, sus escrituras en cadena y el primer error. */
interface OpenPart {
  file: FileHandle | null;
  chain: Promise<void>;
  error: Error | null;
}

const asError = (error: unknown): Error =>
  error instanceof Error ? error : new Error('La parte no se pudo escribir.');

/** La promesa, marcada como atendida: quien la espera recibe su error, y nadie más lo ve. */
function handled<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined);
  return promise;
}

/**
 * El principio del nombre de las partes a medias de un hilo: el proceso y, en un hilo de un encargo
 * repartido, su número, para que dos hilos no abran el mismo archivo.
 */
function partialPrefix(thread: number): string {
  const pid = String(process.pid);
  return thread === 0 ? `parte-${pid}-` : `parte-${pid}-h${String(thread)}-`;
}

/**
 * Las partes de los resultados en una carpeta: cada una se escribe en un archivo propio y, al
 * cerrarla, pasa a su nombre, el SHA-256 de su gzip. Dos backtests que dan una parte igual dejan el
 * mismo archivo. Una parte abandonada, de un backtest que falla, no deja nada.
 *
 * `PartSequence` no espera cada escritura, así que van en cadena, para que un miembro del gzip no
 * adelante al anterior, y no fallan: el primer error, también el de abrir el archivo, sale al
 * cerrar la parte. Así ningún error queda sin atender mientras el backtest sigue.
 */
export class FolderResultStore implements ResultStore {
  private next = 0;
  private readonly parts = new Map<string, OpenPart>();

  constructor(private readonly folder: string) {}

  openPart(): ResultPartWriter {
    const partial = join(this.folder, `${partialPrefix(threadId)}${String(this.next)}.parcial`);
    this.next += 1;
    const part: OpenPart = { chain: Promise.resolve(), error: null, file: null };
    part.chain = open(partial, 'ax').then(
      (file) => {
        part.file = file;
      },
      (error: unknown) => {
        part.error = asError(error);
      },
    );
    this.parts.set(partial, part);
    return {
      abort: () => handled(this.drop(partial, part)),
      close: (objectSha256) =>
        handled(
          (async () => {
            await part.chain;
            if (part.error !== null) {
              await this.drop(partial, part);
              throw part.error;
            }
            this.parts.delete(partial);
            const file = part.file;
            part.file = null;
            try {
              await file?.close();
              await rename(partial, join(this.folder, `${objectSha256}.ndjson.gz`));
            } catch (error) {
              await rm(partial, { force: true });
              throw error;
            }
          })(),
        ),
      write: (chunk) => {
        part.chain = part.chain.then(async () => {
          if (part.error !== null || part.file === null) {
            return;
          }
          try {
            await part.file.appendFile(chunk);
          } catch (error) {
            part.error = asError(error);
          }
        });
        return part.chain;
      },
    };
  }

  /** Cierra la parte, si se abrió, y borra su archivo. */
  private async drop(partial: string, part: OpenPart): Promise<void> {
    this.parts.delete(partial);
    await part.chain;
    const file = part.file;
    part.file = null;
    await file?.close().catch(() => undefined);
    await rm(partial, { force: true });
  }

  /** Cierra y borra las partes que quedaron abiertas, de un encargo que se cortó con un error. */
  async discard(): Promise<void> {
    for (const [partial, part] of [...this.parts]) {
      await this.drop(partial, part);
    }
  }
}

/** Un dataset del encargo como lo lee el backtest: el motor solo usa datasets verificados. */
export function jobSeriesDataset(dataset: ResearchBacktestJob['datasets'][number]): SeriesDataset {
  return {
    dataset_id: dataset.dataset_id,
    first_segment: dataset.first_segment,
    last_segment: dataset.last_segment,
    log_number: dataset.log_number,
    manifest: {
      manifest_document_sha256: dataset.manifest_document_sha256,
      manifest_key: dataset.manifest_key,
      manifest_object_bytes_sha256: dataset.manifest_object_bytes_sha256,
    },
    sequence: dataset.sequence,
    verified: true,
  };
}

/** Escribe `bytes` con otro nombre y después lo pone en el suyo, así nadie lo ve a medias. */
async function writeAtomic(folder: string, name: string, bytes: Uint8Array): Promise<void> {
  const partial = join(folder, `${name}.${String(process.pid)}.parcial`);
  try {
    await writeFile(partial, bytes);
    await rename(partial, join(folder, name));
  } finally {
    await rm(partial, { force: true });
  }
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** El resultado neto en validación de un backtest, o `null` si falló. */
function netCents(output: BacktestOutput | undefined): number | null {
  return output?.result.metrics?.net_result_cents ?? null;
}

/**
 * Los filtros de cada finalista del encargo (ADR-0025 §4), en su orden, con lo que dio cada
 * backtest: la validación, sus dos variantes y sus vecinas. Un backtest fallido no da su parte.
 */
function filtersOf(
  job: ResearchBacktestJob,
  filters: ResearchBacktestJobFilters,
  outputs: readonly BacktestOutput[],
): ResearchCandidateFilters[] {
  return filters.candidates.map((candidate) => {
    const validation = outputs[candidate.validation];
    const daily = validation?.result.status === 'completed' ? validation.daily : null;
    const computed = candidateFilters({
      family: filters.family,
      neighbors: candidate.neighbors.map((index) => netCents(outputs[index])),
      validation: daily,
      variants: {
        cost_scale_1_5: netCents(outputs[candidate['cost_scale_1.5']]),
        latency_2000: netCents(outputs[candidate.latency_2000]),
      },
    });
    const { deflated, moments } = computed;
    const optional = (value: number | null) => (value === null ? null : fixed6(value));
    return {
      backtest_id: validation?.result.backtest_id ?? '',
      daily_sharpe:
        daily === null
          ? null
          : {
              days: daily.daily_cents.length,
              kurtosis: optional(moments?.kurtosis ?? null),
              sharpe: optional(moments?.sharpe ?? null),
              skewness: optional(moments?.skewness ?? null),
            },
      deflated_sharpe: {
        expected_max: optional(deflated.expected_max),
        n: deflated.n,
        value: optional(deflated.value),
        variance: optional(deflated.variance),
      },
      failed: [...computed.failed],
      neighbors: candidate.neighbors.map((index) => ({
        strategy_version_id: job.backtests[index]?.spec.strategy_version_id ?? '',
        validation_net_result_cents: netCents(outputs[index]),
      })),
      sample: daily === null ? null : { schedule_days: daily.schedule_days, trades: daily.trades },
      subwindows:
        daily?.subwindows?.map((item) => ({
          from_utc: iso(item.from_ms),
          net_result_cents: item.net_result_cents,
          to_utc: iso(item.to_ms),
        })) ?? null,
      variants: {
        'cost_scale_1.5': netCents(outputs[candidate['cost_scale_1.5']]),
        latency_2000: netCents(outputs[candidate.latency_2000]),
      },
    };
  });
}

/**
 * Los recorridos de un encargo, como mucho `workers`, cada uno con los números de sus backtests en
 * orden y en el orden de su primer número. Cada finalista va entera en el mismo recorrido: los
 * backtests de la misma estrategia, que son su entrenamiento, su validación y sus variantes
 * (ADR-0024 §6), y, en uno con filtros, sus vecinas (ADR-0025 §4). Las finalistas se reparten de la
 * que más recorre a la que menos, con un empate la de menor número, cada una al recorrido que menos
 * lleva, con un empate el primero; lo que recorre cada backtest va de `indicators_from_utc` al final
 * de su ventana.
 */
export function jobRuns(job: ResearchBacktestJob, workers: number): number[][] {
  const parent = job.backtests.map((_, index) => index);
  const root = (index: number): number => {
    let at = index;
    while ((parent[at] ?? at) !== at) {
      at = parent[at] ?? at;
    }
    return at;
  };
  const merge = (left: number, right: number) => {
    const [low, high] = [root(left), root(right)].sort((a, b) => a - b);
    if (low !== undefined && high !== undefined) {
      parent[high] = low;
    }
  };
  const first = new Map<string, number>();
  job.backtests.forEach(({ spec }, index) => {
    const seen = first.get(spec.strategy_version_id);
    if (seen === undefined) {
      first.set(spec.strategy_version_id, index);
    } else {
      merge(seen, index);
    }
  });
  if (job.schema_version === '1.1.0' && job.filters !== null) {
    for (const candidate of job.filters.candidates) {
      const own = [candidate['cost_scale_1.5'], candidate.latency_2000, ...candidate.neighbors];
      for (const index of own) {
        merge(candidate.validation, index);
      }
    }
  }
  const groups = new Map<number, { indices: number[]; span: number }>();
  job.backtests.forEach(({ spec }, index) => {
    const group = groups.get(root(index)) ?? { indices: [], span: 0 };
    group.indices.push(index);
    group.span += Date.parse(spec.window_to_utc) - Date.parse(spec.indicators_from_utc);
    groups.set(root(index), group);
  });
  const ordered = [...groups.values()].sort(
    (left, right) => right.span - left.span || (left.indices[0] ?? 0) - (right.indices[0] ?? 0),
  );
  const runs = Array.from({ length: Math.max(1, Math.min(workers, ordered.length)) }, () => ({
    indices: [] as number[],
    span: 0,
  }));
  for (const group of ordered) {
    const lightest = runs.reduce((best, run) => (run.span < best.span ? run : best));
    lightest.indices.push(...group.indices);
    lightest.span += group.span;
  }
  return runs
    .map((run) => run.indices.sort((a, b) => a - b))
    .sort((left, right) => (left[0] ?? 0) - (right[0] ?? 0));
}

/** Lo que recibe cada hilo (`repeticion-hilo.ts`): sus backtests, la serie y dónde leer y escribir. */
export interface JobWorkerInput {
  readonly backtests: readonly BacktestRequest[];
  readonly datasets: readonly SeriesDataset[];
  readonly environment: BacktestEnvironment;
  /** La raíz de la caché del motor, de solo lectura. */
  readonly cache: string;
  /** La carpeta `resultados/`, donde deja las partes de sus backtests. */
  readonly results: string;
}

/** Lo que devuelve cada hilo: el resultado de cada uno de sus backtests, en su orden. */
export interface JobWorkerMessage {
  readonly outputs: readonly BacktestOutput[];
}

/** Un hilo que terminó sin dar sus resultados. */
class JobWorkerExitError extends Error {
  constructor(readonly exitCode: number) {
    super(`Un hilo del encargo terminó con ${String(exitCode)} sin sus resultados.`);
    this.name = 'JobWorkerExitError';
  }
}

function startWorker(url: URL, limits: ResourceLimits, input: JobWorkerInput) {
  // Sin las opciones de Node del proceso, como las del cargador de las pruebas: cada hilo corre igual.
  const worker = new Worker(url, { execArgv: [], resourceLimits: limits, workerData: input });
  const done = handled(
    new Promise<readonly BacktestOutput[]>((resolve, reject) => {
      let outputs: readonly BacktestOutput[] | null = null;
      worker.once('message', (message: JobWorkerMessage) => {
        outputs = message.outputs;
      });
      worker.once('error', reject);
      worker.once('exit', (code) => {
        if (code === 0 && outputs?.length === input.backtests.length) {
          resolve(outputs);
        } else {
          reject(new JobWorkerExitError(code));
        }
      });
    }),
  );
  return { done, worker };
}

/** Borra las partes a medias que dejaron unos hilos parados a mitad de su recorrido. */
async function removePartials(results: string, threads: readonly number[]): Promise<void> {
  const prefixes = threads.map(partialPrefix);
  for (const name of await readdir(results)) {
    if (name.endsWith('.parcial') && prefixes.some((prefix) => name.startsWith(prefix))) {
      await rm(join(results, name), { force: true });
    }
  }
}

/** Lo que dieron los hilos: el resultado de cada backtest, o por qué falló uno, su código o su clase. */
type WorkersRun = { readonly outputs: readonly BacktestOutput[] } | { readonly failure: string };

/** El código de un error, o su clase: su mensaje puede llevar rutas del VPS. */
function failureOf(error: unknown): string {
  if (!(error instanceof Error)) {
    return 'unknown';
  }
  return 'code' in error && typeof error.code === 'string' ? error.code : error.name;
}

/**
 * Los recorridos del encargo, cada uno en su hilo, y el resultado de cada backtest en el orden del
 * encargo. Antes comprueba lo que llega como lo haría un solo recorrido, para fallar igual. Si un
 * hilo falla por lo que sea, también si no se puede crear o si pasa de sus topes de V8, para los
 * demás, borra sus partes a medias y da por qué: el encargo va entonces en un solo recorrido, que
 * termina como sin hilos.
 */
async function runInWorkers(
  runs: readonly (readonly number[])[],
  requests: readonly BacktestRequest[],
  common: Omit<JobWorkerInput, 'backtests'>,
  url: URL,
  limits: ResourceLimits,
): Promise<WorkersRun> {
  checkBacktestRequests(requests);
  const inputs = runs.map((indices) => ({
    ...common,
    backtests: indices.map((index) => {
      const request = requests[index];
      if (request === undefined) {
        throw new TypeError('Un recorrido nombra un backtest que no es del encargo.');
      }
      return request;
    }),
  }));
  const started: ReturnType<typeof startWorker>[] = [];
  const threads: number[] = [];
  try {
    // Dentro del `try`: un hilo que Node no puede crear (`ERR_WORKER_INIT_FAILED`) lanza aquí.
    for (const input of inputs) {
      const item = startWorker(url, limits, input);
      started.push(item);
      // Su número, antes de que termine: después, Node lo da como -1.
      threads.push(item.worker.threadId);
    }
    const found = await Promise.all(started.map((item) => item.done));
    const outputs: (BacktestOutput | undefined)[] = requests.map(() => undefined);
    runs.forEach((indices, run) => {
      indices.forEach((index, position) => {
        outputs[index] = found[run]?.[position];
      });
    });
    const complete = outputs.filter((item) => item !== undefined);
    if (complete.length !== requests.length) {
      throw new TypeError('Un backtest del encargo se quedó sin resultado.');
    }
    return { outputs: complete };
  } catch (error) {
    await Promise.all(started.map((item) => item.worker.terminate()));
    await Promise.allSettled(started.map((item) => item.done));
    await removePartials(common.results, threads);
    return { failure: failureOf(error) };
  }
}

/** Lo que hace falta para repartir un encargo en hilos; sin `cache`, va en un solo recorrido. */
export interface BacktestJobOptions {
  /** La raíz de la caché del motor, de la que cada hilo abre su lector (`CacheReader`). */
  readonly cache?: string;
  /** Los recorridos a la vez, como mucho: `JOB_WORKERS` si no se dice, y no más que los núcleos. */
  readonly workers?: number;
  /** El módulo de cada hilo: el compilado junto a este si no se dice, como en las pruebas. */
  readonly workerUrl?: URL;
  /** Los topes de V8 de cada hilo: `JOB_WORKER_LIMITS` si no se dicen. */
  readonly workerLimits?: ResourceLimits;
}

/**
 * Corre un encargo ya validado y da su resultado. Un fallo de los datos o de un backtest queda en su
 * `BacktestResult`; otro error sale tal cual, y el encargo falla entero.
 */
export async function runBacktestJob(
  job: ResearchBacktestJob,
  jobSha256: string,
  reader: ObjectReader,
  results: string,
  options: BacktestJobOptions = {},
): Promise<ResearchBacktestJobResult> {
  const requests: BacktestRequest[] = researchBacktestJobSpecs(job).map((spec, index) => ({
    definition: job.backtests[index]?.definition,
    spec,
  }));
  const datasets = job.datasets.map(jobSeriesDataset);
  const environment = backtestEnvironment('vps');
  const workers = Math.min(options.workers ?? JOB_WORKERS, availableParallelism());
  const runs = options.cache === undefined || workers < 2 ? [] : jobRuns(job, workers);
  let outputs: readonly BacktestOutput[] | null = null;
  if (runs.length > 1 && options.cache !== undefined) {
    const found = await runInWorkers(
      runs,
      requests,
      { cache: options.cache, datasets, environment, results },
      options.workerUrl ?? WORKER_URL,
      options.workerLimits ?? JOB_WORKER_LIMITS,
    );
    if ('outputs' in found) {
      outputs = found.outputs;
    } else {
      // Va al registro de la unidad: así se sabe por qué un encargo tardó lo de un solo recorrido.
      process.emitWarning(
        `El encargo ${jobSha256} va en un solo recorrido: un hilo falló (${found.failure}).`,
        { code: JOB_SINGLE_PASS_WARNING },
      );
    }
  }
  if (outputs === null) {
    const store = new FolderResultStore(results);
    try {
      outputs = await runBacktests({ backtests: requests, datasets, environment, reader, store });
    } finally {
      await store.discard();
    }
  }
  const backtests: ResearchBacktestJobResult['backtests'] = [];
  for (const output of outputs) {
    const resultSha256 = sha256Hex(output.manifest_bytes);
    await writeAtomic(results, `${resultSha256}.resultado.json`, output.manifest_bytes);
    backtests.push({
      backtest_id: output.result.backtest_id,
      result_bytes: output.manifest_bytes.byteLength,
      result_sha256: resultSha256,
    });
  }
  const common = { backtests, error_code: null, job_sha256: jobSha256, status: 'completed' };
  if (job.schema_version === '1.0.0') {
    return { ...common, schema_version: job.schema_version, status: 'completed' };
  }
  return {
    ...common,
    filters: job.filters === null ? null : filtersOf(job, job.filters, outputs),
    schema_version: job.schema_version,
    status: 'completed',
  };
}
