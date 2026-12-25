/**
 * El servicio del motor (ADR-0026 §2 y §5; precisión del PR 3b1 de su §13), por la ruta
 * `@buoh/signal-engine/servicio`: la lectura de la captura en PostgreSQL y R2, las tablas de
 * `buoh_senales`, el bloqueo `buoh:senales` y el bucle que se lo da al núcleo. Va aparte del núcleo
 * (`index.ts`), que no carga ningún cliente. Esta ruta carga los de PostgreSQL y R2, y ninguno de
 * WebSocket ni de bróker, ni `node:child_process`: `test/no-network.test.ts` lo comprueba sobre el
 * JavaScript compilado.
 */
export {
  LogCapture,
  type CaptureSource,
  type IndexCursor,
  type IndexRow,
  type LogCaptureInput,
  type LogObjects,
} from './capture.js';
export {
  SHADOW_LOCK_HEARTBEAT_MS,
  SHADOW_LOCK_NAME,
  SHADOW_LOCK_QUERY_TIMEOUT_MS,
  SHADOW_LOCK_RETRY_MS,
  ShadowLock,
  shadowLockKey,
  type ShadowLockInput,
} from './lock.js';
export {
  ACTIVE_LOG_CHECK_MS,
  ALERT_REPEAT_MS,
  INDEX_PAGE_ROWS,
  POLL_INTERVAL_MS,
  READ_CONCURRENCY,
  ShadowService,
  WriteFailedError,
  type ServiceAlert,
  type ShadowServiceDeps,
} from './service.js';
export {
  PostgresSignalStore,
  SIGNALS_SCHEMA,
  snapshotJcs,
  type SignalStore,
  type SignalWrite,
  type StoredRows,
  type StoredState,
  type WrittenRow,
} from './store.js';
