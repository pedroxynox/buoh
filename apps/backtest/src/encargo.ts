/**
 * Los encargos de `apps/backtest` en el VPS (ADR-0024 §9, «Encargos», «Fallos» y «Las series del
 * motor»), que corre `buoh-backtest` cuando el motor deja un encargo en su carpeta: el de la vista
 * (precisión del PR 5a de ADR-0023 §14; contratos de dominio, «El encargo de la vista») y el de la
 * repetición (precisión del PR 5b de ADR-0024 §12; contratos de dominio, «El encargo de la
 * repetición»), cuyo JCS empieza por su clave `backtests`. Lee de la carpeta de los encargos y de
 * la caché del motor, y solo escribe en la de los resultados: no tiene red ni credenciales.
 *
 * - `runJobs` toma los encargos de `encargos/` de uno en uno, por su nombre, y mueve cada uno a
 *   `en-curso/` antes de empezar, así que uno terminado nunca vuelve a arrancar la unidad. Escribe en
 *   `resultados/` las partes (`<SHA-256 del gzip>.ndjson.gz`); de la vista, el estado con el que
 *   sigue el log después de cada dataset (`<SHA-256>.estado.json`, su JCS); de la repetición, el
 *   manifiesto de cada backtest (`<SHA-256>.resultado.json`, su JCS); y, al final, el resultado del
 *   encargo (`<SHA-256 del encargo>.json`), cada archivo con otro nombre antes de ponerlo en el suyo.
 *   Borra de `encargos/` lo que no es un encargo, para que la unidad `.path` no arranque sin fin.
 *   Antes da `interrupted` a lo que quedó en `en-curso/` de una unidad que se cortó sin
 *   `ExecStopPost=`.
 * - `finishJobs` corre al terminar la unidad (`ExecStopPost=`): a cada encargo de `en-curso/` sin
 *   resultado le deja uno fallido con el código que corresponde a lo que dice systemd.
 */
import {
  lstat,
  open,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { join } from 'node:path';
import type { ResourceLimits } from 'node:worker_threads';

import {
  canonicalJson,
  RESEARCH_BACKTEST_JOB_DOCUMENT_MAX_BYTES,
  RESEARCH_BACKTEST_JOB_FILTERS_SCHEMA_VERSION,
  RESEARCH_BACKTEST_JOB_SCHEMA_VERSION,
  RESEARCH_VIEW_JOB_DOCUMENT_MAX_BYTES,
  RESEARCH_VIEW_JOB_ERRORS,
  RESEARCH_VIEW_JOB_SCHEMA_VERSION,
  RESEARCH_VIEW_STATE_MAX_BYTES,
  researchBacktestJobSchema,
  researchViewJobSchema,
  sha256Hex,
  type JsonValue,
  type ResearchBacktestJob,
  type ResearchBacktestJobError,
  type ResearchBacktestJobResult,
  type ResearchViewJob,
  type ResearchViewJobError,
  type ResearchViewJobResult,
} from '@buoh/contracts';

import { BacktestError } from './errors.js';
import type { ObjectReader } from './parts.js';
import { runBacktestJob } from './repeticion.js';
import { BACKTEST_SEQUENCES, type SeriesDataset } from './series.js';
import {
  logStartInstant,
  writeDatasetView,
  writeLogEndView,
  type SavedLogView,
  type ViewPart,
} from './view.js';

/** Las carpetas de los encargos, dentro de la que comparten el motor y `buoh-backtest`. */
export const JOB_FOLDERS = {
  jobs: 'encargos',
  running: 'en-curso',
  results: 'resultados',
} as const;

/** Dónde guarda el motor los objetos verificados y los estados de la vista, en su caché. */
export const CACHE_OBJECTS = 'objetos';
export const CACHE_STATES = join('vista-1', 'estados');

const JOB_NAME = /^([0-9a-f]{64})\.json$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const KEY = /^[A-Za-z0-9._:-]+(?:\/[A-Za-z0-9._:-]+)*$/u;
const KEY_MAX_BYTES = 512;
const ERRORS: ReadonlySet<string> = new Set(RESEARCH_VIEW_JOB_ERRORS);

/** Un objeto que no está o pasa de su tope, con el `reason` que espera la lectura por partes. */
class CacheReadError extends Error {
  constructor(readonly reason: 'not_found' | 'too_large') {
    super(reason);
    this.name = 'CacheReadError';
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

/** Los bytes de un archivo normal, hasta `maxBytes`. */
async function readCapped(path: string, maxBytes: number): Promise<Uint8Array> {
  let size: number;
  try {
    const info = await lstat(path);
    if (!info.isFile()) {
      throw new CacheReadError('not_found');
    }
    size = info.size;
  } catch (error) {
    if (isMissing(error)) {
      throw new CacheReadError('not_found');
    }
    throw error;
  }
  if (size > maxBytes) {
    throw new CacheReadError('too_large');
  }
  const bytes = await readFile(path);
  if (bytes.byteLength > maxBytes) {
    throw new CacheReadError('too_large');
  }
  return bytes;
}

/**
 * Los objetos verificados de la caché del motor, en `<raíz>/objetos/<clave de R2>`, tal como están
 * en R2 (`ObjectCache` de `research/python`). Una clave que no es la de un objeto, sin segmentos
 * vacíos, `.` ni `..`, no está.
 */
export class CacheReader implements ObjectReader {
  constructor(private readonly root: string) {}

  async get(key: string, maxBytes: number): Promise<Uint8Array> {
    if (
      Buffer.byteLength(key) > KEY_MAX_BYTES ||
      !KEY.test(key) ||
      key.split('/').some((segment) => segment === '.' || segment === '..')
    ) {
      throw new CacheReadError('not_found');
    }
    return readCapped(join(this.root, CACHE_OBJECTS, ...key.split('/')), maxBytes);
  }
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

/** Los códigos que comparten los dos encargos: los de un encargo que falla entero. */
type SharedJobError = ResearchViewJobError & ResearchBacktestJobError;

/** De qué encargo es un archivo: la vista o la repetición. */
type JobKind = 'view' | 'backtest';

function viewFailed(jobSha256: string, code: ResearchViewJobError): ResearchViewJobResult {
  return {
    datasets: [],
    end_parts: null,
    error_code: code,
    job_sha256: jobSha256,
    schema_version: RESEARCH_VIEW_JOB_SCHEMA_VERSION,
    status: 'failed',
  };
}

/** La versión de un encargo de la repetición, la de su resultado: la 1.1.0 si la dice, o la 1.0.0. */
type BacktestJobVersion = ResearchBacktestJob['schema_version'];

function backtestVersionOf(value: unknown): BacktestJobVersion {
  return isRecord(value) && value['schema_version'] === RESEARCH_BACKTEST_JOB_FILTERS_SCHEMA_VERSION
    ? RESEARCH_BACKTEST_JOB_FILTERS_SCHEMA_VERSION
    : RESEARCH_BACKTEST_JOB_SCHEMA_VERSION;
}

/** Un encargo de la repetición fallido entero, en la versión del encargo, sin backtests ni filtros. */
function backtestFailed(
  jobSha256: string,
  code: ResearchBacktestJobError,
  version: BacktestJobVersion,
): ResearchBacktestJobResult {
  const common = { backtests: [], error_code: code, job_sha256: jobSha256 };
  return version === RESEARCH_BACKTEST_JOB_SCHEMA_VERSION
    ? { ...common, schema_version: version, status: 'failed' }
    : { ...common, filters: null, schema_version: version, status: 'failed' };
}

type JobResult = ResearchViewJobResult | ResearchBacktestJobResult;

class JobInvalidError extends Error {
  constructor() {
    super('El encargo no es válido.');
    this.name = 'JobInvalidError';
  }
}

/** El JSON de esos bytes, o `undefined` si no son JSON en UTF-8. */
function jsonOf(bytes: Uint8Array): { readonly text: string; readonly value: unknown } | undefined {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { text, value: JSON.parse(text) };
  } catch {
    return undefined;
  }
}

/** El principio del JCS de un encargo de la repetición: `backtests` es su primera clave. */
const BACKTEST_JOB_PREFIX = Buffer.from('{"backtests":', 'utf8');

/**
 * De qué encargo es un archivo, por sus primeros bytes, sin leerlo entero: así también uno que no
 * se puede leer, que pasa de su tope o que no es JSON recibe el resultado de su clase. Uno que no
 * empieza así, o que no se puede abrir, es de la vista. Nunca falla.
 */
async function kindOfFile(path: string): Promise<JobKind> {
  let file: FileHandle | null = null;
  try {
    if (!(await lstat(path)).isFile()) {
      return 'view';
    }
    file = await open(path, 'r');
    const prefix = Buffer.alloc(BACKTEST_JOB_PREFIX.byteLength);
    const { bytesRead } = await file.read(prefix, 0, prefix.byteLength, 0);
    return bytesRead === prefix.byteLength && prefix.equals(BACKTEST_JOB_PREFIX)
      ? 'backtest'
      : 'view';
  } catch {
    return 'view';
  } finally {
    await file?.close().catch(() => undefined);
  }
}

/** Un encargo de otra versión del motor que la que corre. */
class OtherVersionError extends Error {
  constructor() {
    super('El encargo es de otra versión del motor.');
    this.name = 'OtherVersionError';
  }
}

/**
 * El documento de un encargo: su SHA-256 es su nombre, es su JCS, no pasa de su tope, es de la
 * versión que corre y cumple su contrato. La versión se mira antes que el contrato, porque el de
 * otra versión puede ser otro: si `backtest.sh` no la tiene instalada, corre la actual, y el encargo
 * es `version_unsupported` (`OtherVersionError`), no `job_invalid` (`JobInvalidError`).
 */
function parseJob<T>(
  bytes: Uint8Array,
  sha256: string,
  json: { readonly text: string; readonly value: unknown } | undefined,
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  maxBytes: number,
  version: string,
): T {
  if (json === undefined || bytes.byteLength > maxBytes || sha256Hex(bytes) !== sha256) {
    throw new JobInvalidError();
  }
  let canonical: string;
  try {
    canonical = canonicalJson(json.value as JsonValue);
  } catch {
    throw new JobInvalidError();
  }
  if (canonical !== json.text) {
    throw new JobInvalidError();
  }
  const claimed = isRecord(json.value) ? json.value['version'] : undefined;
  if (typeof claimed === 'string' && claimed !== version) {
    throw new OtherVersionError();
  }
  const parsed = schema.safeParse(json.value);
  if (!parsed.success) {
    throw new JobInvalidError();
  }
  return parsed.data;
}

type JobDataset = ResearchViewJob['datasets'][number];

/** Un dataset del encargo como lo lee la vista: el motor solo usa datasets verificados. */
function seriesDataset(dataset: JobDataset): SeriesDataset {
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * El estado guardado de la caché con el que sigue el log después de `dataset`: su SHA-256 es su
 * nombre, es su JCS y es el de ese dataset. De lo que lleva dentro la vista, `DataView` solo
 * comprueba su versión: el estado lo escribió `apps/backtest`, y su SHA-256 lo ata a ese archivo.
 */
async function readSaved(
  cache: string,
  sha256: string,
  dataset: JobDataset,
): Promise<SavedLogView> {
  let bytes: Uint8Array;
  try {
    bytes = await readCapped(
      join(cache, CACHE_STATES, `${sha256}.json`),
      RESEARCH_VIEW_STATE_MAX_BYTES,
    );
  } catch (error) {
    if (error instanceof CacheReadError) {
      throw new JobInvalidError();
    }
    throw error;
  }
  if (sha256Hex(bytes) !== sha256) {
    throw new JobInvalidError();
  }
  let value: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    value = JSON.parse(text);
    if (canonicalJson(value as JsonValue) !== text) {
      throw new JobInvalidError();
    }
  } catch {
    throw new JobInvalidError();
  }
  const hash = (field: unknown) => typeof field === 'string' && SHA256.test(field);
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 7 ||
    value['sequence'] !== dataset.sequence ||
    value['log_number'] !== dataset.log_number ||
    value['last_dataset_id'] !== dataset.dataset_id ||
    value['next_segment'] !== dataset.last_segment + 1 ||
    !hash(value['quality_profile_sha256']) ||
    !hash(value['source_schema_sha256']) ||
    !isRecord(value['view'])
  ) {
    throw new JobInvalidError();
  }
  return value as unknown as SavedLogView;
}

type PartRef = Omit<ViewPart, 'bytes'>;

/** Escribe cada parte en `resultados/` por el SHA-256 de su gzip y da su referencia. */
function partSink(results: string, parts: PartRef[]) {
  return async (part: ViewPart): Promise<void> => {
    await writeAtomic(results, `${part.object_sha256}.ndjson.gz`, part.bytes);
    parts.push({
      logical_bytes: part.logical_bytes,
      logical_sha256: part.logical_sha256,
      object_bytes: part.object_bytes,
      object_sha256: part.object_sha256,
      part_index: part.part_index,
      row_count: part.row_count,
    });
  };
}

/** Corre un encargo ya validado y da su resultado. Un fallo de la vista sale tal cual. */
async function runJob(
  job: ResearchViewJob,
  jobSha256: string,
  cache: string,
  results: string,
): Promise<ResearchViewJobResult> {
  const reader = new CacheReader(cache);
  let saved =
    job.resume === null
      ? null
      : await readSaved(cache, job.resume.saved_sha256, job.resume.dataset);
  let last = job.resume?.dataset ?? null;
  const datasets: ResearchViewJobResult['datasets'] = [];
  for (const dataset of job.datasets) {
    const parts: PartRef[] = [];
    const output = await writeDatasetView({
      dataset: seriesDataset(dataset),
      reader,
      saved,
      write: partSink(results, parts),
    });
    const state = Buffer.from(canonicalJson(output.saved as unknown as JsonValue), 'utf8');
    if (state.byteLength > RESEARCH_VIEW_STATE_MAX_BYTES) {
      throw new BacktestError('part_too_large', 'El estado de la vista pasa de 16 MiB.');
    }
    const stateSha256 = sha256Hex(state);
    await writeAtomic(results, `${stateSha256}.estado.json`, state);
    datasets.push({
      dataset_id: dataset.dataset_id,
      parts,
      saved_bytes: state.byteLength,
      saved_sha256: stateSha256,
    });
    saved = output.saved;
    last = dataset;
  }
  let endParts: PartRef[] | null = null;
  if (job.next_log_first !== null) {
    if (saved === null || last === null) {
      throw new JobInvalidError();
    }
    endParts = [];
    await writeLogEndView({
      dataset: seriesDataset(last),
      instant_utc: await logStartInstant(reader, seriesDataset(job.next_log_first)),
      reader,
      saved,
      write: partSink(results, endParts),
    });
  }
  return {
    datasets,
    end_parts: endParts,
    error_code: null,
    job_sha256: jobSha256,
    schema_version: RESEARCH_VIEW_JOB_SCHEMA_VERSION,
    status: 'completed',
  };
}

/** El resultado de un encargo de la vista: el de correrlo, o su fallo con su código. */
async function viewResultOf(
  bytes: Uint8Array,
  json: ReturnType<typeof jsonOf>,
  jobSha256: string,
  options: JobOptions,
  results: string,
): Promise<ResearchViewJobResult> {
  try {
    const job = parseJob(
      bytes,
      jobSha256,
      json,
      researchViewJobSchema,
      RESEARCH_VIEW_JOB_DOCUMENT_MAX_BYTES,
      options.version,
    );
    const sequence = (job.resume?.dataset ?? job.datasets[0] ?? job.next_log_first)?.sequence;
    if (sequence === undefined || BACKTEST_SEQUENCES[sequence]?.data !== 'live_ticks') {
      throw new JobInvalidError();
    }
    return await runJob(job, jobSha256, options.cache, results);
  } catch (error) {
    if (error instanceof JobInvalidError) {
      return viewFailed(jobSha256, 'job_invalid');
    }
    if (error instanceof OtherVersionError) {
      return viewFailed(jobSha256, 'version_unsupported');
    }
    if (error instanceof BacktestError && ERRORS.has(error.code)) {
      return viewFailed(jobSha256, error.code as ResearchViewJobError);
    }
    return viewFailed(jobSha256, 'internal');
  }
}

/**
 * El resultado de un encargo de la repetición: el de correrlo, o su fallo con su código. Los fallos
 * de los datos y de cada backtest quedan en su `BacktestResult` (`runBacktests`).
 */
async function backtestResultOf(
  bytes: Uint8Array,
  json: ReturnType<typeof jsonOf>,
  jobSha256: string,
  options: JobOptions,
  results: string,
): Promise<ResearchBacktestJobResult> {
  const version = backtestVersionOf(json?.value);
  try {
    const job: ResearchBacktestJob = parseJob(
      bytes,
      jobSha256,
      json,
      researchBacktestJobSchema,
      RESEARCH_BACKTEST_JOB_DOCUMENT_MAX_BYTES,
      options.version,
    );
    return await runBacktestJob(job, jobSha256, new CacheReader(options.cache), results, {
      cache: options.cache,
      ...(options.workers === undefined ? {} : { workers: options.workers }),
      ...(options.workerUrl === undefined ? {} : { workerUrl: options.workerUrl }),
      ...(options.workerLimits === undefined ? {} : { workerLimits: options.workerLimits }),
    });
  } catch (error) {
    if (error instanceof JobInvalidError) {
      return backtestFailed(jobSha256, 'job_invalid', version);
    }
    if (error instanceof OtherVersionError) {
      return backtestFailed(jobSha256, 'version_unsupported', version);
    }
    return backtestFailed(jobSha256, 'internal', version);
  }
}

/** El resultado de los bytes de un encargo, de su clase (`kindOfFile`). */
async function resultOf(
  kind: JobKind,
  bytes: Uint8Array | null,
  jobSha256: string,
  options: JobOptions,
  results: string,
): Promise<JobResult> {
  if (bytes === null) {
    return kind === 'backtest'
      ? backtestFailed(jobSha256, 'job_invalid', RESEARCH_BACKTEST_JOB_SCHEMA_VERSION)
      : viewFailed(jobSha256, 'job_invalid');
  }
  const json = jsonOf(bytes);
  return kind === 'backtest'
    ? backtestResultOf(bytes, json, jobSha256, options, results)
    : viewResultOf(bytes, json, jobSha256, options, results);
}

async function writeResult(results: string, result: JobResult): Promise<void> {
  const bytes = Buffer.from(canonicalJson(result as unknown as JsonValue), 'utf8');
  await writeAtomic(results, `${result.job_sha256}.json`, bytes);
}

export interface JobOptions {
  /** La carpeta que comparten el motor y `buoh-backtest`, con `encargos/`, `en-curso/` y `resultados/`. */
  readonly folder: string;
  /** La raíz de la caché del motor, de solo lectura. */
  readonly cache: string;
  /** La versión del motor que corre: el commit de `main` de esa versión instalada (ADR-0023 §9). */
  readonly version: string;
  /**
   * Los recorridos a la vez de un encargo de la repetición, como mucho (`runBacktestJob`); con 1,
   * uno solo. `buoh-backtest` no lo dice: van `JOB_WORKERS`.
   */
  readonly workers?: number;
  /** El módulo de cada hilo, para correrlo desde las fuentes, como en las pruebas. */
  readonly workerUrl?: URL;
  /** Los topes de V8 de cada hilo, para las pruebas. */
  readonly workerLimits?: ResourceLimits;
}

/** Los bytes de un encargo de `en-curso/`, o `null` si no es un archivo o pasa del mayor tope. */
async function readJob(path: string): Promise<Uint8Array | null> {
  try {
    return await readCapped(path, RESEARCH_BACKTEST_JOB_DOCUMENT_MAX_BYTES);
  } catch (error) {
    if (!(error instanceof CacheReadError)) {
      throw error;
    }
    return null;
  }
}

/**
 * Corre los encargos de `encargos/` hasta que no queda ninguno, y da cuántos trató: los que corrió y
 * los que encontró en curso al empezar, a los que dio `interrupted`.
 */
export async function runJobs(options: JobOptions): Promise<number> {
  const jobs = join(options.folder, JOB_FOLDERS.jobs);
  const running = join(options.folder, JOB_FOLDERS.running);
  const results = join(options.folder, JOB_FOLDERS.results);
  // La unidad corre de una en una, así que lo que está en curso al empezar quedó de una que se
  // cortó sin `ExecStopPost=`, como con un corte de luz: es una interrupción.
  let count = await failRunning(options.folder, 'interrupted');
  for (;;) {
    const names = (await readdir(jobs)).sort();
    for (const name of names.filter((item) => !JOB_NAME.test(item))) {
      await rm(join(jobs, name), { force: true, recursive: true });
    }
    const name = names.find((item) => JOB_NAME.test(item));
    if (name === undefined) {
      return count;
    }
    try {
      await rename(join(jobs, name), join(running, name));
    } catch (error) {
      // El motor lo quitó entre medias.
      if (isMissing(error)) {
        continue;
      }
      throw error;
    }
    const jobSha256 = name.slice(0, 64);
    const kind = await kindOfFile(join(running, name));
    const bytes = await readJob(join(running, name));
    await writeResult(results, await resultOf(kind, bytes, jobSha256, options, results));
    await rm(join(running, name), { force: true });
    count += 1;
  }
}

/**
 * El código de un encargo que se quedó sin resultado, por el `SERVICE_RESULT` que systemd da a
 * `ExecStopPost=`: pasar de `MemoryMax`, el plazo, un fallo de Node y, con cualquier otro, como una
 * señal o una parada para reiniciar, una interrupción (ADR-0024 §9, «Fallos»).
 */
export function serviceResultCode(serviceResult: string | undefined): SharedJobError {
  switch (serviceResult ?? '') {
    case 'oom-kill':
      return 'out_of_memory';
    case 'timeout':
      return 'timeout';
    case 'exit-code':
    case 'core-dump':
      return 'internal';
    default:
      return 'interrupted';
  }
}

/** Deja un resultado fallido a cada encargo de `en-curso/` que no tiene el suyo, y da cuántos. */
export async function finishJobs(
  folder: string,
  serviceResult: string | undefined,
): Promise<number> {
  return failRunning(folder, serviceResultCode(serviceResult));
}

async function failRunning(folder: string, code: SharedJobError): Promise<number> {
  const running = join(folder, JOB_FOLDERS.running);
  const results = join(folder, JOB_FOLDERS.results);
  let count = 0;
  for (const name of (await readdir(running)).sort()) {
    const match = JOB_NAME.exec(name);
    if (match?.[1] === undefined) {
      await rm(join(running, name), { force: true, recursive: true });
      continue;
    }
    try {
      await lstat(join(results, name));
    } catch (error) {
      if (!isMissing(error)) {
        throw error;
      }
      // El resultado es de la clase y de la versión del encargo, para que el motor lo lea con su
      // contrato.
      const path = join(running, name);
      const kind = await kindOfFile(path);
      let result: JobResult = viewFailed(match[1], code);
      if (kind === 'backtest') {
        const bytes = await readJob(path);
        result = backtestFailed(
          match[1],
          code,
          backtestVersionOf(bytes === null ? undefined : jsonOf(bytes)?.value),
        );
      }
      await writeResult(results, result);
      count += 1;
    }
    await rm(join(running, name), { force: true });
  }
  return count;
}
