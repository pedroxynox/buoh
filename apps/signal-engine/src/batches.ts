import { failureReason } from '@buoh/market-data-worker/lectura';

import {
  SHADOW_BATCH_SEQUENCES,
  type IndexCursor,
  type LogSource,
  type ShadowBatchSequence,
} from './capture.js';
import type { BatchCursor } from './engine.js';
import { batchRecordsOf } from './records.js';
import { checkedEvent } from './sequence.js';
import {
  ACTIVE_LOG_CHECK_MS,
  INDEX_PAGE_ROWS,
  READ_CONCURRENCY,
  WriteFailedError,
  type ServiceAlert,
  type ShadowService,
} from './service.js';

/**
 * Los registros de los lotes que lee el motor cada 30 s (ADR-0026 §2 y §3; precisión del PR 3b2 de
 * su §13): de los logs de los horarios y de las cotizaciones, cada evento nuevo, con su objeto
 * comprobado con su fila, derivado con las reglas de su log (`batchRecordsOf`) y aplicado con
 * `ShadowService.applyBatchEvent`, primero los horarios y después las cotizaciones. El cursor de
 * cada log, que guarda el estado del motor, dice hasta dónde se aplicó; al empezar, cada secuencia
 * empieza en el segmento 0 de su log activo, y en el corte semanal pasa al siguiente, como la
 * captura (precisión del PR 3b1, «El corte»).
 */

/** Cada cuánto se leen los logs de los lotes (§2). */
export const BATCH_INTERVAL_MS = 30_000;

export interface BatchFeedDeps {
  readonly capture: LogSource;
  readonly service: ShadowService;
  readonly now: () => number;
  readonly alert: (alert: ServiceAlert) => void;
}

const cursorOf = (cursor: BatchCursor): IndexCursor =>
  cursor.position < 0 ? null : { position: cursor.position, segment_index: cursor.segment_index };

export class BatchFeed {
  readonly #deps: BatchFeedDeps;
  /** Si la última vuelta de cada secuencia la dejó al día. */
  readonly #caughtUp = new Map<ShadowBatchSequence, boolean>();
  readonly #nextLogCheck = new Map<ShadowBatchSequence, number>();

  constructor(deps: BatchFeedDeps) {
    this.#deps = deps;
  }

  /** Si la última vuelta leyó todo lo que había en cada log de los lotes: una versión se activa entonces. */
  caughtUp(): boolean {
    return SHADOW_BATCH_SEQUENCES.every((sequence) => this.#caughtUp.get(sequence) === true);
  }

  /**
   * Una vuelta: lee y aplica lo nuevo de cada log de los lotes. Un fallo de lectura o un objeto que
   * no pasa sus comprobaciones avisa (`shadow_batch_read_failed`) y deja esa secuencia para la vuelta
   * siguiente; una escritura que falla rechaza con `WriteFailedError`.
   */
  async sync(): Promise<void> {
    for (const sequence of SHADOW_BATCH_SEQUENCES) {
      this.#caughtUp.set(sequence, false);
      try {
        this.#caughtUp.set(sequence, await this.read(sequence));
      } catch (error) {
        if (error instanceof WriteFailedError) {
          throw error;
        }
        this.#deps.alert({
          event: 'shadow_batch_read_failed',
          reason: error instanceof BatchReadError ? error.reason : failureReason(error),
          sequence,
        });
      }
    }
  }

  /** Lee la secuencia hasta el final de su log; da si quedó al día. */
  private async read(sequence: ShadowBatchSequence): Promise<boolean> {
    const { capture, service } = this.#deps;
    let cursor = service.batchCursor(sequence);
    if (cursor === null) {
      const active = await capture.activeLog(sequence, this.#deps.now());
      if (active === null) {
        return true;
      }
      await service.startBatchLog(sequence, active);
      cursor = service.batchCursor(sequence);
      if (cursor === null) {
        throw new TypeError('El cursor de los lotes no empezó.');
      }
    }
    for (;;) {
      const config = await capture.batchConfig(sequence, cursor.log_number);
      if (config === null) {
        // El paso de los lotes todavía no guardó el esquema de fuente en el log: espera, sin aviso.
        return true;
      }
      const rows = await capture.rowsAfter(
        sequence,
        cursor.log_number,
        cursorOf(cursor),
        INDEX_PAGE_ROWS,
      );
      if (rows.length === 0) {
        if (!(await this.nextLog(sequence, cursor))) {
          return true;
        }
        cursor = service.batchCursor(sequence) ?? cursor;
        continue;
      }
      for (let start = 0; start < rows.length; start += READ_CONCURRENCY) {
        const page = rows.slice(start, start + READ_CONCURRENCY);
        const reads = await Promise.all(page.map((row) => capture.readEvent(sequence, row)));
        for (const read of reads) {
          const checked = checkedEvent(read);
          if ('failed' in checked) {
            throw new BatchReadError(
              checked.failed === 'not_derivable' ? 'log_not_derivable' : 'object_check_failed',
            );
          }
          const next = {
            log_number: read.log_number,
            position: read.position,
            segment_index: read.segment_index,
            sequence,
          };
          await service.applyBatchEvent(
            next,
            batchRecordsOf(checked.event, sequence, read.log_number, config),
          );
          cursor = next;
        }
      }
      if (rows.length < INDEX_PAGE_ROWS) {
        return true;
      }
    }
  }

  /**
   * Sin filas nuevas en su log: si el log activo es otro, más nuevo, pasa al siguiente del suyo,
   * después de volver a consultar el suyo, porque el paso de los lotes lo termina antes de escribir
   * en el siguiente. Da si cambió de log o llegó algo entre las dos consultas.
   */
  private async nextLog(sequence: ShadowBatchSequence, cursor: BatchCursor): Promise<boolean> {
    const now = this.#deps.now();
    if (now < (this.#nextLogCheck.get(sequence) ?? 0)) {
      return false;
    }
    this.#nextLogCheck.set(sequence, now + ACTIVE_LOG_CHECK_MS);
    const { capture, service } = this.#deps;
    const active = await capture.activeLog(sequence, now);
    if (active === null || active <= cursor.log_number) {
      return false;
    }
    if ((await capture.rowsAfter(sequence, cursor.log_number, cursorOf(cursor), 1)).length > 0) {
      this.#nextLogCheck.set(sequence, 0);
      return true;
    }
    await service.startBatchLog(sequence, cursor.log_number + 1);
    return true;
  }
}

/** Un evento de un log de los lotes que no pasa sus comprobaciones: se vuelve a leer después. */
class BatchReadError extends Error {
  readonly reason: 'log_not_derivable' | 'object_check_failed';

  constructor(reason: 'log_not_derivable' | 'object_check_failed') {
    super(`Un evento de un log de los lotes no pasa sus comprobaciones (${reason}).`);
    this.name = 'BatchReadError';
    this.reason = reason;
  }
}
