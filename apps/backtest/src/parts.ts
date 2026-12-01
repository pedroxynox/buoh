import { createHash } from 'node:crypto';
import { createGunzip } from 'node:zlib';

import {
  BATCH_MANIFEST_CORE_SCHEMA_VERSION,
  canonicalJson,
  contractOfferSchema,
  contractQuoteSchema,
  dataQualityIncidentSchema,
  datasetManifestSchema,
  isBatchManifestCore,
  marketCandleSchema,
  marketTickSchema,
  sha256Hex,
  sourceEventSchema,
  tradingSessionSchema,
  type ContractOffer,
  type ContractQuote,
  type DataQualityIncident,
  type DatasetManifest,
  type JsonValue,
  type LogicalArtifactRef,
  type MarketCandle,
  type MarketTick,
  type SourceEvent,
  type StorageObjectRef,
  type TradingSession,
} from '@buoh/contracts';
import {
  BATCH_SEGMENT_POLICY,
  batchRuleSetFor,
  CANONICALIZATION_VERSION,
  CONTRACT_SCHEMA_VERSION,
  ruleSetFor,
  SEGMENT_POLICY_VERSION,
} from '@buoh/domain';

import { BacktestError, fail } from './errors.js';

/**
 * La lectura por partes de ADR-0024 §8: el manifiesto de cada dataset, con su `dataset_id`
 * comprobado, y sus objetos de uno en uno, cada uno verificado por su hash físico antes de
 * descomprimirlo y descomprimido en flujo, línea a línea, con cada línea validada con su contrato
 * y, al final de la parte, su hash lógico y su número de registros. Los registros de una parte
 * solo salen cuando la parte entera está verificada, así que nada de una parte sin verificar entra
 * en un resultado (ADR-0020 §10).
 */

/** Un objeto no puede pasar de 32 MiB físicos (§8). */
export const PART_MAX_OBJECT_BYTES = 32 * 1024 * 1024;
/** Ni de los 64 MiB lógicos del replay (ADR-0020 §7). */
export const PART_MAX_LOGICAL_BYTES = 64 * 1024 * 1024;
/** Cada línea del NDJSON tiene 64 KiB como mucho (§8). */
export const PART_MAX_LINE_BYTES = 64 * 1024;
/** El documento del manifiesto, como en el replay y la publicación (`MAX_MANIFEST_DOCUMENT_BYTES`). */
export const MANIFEST_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Lo que lee el backtest: un objeto por su clave, con un tope de bytes. Lo cumplen el
 * almacenamiento de la API (`ObjectStore` de `@buoh/market-data-worker/lectura`) y la caché del
 * VPS. Un objeto que no está o pasa del tope rechaza con un error cuyo `reason` es `not_found` o
 * `too_large`, como `ObjectReadError`; cualquier otro error, como el almacenamiento caído, sale tal
 * cual, porque no dice nada de los datos.
 */
export interface ObjectReader {
  get(key: string, maxBytes: number): Promise<Uint8Array>;
}

/** El manifiesto de un dataset en el almacenamiento, como lo da la API (`ResearchDatasetManifest`). */
export interface DatasetManifestRef {
  readonly manifest_key: string;
  readonly manifest_document_sha256: string;
  readonly manifest_object_bytes_sha256: string;
}

/** Los registros de cada rol que lee el backtest, con su contrato. */
export interface RoleRecords {
  readonly contract_offers: ContractOffer;
  readonly contract_quotes: ContractQuote;
  readonly market_candles: MarketCandle;
  readonly normalized_ticks: MarketTick;
  readonly quality_incidents: DataQualityIncident;
  readonly source_events: SourceEvent;
  readonly trading_sessions: TradingSession;
}

export type ReadableRole = keyof RoleRecords;

interface RecordSchema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

const ROLE_SCHEMAS: { readonly [R in ReadableRole]: RecordSchema<RoleRecords[R]> } = {
  contract_offers: contractOfferSchema,
  contract_quotes: contractQuoteSchema,
  market_candles: marketCandleSchema,
  normalized_ticks: marketTickSchema,
  quality_incidents: dataQualityIncidentSchema,
  source_events: sourceEventSchema,
  trading_sessions: tradingSessionSchema,
};

/**
 * De un dataset de la captura solo se leen sus `source_events`, nunca `normalized_ticks`, cuyas
 * marcas son las del dataset derivado desde el estado vacío (§2 y §8), y sus incidencias, que solo
 * se cuentan para las métricas (§10; precisión del PR 4c de §12); de uno de los lotes, sus
 * registros normalizados y sus incidencias.
 */
const LIVE_ROLES: readonly ReadableRole[] = ['source_events', 'quality_incidents'];
const BATCH_ROLES: readonly ReadableRole[] = [
  'contract_offers',
  'contract_quotes',
  'market_candles',
  'normalized_ticks',
  'quality_incidents',
  'trading_sessions',
];

/** Una parte verificada: su artefacto, su índice en el dataset y sus registros, en su orden. */
export interface DatasetPart<T> {
  readonly artifact_id: string;
  readonly segment_index: number;
  readonly records: readonly T[];
}

function isMissingOrTooLarge(error: unknown): error is { readonly reason: string } {
  if (typeof error !== 'object' || error === null || !('reason' in error)) {
    return false;
  }
  const { reason } = error;
  return reason === 'not_found' || reason === 'too_large';
}

/** La clave de un objeto: la ruta de su URI, que termina en su SHA-256 (`sha256/<hex>`). */
function keyOf(object: StorageObjectRef): string {
  const match = /^s3:\/\/[^/]+\/(.+)$/u.exec(object.uri);
  const key = match?.[1];
  const segments = key?.split('/') ?? [];
  if (
    key === undefined ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..') ||
    segments.at(-2) !== 'sha256' ||
    segments.at(-1) !== object.object_bytes_sha256
  ) {
    fail('part_integrity_failed', 'El objeto no está en su SHA-256.', {
      artifact_id: object.artifact_id,
    });
  }
  return key;
}

/** Los bytes físicos de un objeto, comprobados por su tamaño y su SHA-256 antes de usarlos. */
async function physicalBytes(reader: ObjectReader, object: StorageObjectRef): Promise<Uint8Array> {
  const details = { artifact_id: object.artifact_id };
  if (object.size_bytes > PART_MAX_OBJECT_BYTES) {
    fail('part_too_large', 'El objeto pasa de 32 MiB.', details);
  }
  const key = keyOf(object);
  let bytes: Uint8Array;
  try {
    bytes = await reader.get(key, object.size_bytes);
  } catch (error) {
    if (isMissingOrTooLarge(error)) {
      fail('part_integrity_failed', 'El objeto no está o no tiene su tamaño.', details, error);
    }
    throw error;
  }
  if (bytes.byteLength !== object.size_bytes || sha256Hex(bytes) !== object.object_bytes_sha256) {
    fail('part_integrity_failed', 'El objeto no es el de su SHA-256.', details);
  }
  return bytes;
}

/**
 * Los bytes lógicos de un objeto: los mismos, en un trozo, si no está comprimido, o los del gzip
 * descomprimido en flujo, en trozos de 64 KiB como mucho. Un gzip roto, o cualquier otro error al
 * descomprimirlo, es `part_integrity_failed`; un `BacktestError` de `onChunk` sale tal cual.
 */
async function eachLogicalChunk(
  bytes: Uint8Array,
  compression: StorageObjectRef['compression'],
  artifactId: string,
  onChunk: (chunk: Buffer) => void,
): Promise<void> {
  if (compression === 'none') {
    onChunk(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    return;
  }
  const gunzip = createGunzip({ chunkSize: PART_MAX_LINE_BYTES });
  gunzip.end(bytes);
  try {
    for await (const chunk of gunzip) {
      onChunk(chunk as Buffer);
    }
  } catch (error) {
    gunzip.destroy();
    if (error instanceof BacktestError) {
      throw error;
    }
    fail('part_integrity_failed', 'El gzip no se descomprime.', { artifact_id: artifactId }, error);
  }
}

interface LogicalSummary {
  readonly lines: number;
  readonly sha256: string;
}

/**
 * Descomprime en flujo y da cada línea, sin su salto, con 64 KiB por línea y 64 MiB en total como
 * mucho. El texto termina con un salto de línea, o no tiene ninguno si está vacío.
 */
async function decodeLines(
  bytes: Uint8Array,
  compression: StorageObjectRef['compression'],
  artifactId: string,
  onLine: (line: string) => void,
): Promise<LogicalSummary> {
  const details = { artifact_id: artifactId };
  const hash = createHash('sha256');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let total = 0;
  let lines = 0;
  let pending: Buffer[] = [];
  let pendingBytes = 0;

  const take = (chunk: Buffer) => {
    total += chunk.byteLength;
    if (total > PART_MAX_LOGICAL_BYTES) {
      fail('part_too_large', 'La parte pasa de 64 MiB al descomprimirla.', details);
    }
    hash.update(chunk);
    let start = 0;
    for (let end = chunk.indexOf(0x0a, start); end !== -1; end = chunk.indexOf(0x0a, start)) {
      const piece = chunk.subarray(start, end);
      if (pendingBytes + piece.byteLength > PART_MAX_LINE_BYTES) {
        fail('part_integrity_failed', 'Una línea pasa de 64 KiB.', details);
      }
      const line = pending.length === 0 ? piece : Buffer.concat([...pending, piece]);
      pending = [];
      pendingBytes = 0;
      let text: string;
      try {
        text = decoder.decode(line);
      } catch (error) {
        fail('part_integrity_failed', 'Una línea no es UTF-8.', details, error);
      }
      onLine(text);
      lines += 1;
      start = end + 1;
    }
    if (start < chunk.byteLength) {
      pendingBytes += chunk.byteLength - start;
      if (pendingBytes > PART_MAX_LINE_BYTES) {
        fail('part_integrity_failed', 'Una línea pasa de 64 KiB.', details);
      }
      pending.push(Buffer.from(chunk.subarray(start)));
    }
  };

  await eachLogicalChunk(bytes, compression, artifactId, take);
  if (pendingBytes > 0) {
    fail('part_integrity_failed', 'El NDJSON no termina con un salto de línea.', details);
  }
  return { lines, sha256: hash.digest('hex') };
}

/** Una línea del NDJSON: JSON en JCS, como la escribe la publicación. */
function canonicalValue(line: string, artifactId: string, index: number): unknown {
  let value: unknown;
  let canonical: string;
  try {
    value = JSON.parse(line);
    // Un número que no cabe en binario64, como 1e400, no tiene JCS.
    canonical = canonicalJson(value as JsonValue);
  } catch (error) {
    fail(
      'part_integrity_failed',
      'Una línea no es JSON en JCS.',
      { artifact_id: artifactId, index },
      error,
    );
  }
  if (canonical !== line) {
    fail('part_integrity_failed', 'Una línea no está en JCS.', { artifact_id: artifactId, index });
  }
  return value;
}

/**
 * Una parte de un rol, verificada entera: sus bytes físicos, sus líneas en JCS con su contrato y,
 * al final, su hash lógico y su número de registros, los de su artefacto en el manifiesto.
 */
export async function readPart<R extends ReadableRole>(
  reader: ObjectReader,
  object: StorageObjectRef,
  artifact: LogicalArtifactRef,
  role: R,
): Promise<DatasetPart<RoleRecords[R]>> {
  if (object.artifact_id !== artifact.artifact_id || artifact.role !== role) {
    throw new TypeError(`El objeto no es el de ${artifact.artifact_id}.`);
  }
  const details = { artifact_id: artifact.artifact_id };
  const bytes = await physicalBytes(reader, object);
  const schema = ROLE_SCHEMAS[role];
  const records: RoleRecords[R][] = [];
  const summary = await decodeLines(bytes, object.compression, artifact.artifact_id, (line) => {
    const parsed = schema.safeParse(canonicalValue(line, artifact.artifact_id, records.length));
    if (!parsed.success) {
      fail('part_integrity_failed', 'Una línea no cumple su contrato.', {
        ...details,
        index: records.length,
      });
    }
    records.push(parsed.data);
  });
  if (
    summary.lines !== artifact.record_count ||
    summary.sha256 !== artifact.logical_content_sha256 ||
    summary.sha256 !== object.logical_content_sha256
  ) {
    fail('part_integrity_failed', 'La parte no tiene su hash lógico o su número de registros.', {
      ...details,
      record_count: summary.lines,
    });
  }
  return { artifact_id: artifact.artifact_id, records, segment_index: artifact.segment_index };
}

/**
 * Las partes de un rol de un dataset, de una en una y en su orden, cada una verificada antes de
 * salir. De un dataset de la captura solo se leen sus `source_events`.
 */
export async function* readParts<R extends ReadableRole>(
  reader: ObjectReader,
  manifest: DatasetManifest,
  role: R,
): AsyncGenerator<DatasetPart<RoleRecords[R]>> {
  const roles = isBatchManifestCore(manifest.manifest_core) ? BATCH_ROLES : LIVE_ROLES;
  if (!roles.includes(role)) {
    throw new TypeError(`El backtest no lee ${role} de este dataset.`);
  }
  const objects = new Map(manifest.storage_objects.map((object) => [object.artifact_id, object]));
  for (const artifact of manifest.manifest_core.logical_artifacts) {
    if (artifact.role !== role) {
      continue;
    }
    const object = objects.get(artifact.artifact_id);
    if (object === undefined) {
      fail('part_integrity_failed', 'Falta el objeto de un artefacto.', {
        artifact_id: artifact.artifact_id,
      });
    }
    yield await readPart(reader, object, artifact, role);
  }
}

/**
 * El esquema de fuente o el perfil de calidad de un dataset, verificado: sus bytes físicos y, como
 * en el replay, el SHA-256 del JCS de su documento, que es su hash lógico.
 */
export async function readDocument(
  reader: ObjectReader,
  manifest: DatasetManifest,
  role: 'quality_profile' | 'source_schema',
): Promise<Uint8Array> {
  const object = manifest.storage_objects.find((item) => item.role === role);
  if (object === undefined) {
    fail('part_integrity_failed', `Falta el objeto de ${role}.`);
  }
  const details = { artifact_id: object.artifact_id };
  const bytes = await physicalBytes(reader, object);
  // El documento no es NDJSON: se descomprime entero, con el tope lógico.
  const chunks: Buffer[] = [];
  let total = 0;
  await eachLogicalChunk(bytes, object.compression, object.artifact_id, (chunk) => {
    total += chunk.byteLength;
    if (total > PART_MAX_LOGICAL_BYTES) {
      fail('part_too_large', 'El documento pasa de 64 MiB.', details);
    }
    chunks.push(Buffer.from(chunk));
  });
  const logical = Buffer.concat(chunks);
  let digest: string;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(logical);
    digest = sha256Hex(canonicalJson(JSON.parse(text) as JsonValue));
  } catch (error) {
    fail('part_integrity_failed', `${role} no es JSON.`, details, error);
  }
  if (digest !== object.logical_content_sha256) {
    fail('part_integrity_failed', `${role} no tiene su hash lógico.`, details);
  }
  return logical;
}

/**
 * Las versiones que el backtest no conoce, como las que exige el replay, también en su
 * recomputación: un core 1.0.0 de la captura con sus reglas en vivo o un core 1.1.0 de los lotes
 * con las suyas, sus contratos en las versiones que leen sus esquemas, y el esquema de incidencias,
 * el normalizador y la segmentación de sus reglas.
 */
function unsupportedVersions(manifest: DatasetManifest): string[] {
  const core = manifest.manifest_core;
  const batch = isBatchManifestCore(core);
  const fields: [string, string | undefined, string][] = [
    ['canonicalization_version', core.canonicalization_version, CANONICALIZATION_VERSION],
    [
      'condition_event_schema_version',
      core.condition_event_schema_version,
      CONTRACT_SCHEMA_VERSION,
    ],
    ['manifest.schema_version', manifest.schema_version, CONTRACT_SCHEMA_VERSION],
    [
      'market_tick_schema_version',
      core.market_tick_schema_version,
      batch ? '1.1.0' : CONTRACT_SCHEMA_VERSION,
    ],
    [
      'schema_version',
      core.schema_version,
      batch ? BATCH_MANIFEST_CORE_SCHEMA_VERSION : CONTRACT_SCHEMA_VERSION,
    ],
    ['source_event_schema_version', core.source_event_schema_version, CONTRACT_SCHEMA_VERSION],
    ...(batch
      ? ([
          ['contract_offer_schema_version', core.contract_offer_schema_version, '1.0.0'],
          ['contract_quote_schema_version', core.contract_quote_schema_version, '1.0.0'],
          ['market_candle_schema_version', core.market_candle_schema_version, '1.0.0'],
          ['trading_session_schema_version', core.trading_session_schema_version, '1.0.0'],
        ] satisfies [string, string | undefined, string][])
      : []),
  ];
  const mismatches = fields
    .filter(([, declared, implemented]) => declared !== implemented)
    .map(([field]) => field);
  const rules = batch
    ? batchRuleSetFor(core.quality_rule_version)
    : ruleSetFor(core.quality_rule_version);
  // Cada conjunto de reglas emite un solo esquema de incidencias, que es uno de los conocidos.
  if (rules?.incident_schema_version !== core.incident_schema_version) {
    mismatches.push('quality_rule_version');
  }
  if (rules !== null && rules.normalizer_version !== core.normalizer_version) {
    mismatches.push('normalizer_version');
  }
  // Los logs de los lotes se segmentan con la política 2.0.0; los de la captura, con la 1.0.0.
  const policy = batch ? BATCH_SEGMENT_POLICY.version : SEGMENT_POLICY_VERSION;
  if (core.segment_policy_version !== policy) {
    mismatches.push('segment_policy_version');
  }
  return mismatches.sort();
}

/**
 * El manifiesto de un dataset, comprobado: sus bytes con el SHA-256 de la API, su documento en JCS
 * con el suyo, su contrato, su `dataset_id` y sus versiones (§7 y §8).
 */
export async function readDatasetManifest(
  reader: ObjectReader,
  dataset: { readonly dataset_id: string; readonly manifest: DatasetManifestRef },
): Promise<DatasetManifest> {
  const details = { dataset_id: dataset.dataset_id };
  let bytes: Uint8Array;
  try {
    bytes = await reader.get(dataset.manifest.manifest_key, MANIFEST_MAX_BYTES);
  } catch (error) {
    if (isMissingOrTooLarge(error)) {
      fail(
        error.reason === 'too_large' ? 'part_too_large' : 'part_integrity_failed',
        'El manifiesto no está o pasa de 16 MiB.',
        details,
        error,
      );
    }
    throw error;
  }
  const digest = sha256Hex(bytes);
  if (
    digest !== dataset.manifest.manifest_object_bytes_sha256 ||
    digest !== dataset.manifest.manifest_document_sha256
  ) {
    fail('part_integrity_failed', 'El manifiesto no es el de su SHA-256.', details);
  }
  let value: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    value = JSON.parse(text);
    if (canonicalJson(value as JsonValue) !== text) {
      fail('part_integrity_failed', 'El manifiesto no está en JCS.', details);
    }
  } catch (error) {
    if (error instanceof BacktestError) {
      throw error;
    }
    fail('part_integrity_failed', 'El manifiesto no es JSON.', details, error);
  }
  const parsed = datasetManifestSchema.safeParse(value);
  if (!parsed.success || parsed.data.dataset_id !== dataset.dataset_id) {
    fail('part_integrity_failed', 'El manifiesto no es el de su dataset.', details);
  }
  const unsupported = unsupportedVersions(parsed.data);
  if (unsupported.length > 0) {
    fail('version_unsupported', `Versiones que el backtest no conoce: ${unsupported.join(', ')}.`, {
      ...details,
    });
  }
  return parsed.data;
}
