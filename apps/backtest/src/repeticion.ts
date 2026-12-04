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

/**
 * Las partes de los resultados en una carpeta: cada una se escribe en un archivo propio y, al
 * cerrarla, pasa a su nombre, el SHA-256 de su gzip. Dos backtests que dan una parte igual dejan el
 * mismo archivo. Una parte abandonada, de un backtest que falla, no deja nada.
 */
export class FolderResultStore implements ResultStore {
  private next = 0;
  private readonly open = new Map<string, Promise<FileHandle>>();

  constructor(private readonly folder: string) {}

  openPart(): ResultPartWriter {
    const partial = join(this.folder, `parte-${String(process.pid)}-${String(this.next)}.parcial`);
    this.next += 1;
    // Las escrituras van en cadena: un miembro del gzip no puede adelantar al anterior.
    let chain: Promise<FileHandle> = open(partial, 'ax');
    this.open.set(partial, chain);
    const handle = () => chain;
    return {
      abort: async () => {
        this.open.delete(partial);
        await handle()
          .then((file) => file.close())
          .catch(() => undefined);
        await rm(partial, { force: true });
      },
      close: async (objectSha256) => {
        const file = await handle();
        await file.close();
        this.open.delete(partial);
        await rename(partial, join(this.folder, `${objectSha256}.ndjson.gz`));
      },
      write: async (chunk) => {
        chain = chain.then(async (file) => {
          await file.appendFile(chunk);
          return file;
        });
        this.open.set(partial, chain);
        await chain;
      },
    };
  }

  /** Cierra y borra las partes que quedaron abiertas, de un encargo que se cortó con un error. */
  async discard(): Promise<void> {
    const open = [...this.open];
    this.open.clear();
    for (const [partial, file] of open) {
      await file.then((item) => item.close()).catch(() => undefined);
      await rm(partial, { force: true });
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
