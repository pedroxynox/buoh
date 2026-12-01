import { createHash, type Hash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

import {
  BACKTEST_PART_ROWS,
  BACKTEST_RESULT_MAX_BYTES,
  backtestResultSchema,
  canonicalJson,
  type BacktestResult,
  type JsonValue,
} from '@buoh/contracts';

import { PART_MAX_LINE_BYTES, PART_MAX_LOGICAL_BYTES } from './parts.js';

/**
 * Las partes y el manifiesto de un resultado (ADR-0024 §10; contratos de dominio, «Backtest»): cada
 * parte es NDJSON, una fila en JCS por línea, en gzip, con 50 000 filas salvo la última de su clase,
 * 16 MiB físicos, 64 MiB al descomprimirla y 64 KiB por línea como mucho. Se escribe a medida que
 * avanza el backtest: el gzip sale en miembros de 256 KiB de NDJSON como mucho, uno tras otro (un
 * gzip de varios miembros, RFC 1952 §2.2), así que la memoria de una parte no crece con sus filas.
 */

/** Como las partes de la vista para el motor: 16 MiB físicos como mucho. */
export const RESULT_PART_MAX_OBJECT_BYTES = 16 * 1024 * 1024;
/** Lo que se acumula de NDJSON antes de comprimirlo en un miembro del gzip. */
const MEMBER_BYTES = 256 * 1024;

/** Una parte abierta en el almacén: recibe sus bytes en gzip en orden y, al final, su nombre. */
export interface ResultPartWriter {
  write(chunk: Uint8Array): Promise<void> | void;
  /** `object_sha256` es el SHA-256 del gzip entero, que es su nombre (ADR-0023 §7). */
  close(objectSha256: string): Promise<void> | void;
  /** El backtest falló: lo escrito de esta parte no vale. */
  abort(): Promise<void> | void;
}

/**
 * Dónde quedan las partes: en el VPS, el directorio de salida de `buoh-backtest`; en la API, lo
 * que fije F2.8 (ADR-0025 §10). Una parte solo vale si la cita el manifiesto de un resultado
 * `completed`: las que cerró un backtest que falla después quedan sin citar, y quien recoge los
 * resultados no las usa. Dos backtests pueden dar una parte igual, con el mismo nombre.
 */
export interface ResultStore {
  openPart(partClass: 'decisions' | 'positions', partIndex: number): ResultPartWriter;
}

export type ResultPart = BacktestResult['parts'][number];

/** Un fallo de una parte que no cabe en sus límites: el resultado entero pasa a ser demasiado grande. */
export class PartLimitError extends Error {}

/** Las partes de una clase, de fila en fila. */
export class PartSequence {
  private readonly parts: ResultPart[] = [];
  private writer: ResultPartWriter | null = null;
  private logical: Hash | null = null;
  private object: Hash | null = null;
  private pending: string[] = [];
  private pendingBytes = 0;
  private logicalBytes = 0;
  private objectBytes = 0;
  private rows = 0;
  private readonly writes: Promise<void>[] = [];
  private failed = false;

  constructor(
    private readonly store: ResultStore,
    private readonly partClass: 'decisions' | 'positions',
  ) {}

  /** Las filas de esta clase. */
  rowCount(): number {
    return this.parts.reduce((sum, part) => sum + part.row_count, 0) + this.rows;
  }

  add(row: JsonValue): void {
    const line = `${canonicalJson(row)}\n`;
    const size = Buffer.byteLength(line);
    if (size - 1 > PART_MAX_LINE_BYTES) {
      throw new PartLimitError('Una fila pasa de 64 KiB.');
    }
    if (this.rows === BACKTEST_PART_ROWS) {
      this.closePart();
    }
    if (this.writer === null) {
      this.writer = this.store.openPart(this.partClass, this.parts.length);
      this.logical = createHash('sha256');
      this.object = createHash('sha256');
    }
    // Un miembro no pasa de 256 KiB: si la fila no cabe, sale antes lo acumulado.
    if (this.pendingBytes + size > MEMBER_BYTES) {
      this.compress();
    }
    this.pending.push(line);
    this.pendingBytes += size;
    this.logicalBytes += size;
    this.rows += 1;
    if (this.logicalBytes > PART_MAX_LOGICAL_BYTES) {
      throw new PartLimitError('Una parte pasa de 64 MiB.');
    }
  }

  private compress(): void {
    if (this.pending.length === 0 || this.writer === null) {
      return;
    }
    const text = Buffer.from(this.pending.join(''), 'utf8');
    this.pending = [];
    this.pendingBytes = 0;
    this.logical?.update(text);
    const member = gzipSync(text, { level: 9 });
    this.object?.update(member);
    this.objectBytes += member.byteLength;
    if (this.objectBytes > RESULT_PART_MAX_OBJECT_BYTES) {
      throw new PartLimitError('Una parte pasa de 16 MiB.');
    }
    this.writes.push(Promise.resolve(this.writer.write(member)));
  }

  private closePart(): void {
    const writer = this.writer;
    if (writer === null || this.logical === null || this.object === null) {
      return;
    }
    this.compress();
    const objectSha256 = this.object.digest('hex');
    this.parts.push({
      logical_bytes: this.logicalBytes,
      logical_sha256: this.logical.digest('hex'),
      object_bytes: this.objectBytes,
      object_sha256: objectSha256,
      part_class: this.partClass,
      part_index: this.parts.length,
      row_count: this.rows,
    });
    this.writes.push(Promise.resolve(writer.close(objectSha256)));
    this.writer = null;
    this.logical = null;
    this.object = null;
    this.logicalBytes = 0;
    this.objectBytes = 0;
    this.rows = 0;
  }

  /** Si hay bytes que el almacén todavía no confirmó. */
  hasPendingWrites(): boolean {
    return this.writes.length > 0;
  }

  /** Espera a que el almacén reciba lo que ya salió. */
  async drain(): Promise<void> {
    const writes = this.writes.splice(0);
    await Promise.all(writes);
  }

  /** Cierra la última parte y da las de esta clase. */
  async finish(): Promise<readonly ResultPart[]> {
    this.closePart();
    await this.drain();
    return this.parts;
  }

  /** El backtest falló: la parte abierta no vale, y las cerradas quedan sin citar. */
  async abort(): Promise<void> {
    if (this.failed) {
      return;
    }
    this.failed = true;
    const writer = this.writer;
    this.writer = null;
    this.pending = [];
    await Promise.allSettled(this.writes.splice(0));
    if (writer !== null) {
      await writer.abort();
    }
  }
}

/** El manifiesto en JCS, comprobado con su contrato y su techo de 1 MiB. */
export function resultManifestBytes(result: BacktestResult): Uint8Array {
  const parsed = backtestResultSchema.safeParse(result);
  if (!parsed.success) {
    throw new TypeError(`El resultado no cumple BacktestResult: ${parsed.error.message}`);
  }
  const bytes = Buffer.from(canonicalJson(result as unknown as JsonValue), 'utf8');
  if (bytes.byteLength > BACKTEST_RESULT_MAX_BYTES) {
    throw new PartLimitError('El manifiesto pasa de 1 MiB.');
  }
  return bytes;
}

/** Un almacén en memoria: las partes cerradas, por su SHA-256. Para las pruebas y la réplica. */
export class MemoryResultStore implements ResultStore {
  readonly objects = new Map<string, Uint8Array>();

  openPart(): ResultPartWriter {
    const chunks: Uint8Array[] = [];
    return {
      abort: () => undefined,
      close: (objectSha256) => {
        this.objects.set(objectSha256, Buffer.concat(chunks));
      },
      write: (chunk) => {
        chunks.push(chunk);
      },
    };
  }
}
