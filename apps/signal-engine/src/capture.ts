import { createBatchLogConfig, type BatchLogConfig, type PipelineProfile } from '@buoh/domain';
import {
  BATCH_QUOTES_SEQUENCE,
  BATCH_SCHEDULES_SEQUENCE,
  batchLogConfigOptions,
  batchLogProfileVersion,
  checkStoredCheckpoint,
  contentKey,
  createDerivLogProfile,
  DERIV_SCHEMA_RELEASE,
  DERIV_SOURCE,
  findActiveLog,
  listCaptureLogs,
  liveCheckpointVersionsSha256,
  liveSequenceOf,
  logLocation,
  ObjectReadError,
  PostgresSourceLogStore,
  readLogQualityProfile,
  readStoredBatchSourceSchema,
  readStoredSourceSchema,
  type BatchProfileKind,
  type ExpectedSchemaArchive,
  type LogLocation,
  type ObjectStore,
  type SizedRead,
} from '@buoh/market-data-worker/lectura';
import type { Pool } from 'pg';

import type { ClosedSegmentRead, LogEventRead } from './sequence.js';

/**
 * Lo que el motor lee de la captura (ADR-0026 §2; precisión del PR 3b1 de su §13): el log activo de
 * cada secuencia en vivo, el perfil de cada log, las filas de `source_event_index` posteriores a la
 * última aplicada, cada segmento cerrado con su punto de control y el objeto de cada evento, con una
 * sola petición `GetObject`. Solo lee: con el rol del motor, que no puede escribir los logs. Desde el
 * PR 3b2 lee también los logs de los lotes de los horarios y de las cotizaciones, con sus reglas
 * (`batchConfig`), y qué logs tiene cada secuencia (`logs`), para el arranque de cada versión.
 */

/** Las secuencias de los lotes que lee el motor (ADR-0026 §2), con la clase de su perfil. */
export const SHADOW_BATCH_SEQUENCES = ['lotes_horarios', 'lotes_cotizaciones'] as const;
export type ShadowBatchSequence = (typeof SHADOW_BATCH_SEQUENCES)[number];

const BATCH_KINDS: Readonly<Record<ShadowBatchSequence, BatchProfileKind>> = {
  lotes_cotizaciones: 'quotes',
  lotes_horarios: 'schedules',
};

export function isShadowBatchSequence(sequence: string): sequence is ShadowBatchSequence {
  return (SHADOW_BATCH_SEQUENCES as readonly string[]).includes(sequence);
}

/** Una fila de `source_event_index`, con el log de su secuencia. */
export interface IndexRow {
  readonly log_number: number;
  readonly segment_index: number;
  readonly position: number;
  readonly event_id: string;
  readonly byte_length: number;
  readonly object_sha256: string;
}

/** Dónde va la última fila aplicada de un log, o `null` antes de la primera. */
export type IndexCursor = { readonly segment_index: number; readonly position: number } | null;

export interface CaptureSource {
  /** El número del log activo de la secuencia (ADR-0018 §6), o `null` si no hay ninguno. */
  activeLog(sequence: string, nowMs: number): Promise<number | null>;
  /**
   * El perfil con el que se deriva el log (ADR-0020 §4), o `null` si `ingest` todavía no guardó en
   * él el esquema de fuente de la release. Rechaza si el log tiene otro esquema o un perfil que este
   * código no arma: la secuencia no avanza, y sus versiones se detienen por datos viejos.
   */
  profile(sequence: string, logNumber: number): Promise<PipelineProfile | null>;
  /** Como mucho `limit` filas del log posteriores a `after`, en el orden del índice. */
  rowsAfter(
    sequence: string,
    logNumber: number,
    after: IndexCursor,
    limit: number,
  ): Promise<readonly IndexRow[]>;
  /**
   * El segmento cerrado del log, con su punto de control si lo hay con las versiones del perfil y
   * pasa las comprobaciones de ADR-0017 §6, o `null` si el segmento no está cerrado.
   */
  closedSegment(
    sequence: string,
    logNumber: number,
    segmentIndex: number,
    profile: PipelineProfile,
  ): Promise<ClosedSegmentRead | null>;
  /**
   * El objeto del evento de la fila, con una petición: `bytes` es `null` si su tamaño no es el de la
   * fila o si no está.
   */
  readEvent(sequence: string, row: IndexRow): Promise<LogEventRead>;
}

/** Lo que lee además el motor para los lotes y el arranque de cada versión (PR 3b2). */
export interface LogSource extends CaptureSource {
  /**
   * Las reglas de los lotes de un log de los horarios o de las cotizaciones (ADR-0021 §4), con el
   * esquema de fuente que guardó en él el paso de los lotes, o `null` si todavía no lo guardó. Son
   * las de la versión del perfil de su fila: en los horarios, las 4.0.0 del v1 o las 6.0.0 del v2
   * (precisión del PR del catálogo de los horarios en ADR-0012 §7). Rechaza si el log tiene un perfil
   * que este código no arma para su secuencia u otro esquema que el de su release.
   */
  batchConfig(sequence: ShadowBatchSequence, logNumber: number): Promise<BatchLogConfig | null>;
  /** Los números de los logs de la secuencia que se pueden leer, en orden. */
  logs(sequence: string): Promise<readonly number[]>;
}

/** El almacén de los objetos de un log, que lee cada evento con una petición. */
export type LogObjects = Pick<ObjectStore, 'get'> & {
  getSized(key: string, byteLength: number): Promise<SizedRead>;
};

export interface LogCaptureInput {
  /** El pool del rol de solo lectura, cuyo `search_path` no lleva el esquema de ningún log. */
  readonly pool: Pool;
  /** Los objetos del log bajo su prefijo en el bucket de la captura. */
  readonly objects: (log: LogLocation) => LogObjects;
  /** La release fijada de Deriv; sin ella, la del código. */
  readonly release?: ExpectedSchemaArchive;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** La captura de producción: PostgreSQL con el rol del motor y R2 con su token de solo lectura. */
export class LogCapture implements LogSource {
  readonly #pool: Pool;
  readonly #objectsOf: (log: LogLocation) => LogObjects;
  readonly #release: ExpectedSchemaArchive;
  readonly #objects = new Map<string, LogObjects>();
  readonly #profiles = new Map<string, PipelineProfile>();
  readonly #configs = new Map<string, BatchLogConfig>();

  constructor(input: LogCaptureInput) {
    this.#pool = input.pool;
    this.#objectsOf = input.objects;
    this.#release = input.release ?? DERIV_SCHEMA_RELEASE;
  }

  async activeLog(sequence: string, nowMs: number): Promise<number | null> {
    const found = await findActiveLog(this.#pool, {
      now: () => iso(nowMs),
      sequence: sequenceOf(sequence),
      source: DERIV_SOURCE,
    });
    return found?.number ?? null;
  }

  async profile(sequence: string, logNumber: number): Promise<PipelineProfile | null> {
    if (isShadowBatchSequence(sequence)) {
      throw new TypeError('Un log de los lotes no tiene perfil de la captura en vivo.');
    }
    const location = locationOf(sequence, logNumber);
    const known = this.#profiles.get(location.schema);
    if (known !== undefined) {
      return known;
    }
    const stored = await readStoredSourceSchema(this.objects(location), this.#release);
    switch (stored.status) {
      case 'missing':
        return null;
      case 'mismatch':
        throw new TypeError(
          `El log ${location.schema} no tiene el esquema de fuente de la release.`,
        );
      case 'found': {
        const profile = createDerivLogProfile({
          row: await readLogQualityProfile(this.#pool, location.schema),
          source_schema_bytes: stored.bytes,
          source_schema_release: this.#release.release,
          symbol: sequence,
        });
        this.#profiles.set(location.schema, profile);
        return profile;
      }
    }
    throw new TypeError('El esquema de fuente guardado tiene un estado desconocido.');
  }

  async batchConfig(
    sequence: ShadowBatchSequence,
    logNumber: number,
  ): Promise<BatchLogConfig | null> {
    const location = locationOf(sequence, logNumber);
    const known = this.#configs.get(location.schema);
    if (known !== undefined) {
      return known;
    }
    const kind = BATCH_KINDS[sequence];
    const row = await readLogQualityProfile(this.#pool, location.schema);
    if (row === null) {
      // El paso de los lotes todavía no preparó el log.
      return null;
    }
    const version = batchLogProfileVersion(row, kind);
    if (version === null) {
      throw new TypeError(`El log ${location.schema} no tiene el perfil de sus lotes.`);
    }
    const stored = await readStoredBatchSourceSchema(this.objects(location), this.#release);
    switch (stored.status) {
      case 'missing':
        return null;
      case 'mismatch':
        throw new TypeError(
          `El log ${location.schema} no tiene el esquema de fuente de la release.`,
        );
      case 'found': {
        const config = createBatchLogConfig({
          ...batchLogConfigOptions(kind, version),
          source_schema_bytes: stored.bytes,
          source_schema_release: this.#release.release,
        });
        this.#configs.set(location.schema, config);
        return config;
      }
    }
    throw new TypeError('El esquema de fuente guardado tiene un estado desconocido.');
  }

  async logs(sequence: string): Promise<readonly number[]> {
    const logs = await listCaptureLogs(this.#pool, DERIV_SOURCE, sequenceOf(sequence));
    return logs.filter((log) => log.readable).map((log) => log.location.number);
  }

  async rowsAfter(
    sequence: string,
    logNumber: number,
    after: IndexCursor,
    limit: number,
  ): Promise<readonly IndexRow[]> {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new TypeError('El tope de filas es un entero positivo.');
    }
    const location = locationOf(sequence, logNumber);
    // El nombre del esquema sale de `logLocation`: solo minúsculas, cifras y `_`.
    const { rows } = await this.#pool.query<{
      segment_index: number;
      position: number;
      event_id: string;
      byte_length: number;
      object_sha256: string;
    }>(
      `SELECT segment_index, position, event_id, byte_length, object_sha256
         FROM ${location.schema}.source_event_index
        WHERE source = $1 AND (segment_index, position) > ($2, $3)
        ORDER BY segment_index, position
        LIMIT $4`,
      [DERIV_SOURCE, after?.segment_index ?? -1, after?.position ?? -1, limit],
    );
    return rows.map((row) => ({
      byte_length: row.byte_length,
      event_id: row.event_id,
      log_number: logNumber,
      object_sha256: row.object_sha256,
      position: row.position,
      segment_index: row.segment_index,
    }));
  }

  async closedSegment(
    sequence: string,
    logNumber: number,
    segmentIndex: number,
    profile: PipelineProfile,
  ): Promise<ClosedSegmentRead | null> {
    const location = locationOf(sequence, logNumber);
    const store = new PostgresSourceLogStore(this.#pool, { schema: location.schema });
    const [segment] = await store.listClosedSegments(DERIV_SOURCE, segmentIndex, segmentIndex);
    if (segment === undefined) {
      return null;
    }
    const versions = liveCheckpointVersionsSha256(profile);
    const candidate = await store.readLiveCheckpoint(DERIV_SOURCE, versions, segmentIndex + 1);
    let checkpoint: ClosedSegmentRead['checkpoint'] = null;
    if (candidate?.row.segment_index === segmentIndex) {
      // Un punto de control que no pasa sus comprobaciones no se usa, como en `data:health`, que lo
      // avisa (`checkpoint_rejected`): el log se sigue comprobando con el hash lógico del segmento.
      const checked = checkStoredCheckpoint(candidate, {
        source: DERIV_SOURCE,
        symbol: sequence,
        versions_sha256: versions,
      });
      if (checked.status === 'valid') {
        checkpoint = { state: checked.checkpoint.state, versions_match: true };
      }
    }
    return {
      checkpoint,
      event_count: segment.event_count,
      log_number: logNumber,
      logical_content_sha256: segment.logical_content_sha256,
      segment_index: segmentIndex,
    };
  }

  async readEvent(sequence: string, row: IndexRow): Promise<LogEventRead> {
    const objects = this.objects(locationOf(sequence, row.log_number));
    let read: SizedRead;
    try {
      read = await objects.getSized(contentKey(row.object_sha256), row.byte_length);
    } catch (error) {
      // Un objeto que falta es contenido del log que no pasa sus comprobaciones, como uno de otro
      // tamaño (ADR-0019 §8): no se aplica, y se vuelve a leer después.
      if (error instanceof ObjectReadError && error.reason === 'not_found') {
        return { ...row, bytes: null };
      }
      throw error;
    }
    return { ...row, bytes: read.kind === 'bytes' ? read.bytes : null };
  }

  private objects(location: LogLocation): LogObjects {
    let objects = this.#objects.get(location.prefix);
    if (objects === undefined) {
      objects = this.#objectsOf(location);
      this.#objects.set(location.prefix, objects);
    }
    return objects;
  }
}

/** La secuencia de logs de un símbolo en vivo o de los lotes que lee el motor. */
function sequenceOf(sequence: string) {
  if (sequence === 'lotes_horarios') {
    return BATCH_SCHEDULES_SEQUENCE;
  }
  if (sequence === 'lotes_cotizaciones') {
    return BATCH_QUOTES_SEQUENCE;
  }
  const found = liveSequenceOf(sequence);
  if (found === null) {
    throw new TypeError(`${sequence} no es una secuencia que lea el motor.`);
  }
  return found;
}

function locationOf(sequence: string, logNumber: number): LogLocation {
  return logLocation(logNumber, sequenceOf(sequence));
}
