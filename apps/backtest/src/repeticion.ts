/**
 * El encargo de la repetición en el VPS (ADR-0024 §9, «Encargos»; precisión del PR 5b de su §12;
 * contratos de dominio, «El encargo de la repetición»): repite de 1 a 50 backtests de la misma serie
 * en un solo recorrido (`runBacktests`), con los objetos de la caché del motor, y deja en
 * `resultados/` las partes de cada uno (`<SHA-256 del gzip>.ndjson.gz`) y su manifiesto
 * (`<SHA-256>.resultado.json`, su JCS), cada archivo con otro nombre antes de ponerlo en el suyo.
 * Lo corre `encargo.ts`, que toma los encargos y escribe el resultado del encargo.
 */
import { open, rename, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';

import {
  RESEARCH_BACKTEST_JOB_SCHEMA_VERSION,
  researchBacktestJobSpecs,
  sha256Hex,
  type ResearchBacktestJob,
  type ResearchBacktestJobResult,
} from '@buoh/contracts';

import { backtestEnvironment } from './ejecutar.js';
import { runBacktests } from './execute.js';
import type { ObjectReader } from './parts.js';
import type { ResultPartWriter, ResultStore } from './result.js';
import type { SeriesDataset } from './series.js';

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
    const partial = join(this.folder, `parte-${String(process.pid)}-${String(this.next)}.parcial`);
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

/**
 * Corre un encargo ya validado y da su resultado. Un fallo de los datos o de un backtest queda en su
 * `BacktestResult`; otro error sale tal cual, y el encargo falla entero.
 */
export async function runBacktestJob(
  job: ResearchBacktestJob,
  jobSha256: string,
  reader: ObjectReader,
  results: string,
): Promise<ResearchBacktestJobResult> {
  const store = new FolderResultStore(results);
  try {
    const outputs = await runBacktests({
      backtests: researchBacktestJobSpecs(job).map((spec, index) => ({
        definition: job.backtests[index]?.definition,
        spec,
      })),
      datasets: job.datasets.map(jobSeriesDataset),
      environment: backtestEnvironment('vps'),
      reader,
      store,
    });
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
    return {
      backtests,
      error_code: null,
      job_sha256: jobSha256,
      schema_version: RESEARCH_BACKTEST_JOB_SCHEMA_VERSION,
      status: 'completed',
    };
  } finally {
    await store.discard();
  }
}
