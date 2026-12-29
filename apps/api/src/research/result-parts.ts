import { gunzipSync } from 'node:zlib';

import {
  backtestDecisionSchema,
  backtestPositionSchema,
  type BacktestPosition,
  type BacktestResult,
} from '@buoh/contracts';
import type { ResultPartWriter, ResultStore } from '@buoh/backtest/ejecutar';

/**
 * Lo que el hijo de la API lee de las partes de sus backtests (ADR-0024 §10; ADR-0025 §7 y §10):
 * NDJSON, una fila en JCS por línea, en gzip de varios miembros, cada uno con líneas enteras
 * (`PartSequence` de `apps/backtest`). Lo usan el hijo y sus pruebas y, desde el PR 7b de ADR-0026
 * §13, la base de la deriva en el padre, que solo lee las partes de posiciones
 * (`positionCentsOf`).
 */

const UTF8 = new TextDecoder('utf-8', { fatal: true });

const NOOP_WRITER: ResultPartWriter = {
  write: () => undefined,
  close: () => undefined,
  abort: () => undefined,
};

/** Las líneas de un trozo de NDJSON que termina en salto de línea. */
function linesOf(bytes: Uint8Array): string[] {
  const text = UTF8.decode(bytes);
  if (text === '') {
    return [];
  }
  if (!text.endsWith('\n')) {
    throw new TypeError('Un trozo de una parte no termina en una línea entera.');
  }
  return text.slice(0, -1).split('\n');
}

function centsOfLine(line: string): number {
  const cents = (JSON.parse(line) as { result_cents?: unknown }).result_cents;
  if (typeof cents !== 'number' || !Number.isSafeInteger(cents)) {
    throw new TypeError('Una posición no tiene su resultado en centavos.');
  }
  return cents;
}

/**
 * El almacén de las partes de la réplica (ADR-0025 §6 y §7): no las guarda, porque sus partes ya
 * están en `permanente/` (ADR-0024 §9), pero de cada parte de posiciones guarda el resultado en centavos de
 * cada una, en su orden, por el SHA-256 de su gzip. Así la réplica da las operaciones de su
 * validación, que remuestrea la comparación de la prueba fuera de muestra, sin guardar sus filas.
 * Las partes de decisiones no se leen.
 */
export class TradeCentsStore implements ResultStore {
  readonly #cents = new Map<string, readonly number[]>();

  openPart(partClass: 'decisions' | 'positions'): ResultPartWriter {
    if (partClass !== 'positions') {
      return NOOP_WRITER;
    }
    const cents: number[] = [];
    return {
      write: (chunk) => {
        for (const line of linesOf(gunzipSync(chunk))) {
          cents.push(centsOfLine(line));
        }
      },
      close: (objectSha256) => {
        this.#cents.set(objectSha256, cents);
      },
      abort: () => undefined,
    };
  }

  /** El resultado de cada operación de un backtest terminado, en su orden; `null` si falló. */
  tradeCents(result: BacktestResult): number[] | null {
    if (result.status !== 'completed') {
      return null;
    }
    const cents: number[] = [];
    for (const part of result.parts) {
      if (part.part_class !== 'positions') {
        continue;
      }
      const own = this.#cents.get(part.object_sha256);
      if (own?.length !== part.row_count) {
        throw new TypeError('Falta una parte de posiciones de la réplica.');
      }
      cents.push(...own);
    }
    return cents;
  }
}

/**
 * El resultado en centavos de cada operación de un backtest terminado, en su orden, de sus partes de
 * posiciones en un almacén en memoria, sin leer las de decisiones: lo que remuestrea la prueba del
 * resultado de la deriva (PR 7b de ADR-0026 §13). Comprueba cada fila con su contrato.
 */
export function positionCentsOf(
  result: BacktestResult,
  objects: ReadonlyMap<string, Uint8Array>,
): number[] {
  if (result.status !== 'completed') {
    throw new TypeError('Solo un backtest terminado tiene sus operaciones.');
  }
  const cents: number[] = [];
  for (const part of result.parts) {
    if (part.part_class !== 'positions') {
      continue;
    }
    const bytes = objects.get(part.object_sha256);
    if (bytes === undefined) {
      throw new TypeError('Falta una parte de posiciones.');
    }
    const lines = linesOf(gunzipSync(bytes));
    if (lines.length !== part.row_count) {
      throw new TypeError('Una parte no tiene sus filas.');
    }
    for (const line of lines) {
      cents.push(backtestPositionSchema.parse(JSON.parse(line) as unknown).result_cents);
    }
  }
  return cents;
}

/** Una operación fuera de muestra, con lo que usan la prueba por apuestas y la línea base. */
export interface OutOfSampleTrade {
  /** Su compra, en milisegundos UTC. */
  readonly start_utc_ms: number;
  /** El instante de la decisión que la liquida. */
  readonly settled_utc_ms: number;
  readonly result_cents: number;
  readonly stake_cents: number;
  /** La comisión de un multiplicador o el pago de un sube/baja, en USD, con `cost_scale`. */
  readonly cost_kind: 'commission' | 'payout';
  readonly cost_applied: string;
  /** En un sube/baja, si salió al precio de entrada, que pierde; `null` en un multiplicador. */
  readonly tie: boolean | null;
}

/** Un decimal sin ceros sobrantes, para comparar dos precios. */
function normalDecimal(value: string): string {
  if (!value.includes('.')) {
    return value;
  }
  const trimmed = value.replace(/0+$/u, '');
  return trimmed.endsWith('.') ? trimmed.slice(0, -1) : trimmed;
}

/** Los centavos de una apuesta en USD con como mucho dos decimales, como `10`. */
function stakeCents(stake: string): number {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/u.exec(stake);
  if (match === null) {
    throw new TypeError('Una apuesta no son centavos enteros.');
  }
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
}

/**
 * Las operaciones de un backtest terminado, de sus partes en un almacén en memoria (las de la prueba
 * fuera de muestra, de como mucho 56 días): de cada posición, en su orden, su compra, el instante de
 * su liquidación (la decisión `liquidar` que cita), su resultado, su apuesta, su costo y, en un
 * sube/baja, si fue un empate. Comprueba cada fila con su contrato.
 */
export function outOfSampleTrades(
  result: BacktestResult,
  objects: ReadonlyMap<string, Uint8Array>,
): OutOfSampleTrade[] {
  const settled = new Map<number, number>();
  const positions: BacktestPosition[] = [];
  for (const part of result.parts) {
    const bytes = objects.get(part.object_sha256);
    if (bytes === undefined) {
      throw new TypeError('Falta una parte de la prueba fuera de muestra.');
    }
    const lines = linesOf(gunzipSync(bytes));
    if (lines.length !== part.row_count) {
      throw new TypeError('Una parte no tiene sus filas.');
    }
    for (const line of lines) {
      const row: unknown = JSON.parse(line);
      if (part.part_class === 'positions') {
        positions.push(backtestPositionSchema.parse(row));
        continue;
      }
      const decision = backtestDecisionSchema.parse(row);
      if (decision.decision === 'liquidar') {
        settled.set(decision.decision_number, Date.parse(decision.instant_utc));
      }
    }
  }
  return positions.map((position) => {
    const settledAt = settled.get(position.close_decision_number);
    if (settledAt === undefined) {
      throw new TypeError('Una posición no tiene su liquidación.');
    }
    const riseFall = position.won !== null;
    return {
      start_utc_ms: Date.parse(position.purchase_utc),
      settled_utc_ms: settledAt,
      result_cents: position.result_cents,
      stake_cents: stakeCents(position.stake),
      cost_kind: position.costs.kind,
      cost_applied: position.costs.applied,
      tie: riseFall
        ? position.exit.price !== null &&
          normalDecimal(position.exit.price) === normalDecimal(position.entry.price)
        : null,
    };
  });
}
