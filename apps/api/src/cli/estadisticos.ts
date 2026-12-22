import { createS3Client, S3ObjectStore } from '@buoh/market-data-worker/lectura';

import {
  computeSearchStatistics,
  STATISTICS_CHILD_VARIABLES,
  statisticsJobSchema,
  type StatisticsOutcome,
} from '../research/statistics.js';

/**
 * `apps/api/dist/cli/estadisticos.js`: el proceso hijo de los estadísticos de una búsqueda
 * (ADR-0019 §12; ADR-0025 §3 y §10). Lo arranca la cola de la API con `child_process.fork`, con un
 * entorno que solo tiene el token `api-investigacion`, de solo lectura, y dónde está
 * `buoh-investigacion`: ni PostgreSQL ni ninguna clave de la API. Recibe su trabajo por IPC, lee las
 * listas de la búsqueda, devuelve un `StatisticsOutcome` por IPC y sale con 0. No escribe nada en su
 * salida: el padre la descarta. Si el padre se va, sale.
 */

/**
 * Los plazos de cada petición a R2: conectar en 5 s y las cabeceras en 10 s, como la API, y el
 * cuerpo de cada objeto en 60 s, porque una parte llega a 16 MiB.
 */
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
    endpoint: variable(STATISTICS_CHILD_VARIABLES.endpoint),
    region: variable(STATISTICS_CHILD_VARIABLES.region),
    bucket: variable(STATISTICS_CHILD_VARIABLES.bucket),
    accessKeyId: variable(STATISTICS_CHILD_VARIABLES.accessKeyId),
    secretAccessKey: variable(STATISTICS_CHILD_VARIABLES.secretAccessKey),
  },
  STORAGE_TIMEOUTS,
);
const objects = new S3ObjectStore(client, variable(STATISTICS_CHILD_VARIABLES.bucket), '', {
  readSignal: () => AbortSignal.timeout(READ_TIMEOUT_MS),
});

const reply = (outcome: StatisticsOutcome): void => {
  process.send?.(outcome, (error: Error | null) => {
    process.exit(error === null ? 0 : 1);
  });
};

process.on('disconnect', () => {
  process.exit(1);
});

process.once('message', (message: unknown) => {
  const job = statisticsJobSchema.safeParse(message);
  if (!job.success) {
    process.exit(1);
  }
  computeSearchStatistics(job.data, objects).then(reply, () => {
    reply({ kind: 'storage_unavailable' });
  });
});
