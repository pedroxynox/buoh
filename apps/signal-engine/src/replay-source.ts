import {
  sha256HexSchema,
  strategyDefinitionSchema,
  utcTimestampMsSchema,
  type ShadowChainRow,
} from '@buoh/contracts';
import pg from 'pg';
import type { Pool } from 'pg';
import { z } from 'zod';

import type { BatchCursor } from './engine.js';
import type { RecordedVersion, ReplaySource } from './replay.js';
import { parseRow, SIGNALS_SCHEMA } from './store.js';

/**
 * Lo que lee `decisions:replay` de `buoh_senales` (ADR-0026 §9; PR 8 de su §13), con un rol que lo
 * pueda leer, como el del motor en una sesión de solo lectura (`cli/replica.ts`): las versiones con filas en el período, sus filas con
 * la posición del evento de cada registro de los lotes, y, del estado que el motor guardó con la fila
 * de la activación, en la misma transacción y con su misma hora, el contexto de la versión y el
 * cursor de cada log de los lotes. Solo hace `SELECT`.
 */

const SCHEMA_NAME = /^[a-z][a-z0-9_]{0,62}$/u;
const prefixedSha256 = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const count = z.number().int().min(0);
const cursorSchema = z.strictObject({
  log_number: z.number().int().min(1),
  position: z.number().int().min(-1),
  segment_index: count,
  sequence: z.string().regex(/^[A-Za-z0-9_]{1,64}$/u),
});
const contextSchema = z.object({
  definition: z.unknown(),
  evidence: z.strictObject({
    approval_audit_event_id: z.string().min(1),
    report_id: prefixedSha256,
  }),
  source_schema_sha256: sha256HexSchema,
});

export class PostgresReplaySource implements ReplaySource {
  readonly #pool: Pick<Pool, 'query'>;
  readonly #schema: string;

  constructor(pool: Pick<Pool, 'query'>, schema: string = SIGNALS_SCHEMA) {
    if (!SCHEMA_NAME.test(schema)) {
      throw new TypeError('El esquema del motor es de minúsculas, cifras y _.');
    }
    this.#pool = pool;
    this.#schema = pg.escapeIdentifier(schema);
  }

  async versionsIn(fromUtc: string, toUtc: string): Promise<readonly string[]> {
    utcTimestampMsSchema.parse(fromUtc);
    utcTimestampMsSchema.parse(toUtc);
    const { rows } = await this.#pool.query<{ strategy_version_id: string }>(
      `SELECT DISTINCT strategy_version_id FROM ${this.#schema}.chain_rows
        WHERE (row_jcs::jsonb ->> 'instant_utc') COLLATE "C" >= $1
          AND (row_jcs::jsonb ->> 'instant_utc') COLLATE "C" <= $2
        ORDER BY strategy_version_id`,
      [fromUtc, toUtc],
    );
    return rows.map((row) => prefixedSha256.parse(row.strategy_version_id));
  }

  async recorded(versionId: string): Promise<RecordedVersion> {
    prefixedSha256.parse(versionId);
    const { rows } = await this.#pool.query<{
      row_jcs: string;
      record_segment_index: number | null;
      record_position: number | null;
      written_at_utc: string;
    }>(
      `SELECT row_jcs, record_segment_index, record_position, written_at_utc
         FROM ${this.#schema}.chain_rows
        WHERE strategy_version_id = $1
        ORDER BY chain_number`,
      [versionId],
    );
    const parsed: ShadowChainRow[] = [];
    const batchEvents = new Map<
      number,
      { readonly segment_index: number; readonly position: number } | null
    >();
    for (const [index, item] of rows.entries()) {
      const row = parseRow(item.row_jcs);
      if (row.strategy_version_id !== versionId || row.chain_number !== index) {
        throw new TypeError('Las filas guardadas de la versión no van seguidas desde 0.');
      }
      if ('input' in row && row.input === 'batch_record') {
        batchEvents.set(
          row.chain_number,
          item.record_segment_index === null || item.record_position === null
            ? null
            : { position: item.record_position, segment_index: item.record_segment_index },
        );
      }
      parsed.push(row);
    }
    const first = rows[0];
    return {
      activation:
        first === undefined ? null : await this.activation(versionId, first.written_at_utc),
      batchEvents,
      rows: parsed,
      strategy_version_id: versionId,
    };
  }

  /** Del estado guardado con la fila de la activación: el contexto y los cursores de los lotes. */
  private async activation(
    versionId: string,
    writtenAtUtc: string,
  ): Promise<RecordedVersion['activation']> {
    const { rows } = await this.#pool.query<{ context: unknown; batches: unknown }>(
      `SELECT v.value -> 'context' AS context, s.state_jcs::jsonb -> 'batches' AS batches
         FROM ${this.#schema}.engine_states s
        CROSS JOIN LATERAL jsonb_array_elements(s.state_jcs::jsonb -> 'versions') AS v(value)
        WHERE s.saved_at_utc = $1 AND v.value ->> 'strategy_version_id' = $2
        ORDER BY s.write_order
        LIMIT 1`,
      [writtenAtUtc, versionId],
    );
    const found = rows[0];
    if (found === undefined) {
      return null;
    }
    const context = contextSchema.parse(found.context);
    const batches = new Map<string, BatchCursor | null>();
    for (const cursor of z.array(cursorSchema).parse(found.batches)) {
      batches.set(cursor.sequence, cursor);
    }
    return {
      batches,
      context: {
        definition: strategyDefinitionSchema.parse(context.definition),
        evidence: context.evidence,
        source_schema_sha256: context.source_schema_sha256,
      },
    };
  }
}
