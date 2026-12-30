import { randomBytes, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { createS3Client, S3ObjectStore } from '@buoh/market-data-worker/lectura';

import { createAccountService } from '../accounts/links.js';
import { createRateLimiter } from '../accounts/limits.js';
import { createLoginFailureBuffer } from '../accounts/login-failures.js';
import { createSessionService } from '../accounts/sessions.js';
import { createPreferenceService } from '../accounts/preferences.js';
import { buildApp } from '../app.js';
import { loadCommonPasswords } from '../auth/common-passwords.js';
import { createPasswordHasher } from '../auth/password-hash.js';
import { ApiConfigError, loadApiConfig } from '../config.js';
import { createMarketDataReader, STORAGE_READ_TIMEOUT_MS, storageObjects } from '../data/market.js';
import { createDataReader } from '../data/reader.js';
import { createUuidV7Generator } from '../ids.js';
import { errorName, jsonLines } from '../log.js';
import { createPool, createReaderPool, SERVICE_POOL_TIMEOUTS } from '../postgres/pool.js';
import { migrationState } from '../postgres/readiness.js';
import {
  DRIFT_CHILD_LIMITS,
  REPLICA_CHILD_LIMITS,
  startChild,
  STATISTICS_CHILD_LIMITS,
} from '../queue/child.js';
import { createEvaluationQueue } from '../queue/queue.js';
import { createReadiness } from '../readiness.js';
import { readResearchDatasets } from '../research/datasets-reader.js';
import { createResearchLaboratory } from '../research/laboratory.js';
import { createResearchRejectionBuffer } from '../research/rejections.js';
import { REPLICA_CHILD_VARIABLES } from '../research/replica.js';
import { prepareReplica } from '../research/replica-plan.js';
import { createResearchService } from '../research/service.js';
import { STATISTICS_CHILD_VARIABLES } from '../research/statistics.js';
import { apiRoutes } from '../routes.js';
import { createSignalsReader } from '../signals/reader.js';
import { createStrategyRegistry } from '../strategies/registry.js';
import { serve, signalsOf } from '../serve.js';
import { loadWebAssets } from '../web.js';

/**
 * `node apps/api/dist/cli/serve.js`: arranca la API (ADR-0019 §10). Escribe una línea JSON por
 * evento en stdout, y las que impiden arrancar en stderr. Salida 2: configuración inválida, con
 * los nombres de las variables; 1: no pudo escuchar o no pudo cerrar.
 */
const log = jsonLines((text) => process.stdout.write(text));
const errorLog = jsonLines((text) => process.stderr.write(text));

/** Cada cuánto vuelve a mirar sus migraciones mientras faltan (ADR-0019 §7). */
const READINESS_INTERVAL_MS = 5000;
/** Contraseñas que esperan su hash con una en curso (ADR-0019 §1); la siguiente es `rate_limited`. */
const HASHES_WAITING = 4;
/**
 * Los plazos de cada petición a R2, como los del pool: conectar en 5 s y llegar a las cabeceras de
 * la respuesta en 10 s. Sin reintentos (`createS3Client`).
 */
const STORAGE_TIMEOUTS = { connectionTimeout: 5000, requestTimeout: 10_000 } as const;

let config;
try {
  config = loadApiConfig(process.env);
} catch (error) {
  if (!(error instanceof ApiConfigError)) {
    throw error;
  }
  errorLog({ event: 'api_config_error', variables: error.variables });
  process.exitCode = 2;
}

if (config !== undefined) {
  const pool = createPool(config.postgres, SERVICE_POOL_TIMEOUTS);
  // El error de una conexión inactiva del pool no tumba la API: la consulta siguiente falla con
  // él, y la petición responde postgres_unavailable.
  pool.on('error', () => undefined);
  const clock = () => Date.now();
  const readiness = createReadiness({
    check: () => migrationState(pool),
    intervalMs: READINESS_INTERVAL_MS,
    schedule: (run, ms) => {
      const timer = setTimeout(run, ms);
      return () => {
        clearTimeout(timer);
      };
    },
    log,
  });
  // El hasher y el generador de identificadores se comparten entre las cuentas y las sesiones: así
  // la cola de los hashes es una sola (ADR-0019 §1) y los UUIDv7 crecen siempre dentro del proceso.
  const hasher = createPasswordHasher({
    pepper: config.keys.passwordPepper,
    maxWaiting: HASHES_WAITING,
    randomBytes,
  });
  const newId = createUuidV7Generator({ now: clock, randomBytes });
  const limiter = createRateLimiter();
  const failures = createLoginFailureBuffer();
  const links = createAccountService({
    pool,
    environment: config.environment,
    origin: config.origin,
    keys: config.keys,
    hasher,
    commonPasswords: loadCommonPasswords(),
    clock,
    randomBytes,
    newId,
  });
  const preferences = createPreferenceService({ pool, clock, newId });
  const sessions = createSessionService({
    pool,
    keys: config.keys,
    hasher,
    clock,
    randomBytes,
    newId,
    limiter,
    failures,
  });
  // Las lecturas del sistema de datos, con su propio pool y `buoh_api_lectura` (ADR-0019 §8). Sin
  // su contraseña, sus rutas responden not_ready, y lo demás de la API no cambia.
  const readerPool = config.reader === null ? null : createReaderPool(config.reader);
  readerPool?.on('error', () => undefined);
  const data =
    readerPool === null
      ? null
      : createDataReader({ pool: readerPool, clock, environment: config.environment });
  // Las de R2, además con el token `api`: sin él, el gráfico y el catálogo responden not_ready.
  const storage = config.storage;
  const s3 =
    storage === null || readerPool === null ? null : createS3Client(storage, STORAGE_TIMEOUTS);
  const market =
    storage === null || readerPool === null || s3 === null
      ? null
      : createMarketDataReader({
          pool: readerPool,
          objects: storageObjects(s3, storage.bucket),
          clock,
        });
  // Las rutas del motor de investigación (ADR-0023 §5): la credencial con el pool de la API, y la
  // lista de datasets con el de lectura. Sin BUOH_API_MOTOR_IPS, en production ningún token vale.
  // Las listas de los resúmenes, de buoh-investigacion con el token api-investigacion (ADR-0023 §7):
  // sin él, el resumen responde not_ready. Cada lectura tiene el plazo de las de la captura.
  const researchS3 =
    config.researchStorage === null
      ? null
      : createS3Client(config.researchStorage, STORAGE_TIMEOUTS);
  const researchObjects =
    researchS3 === null || config.researchStorage === null
      ? null
      : new S3ObjectStore(researchS3, config.researchStorage.bucket, '', {
          readSignal: () => AbortSignal.timeout(STORAGE_READ_TIMEOUT_MS),
        });
  const schedule = (run: () => void, ms: number) => {
    const timer = setTimeout(run, ms);
    return () => {
      clearTimeout(timer);
    };
  };
  // Las lecturas del motor de señales en buoh_senales, con buoh_api_lectura (ADR-0026 §6; PR 5 de su
  // §13). Sin esa credencial, sus rutas responden not_ready, reanudar una versión también y la cola
  // no corre la deriva.
  const signals =
    readerPool === null ? null : createSignalsReader({ pool, reader: readerPool, clock });
  // La cola del proceso hijo (ADR-0019 §12; ADR-0025 §10). El hijo de los estadísticos recibe
  // solo el token api-investigacion, de solo lectura, y dónde está buoh-investigacion: sin él, los
  // estadísticos esperan en la cola.
  const researchStorage = config.researchStorage;
  const environment = config.environment;
  const queue = createEvaluationQueue({
    pool,
    clock,
    newId,
    log,
    isReady: () => readiness.isReady(),
    startStatistics:
      researchStorage === null
        ? null
        : (job) =>
            startChild({
              script: fileURLToPath(new URL('./estadisticos.js', import.meta.url)),
              env: {
                [STATISTICS_CHILD_VARIABLES.endpoint]: researchStorage.endpoint,
                [STATISTICS_CHILD_VARIABLES.region]: researchStorage.region,
                [STATISTICS_CHILD_VARIABLES.bucket]: researchStorage.bucket,
                [STATISTICS_CHILD_VARIABLES.accessKeyId]: researchStorage.accessKeyId,
                [STATISTICS_CHILD_VARIABLES.secretAccessKey]: researchStorage.secretAccessKey,
              },
              limits: STATISTICS_CHILD_LIMITS,
              message: job,
              onOomScoreAdjFailed: () => {
                log({ event: 'api_queue_oom_score_adj_failed' });
              },
            }),
    // La réplica (ADR-0025 §6): el padre lee los BacktestSpec de permanente/ con el token
    // api-investigacion y los datasets con buoh_api_lectura, y el hijo recibe solo el token api, de
    // solo lectura sobre buoh-captura, y dónde está. Sin alguno de los tres, las réplicas esperan.
    reviews:
      storage === null || readerPool === null || researchObjects === null
        ? null
        : {
            prepare: (ready) =>
              prepareReplica(ready, {
                objects: researchObjects,
                datasets: (ids) => readResearchDatasets(readerPool, environment, ids),
              }),
            start: (job) =>
              startChild({
                script: fileURLToPath(new URL('./replica.js', import.meta.url)),
                env: {
                  [REPLICA_CHILD_VARIABLES.endpoint]: storage.endpoint,
                  [REPLICA_CHILD_VARIABLES.region]: storage.region,
                  [REPLICA_CHILD_VARIABLES.bucket]: storage.bucket,
                  [REPLICA_CHILD_VARIABLES.accessKeyId]: storage.accessKeyId,
                  [REPLICA_CHILD_VARIABLES.secretAccessKey]: storage.secretAccessKey,
                },
                limits: REPLICA_CHILD_LIMITS,
                message: job,
                onOomScoreAdjFailed: () => {
                  log({ event: 'api_queue_oom_score_adj_failed' });
                },
              }),
          },
    // La prueba fuera de muestra (ADR-0025 §7): el padre lee los datasets con buoh_api_lectura, y
    // el hijo recibe, como el de la réplica, solo el token api y dónde está buoh-captura. Sin
    // alguno de los dos, las pruebas esperan.
    outOfSample:
      storage === null || readerPool === null
        ? null
        : {
            datasets: () => readResearchDatasets(readerPool, environment),
            start: (job) =>
              startChild({
                script: fileURLToPath(new URL('./fuera-de-muestra.js', import.meta.url)),
                env: {
                  [REPLICA_CHILD_VARIABLES.endpoint]: storage.endpoint,
                  [REPLICA_CHILD_VARIABLES.region]: storage.region,
                  [REPLICA_CHILD_VARIABLES.bucket]: storage.bucket,
                  [REPLICA_CHILD_VARIABLES.accessKeyId]: storage.accessKeyId,
                  [REPLICA_CHILD_VARIABLES.secretAccessKey]: storage.secretAccessKey,
                },
                limits: REPLICA_CHILD_LIMITS,
                message: job,
                onOomScoreAdjFailed: () => {
                  log({ event: 'api_queue_oom_score_adj_failed' });
                },
              }),
          },
    // La deriva de cada versión en shadow (ADR-0025 §9; ADR-0026 §7; PR 7b de su §13): el padre lee
    // la cadena y las posiciones del motor con buoh_api_lectura, y el hijo de la prueba diaria no
    // recibe ninguna credencial. La base de cada versión repite su validación en el hijo de la
    // réplica. Sin buoh_api_lectura, la cola no corre la deriva.
    drift:
      signals === null
        ? null
        : {
            sample: (versionId, cutoffUtc) => signals.driftSample(versionId, cutoffUtc),
            start: (job) =>
              startChild({
                script: fileURLToPath(new URL('./deriva.js', import.meta.url)),
                env: {},
                limits: DRIFT_CHILD_LIMITS,
                message: job,
                onOomScoreAdjFailed: () => {
                  log({ event: 'api_queue_oom_score_adj_failed' });
                },
              }),
          },
    schedule,
  });
  const research = createResearchService({
    pool,
    reader: readerPool,
    environment: config.environment,
    keys: config.keys,
    addresses: config.researchAddresses,
    clock,
    randomBytes,
    newId,
    limiter,
    rejections: createResearchRejectionBuffer(),
    objects: researchObjects,
    onSummarized: () => {
      queue.notify();
    },
  });
  // La exportación `out-api` de la web, junto a la API en el repositorio; `apps/web/out-api` desde
  // `apps/api/dist/cli/`. Sin ella, la API sirve solo JSON (el despliegue la compila, ADR-0019 §10).
  const web = loadWebAssets(fileURLToPath(new URL('../../../web/out-api/', import.meta.url)));
  const app = buildApp({
    log,
    now: () => performance.now(),
    requestId: () => randomUUID(),
    origin: config.origin,
    routes: apiRoutes({
      readiness,
      links,
      sessions,
      preferences,
      limiter,
      clock,
      data,
      market,
      research,
      strategies: createStrategyRegistry({
        pool,
        clock,
        newId,
        engine: signals,
      }),
      signals,
      laboratory: createResearchLaboratory({
        pool,
        reader: readerPool,
        environment: config.environment,
        objects: researchObjects,
        clock,
        log,
      }),
    }),
    rateLimit: (address) => limiter.requestWait(address, clock()),
    ...(web === null ? {} : { web }),
  });
  app.addHook('onClose', async () => {
    readiness.stop();
    await queue.stop().catch(() => undefined);
    await sessions.flushPendingFailures().catch(() => undefined);
    await research.flushPendingRejections().catch(() => undefined);
    await Promise.all([pool.end(), readerPool?.end()]);
    s3?.destroy();
    researchS3?.destroy();
  });
  readiness.start();
  queue.start();
  try {
    await serve({
      app,
      config,
      log,
      onSignal: signalsOf(process),
      setExitCode: (code) => {
        process.exitCode = code;
      },
    });
  } catch (error) {
    errorLog({ event: 'api_listen_failed', error: errorName(error) });
    process.exitCode = 1;
    await app.close().catch(() => undefined);
  }
}
