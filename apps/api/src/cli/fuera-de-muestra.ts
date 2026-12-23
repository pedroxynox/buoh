import { createS3Client, S3ObjectStore } from '@buoh/market-data-worker/lectura';

import { outOfSampleJobSchema, type OutOfSampleOutcome } from '../research/oos.js';
import { runOutOfSample } from '../research/oos-run.js';
import { REPLICA_CHILD_VARIABLES } from '../research/replica.js';

/**
 * `apps/api/dist/cli/fuera-de-muestra.js`: el proceso hijo de la prueba fuera de muestra de una
 * versión (ADR-0019 §12; ADR-0025 §7 y §10; PR 5b de su §15). Lo arranca la cola de la API con
 * `child_process.fork`, como el de la réplica, con un entorno que solo tiene el token `api`, de solo
 * lectura sobre `buoh-captura`, y dónde está: ni PostgreSQL ni ninguna clave de la API. Recibe su
 * trabajo por IPC, con los datasets que leyó el padre, corre el backtest de la ventana con
 * `@buoh/backtest/ejecutar`, derivando la vista desde los source events, sin caché, y devuelve un
 * `OutOfSampleOutcome` por IPC y sale con 0. No escribe nada en su salida: el padre la descarta. Si
 * el padre se va, sale.
 */

/** Los plazos de cada petición a R2, como en el hijo de la réplica. */
const STORAGE_TIMEOUTS = { connectionTimeout: 5000, requestTimeout: 10_000 } as const;
const READ_TIMEOUT_MS = 60_000;

function variable(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    process.exit(2);
  }
  return value;
}

const client = createS3Client(
  {
    endpoint: variable(REPLICA_CHILD_VARIABLES.endpoint),
    region: variable(REPLICA_CHILD_VARIABLES.region),
    bucket: variable(REPLICA_CHILD_VARIABLES.bucket),
    accessKeyId: variable(REPLICA_CHILD_VARIABLES.accessKeyId),
    secretAccessKey: variable(REPLICA_CHILD_VARIABLES.secretAccessKey),
  },
  STORAGE_TIMEOUTS,
);
const objects = new S3ObjectStore(client, variable(REPLICA_CHILD_VARIABLES.bucket), '', {
  readSignal: () => AbortSignal.timeout(READ_TIMEOUT_MS),
});

const reply = (outcome: OutOfSampleOutcome): void => {
  process.send?.(outcome, (error: Error | null) => {
    process.exit(error === null ? 0 : 1);
  });
};

process.on('disconnect', () => {
  process.exit(1);
});

process.once('message', (message: unknown) => {
  const job = outOfSampleJobSchema.safeParse(message);
  if (!job.success) {
    process.exit(1);
  }
  runOutOfSample(job.data, objects).then(reply, () => {
    process.exit(1);
  });
});
