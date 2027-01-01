/**
 * La entrada de `pnpm run decisions:replay -- --from <UTC> --to <UTC> --json` (ADR-0026 §9; PR 8 de
 * su §13). Lee `buoh_senales`, `buoh_datasets` y el índice de la captura con el rol de PostgreSQL de
 * su configuración, en sesiones de solo lectura (`default_transaction_read_only`), y los datasets de R2
 * con su token, también de solo lectura. No escribe nada ni contacta a Deriv: solo abre conexiones con PostgreSQL y con el
 * almacenamiento S3-compatible. Escribe una línea JSON en stdout (`decisionsReplayCommand`).
 */
import { createS3Client, S3ObjectStore } from '@buoh/market-data-worker/lectura';
import pg from 'pg';

import { LogCapture } from '../capture.js';
import { connectionOptions } from '../config.js';
import { PostgresDatasetCatalog } from '../datasets.js';
import { decisionsReplayCommand } from '../replay-command.js';
import { PostgresReplaySource } from '../replay-source.js';

/** Los plazos de cada petición a R2, como en `buoh-senales`: conectar 5 s y la petición 30 s. */
const STORAGE_TIMEOUTS = { connectionTimeout: 5000, requestTimeout: 30_000 } as const;

const { exitCode, line } = await decisionsReplayCommand(process.argv.slice(2), process.env, {
  maxRssBytes: () => process.resourceUsage().maxRSS * 1024,
  open: (config) => {
    // Cada sesión, de solo lectura desde que se abre: con el rol de `buoh-senales`, que también
    // inserta, la réplica no puede escribir ninguna fila. Sus consultas recorren las filas de la
    // cadena, así que tienen 60 s en lugar de los 10 del motor.
    const pool = new pg.Pool({
      ...connectionOptions(config.postgres),
      max: 3,
      options: '-c search_path=pg_catalog -c default_transaction_read_only=on',
      statement_timeout: 60_000,
    });
    pool.on('error', () => undefined);
    const s3 = createS3Client(config.s3, STORAGE_TIMEOUTS);
    return {
      capture: new LogCapture({
        objects: (location) => new S3ObjectStore(s3, config.s3.bucket, location.prefix),
        pool,
      }),
      catalog: new PostgresDatasetCatalog(pool, config.environment),
      close: async () => {
        s3.destroy();
        await pool.end();
      },
      datasets: new S3ObjectStore(s3, config.s3.bucket),
      now: () => Date.now(),
      source: new PostgresReplaySource(pool),
    };
  },
});
console.log(line);
process.exitCode = exitCode;
