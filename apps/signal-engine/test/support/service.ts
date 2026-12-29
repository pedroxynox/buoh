import {
  canonicalJson,
  sha256Hex,
  type ShadowChainRow,
  type ShadowEngineStatus,
  type ShadowPosition,
  type SignalEvent,
  type SourceEvent,
} from '@buoh/contracts';
import type { PipelineProfile } from '@buoh/domain';

import type { BatchCursor, EngineSnapshot, ShadowBatchRecord } from '../../src/index.js';
import type { ClosedSegmentRead, LogEventRead, LogPosition } from '../../src/sequence.js';
import {
  snapshotJcs,
  type CaptureSource,
  type IndexCursor,
  type IndexRow,
  type SignalStore,
  type SignalWrite,
  type StoredRows,
  type StoredState,
} from '../../src/servicio.js';
import { PROFILE, readOf } from './engine.js';

/**
 * Lo que comparten las pruebas del servicio sin red ni base (`ShadowService`; PRs 3b1 y 3b2 de
 * ADR-0026 §13): una captura en memoria, con su índice y sus segmentos, y un almacén en memoria con
 * lo que escribiría `PostgresSignalStore`.
 */

/** Una captura en memoria de R_100: los eventos de cada log y dónde cierra cada segmento. */
export class MemoryCapture implements CaptureSource {
  readonly logs = new Map<number, SourceEvent[]>();
  /** El tamaño de cada segmento de cada log, menos el abierto, que lleva el resto. */
  readonly sizes = new Map<number, number[]>();
  /** Cuántos segmentos de cada log tienen su fila de cierre; sin dato, todos los de `sizes`. */
  readonly closedRows = new Map<number, number>();
  active = 1;
  failReads = false;
  /** Lo que pasa al buscar el log activo, como un evento que llega entre dos consultas. */
  onActiveLog: (() => void) | null = null;
  /** Los eventos cuyo objeto se leyó. */
  readonly read = new Set<string>();
  /** Los eventos cuyo objeto falta. */
  readonly missing = new Set<string>();
  /** Los eventos cuyo objeto tiene otros bytes, del mismo tamaño o de otro. */
  readonly corrupt = new Map<string, 'same_size' | 'other_size'>();
  /** Los segmentos cerrados, `<log>:<segmento>`, cuya fila tiene otro hash lógico. */
  readonly badHash = new Set<string>();
  /** Si el perfil de los logs no es uno que el código arme. */
  badProfile = false;

  add(log: number, events: readonly SourceEvent[]): void {
    this.logs.set(log, [...(this.logs.get(log) ?? []), ...events]);
  }

  private place(log: number, index: number): { segment_index: number; position: number } {
    let start = 0;
    let segment = 0;
    for (const size of this.sizes.get(log) ?? []) {
      if (index < start + size) {
        return { position: index - start, segment_index: segment };
      }
      start += size;
      segment += 1;
    }
    return { position: index - start, segment_index: segment };
  }

  private rows(log: number): IndexRow[] {
    return (this.logs.get(log) ?? []).map((event, index) => {
      const read = readOf(event, { log_number: log, ...this.place(log, index) });
      return {
        byte_length: read.byte_length,
        event_id: read.event_id,
        log_number: log,
        object_sha256: read.object_sha256,
        position: read.position,
        segment_index: read.segment_index,
      };
    });
  }

  activeLog(): Promise<number | null> {
    this.onActiveLog?.();
    return Promise.resolve(this.active);
  }

  profile(): Promise<PipelineProfile | null> {
    if (this.badProfile) {
      return Promise.reject(new TypeError('El log no tiene el esquema de fuente de la release.'));
    }
    return Promise.resolve(PROFILE);
  }

  rowsAfter(
    _sequence: string,
    log: number,
    after: IndexCursor,
    limit: number,
  ): Promise<readonly IndexRow[]> {
    return Promise.resolve(
      this.rows(log)
        .filter(
          (row) =>
            after === null ||
            row.segment_index > after.segment_index ||
            (row.segment_index === after.segment_index && row.position > after.position),
        )
        .slice(0, limit),
    );
  }

  closedSegment(
    _sequence: string,
    log: number,
    segment: number,
  ): Promise<ClosedSegmentRead | null> {
    const sizes = this.sizes.get(log) ?? [];
    if (segment >= (this.closedRows.get(log) ?? sizes.length)) {
      return Promise.resolve(null);
    }
    const lines = (this.logs.get(log) ?? [])
      .filter((_, index) => this.place(log, index).segment_index === segment)
      .map((event) => `${canonicalJson(event)}\n`);
    return Promise.resolve({
      checkpoint: null,
      event_count: lines.length,
      log_number: log,
      logical_content_sha256: this.badHash.has(`${String(log)}:${String(segment)}`)
        ? 'f'.repeat(64)
        : sha256Hex(lines.join('')),
      segment_index: segment,
    });
  }

  readEvent(_sequence: string, row: IndexRow): Promise<LogEventRead> {
    if (this.failReads) {
      return Promise.reject(
        Object.assign(new Error('R2 no responde en https://cuenta.example'), {
          name: 'InternalError',
        }),
      );
    }
    const event = (this.logs.get(row.log_number) ?? []).find(
      (item) =>
        (item.kind === 'raw_source_frame' ? item.observation_id : item.event_id) === row.event_id,
    );
    if (event === undefined) {
      return Promise.reject(new Error('sin evento'));
    }
    this.read.add(row.event_id);
    const read = readOf(event, row);
    const corrupt = this.corrupt.get(row.event_id);
    if (corrupt !== undefined) {
      const bytes = Uint8Array.from(read.bytes);
      bytes[0] = (bytes[0] ?? 0) ^ 1;
      return Promise.resolve({
        ...read,
        bytes: corrupt === 'same_size' ? bytes : Uint8Array.of(...bytes, 32),
      });
    }
    return Promise.resolve(this.missing.has(row.event_id) ? { ...read, bytes: null } : read);
  }
}

/** Si `left` va después que `right` en el log. */
export function later(left: LogPosition, right: LogPosition): boolean {
  return (
    left.log_number > right.log_number ||
    (left.log_number === right.log_number &&
      (left.segment_index > right.segment_index ||
        (left.segment_index === right.segment_index && left.position > right.position)))
  );
}

/** Un almacén en memoria con lo que escribiría `PostgresSignalStore`. */
export class MemoryStore implements SignalStore {
  readonly rows: ShadowChainRow[] = [];
  readonly signals: SignalEvent[] = [];
  readonly positions: ShadowPosition[] = [];
  readonly statuses: ShadowEngineStatus[] = [];
  readonly states: StoredState[] = [];
  readonly payloads = new Map<string, ShadowBatchRecord>();
  readonly applied = new Map<string, LogPosition | null>();
  /** La posición del evento de cada entrada `batch_record` leída de un log de los lotes. */
  readonly batchEvents = new Map<string, { segment_index: number; position: number }>();
  failWrites = false;
  lastMs: number | null = null;

  write(batch: SignalWrite, writtenAtMs: number): Promise<void> {
    if (this.failWrites) {
      return Promise.reject(Object.assign(new Error('sin base'), { code: '57P01' }));
    }
    if (
      batch.rows.length === 0 &&
      batch.signals.length === 0 &&
      batch.positions.length === 0 &&
      batch.statuses.length === 0 &&
      batch.state === null
    ) {
      return Promise.resolve();
    }
    for (const { applied, batch_event: event, row } of batch.rows) {
      this.applied.set(`${row.strategy_version_id}:${String(row.chain_number)}`, applied);
      if (event != null) {
        this.batchEvents.set(`${row.strategy_version_id}:${String(row.chain_number)}`, event);
      }
      const last = this.rows
        .filter((item) => item.strategy_version_id === row.strategy_version_id)
        .at(-1);
      // La clave foránea de la cadena: cada fila cita la anterior.
      if ((last?.row_sha256 ?? null) !== row.previous_row_sha256) {
        return Promise.reject(Object.assign(new Error('cadena'), { code: '23503' }));
      }
      this.rows.push(row);
      if ('input' in row && row.input === 'batch_record') {
        const record = batch.records.get(row.record.record_sha256);
        if (record === undefined) {
          return Promise.reject(new TypeError('sin registro'));
        }
        this.payloads.set(`${row.strategy_version_id}:${String(row.chain_number)}`, record);
      }
    }
    this.signals.push(...batch.signals);
    this.positions.push(...batch.positions);
    this.statuses.push(...batch.statuses);
    if (batch.state !== null) {
      this.states.push({
        saved_at_ms: writtenAtMs,
        snapshot: JSON.parse(snapshotJcs(batch.state)) as EngineSnapshot,
      });
    }
    this.lastMs = writtenAtMs;
    return Promise.resolve();
  }

  latestState(): Promise<StoredState | null> {
    return Promise.resolve(this.states.at(-1) ?? null);
  }

  registeredSince(versionId: string, fromNumber: number): Promise<StoredRows> {
    const rows = this.rows.filter((row) => row.strategy_version_id === versionId);
    const last = rows.at(-1);
    const since = rows.filter((row) => row.chain_number >= fromNumber);
    const payloads = new Map<number, ShadowBatchRecord>();
    const batches = new Map<string, BatchCursor>();
    let applied: LogPosition | null = null;
    for (const row of since) {
      const event = this.batchEvents.get(`${versionId}:${String(row.chain_number)}`);
      if (event !== undefined && 'input' in row && row.input === 'batch_record') {
        const cursor = {
          ...event,
          log_number: row.record.log_number,
          sequence: row.record.sequence,
        };
        const known = batches.get(cursor.sequence);
        if (known === undefined || later(cursor, known)) {
          batches.set(cursor.sequence, cursor);
        }
      }
      const position = this.applied.get(`${versionId}:${String(row.chain_number)}`) ?? null;
      if (position !== null && (applied === null || later(position, applied))) {
        applied = position;
      }
      const record = this.payloads.get(`${versionId}:${String(row.chain_number)}`);
      if (record !== undefined) {
        payloads.set(row.chain_number, record);
      }
    }
    return Promise.resolve({
      applied,
      batches,
      head:
        last === undefined
          ? { last_row_sha256: null, next_number: 0 }
          : { last_row_sha256: last.row_sha256, next_number: last.chain_number + 1 },
      payloads,
      rows: since,
    });
  }

  latestStatus(): Promise<ShadowEngineStatus | null> {
    return Promise.resolve(this.statuses.at(-1) ?? null);
  }

  lastWrittenAt(): Promise<number | null> {
    return Promise.resolve(this.lastMs);
  }
}
