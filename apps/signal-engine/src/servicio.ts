/**
 * El servicio del motor (ADR-0026 §2 y §5; precisión del PR 3b1 de su §13), por la ruta
 * `@buoh/signal-engine/servicio`: la lectura de la captura en PostgreSQL y R2, las tablas de
 * `buoh_senales`, el bloqueo `buoh:senales` y el bucle que se lo da al núcleo; desde el PR 3b2,
 * también el registro de estrategias, el arranque de cada versión, los logs de los lotes y la
 * configuración del servicio, cuya entrada es `cli/senales.ts`. Va aparte del núcleo
 * (`index.ts`), que no carga ningún cliente. Esta ruta carga los de PostgreSQL y R2, y ninguno de
 * WebSocket ni de bróker, ni `node:child_process`: `test/no-network.test.ts` lo comprueba sobre el
 * JavaScript compilado.
 */
export { BATCH_INTERVAL_MS, BatchFeed, type BatchFeedDeps } from './batches.js';
export {
  isShadowBatchSequence,
  LogCapture,
  SHADOW_BATCH_SEQUENCES,
  type CaptureSource,
  type IndexCursor,
  type IndexRow,
  type LogCaptureInput,
  type LogObjects,
  type LogSource,
  type ShadowBatchSequence,
} from './capture.js';
export {
  connectionOptions,
  createSignalsPool,
  loadSignalsConfig,
  POSTGRES_SSL_MODES,
  postgresSslOption,
  SIGNALS_ENVIRONMENTS,
  SignalsConfigError,
  type PostgresSslMode,
  type SignalsConfig,
  type SignalsEnvironment,
} from './config.js';
export { PostgresDatasetCatalog, type DatasetCatalog, type PublishedDataset } from './datasets.js';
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
  actionOf,
  checkActivation,
  PostgresStrategyRegistry,
  type ActivationRejection,
  type ActivationSource,
  type LifecycleEvent,
  type RegistryAction,
  type RegistryVersion,
  type StoredEvidence,
  type StrategyRegistry,
} from './registry.js';
export {
  onceAMinute,
  REGISTRY_INTERVAL_MS,
  RegistrySync,
  ShadowRunner,
  type RegistrySyncDeps,
  type ShadowRunnerDeps,
} from './runner.js';
export {
  decisionsReplayCommand,
  parseReplayArgs,
  ReplayUsageError,
  type ReplayCommandDeps,
  type ReplayRequest,
} from './replay-command.js';
export { PostgresReplaySource } from './replay-source.js';
export {
  replayDecisions,
  replayVersion,
  type Counts,
  type DecisionsReplayReport,
  type DivergenceReason,
  type RecordedVersion,
  type ReplayDeps,
  type ReplayReason,
  type ReplaySource,
  type VersionReplay,
} from './replay.js';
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
export {
  BATCH_MARGIN_MS,
  WarmupError,
  WarmupReader,
  type Warmup,
  type WarmupDeps,
  type WarmupErrorCode,
  type WarmupPoint,
} from './warmup.js';
