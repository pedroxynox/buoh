/**
 * Punto de entrada de @buoh/domain: lógica pura de Fase 1, sin red, reloj ni almacenamiento.
 * Normaliza frames crudos, aplica las reglas de calidad, arma la publicación de un dataset y deriva
 * la salud. Desde F2.1 también deriva en pliegue el estado vivo y su punto de control (ADR-0017).
 * El worker (apps/market-data-worker) le pasa los datos y guarda lo que devuelve.
 */
export {
  BATCH_HISTORY_RULE_SET,
  BATCH_RULE_SET,
  BATCH_RULE_SETS,
  BATCH_SCHEDULES_RULE_SET,
  batchRuleSetFor,
  compareBatchRecords,
  CONTRACTS_FOR_FIELDS_NOT_IN_RELEASE,
  deriveBatchInvalidIncident,
  deriveContractOffer,
  deriveContractQuote,
  deriveTradingSessions,
  relaxContractsForResponseSchema,
  type BatchConversion,
  type BatchInvalidReason,
  type BatchResponseSchema,
  type BatchRuleSet,
} from './batch-rules.js';
export {
  BATCH_SOURCE_SCHEMA_OPERATIONS,
  batchSourceSchemaBytes,
  buildBatchDatasetPublication,
  createBatchLogConfig,
  type BatchDatasetPublication,
  type BatchPublicationInput,
  type BatchSourceSchemaOperation,
} from './batch-publication.js';
export {
  deriveBatchLog,
  deriveHistoryDownloadTicks,
  deriveMarketCandles,
  type BatchLogConfig,
  type DerivedBatchLog,
} from './batch-series.js';
export {
  CATALOG_FIELDS_NO_LONGER_SENT,
  createCatalogResponseSchema,
  deriveCatalogSnapshot,
  exactDecimalOfLexeme,
  LIVE_CATALOG_NORMALIZER_VERSION,
  relaxCatalogResponseSchema,
  type CatalogConversionResult,
  type CatalogNormalizerVersion,
  type CatalogResponseSchema,
} from './catalog.js';
export {
  CONDITION_HEALTH,
  deriveHealthReport,
  deriveLiveHealthReport,
  unobservedHealthReport,
  type HealthInput,
  type HealthLogFacts,
  type LiveHealthInput,
} from './health.js';
export { readHistoryTicks, type HistoryPageRange, type HistoryTick } from './history-ticks.js';
export {
  JsonLexemeError,
  parseJsonPreservingNumbers,
  toPlainJson,
  type JsonNode,
} from './json-lexeme.js';
export {
  canonicalQuoteDecimal,
  isEpochSecondsLexeme,
  isPipSizeLexeme,
  normalizeRawFrame,
  pipSizeFromNumberLexeme,
  SymbolAttributionError,
  type InvalidFrameReason,
  type NormalizationResult,
  type QuoteDecimalResult,
  type UnflaggedTick,
} from './normalizer.js';
export {
  CANONICALIZATION_VERSION,
  CONTRACT_SCHEMA_VERSION,
  createPipelineProfile,
  derivationThresholds,
  NORMALIZER_VERSION,
  publicationThresholds,
  QUALITY_RULE_VERSION,
  qualityProfileSchema,
  RULE_SETS,
  ruleSetFor,
  SEGMENT_POLICY_VERSION,
  type PipelineProfile,
  type PipelineProfileInput,
  type ProfilePurpose,
  type QualityProfile,
  type RuleSet,
} from './profile.js';
export {
  buildDatasetPublication,
  MEDIA_TYPES,
  type DatasetPublication,
  type EncodedObject,
  type ObjectEncoder,
  type PublicationInput,
} from './publication.js';
export {
  DERIVABLE_INCIDENT_SEVERITY,
  deriveMarketData,
  RESOLUTION_REASONS,
  type DerivedMarketData,
  type PendingGap,
} from './quality.js';
export {
  buildLiveDerivationCheckpoint,
  emptyLiveDerivationState,
  foldLiveDerivation,
  liveCheckpointDigests,
  liveCheckpointVersions,
  liveDerivationView,
  type LiveDerivationView,
} from './live-derivation.js';
export {
  DATA_VIEW_RETENTION_LIMIT,
  DATA_VIEW_UNUSED_FLAGS,
  DATA_VIEW_VERSION,
  DataView,
  emptyDataViewState,
  type DataViewEvent,
  type DataViewGapBefore,
  type DataViewHealth,
  type DataViewPlace,
  type DataViewRetention,
  type DataViewState,
  type DataViewSymbolState,
  type DataViewTick,
  type DataViewTickFlag,
  type DataViewUnusedFlag,
} from './data-view.js';
export {
  appendSegmentStats,
  BATCH_SEGMENT_POLICY,
  EMPTY_SEGMENT_STATS,
  evaluateSegmentRotation,
  SEGMENT_POLICY,
  sourceEventLine,
  sourceEventTime,
  type SegmentCloseReason,
  type SegmentPolicy,
  type SegmentStats,
} from './segment-policy.js';
export {
  checkRequestedResponse,
  deriveRequestedResponseIncident,
  type RequestedResponseInvalidReason,
} from './requested-response.js';
export { canonicalJsonBytes, ndjsonBytes, prettyCanonicalJson, utf8 } from './serialization.js';
export {
  compileSourceSchema,
  DRAFT_04_ANNOTATIONS,
  SOURCE_SCHEMA_DIALECTS,
  sourceSchemaDialect,
  type SourceSchemaDialect,
} from './source-schema.js';
export {
  evaluateSourceLimit,
  SOURCE_LIMITS,
  type SourceLimitViolation,
  type SourceResource,
} from './source-limits.js';
export {
  ingestSyntheticStimuli,
  parseSyntheticStimuli,
  type PersistenceFailureOutcome,
  type SyntheticIngestionResult,
  type SyntheticStimulus,
} from './synthetic-ingestion.js';
