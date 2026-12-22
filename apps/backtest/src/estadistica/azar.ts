import { createHash } from 'node:crypto';

/**
 * El azar de los remuestreos (ADR-0025 §7, §8 y §9): `xoshiro256**` (Blackman y Vigna, 2018), con
 * una semilla que sale del SHA-256 de la versión de la estrategia y del nombre de la prueba, así que
 * el mismo informe se repite byte a byte.
 *
 * - La semilla es el SHA-256 del JSON `[versión, prueba]` en UTF-8, como lo escribe
 *   `JSON.stringify`: sin espacios y con los caracteres fuera de ASCII sin escapar. El JSON separa
 *   los dos textos sin ambigüedad. Sus 32 bytes son los cuatro enteros de 64 bits del estado, en orden y cada uno
 *   en little-endian.
 * - Un índice de `[0, n)` sale de un entero de 64 bits por rechazo: se descartan los enteros desde
 *   el mayor múltiplo de `n` que cabe en 2⁶⁴, y del resto vale su resto entre `n`. Así no tiene sesgo.
 */

const MASK = (1n << 64n) - 1n;
const TWO_64 = 1n << 64n;

function rotateLeft(value: bigint, bits: bigint): bigint {
  return ((value << bits) | (value >> (64n - bits))) & MASK;
}

export class Xoshiro256StarStar {
  readonly #state: [bigint, bigint, bigint, bigint];

  constructor(state: readonly [bigint, bigint, bigint, bigint]) {
    if (state.some((word) => word < 0n || word > MASK)) {
      throw new RangeError('Cada palabra del estado tiene 64 bits.');
    }
    if (state.every((word) => word === 0n)) throw new RangeError('El estado no puede ser 0.');
    this.#state = [...state];
  }

  /** El siguiente entero de 64 bits. */
  next(): bigint {
    const s = this.#state;
    const result = (rotateLeft((s[1] * 5n) & MASK, 7n) * 9n) & MASK;
    const t = (s[1] << 17n) & MASK;
    s[2] ^= s[0];
    s[3] ^= s[1];
    s[1] ^= s[2];
    s[0] ^= s[3];
    s[2] ^= t;
    s[3] = rotateLeft(s[3], 45n);
    return result;
  }

  /** Un entero de `[0, n)`, sin sesgo. */
  index(n: number): number {
    if (!Number.isSafeInteger(n) || n < 1)
      throw new RangeError(`${String(n)} no es un entero positivo.`);
    const size = BigInt(n);
    const limit = TWO_64 - (TWO_64 % size);
    for (;;) {
      const value = this.next();
      if (value < limit) return Number(value % size);
    }
  }
}

/** El generador de una prueba de una versión de la estrategia. */
export function seededGenerator(strategyVersion: string, testName: string): Xoshiro256StarStar {
  const digest = createHash('sha256')
    .update(JSON.stringify([strategyVersion, testName]), 'utf8')
    .digest();
  const words = [0, 8, 16, 24].map((offset) => digest.readBigUInt64LE(offset));
  return new Xoshiro256StarStar(words as [bigint, bigint, bigint, bigint]);
}

export const RESAMPLES = 10_000;

export interface ResampleComparison {
  readonly resamples: number;
  /** Cuántos remuestreos suman lo mismo o menos que lo observado. */
  readonly at_or_below: number;
  /** `at_or_below / resamples`. */
  readonly fraction: number;
}

export interface ResampleInput {
  /** Los resultados en centavos de las operaciones que se remuestrean, en orden. */
  readonly pool_cents: readonly number[];
  /** Los resultados en centavos de las operaciones que se comparan. */
  readonly observed_cents: readonly number[];
  readonly strategy_version: string;
  readonly test_name: string;
  readonly resamples?: number;
}

function sumCents(values: readonly number[], name: string): number {
  let total = 0;
  for (const value of values) {
    if (!Number.isSafeInteger(value))
      throw new RangeError(`${name}: ${String(value)} no son centavos.`);
    total += value;
    if (!Number.isSafeInteger(total)) throw new RangeError(`${name}: la suma no es exacta.`);
  }
  return total;
}

/**
 * La comparación por remuestreo (ADR-0025 §7 y §9): `resamples` remuestreos con reemplazo de
 * `pool_cents`, cada uno con tantas operaciones como `observed_cents`, y qué fracción suma lo mismo
 * o menos que ellas. Las sumas son enteras, en centavos, así que son exactas. Cada remuestreo toma
 * sus índices en orden del mismo generador.
 */
export function resampleComparison(input: ResampleInput): ResampleComparison {
  const resamples = input.resamples ?? RESAMPLES;
  if (!Number.isSafeInteger(resamples) || resamples < 1) {
    throw new RangeError(`${String(resamples)} remuestreos no es un entero positivo.`);
  }
  const pool = input.pool_cents;
  sumCents(pool, 'pool_cents');
  if (pool.length === 0) throw new RangeError('No hay operaciones que remuestrear.');
  const observed = sumCents(input.observed_cents, 'observed_cents');
  const size = input.observed_cents.length;
  const generator = seededGenerator(input.strategy_version, input.test_name);
  let atOrBelow = 0;
  for (let resample = 0; resample < resamples; resample += 1) {
    let total = 0;
    for (let draw = 0; draw < size; draw += 1) {
      const value = pool[generator.index(pool.length)];
      if (value === undefined) throw new RangeError('El índice se salió de las operaciones.');
      total += value;
    }
    if (total <= observed) atOrBelow += 1;
  }
  return { resamples, at_or_below: atOrBelow, fraction: atOrBelow / resamples };
}
