import {
  canonicalJson,
  contractOfferSchema,
  contractQuoteSchema,
  dataQualityIncidentSchema,
  deriveShadowRowSha256,
  sha256Hex,
  shadowDecisionSchema,
  shadowEngineStatusSchema,
  shadowInputSchema,
  shadowPositionSchema,
  signalEventSchema,
  tradingSessionSchema,
  type JsonValue,
  type ShadowChainRow,
  type ShadowEngineStatus,
  type ShadowPosition,
  type SignalEvent,
} from '@buoh/contracts';
import pg from 'pg';
import type { Pool, PoolClient } from 'pg';

import type { BatchCursor, EngineSnapshot, RegisteredRows } from './engine.js';
import type { ShadowBatchRecord } from './records.js';
import type { LogPosition } from './sequence.js';

/**
 * Lo que el motor guarda en su esquema, `buoh_senales` (ADR-0026 §5 a §7; precisiones de los PR 3b1
 * y 7a de su §13): las filas de la cadena de cada versión, sus señales, sus posiciones, el estado del
 * servicio de cada minuto y su propio estado. Las tablas son append-only, y cada escritura del motor va en una transacción:
 * lo que salió de un evento y, si toca, el estado de después. Sus migraciones, en `migrations/`, las
 * aplica `buoh-operaciones` desde el PR 4, con el código del worker (`migrateSignals`).
 */

/** El nombre del esquema del motor en producción. */
export const SIGNALS_SCHEMA = 'buoh_senales';

/**
 * Una fila de la cadena con la posición del último evento que aplicó su secuencia al escribirla,
 * fuera de su hash. No es la de la fila: una fila de omisiones lleva la de su primera omisión y se
 * escribe después, con la decisión siguiente. El reinicio vuelve a aplicar hasta ahí (§5).
 */
export interface WrittenRow {
  readonly row: ShadowChainRow;
  readonly applied: LogPosition | null;
  /**
   * En una entrada `batch_record` leída de un log de los lotes, la posición de su evento en su log,
   * también fuera de su hash (precisión del PR 3b2): tras un reinicio, el cursor de los lotes no
   * vuelve antes de ella. `null` o sin él en las demás.
   */
  readonly batch_event?: { readonly segment_index: number; readonly position: number } | null;
}

/** Lo registrado de una versión desde un número, con la mayor posición en que se escribió. */
export interface StoredRows extends RegisteredRows {
  readonly applied: LogPosition | null;
  /** El último evento de cada log de los lotes del que hay una entrada registrada, por secuencia. */
  readonly batches: ReadonlyMap<string, BatchCursor>;
}

/** Lo que se escribe junto, en una transacción. */
export interface SignalWrite {
  readonly rows: readonly WrittenRow[];
  readonly signals: readonly SignalEvent[];
  /** Cada una con su `liquidar`, en la misma transacción, y después de la señal de su `entrar`. */
  readonly positions: readonly ShadowPosition[];
  /** El registro de cada entrada `batch_record`, por el SHA-256 de su JCS, para volver a aplicarla. */
  readonly records: ReadonlyMap<string, ShadowBatchRecord>;
  /** El estado de cada minuto que terminó, en orden. */
  readonly statuses: readonly ShadowEngineStatus[];
  readonly state: EngineSnapshot | null;
}

/** El último estado guardado y cuándo. */
export interface StoredState {
  readonly snapshot: EngineSnapshot;
  readonly saved_at_ms: number;
}

export interface SignalStore {
  write(batch: SignalWrite, writtenAtMs: number): Promise<void>;
  latestState(): Promise<StoredState | null>;
  /**
   * Las filas de la versión desde `fromNumber`, en orden, con los registros de sus `batch_record` y
   * la mayor posición aplicada al escribirlas.
   */
  registeredSince(versionId: string, fromNumber: number): Promise<StoredRows>;
  latestStatus(): Promise<ShadowEngineStatus | null>;
  /**
   * La hora de la última escritura del motor, de cualquier tabla, o `null` sin ninguna (§5). Las
   * posiciones no hace falta leerlas: cada una se escribe con su `liquidar`, a la misma hora.
   */
  lastWrittenAt(): Promise<number | null>;
}

const SCHEMA_NAME = /^[a-z][a-z0-9_]{0,62}$/u;
const iso = (ms: number): string => new Date(ms).toISOString();

/** El estado en JCS: su JSON canónico, sin copiarlo antes (ADR-0026 §5). */
export function snapshotJcs(snapshot: EngineSnapshot): string {
  return canonicalJson(snapshot as unknown as JsonValue);
}

/** El registro de los lotes de una entrada `batch_record` desde lo guardado: su clase y su JCS. */
function recordOf(row: ShadowChainRow, recordJcs: string): ShadowBatchRecord {
  if (!('input' in row) || row.input !== 'batch_record') {
    throw new TypeError('Solo una entrada batch_record guarda su registro.');
  }
  const value: unknown = JSON.parse(recordJcs);
  const base = { log_number: row.record.log_number, sequence: row.record.sequence };
  switch (row.record.record_class) {
    case 'trading_session':
      return {
        ...base,
        record: tradingSessionSchema.parse(value),
        record_class: 'trading_session',
      };
    case 'contract_offer':
      return { ...base, record: contractOfferSchema.parse(value), record_class: 'contract_offer' };
    case 'contract_quote':
      return { ...base, record: contractQuoteSchema.parse(value), record_class: 'contract_quote' };
    case 'contract_rejected':
      return {
        ...base,
        record: dataQualityIncidentSchema.parse(value),
        record_class: 'contract_rejected',
      };
  }
}

/** Si `left` va antes que `right` en el log. */
function positionBefore(left: LogPosition, right: LogPosition): boolean {
  return (
    left.log_number < right.log_number ||
    (left.log_number === right.log_number &&
      (left.segment_index < right.segment_index ||
        (left.segment_index === right.segment_index && left.position < right.position)))
  );
}

/** Una fila guardada, comprobada: su contrato, su JCS y su hash. */
export function parseRow(jcs: string): ShadowChainRow {
  const value = JSON.parse(jcs) as Record<string, unknown>;
  const row = 'input' in value ? shadowInputSchema.parse(value) : shadowDecisionSchema.parse(value);
  if (canonicalJson(row) !== jcs || deriveShadowRowSha256(row) !== row.row_sha256) {
    throw new TypeError('La fila guardada no es la de su JCS y su hash.');
  }
  return row;
}

/** `buoh_senales` sobre PostgreSQL, con el rol del motor: solo `INSERT` y `SELECT`. */
export class PostgresSignalStore implements SignalStore {
  readonly #pool: Pool;
  readonly #schema: string;

  constructor(pool: Pool, schema: string = SIGNALS_SCHEMA) {
    if (!SCHEMA_NAME.test(schema)) {
      throw new TypeError('El esquema del motor es de minúsculas, cifras y _.');
    }
    this.#pool = pool;
    this.#schema = pg.escapeIdentifier(schema);
  }

  async write(batch: SignalWrite, writtenAtMs: number): Promise<void> {
    if (
      batch.rows.length === 0 &&
      batch.signals.length === 0 &&
      batch.positions.length === 0 &&
      batch.statuses.length === 0 &&
      batch.state === null
    ) {
      return;
    }
    const written = iso(writtenAtMs);
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      for (const item of batch.rows) {
        await this.insertRow(client, item, batch.records, written);
      }
      for (const signal of batch.signals) {
        const parsed = signalEventSchema.parse(signal);
        await client.query(
          `INSERT INTO ${this.#schema}.signal_events
             (signal_id, strategy_version_id, chain_number, row_sha256, signal_jcs, written_at_utc)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            parsed.signal_id,
            parsed.strategy.version_id,
            parsed.decision.chain_number,
            parsed.decision.row_sha256,
            canonicalJson(parsed as unknown as JsonValue),
            written,
          ],
        );
      }
      for (const item of batch.positions) {
        const position = shadowPositionSchema.parse(item);
        await client.query(
          `INSERT INTO ${this.#schema}.positions
             (strategy_version_id, position_number, chain_number, row_sha256, entry_chain_number,
              entry_row_sha256, signal_id, position_jcs, written_at_utc)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            position.strategy_version_id,
            position.position_number,
            position.close_decision_number,
            position.close_row_sha256,
            position.entry_decision_number,
            position.entry_row_sha256,
            position.signal_id,
            canonicalJson(position as unknown as JsonValue),
            written,
          ],
        );
      }
      for (const item of batch.statuses) {
        const status = shadowEngineStatusSchema.parse(item);
        await client.query(
          `INSERT INTO ${this.#schema}.engine_status (minute_utc, status_jcs, written_at_utc)
           VALUES ($1, $2, $3)`,
          [status.minute_utc, canonicalJson(status as unknown as JsonValue), written],
        );
      }
      if (batch.state !== null) {
        const jcs = snapshotJcs(batch.state);
        await client.query(
          `INSERT INTO ${this.#schema}.engine_states (state_sha256, state_jcs, saved_at_utc)
           VALUES ($1, $2, $3)`,
          [sha256Hex(jcs), jcs, written],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async insertRow(
    client: PoolClient,
    { applied, batch_event: event = null, row }: WrittenRow,
    records: ReadonlyMap<string, ShadowBatchRecord>,
    written: string,
  ): Promise<void> {
    let recordJcs: string | null = null;
    if ('input' in row && row.input === 'batch_record') {
      const record = records.get(row.record.record_sha256);
      if (record === undefined) {
        throw new TypeError('La entrada batch_record llega sin su registro.');
      }
      recordJcs = canonicalJson(record.record);
    }
    await client.query(
      `INSERT INTO ${this.#schema}.chain_rows
         (strategy_version_id, chain_number, row_sha256, previous_row_sha256, row_jcs, record_jcs,
          applied_log_number, applied_segment_index, applied_position, record_segment_index,
          record_position, written_at_utc)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        row.strategy_version_id,
        row.chain_number,
        row.row_sha256,
        row.previous_row_sha256,
        canonicalJson(row as unknown as JsonValue),
        recordJcs,
        applied?.log_number ?? null,
        applied?.segment_index ?? null,
        applied?.position ?? null,
        recordJcs === null ? null : (event?.segment_index ?? null),
        recordJcs === null ? null : (event?.position ?? null),
        written,
      ],
    );
  }

  async latestState(): Promise<StoredState | null> {
    const { rows } = await this.#pool.query<{
      state_sha256: string;
      state_jcs: string;
      saved_at_utc: string;
    }>(
      `SELECT state_sha256, state_jcs, saved_at_utc FROM ${this.#schema}.engine_states
        ORDER BY write_order DESC LIMIT 1`,
    );
    const [row] = rows;
    if (row === undefined) {
      return null;
    }
    if (sha256Hex(row.state_jcs) !== row.state_sha256) {
      throw new TypeError('El estado guardado no tiene su hash.');
    }
    return {
      saved_at_ms: Date.parse(row.saved_at_utc),
      snapshot: JSON.parse(row.state_jcs) as EngineSnapshot,
    };
  }

  async registeredSince(versionId: string, fromNumber: number): Promise<StoredRows> {
    const { rows } = await this.#pool.query<{
      row_jcs: string;
      record_jcs: string | null;
      applied_log_number: number | null;
      applied_segment_index: number | null;
      applied_position: number | null;
      record_segment_index: number | null;
      record_position: number | null;
    }>(
      `SELECT row_jcs, record_jcs, applied_log_number, applied_segment_index, applied_position,
              record_segment_index, record_position
         FROM ${this.#schema}.chain_rows
        WHERE strategy_version_id = $1 AND chain_number >= $2
        ORDER BY chain_number`,
      [versionId, fromNumber],
    );
    const parsed: ShadowChainRow[] = [];
    const payloads = new Map<number, ShadowBatchRecord>();
    const batches = new Map<string, BatchCursor>();
    let applied: LogPosition | null = null;
    for (const item of rows) {
      if (
        item.applied_log_number !== null &&
        item.applied_segment_index !== null &&
        item.applied_position !== null
      ) {
        const position = {
          log_number: item.applied_log_number,
          position: item.applied_position,
          segment_index: item.applied_segment_index,
        };
        applied = applied === null || !positionBefore(position, applied) ? position : applied;
      }
      const row = parseRow(item.row_jcs);
      if (row.strategy_version_id !== versionId) {
        throw new TypeError('La fila guardada es de otra versión.');
      }
      if (item.record_jcs !== null) {
        payloads.set(row.chain_number, recordOf(row, item.record_jcs));
      }
      if (
        'input' in row &&
        row.input === 'batch_record' &&
        item.record_segment_index !== null &&
        item.record_position !== null
      ) {
        const cursor = {
          log_number: row.record.log_number,
          position: item.record_position,
          segment_index: item.record_segment_index,
          sequence: row.record.sequence,
        };
        const known = batches.get(cursor.sequence);
        if (known === undefined || positionBefore(known, cursor)) {
          batches.set(cursor.sequence, cursor);
        }
      }
      parsed.push(row);
    }
    const head = await this.#pool.query<{ chain_number: string; row_sha256: string }>(
      `SELECT chain_number, row_sha256 FROM ${this.#schema}.chain_rows
        WHERE strategy_version_id = $1 ORDER BY chain_number DESC LIMIT 1`,
      [versionId],
    );
    const last = head.rows[0];
    return {
      applied,
      batches,
      head:
        last === undefined
          ? { last_row_sha256: null, next_number: 0 }
          : { last_row_sha256: last.row_sha256, next_number: Number(last.chain_number) + 1 },
      payloads,
      rows: parsed,
    };
  }

  async latestStatus(): Promise<ShadowEngineStatus | null> {
    const { rows } = await this.#pool.query<{ status_jcs: string }>(
      `SELECT status_jcs FROM ${this.#schema}.engine_status ORDER BY write_order DESC LIMIT 1`,
    );
    const [row] = rows;
    return row === undefined ? null : shadowEngineStatusSchema.parse(JSON.parse(row.status_jcs));
  }

  async lastWrittenAt(): Promise<number | null> {
    const { rows } = await this.#pool.query<{ last: string | null }>(
      `SELECT GREATEST(
         (SELECT max(written_at_utc) FROM ${this.#schema}.chain_rows),
         (SELECT max(written_at_utc) FROM ${this.#schema}.signal_events),
         (SELECT max(written_at_utc) FROM ${this.#schema}.engine_status),
         (SELECT max(saved_at_utc) FROM ${this.#schema}.engine_states)) AS last`,
    );
    const last = rows[0]?.last ?? null;
    return last === null ? null : Date.parse(last);
  }
}
