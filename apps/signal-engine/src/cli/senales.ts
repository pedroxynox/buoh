/**
 * La entrada de `buoh-senales` (ADR-0026 §1, §5 y §10; precisión del PR 3b2 de su §13): lee la
 * configuración, toma el bloqueo `buoh:senales`, abre el servicio desde su último estado y corre su
 * bucle hasta `SIGTERM` o `SIGINT`, cuando termina la vuelta en curso, guarda su estado y suelta el
 * bloqueo. Solo abre conexiones con PostgreSQL y con el almacenamiento S3-compatible; ningún
 * cliente de WebSocket ni de bróker, ni `node:child_process` (`test/no-network.test.ts`). Cada aviso
 * es una línea JSON en `stderr`, con el código del error y nunca su mensaje. Sale con 0 al parar, con
 * 1 si pierde el bloqueo o falla al arrancar, y con 2 con una configuración inválida. Desde el PR 4,
 * corre en el VPS de producción como `buoh-senales@` (`infra/vps-produccion/systemd/`).
 */
import { createS3Client, S3ObjectStore, failureReason } from '@buoh/market-data-worker/lectura';
import pg from 'pg';

import { BATCH_INTERVAL_MS, BatchFeed } from '../batches.js';
import { LogCapture } from '../capture.js';
import {
  connectionOptions,
  createSignalsPool,
  loadSignalsConfig,
  SignalsConfigError,
} from '../config.js';
import { PostgresDatasetCatalog } from '../datasets.js';
import { ShadowLock } from '../lock.js';
import { PostgresStrategyRegistry } from '../registry.js';
import { onceAMinute, REGISTRY_INTERVAL_MS, RegistrySync, ShadowRunner } from '../runner.js';
import { ShadowService, type ServiceAlert } from '../service.js';
import { PostgresSignalStore } from '../store.js';
import { WarmupReader } from '../warmup.js';

/** Los plazos de cada petición a R2: conectar 5 s y la petición entera 30 s. */
const STORAGE_TIMEOUTS = { connectionTimeout: 5000, requestTimeout: 30_000 } as const;

function write(line: Record<string, unknown>): void {
  process.stderr.write(`${JSON.stringify(line)}\n`);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      signal.removeEventListener('abort', done);
      clearTimeout(timer);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

async function main(): Promise<number> {
  let config;
  try {
    config = loadSignalsConfig(process.env);
  } catch (error) {
    if (error instanceof SignalsConfigError) {
      write({ event: 'shadow_config_invalid', variables: error.variables });
      return 2;
    }
    throw error;
  }
  const controller = new AbortController();
  for (const name of ['SIGTERM', 'SIGINT'] as const) {
    process.once(name, () => {
      controller.abort();
    });
  }
  const now = () => Date.now();
  const alert = onceAMinute((item: ServiceAlert) => {
    write({ ...item });
  }, now);
  const pool = createSignalsPool(config.postgres);
  pool.on('error', () => undefined);
  const lock = await ShadowLock.acquire({
    connect: async () => {
      const client = new pg.Client(connectionOptions(config.postgres));
      await client.connect();
      return client;
    },
    signal: controller.signal,
  });
  if (lock === null) {
    await pool.end();
    return 0;
  }
  write({ event: 'shadow_lock_acquired' });
  try {
    const s3 = createS3Client(config.s3, STORAGE_TIMEOUTS);
    const capture = new LogCapture({
      objects: (location) => new S3ObjectStore(s3, config.s3.bucket, location.prefix),
      pool,
    });
    const catalog = new PostgresDatasetCatalog(pool, config.environment);
    const service = await ShadowService.open({
      alert,
      capture,
      held: () => lock.held,
      now,
      store: new PostgresSignalStore(pool),
    });
    const batches = new BatchFeed({ alert, capture, now, service });
    const registry = new RegistrySync({
      alert,
      batches,
      catalog,
      registry: new PostgresStrategyRegistry(pool),
      service,
      warmups: new WarmupReader({
        capture,
        catalog,
        datasets: new S3ObjectStore(s3, config.s3.bucket),
      }),
    });
    const result = await new ShadowRunner({
      alert,
      batches,
      held: () => lock.held,
      now,
      registry,
      service,
      sleep,
    }).run(controller.signal, { batchMs: BATCH_INTERVAL_MS, registryMs: REGISTRY_INTERVAL_MS });
    write({ event: result === 'stopped' ? 'shadow_stopped' : 'shadow_lock_lost' });
    return result === 'stopped' ? 0 : 1;
  } finally {
    await lock.release();
    await pool.end();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    write({ event: 'shadow_failed', reason: failureReason(error) });
    process.exitCode = 1;
  },
);
