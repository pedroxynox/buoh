import { gunzipSync } from 'node:zlib';

import { canonicalJson, sha256Hex, sourceEventSchema, type SourceEvent } from '@buoh/contracts';
import {
  appendSegmentStats,
  EMPTY_SEGMENT_STATS,
  evaluateSegmentRotation,
  SEGMENT_POLICY,
  type SegmentPolicy,
  sourceEventLine,
  sourceEventTime,
  type SegmentCloseReason,
  type SegmentStats,
} from '@buoh/domain';

import { createStorageEncoder } from '../encoding.js';
import { ObjectReadError } from '../errors.js';
import { contentKey } from '../object-keys.js';
import type { ObjectStore } from '../ports.js';
import type {
  ClosedSourceSegment,
  LiveCheckpointCandidate,
  LiveCheckpointInsert,
  SourceEventIndexRow,
  SourceLogStore,
  StoredLiveCheckpoint,
} from './ports.js';

/** Etapa de `PersistenceStage` que falló en el log. */
export type LogStage = 'raw_object_write' | 'source_event_index';

/** La durabilidad no se pudo confirmar; el evento no cuenta como durable. */
export class LogPersistenceError extends Error {
  readonly reason: string;
  readonly stage: LogStage;

  constructor(stage: LogStage, reason: string, options?: { cause?: unknown }) {
    super(`Durabilidad no confirmada en ${stage}: ${reason}`, options);
    this.name = 'LogPersistenceError';
    this.reason = reason;
    this.stage = stage;
  }
}

/**
 * Motivo sanitizado de un fallo de almacenamiento: código o nombre del error, nunca su mensaje
 * (podría incluir payloads, rutas o credenciales).
 */
export function failureReason(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const { code, name } = error as { code?: unknown; name?: unknown };
    for (const candidate of [code, name]) {
      if (typeof candidate === 'string' && /^[A-Za-z0-9_.-]{1,64}$/u.test(candidate)) {
        return candidate;
      }
    }
  }
  return 'unknown_error';
}

/**
 * Al leer o reabrir el log, su contenido durable no pasa sus comprobaciones: un objeto alterado, que
 * falta o mayor que su fila, un hash o unos conteos que no cuadran, un segmento que no se
 * descomprime, una línea que no es el source event JCS de su fila, filas del segmento abierto fuera
 * de su posición o segmentos que no están todos cerrados. No se reintenta con ese contenido
 * (ADR-0004 §12). Es un `TypeError`, como esas comprobaciones antes, y conserva sus mensajes.
 */
export class LogIntegrityError extends TypeError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LogIntegrityError';
  }
}

/**
 * El pliegue del estado vivo falló con lo leído del log (ADR-0017 §3): el log no se puede derivar.
 * Es un `LogIntegrityError`, así que quien lo recibe lo trata igual (`log_not_derivable`). Guarda
 * el error del pliegue como `cause`, y su motivo saneado como `code`, así que `failureReason` da el
 * mismo motivo que con ese error, como cuando fallaba `deriveMarketData`.
 */
export class LogNotDerivableError extends LogIntegrityError {
  readonly code: string;

  constructor(cause: unknown) {
    const code = failureReason(cause);
    super(`El log no se puede derivar: ${code}.`, { cause });
    this.name = 'LogNotDerivableError';
    this.code = code;
  }
}

/**
 * Al leer o reabrir el log, no respondió un almacén: el de objetos o el índice. No dice nada del
 * contenido, así que se puede reintentar. `reason` es el motivo saneado (`failureReason`).
 */
export class LogReadError extends Error {
  readonly reason: string;

  constructor(reason: string, options?: { cause?: unknown }) {
    super(`Lectura del log no disponible: ${reason}`, options);
    this.name = 'LogReadError';
    this.reason = reason;
  }
}

/**
 * Lectura de un almacén del log: si no responde, lanza `LogReadError`. Un objeto que no existe o que
 * supera el tamaño de su fila (`ObjectReadError`) sí respondió: falta o cambió contenido que el
 * índice confirmó, así que lanza `LogIntegrityError`, como el replay con un objeto ausente o
 * excedido. ADR-0015 §8 separa igual lo guardado que falta (regla 2) de un almacén que no responde
 * (regla 3). `label` dice en el mensaje de qué es el objeto, por ejemplo «del segmento 0».
 */
async function fromStore<T>(read: () => Promise<T>, label = 'del log'): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ObjectReadError) {
      throw new LogIntegrityError(
        `Objeto ${label} ${error.reason === 'not_found' ? 'ausente' : 'mayor que su fila'}.`,
        { cause: error },
      );
    }
    throw new LogReadError(failureReason(error), { cause: error });
  }
}

/** Comprobación de lo leído: lo que lance `check` es un `LogIntegrityError`, con el mismo mensaje. */
function verified<T>(check: () => T): T {
  try {
    return check();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Contenido del log inválido.';
    throw new LogIntegrityError(message, { cause: error });
  }
}

const decoder = new TextDecoder('utf-8', { fatal: true });

/**
 * El ID de un source event en el índice (`source_event_index.event_id`): el `observation_id` de un
 * frame y el `event_id` de los demás. Es la regla de las filas del log; la usan también la
 * comprobación del cursor al arrancar (ADR-0015 §5) y el registro operativo.
 */
export function sourceEventId(event: SourceEvent): string {
  return event.kind === 'raw_source_frame' ? event.observation_id : event.event_id;
}

function joinLines(lines: readonly Uint8Array[]): Uint8Array {
  const total = lines.reduce((sum, line) => sum + line.byteLength + 1, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const line of lines) {
    bytes.set(line, offset);
    offset += line.byteLength;
    bytes[offset] = 0x0a;
    offset += 1;
  }
  return bytes;
}

/**
 * Escribe un objeto content-addressed y lo relee: solo cuenta como escrito si los bytes guardados
 * tienen el tamaño y el SHA-256 esperados. Lo usan el log y el catálogo.
 */
export async function writeVerified(
  objects: ObjectStore,
  key: string,
  bytes: Uint8Array,
  contentType: string,
  signal?: AbortSignal,
): Promise<void> {
  const options = signal === undefined ? undefined : { signal };
  await objects.putIfAbsent(key, bytes, contentType, options);
  const stored = await objects.get(key, bytes.byteLength, options);
  if (stored.byteLength !== bytes.byteLength || sha256Hex(stored) !== sha256Hex(bytes)) {
    throw Object.assign(new Error('El objeto almacenado no coincide con su hash.'), {
      code: 'object_verification_failed',
    });
  }
}

/**
 * Quien hace la escritura verificada del objeto de un evento o de un segmento que se cierra
 * (`raw_object_write`): recibe la escritura, que acepta una señal para cortarla, y la hace una vez o
 * la repite. Sin él, el log la hace una vez, sin plazo. La sesión de `ingest` en vivo la repite con
 * la conexión abierta, con la agenda y el tope de ADR-0030 §2 (`RawWriteRetry`). Si rechaza, la
 * escritura no se confirmó, y el log falla como siempre (`LogPersistenceError`).
 */
export type ObjectWrite = (write: (signal?: AbortSignal) => Promise<void>) => Promise<void>;

const writeOnce: ObjectWrite = (write) => write();

function parseLine(bytes: Uint8Array): SourceEvent {
  const text = decoder.decode(bytes);
  const event = sourceEventSchema.parse(JSON.parse(text));
  if (canonicalJson(event) !== text) {
    throw new TypeError('La línea del source event no es JCS.');
  }
  return event;
}

/**
 * Los objetos del segmento abierto que `open` lee a la vez. Leídos de uno en uno, a unos 50 ms cada
 * lectura de R2 desde el VPS de producción, los unos 306 eventos de un segmento casi lleno del oro
 * hacían pasar a `data:health` de su plazo de 30 s (evidencia de la mudanza, «La salud del oro»).
 * Son 8, como las escrituras de un dataset y los borrados de la retención.
 */
export const OPEN_SEGMENT_READ_CONCURRENCY = 8;

/**
 * `read` de cada valor, con como mucho `limit` llamadas a la vez, empezadas en el orden de `values`,
 * y los resultados en ese orden. Si una rechaza, no empieza ninguna más, espera a las que siguen en
 * curso y rechaza con el error de la primera que rechazó en el orden de `values`: el mismo que daría
 * leerlas de una en una, porque cada llamada solo depende de su valor y todas las anteriores a una
 * que rechaza ya empezaron.
 */
async function readInOrder<T, R>(
  values: readonly T[],
  limit: number,
  read: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  const failures = new Map<number, unknown>();
  let next = 0;
  const worker = async () => {
    while (next < values.length && failures.size === 0) {
      const index = next;
      next += 1;
      try {
        results[index] = await read(values[index] as T, index);
      } catch (error) {
        failures.set(index, error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, worker));
  if (failures.size > 0) {
    throw failures.get(Math.min(...failures.keys()));
  }
  return results;
}

export interface OpenSourceEventLogInput {
  readonly objects: ObjectStore;
  /**
   * La política de rotación de los segmentos que escribe, con su versión en cada segmento cerrado:
   * sin ella, la de las secuencias en vivo, `SEGMENT_POLICY` (1.0.0); en un log de los lotes,
   * `BATCH_SEGMENT_POLICY` (2.0.0; ADR-0021 §3). No cambia lo que lee.
   */
  readonly policy?: SegmentPolicy;
  readonly source: string;
  readonly store: SourceLogStore;
  /** Versión de zlib del writer gzip de segmentos (`process.versions.zlib` en runtime). */
  readonly zlibVersion: string;
}

/**
 * Log append-only de source events (F1-STREAM-001, ADR-0005 §4). Un evento solo es durable cuando
 * su línea JCS está en un objeto content-addressed verificado (`raw_object_write`) **y** su fila en
 * `source_event_index` está confirmada (`source_event_index`). Los segmentos rotan según la política
 * de la apertura, `segment_policy_version = 1.0.0` por defecto; al cerrar, el NDJSON del segmento se
 * escribe en gzip.
 *
 * Tras cualquier fallo de persistencia la instancia queda inválida: el estado en memoria podría no
 * coincidir con el durable, así que se debe reabrir desde los almacenes con `open`.
 */
export class SourceEventLog {
  readonly source: string;
  readonly #objects: ObjectStore;
  readonly #store: SourceLogStore;
  readonly #encode: ReturnType<typeof createStorageEncoder>;
  readonly #policy: SegmentPolicy;
  #segmentIndex: number;
  #lines: Uint8Array[];
  #stats: SegmentStats;
  #firstEventTime: string | null;
  #lastEventTime: string | null;
  #lastEventId: string | null;
  #lastRawObservationId: string | null;
  #totalEventCount: number;
  #failed = false;

  private constructor(
    input: OpenSourceEventLogInput,
    state: {
      firstEventTime: string | null;
      lastEventId: string | null;
      lastEventTime: string | null;
      lastRawObservationId: string | null;
      lines: Uint8Array[];
      segmentIndex: number;
      stats: SegmentStats;
      totalEventCount: number;
    },
  ) {
    this.source = input.source;
    this.#objects = input.objects;
    this.#store = input.store;
    this.#encode = createStorageEncoder(input.zlibVersion);
    this.#policy = input.policy ?? SEGMENT_POLICY;
    this.#segmentIndex = state.segmentIndex;
    this.#lines = state.lines;
    this.#stats = state.stats;
    this.#firstEventTime = state.firstEventTime;
    this.#lastEventTime = state.lastEventTime;
    this.#lastEventId = state.lastEventId;
    this.#lastRawObservationId = state.lastRawObservationId;
    this.#totalEventCount = state.totalEventCount;
  }

  /**
   * Abre el log desde el estado durable: continúa el segmento no finalizado releyendo y
   * verificando cada objeto de sus eventos (runbook, «Inicio», paso 3–4), con
   * `OPEN_SEGMENT_READ_CONCURRENCY` lecturas a la vez; si falla más de una, lanza el error de la
   * primera en el orden del segmento, como si las leyera de una en una. Si un almacén no responde,
   * lanza `LogReadError`, y se puede reintentar. Si el contenido del segmento abierto no pasa sus
   * comprobaciones (una fila fuera de su posición, un objeto alterado, que falta o mayor que su
   * fila, o una línea que no es el source event JCS de su fila), lanza `LogIntegrityError`: no se
   * reintenta con ese contenido (ADR-0004 §12).
   */
  static async open(input: OpenSourceEventLogInput): Promise<SourceEventLog> {
    const state = await fromStore(() => input.store.readLogState(input.source));
    const segmentIndex =
      state.openRows[0]?.segment_index ??
      (state.lastClosed === null ? 0 : state.lastClosed.segment_index + 1);
    const read = await readInOrder(
      state.openRows,
      OPEN_SEGMENT_READ_CONCURRENCY,
      async (row, index) => {
        if (row.segment_index !== segmentIndex || row.position !== index) {
          throw new LogIntegrityError(
            `Segmento abierto no contiguo en la posición ${String(index)}.`,
          );
        }
        const bytes = await fromStore(
          () => input.objects.get(contentKey(row.object_sha256), row.byte_length),
          `del source event ${row.event_id}`,
        );
        if (bytes.byteLength !== row.byte_length || sha256Hex(bytes) !== row.object_sha256) {
          throw new LogIntegrityError(
            `Objeto del source event ${row.event_id} alterado o incompleto.`,
          );
        }
        const event = verified(() => parseLine(bytes));
        if (sourceEventId(event) !== row.event_id || event.source !== input.source) {
          throw new LogIntegrityError(`El objeto no corresponde al source event ${row.event_id}.`);
        }
        return { bytes, event };
      },
    );
    const lines: Uint8Array[] = [];
    let stats = EMPTY_SEGMENT_STATS;
    let lastEventTime: string | null = state.lastClosed?.last_event_time_utc ?? null;
    for (const { bytes, event } of read) {
      lines.push(bytes);
      stats = appendSegmentStats(stats, event);
      lastEventTime = sourceEventTime(event);
    }
    return new SourceEventLog(input, {
      firstEventTime: state.firstEventTimeUtc,
      lastEventId: state.lastEventId,
      lastEventTime,
      lastRawObservationId: state.lastRawObservationId,
      lines,
      segmentIndex,
      stats,
      totalEventCount: state.totalEventCount,
    });
  }

  /**
   * Solo los segmentos cerrados del log, leídos y verificados como en `readClosedSegment`, sin leer
   * su estado ni su segmento abierto, ni poder escribir: lo que lee la publicación de los datasets
   * vivos (ADR-0020 §7), que solo usa segmentos cerrados.
   */
  static closedSegmentReader(
    input: OpenSourceEventLogInput,
  ): Pick<SourceEventLog, 'readClosedSegment' | 'source'> {
    const log = new SourceEventLog(input, {
      firstEventTime: null,
      lastEventId: null,
      lastEventTime: null,
      lastRawObservationId: null,
      lines: [],
      segmentIndex: 0,
      stats: EMPTY_SEGMENT_STATS,
      totalEventCount: 0,
    });
    // Nunca escribe: sus escrituras fallan como tras un fallo de persistencia.
    log.#failed = true;
    return { readClosedSegment: (index) => log.readClosedSegment(index), source: log.source };
  }

  /**
   * La hora del evento durable más antiguo del log, el primero (segmento 0, posición 0), o `null`
   * si no tiene ninguno: la de recepción de un frame y `occurred_at_utc` de los demás. Tras
   * reabrirse incluye un evento que el índice confirmó aunque informó error, que el log adopta. Sale
   * de la primera fila del índice, sin leer el evento. La sesión de ingesta comprueba con ella al
   * arrancar si el log ya cumplió su retención (`retention_expired`), cuenta desde ella la parada por
   * retención y, con un log vacío al arrancar, la del primer evento que escribe (ADR-0015 §7).
   */
  get firstEventTimeUtc(): string | null {
    return this.#firstEventTime;
  }

  get lastEventId(): string | null {
    return this.#lastEventId;
  }

  get lastRawObservationId(): string | null {
    return this.#lastRawObservationId;
  }

  get openSegmentIndex(): number {
    return this.#segmentIndex;
  }

  get openSegmentStats(): SegmentStats {
    return this.#stats;
  }

  get totalEventCount(): number {
    return this.#totalEventCount;
  }

  #assertUsable(): void {
    if (this.#failed) {
      throw new TypeError(
        'El log tuvo un fallo de persistencia; reábrelo con SourceEventLog.open.',
      );
    }
  }

  #fail(stage: LogStage, error: unknown): never {
    this.#failed = true;
    throw new LogPersistenceError(stage, failureReason(error), { cause: error });
  }

  /**
   * Añade un source event de forma durable. Si la política lo exige, primero cierra el segmento
   * actual. Devuelve la posición durable; ante un fallo lanza `LogPersistenceError`. Con
   * `writeObject`, la escritura del objeto del evento, y la del segmento si cierra, pasan por él
   * (ADR-0030 §1); la fila del índice, nunca.
   */
  async append(
    input: SourceEvent,
    writeObject: ObjectWrite = writeOnce,
  ): Promise<{ closed: ClosedSourceSegment | null; position: number; segment_index: number }> {
    this.#assertUsable();
    const event = sourceEventSchema.parse(input);
    if (event.source !== this.source) {
      throw new TypeError(`Source event de otra fuente: ${event.source}.`);
    }
    const reason = evaluateSegmentRotation(this.#stats, event, this.#policy);
    const closed = reason === null ? null : await this.close(reason, writeObject);

    const line = sourceEventLine(event);
    const digest = sha256Hex(line);
    try {
      // Nada de la instancia cambió todavía: repetir la escritura no la deja distinta de lo durable.
      await writeObject((signal) =>
        writeVerified(this.#objects, contentKey(digest), line, 'application/json', signal),
      );
    } catch (error) {
      this.#fail('raw_object_write', error);
    }
    const row: SourceEventIndexRow = {
      byte_length: line.byteLength,
      event_id: sourceEventId(event),
      event_time_utc: sourceEventTime(event),
      kind: event.kind,
      object_sha256: digest,
      position: this.#stats.event_count,
      segment_index: this.#segmentIndex,
      source: this.source,
    };
    try {
      await this.#store.insertIndexRow(row);
    } catch (error) {
      // Un resultado ambiguo nunca se interpreta como durable (ADR-0004 §12).
      this.#fail('source_event_index', error);
    }

    this.#lines.push(line);
    this.#stats = appendSegmentStats(this.#stats, event);
    this.#firstEventTime ??= row.event_time_utc;
    this.#lastEventTime = row.event_time_utc;
    this.#lastEventId = row.event_id;
    if (event.kind === 'raw_source_frame') {
      this.#lastRawObservationId = event.observation_id;
    }
    this.#totalEventCount += 1;
    return { closed, position: row.position, segment_index: row.segment_index };
  }

  /**
   * Cierra el segmento abierto (si tiene eventos): objeto gzip verificado y fila de cierre. Con
   * `writeObject`, como en `append`.
   */
  async close(
    reason: SegmentCloseReason,
    writeObject: ObjectWrite = writeOnce,
  ): Promise<ClosedSourceSegment | null> {
    this.#assertUsable();
    const first = this.#stats.first_event_time_utc;
    if (this.#stats.event_count === 0 || first === null || this.#lastEventTime === null) {
      return null;
    }
    const logical = joinLines(this.#lines);
    const encoded = this.#encode({
      artifact_id: 'source_events:000000',
      logical_bytes: logical,
      role: 'source_events',
    });
    const objectDigest = sha256Hex(encoded.bytes);
    try {
      await writeObject((signal) =>
        writeVerified(
          this.#objects,
          contentKey(objectDigest),
          encoded.bytes,
          encoded.compression === 'gzip' ? 'application/gzip' : 'application/x-ndjson',
          signal,
        ),
      );
    } catch (error) {
      this.#fail('raw_object_write', error);
    }
    const segment: ClosedSourceSegment = {
      byte_count: this.#stats.byte_count,
      close_reason: reason,
      compression: encoded.compression,
      event_count: this.#stats.event_count,
      first_event_time_utc: first,
      last_event_time_utc: this.#lastEventTime,
      logical_content_sha256: sha256Hex(logical),
      object_bytes_sha256: objectDigest,
      object_size_bytes: encoded.bytes.byteLength,
      raw_frame_count: this.#stats.raw_frame_count,
      segment_index: this.#segmentIndex,
      segment_policy_version: this.#policy.version,
      source: this.source,
      writer_name: encoded.writer_name ?? null,
      writer_version: encoded.writer_version ?? null,
    };
    try {
      await this.#store.insertClosedSegment(segment);
    } catch (error) {
      this.#fail('source_event_index', error);
    }
    this.#segmentIndex += 1;
    this.#lines = [];
    this.#stats = EMPTY_SEGMENT_STATS;
    return segment;
  }

  /**
   * Todos los source events durables del log, agrupados por segmento y en orden: los cerrados,
   * leídos y verificados como en `readClosedSegments`, y al final el abierto, si tiene eventos, desde
   * las líneas que esta instancia releyó al abrirse o escribió. Es la entrada de `deriveMarketData`
   * y de la conexión anterior (ADR-0015 §3). Tras un fallo de persistencia falla: lo que la instancia
   * tiene en memoria podría no ser lo durable. Como `readClosedSegments`, lanza `LogReadError` si un
   * almacén no responde y `LogIntegrityError` si el contenido no pasa sus comprobaciones.
   */
  async readDurableSegments(): Promise<SourceEvent[][]> {
    this.#assertUsable();
    // Se copia antes de esperar: lo que se escriba mientras se leen los cerrados no entra.
    const openIndex = this.#segmentIndex;
    const openLines = [...this.#lines];
    const closed = openIndex === 0 ? [] : await this.readClosedSegments(0, openIndex - 1);
    return openLines.length === 0
      ? closed
      : [...closed, openLines.map((line) => verified(() => parseLine(line)))];
  }

  /**
   * Lee los segmentos cerrados `[from, to]` desde sus objetos, verificando hash físico, hash
   * lógico, conteos y forma de cada línea. Es el input de una publicación. Si un almacén no responde,
   * lanza `LogReadError`; si el contenido no pasa una comprobación, `LogIntegrityError`.
   */
  async readClosedSegments(from: number, to: number): Promise<SourceEvent[][]> {
    const segments = await this.#listClosed(from, to);
    const result: SourceEvent[][] = [];
    for (const segment of segments) {
      result.push(await this.#readSegment(segment));
    }
    return result;
  }

  /**
   * El segmento cerrado `index`, leído y verificado como en `readClosedSegments`, con su fila de
   * `closed_source_segments`: el punto de control del estado vivo lo deriva de uno en uno y se enlaza
   * con esa fila (ADR-0017 §5 y §6). Lanza los mismos errores.
   */
  async readClosedSegment(
    index: number,
  ): Promise<{ readonly events: SourceEvent[]; readonly segment: ClosedSourceSegment }> {
    const [segment] = await this.#listClosed(index, index);
    if (segment === undefined) {
      throw new TypeError(`Falta el segmento ${String(index)}.`);
    }
    return { events: await this.#readSegment(segment), segment };
  }

  /**
   * Inserta un punto de control del estado vivo con el almacén del log (ADR-0017 §5): el de `ingest`
   * está protegido por el bloqueo de la fuente, así que sin él falla con `source_lock_lost`. No
   * depende de lo que la instancia tiene en memoria: un punto de control sale de segmentos cerrados.
   * Lanza el error del almacén, sin convertirlo.
   */
  writeLiveCheckpoint(row: StoredLiveCheckpoint): Promise<LiveCheckpointInsert> {
    if (row.source !== this.source) {
      return Promise.reject(new TypeError(`Punto de control de otra fuente: ${row.source}.`));
    }
    return this.#store.insertLiveCheckpoint(row);
  }

  /**
   * El punto de control de este log con esas versiones y el mayor segmento, por debajo de `below`
   * si no es `null`, con su enlace con el log (`SourceLogStore.readLiveCheckpoint`). Si el almacén no
   * responde, lanza `LogReadError`, como las demás lecturas del log.
   */
  readLiveCheckpoint(
    versionsSha256: string,
    below: number | null,
  ): Promise<LiveCheckpointCandidate | null> {
    return fromStore(() => this.#store.readLiveCheckpoint(this.source, versionsSha256, below));
  }

  /**
   * ¿El índice de este log tiene el source event `eventId` (`sourceEventId`)? Mira las filas del
   * almacén, sin leer objetos ni lo que la instancia tiene en memoria: el arranque comprueba con
   * ella `cursor_ahead_of_log` (ADR-0017 §4). Si el almacén no responde, lanza `LogReadError`.
   */
  hasEvent(eventId: string): Promise<boolean> {
    return fromStore(() => this.#store.hasSourceEvent(this.source, eventId));
  }

  /**
   * El source event `eventId` (`sourceEventId`) de este log, o `null` si su índice no lo tiene. Busca
   * su segmento en el índice (`SourceLogStore.sourceEventSegment`) y lee solo ese: el abierto desde
   * las líneas de esta instancia, como `openSegment`, o uno cerrado desde su objeto, verificado como
   * en `readClosedSegments`. `open` es la foto del segmento abierto (`openSegment`), que quien la
   * llama toma antes de esperar nada, como los lectores desde el punto de control: así un fallo de
   * persistencia mientras espera no la hace fallar. También `null` si el evento está en el segmento
   * de la foto o en uno posterior y la foto no lo tiene, como con un log desactualizado o un
   * segmento que rotó después de la foto. El reintento de un hueco lee así los frames de sus
   * extremos (ADR-0029 §3). Lanza `LogReadError` si un almacén no responde y `LogIntegrityError` si
   * el contenido no pasa sus comprobaciones, también si el segmento cerrado que da el índice no tiene
   * el evento.
   */
  async readEvent(
    eventId: string,
    open: ReturnType<SourceEventLog['openSegment']>,
  ): Promise<SourceEvent | null> {
    const lookup = this.#store.sourceEventSegment?.bind(this.#store);
    if (lookup === undefined) {
      throw new TypeError('El almacén de este log no busca eventos sueltos en el índice.');
    }
    const index = await fromStore(() => lookup(this.source, eventId));
    if (index === null) {
      return null;
    }
    if (index >= open.segment_index) {
      const events = index === open.segment_index ? open.events : [];
      return events.find((event) => sourceEventId(event) === eventId) ?? null;
    }
    const found = (await this.readClosedSegment(index)).events.find(
      (event) => sourceEventId(event) === eventId,
    );
    if (found === undefined) {
      throw new LogIntegrityError(
        `El segmento ${String(index)} no tiene el evento que le asigna el índice.`,
      );
    }
    return found;
  }

  /**
   * La foto del segmento abierto: su índice y sus eventos, desde las líneas que esta instancia
   * releyó al abrirse o escribió. Se toma al llamarla, sin esperar, así que nada de lo que se
   * escriba después entra. Con ella, un lector que parte de un punto de control lee los segmentos
   * cerrados por debajo de `segment_index` y después estos eventos (ADR-0017 §4). Tras un fallo de
   * persistencia falla, como `readDurableSegments`.
   */
  openSegment(): { readonly events: SourceEvent[]; readonly segment_index: number } {
    this.#assertUsable();
    return {
      events: this.#lines.map((line) => verified(() => parseLine(line))),
      segment_index: this.#segmentIndex,
    };
  }

  /** Las filas de los segmentos cerrados `[from, to]`, que tienen que estar todos cerrados. */
  async #listClosed(from: number, to: number): Promise<ClosedSourceSegment[]> {
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from) {
      throw new TypeError('Rango de segmentos inválido.');
    }
    const segments = await fromStore(() => this.#store.listClosedSegments(this.source, from, to));
    if (
      segments.length !== to - from + 1 ||
      segments.some((item, index) => item.segment_index !== from + index)
    ) {
      throw new LogIntegrityError(
        `Los segmentos ${String(from)}–${String(to)} no están todos cerrados.`,
      );
    }
    return segments;
  }

  /** Los source events de un segmento cerrado, desde su objeto y verificados contra su fila. */
  async #readSegment(segment: ClosedSourceSegment): Promise<SourceEvent[]> {
    const physical = await fromStore(
      () => this.#objects.get(contentKey(segment.object_bytes_sha256), segment.object_size_bytes),
      `del segmento ${String(segment.segment_index)}`,
    );
    if (sha256Hex(physical) !== segment.object_bytes_sha256) {
      throw new LogIntegrityError(`Objeto del segmento ${String(segment.segment_index)} alterado.`);
    }
    const logical =
      segment.compression === 'gzip'
        ? verified(
            () =>
              new Uint8Array(
                gunzipSync(physical, { maxOutputLength: SEGMENT_POLICY.maximum_bytes }),
              ),
          )
        : physical;
    if (sha256Hex(logical) !== segment.logical_content_sha256) {
      throw new LogIntegrityError(
        `Hash lógico del segmento ${String(segment.segment_index)} inválido.`,
      );
    }
    const text = verified(() => decoder.decode(logical));
    if (!text.endsWith('\n')) {
      throw new LogIntegrityError(`Segmento ${String(segment.segment_index)} sin newline final.`);
    }
    const events = text
      .slice(0, -1)
      .split('\n')
      .map((line) => verified(() => parseLine(new TextEncoder().encode(line))));
    if (
      events.length !== segment.event_count ||
      events.filter((event) => event.kind === 'raw_source_frame').length !== segment.raw_frame_count
    ) {
      throw new LogIntegrityError(
        `Conteos del segmento ${String(segment.segment_index)} inválidos.`,
      );
    }
    return events;
  }
}
