/**
 * La ruta `@buoh/backtest/ejecutar` (ADR-0024 §9): lo que corre la réplica en el proceso hijo de
 * la API (F2.8) y un encargo del motor en el VPS. No carga `ws`, `fflate`, `node:child_process` ni
 * ningún cliente de red o de R2: quien la usa le da el lector de los objetos (`ObjectReader`) y el
 * almacén de las partes (`ResultStore`). Trae también los límites del proceso hijo de la réplica
 * (ADR-0019 §12), que fijó la medición del PR 4c de ADR-0024 §12.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { cpus } from 'node:os';

import type { BacktestEnvironment } from './run.js';

export { BacktestError, type BacktestErrorCode } from './errors.js';
export {
  MAX_BACKTESTS_PER_RUN,
  runBacktests,
  type BacktestRequest,
  type RunBacktestsInput,
} from './execute.js';
export type { DatasetManifestRef, ObjectReader } from './parts.js';
export {
  MemoryResultStore,
  RESULT_PART_MAX_OBJECT_BYTES,
  type ResultPartWriter,
  type ResultStore,
} from './result.js';
export type { BacktestEnvironment, BacktestOutput } from './run.js';
export type { SeriesDataset } from './series.js';

const MIB = 1024 * 1024;

/**
 * Los límites del proceso hijo de la réplica en `buoh-api` (ADR-0019 §12; ADR-0024 §9): el vigilante
 * del padre mide su memoria residente cada 100 ms y lo termina si pasa de 180 MiB, y
 * `oom_score_adj` vale 1000. Los tamaños de V8 y el plazo los fijó la medición del PR 4c de
 * ADR-0024 §12, con 30 días sintéticos de R_100 (`scripts/evidencia-f2-7/medir-memoria-backtest.mjs`):
 * con estos tamaños, los 6 backtests de una réplica llegaron a 156,9 MiB, por debajo del techo. El
 * plazo es un supuesto que se revisa con la primera réplica en el Starter (F2.8).
 */
export const REPLICA_CHILD_LIMITS = {
  maxResidentBytes: 180 * MIB,
  sampleIntervalMs: 100,
  oomScoreAdj: 1000,
  nodeFlags: ['--max-semi-space-size=1', '--max-old-space-size=96'],
  timeoutMs: 4 * 60 * 60 * 1000,
} as const;

const PACKAGES = ['@buoh/backtest', '@buoh/contracts', '@buoh/domain', '@buoh/strategy-sdk'];

/** Dónde y con qué corre (§7): fuera de la comparación, junto al resultado. */
export function backtestEnvironment(runner: BacktestEnvironment['runner']): BacktestEnvironment {
  const require = createRequire(import.meta.url);
  const packages = PACKAGES.map((name) => {
    const path = require.resolve(`${name}/package.json`);
    const { version } = JSON.parse(readFileSync(path, 'utf8')) as { version: string };
    return { name, version };
  });
  const model = (cpus()[0]?.model ?? '')
    .replace(/[^\x20-\x7E]/gu, '?')
    .trim()
    .slice(0, 256);
  return {
    cpu_model: model === '' ? 'unknown' : model,
    node_version: process.version,
    packages,
    runner,
  };
}
