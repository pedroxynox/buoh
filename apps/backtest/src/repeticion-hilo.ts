/**
 * Un hilo de un encargo de la repetición repartido en varios recorridos (`runBacktestJob`, en
 * `repeticion.ts`; precisión de ADR-0024 §9): corre en un solo recorrido, con `runBacktests`, los
 * backtests que le da, que son finalistas enteras, con su propio lector de la caché del motor y sus
 * propias partes en `resultados/`, y devuelve lo que da cada uno, en su orden. Un error sale del hilo
 * tal cual, y el encargo se repite en un solo recorrido, en el hilo principal. No lee nada más que
 * la caché y no escribe nada más que sus partes: los manifiestos y el resultado del encargo los
 * escribe quien lo lanzó. Importado fuera de un hilo, como en la prueba de que no carga ningún módulo
 * de red, no hace nada.
 */
import { parentPort, workerData } from 'node:worker_threads';

import { CacheReader } from './encargo.js';
import { runBacktests } from './execute.js';
import { FolderResultStore, type JobWorkerInput, type JobWorkerMessage } from './repeticion.js';

if (parentPort !== null) {
  const input = workerData as JobWorkerInput;
  const store = new FolderResultStore(input.results);
  try {
    const outputs = await runBacktests({
      backtests: input.backtests,
      datasets: input.datasets,
      environment: input.environment,
      reader: new CacheReader(input.cache),
      store,
    });
    const message: JobWorkerMessage = { outputs };
    parentPort.postMessage(message);
  } finally {
    await store.discard();
  }
}
