import { seededGenerator } from './azar.js';
import { exp, log } from './funciones.js';

/**
 * La deriva en `shadow` (ADR-0025 §9; ADR-0026 §7; precisión del PR 7b de su §13): la base de tiempo
 * de cada período, las horas en que la estrategia podía decidir una entrada, y las dos pruebas que
 * comparan `shadow` con la validación y la prueba fuera de muestra juntas, la de la frecuencia y la
 * del resultado. Sin red, sin reloj y sin azar sin semilla, con la exponencial y el logaritmo
 * propios (§8).
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Las horas y los días de la entrada de la estrategia (`entry`), en UTC, con el lunes en 0. */
export interface EntryWindow {
  readonly hours_utc: readonly number[] | null;
  readonly weekdays_utc: readonly number[] | null;
}

/** Un intervalo `[desde, hasta)` en milisegundos UTC. */
export interface MsInterval {
  readonly fromMs: number;
  readonly toMs: number;
}

function checkMs(value: number, name: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${name} no es un instante en milisegundos.`);
  }
}

/** El día UTC `AAAA-MM-DD` de un día desde 1970. */
function dateOf(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

/** Los intervalos, en orden y sin solaparse, con los que se tocan unidos. */
function merged(intervals: readonly MsInterval[]): readonly (readonly [number, number])[] {
  const sorted = intervals
    .map(({ fromMs, toMs }) => {
      checkMs(fromMs, 'El inicio del intervalo');
      checkMs(toMs, 'El fin del intervalo');
      return [fromMs, toMs] as const;
    })
    .filter(([from, to]) => to > from)
    .sort((left, right) => left[0] - right[0]);
  const out: [number, number][] = [];
  for (const [from, to] of sorted) {
    const last = out.at(-1);
    if (last !== undefined && from <= last[1]) {
      last[1] = Math.max(last[1], to);
    } else {
      out.push([from, to]);
    }
  }
  return out;
}

/**
 * El tiempo en que la estrategia podía decidir una entrada dentro de `[desde, hasta)`: con el
 * mercado abierto según el último horario de cada día que recibió el evaluador, sin detenerse, en
 * las horas y los días de su entrada y fuera de los intervalos bloqueados, que en `shadow` son las
 * faltas del motor (ADR-0026 §5). Recibe, en el orden de sus instantes, cada horario (`schedule`),
 * con el día y los intervalos que pasa el anfitrión al evaluador, y cada `detener` y `reanudar`, y
 * cada uno vale desde su instante, como en el evaluador (`statusAt`). Un día sin horario no cuenta:
 * el evaluador no decide (`schedule_unknown`). No resta la gracia de una reapertura ni lo que una
 * compra o un vencimiento con el mercado cerrado no deja abrir, que duran segundos.
 */
export class DecidableClock {
  readonly #toMs: number;
  readonly #hours: readonly number[] | null;
  readonly #weekdays: ReadonlySet<number> | null;
  readonly #blocked: readonly (readonly [number, number])[];
  readonly #schedules = new Map<string, readonly (readonly [number, number])[]>();
  #stopped = false;
  #cursor: number;
  #totalMs = 0;
  #finished = false;

  constructor(input: {
    readonly entry: EntryWindow;
    readonly fromMs: number;
    readonly toMs: number;
    /** Lo que no cuenta aunque el mercado esté abierto: en `shadow`, las faltas del motor. */
    readonly blocked?: readonly MsInterval[];
  }) {
    checkMs(input.fromMs, 'El inicio');
    checkMs(input.toMs, 'El fin');
    if (input.toMs < input.fromMs) {
      throw new RangeError('El período no puede terminar antes de empezar.');
    }
    const { hours_utc: hours, weekdays_utc: weekdays } = input.entry;
    this.#toMs = input.toMs;
    this.#hours = hours === null ? null : [...new Set(hours)].sort((left, right) => left - right);
    this.#weekdays = weekdays === null ? null : new Set(weekdays);
    this.#blocked = merged(input.blocked ?? []);
    this.#cursor = input.fromMs;
  }

  /** El horario de un día desde `instantMs`: sustituye al que tenía, como en el evaluador. */
  schedule(instantMs: number, date: string, intervals: readonly MsInterval[]): void {
    this.#advance(instantMs);
    this.#schedules.set(
      date,
      intervals.map(({ fromMs, toMs }) => {
        checkMs(fromMs, 'El inicio del intervalo');
        checkMs(toMs, 'El fin del intervalo');
        return [fromMs, toMs] as const;
      }),
    );
  }

  /** Un `detener` en `instantMs`: no cuenta hasta el `reanudar` siguiente. */
  stop(instantMs: number): void {
    this.#advance(instantMs);
    this.#stopped = true;
  }

  /** Un `reanudar` en `instantMs`. */
  resume(instantMs: number): void {
    this.#advance(instantMs);
    this.#stopped = false;
  }

  /** El tiempo que podía decidir, en milisegundos, hasta el fin del período. */
  finish(): number {
    if (!this.#finished) {
      this.#advance(this.#toMs);
      this.#finished = true;
    }
    return this.#totalMs;
  }

  /** Suma lo que podía decidir hasta `instantMs` con el estado de ahora. */
  #advance(instantMs: number): void {
    checkMs(instantMs, 'El instante');
    if (this.#finished) {
      throw new RangeError('El período ya terminó.');
    }
    const to = Math.min(instantMs, this.#toMs);
    if (to > this.#cursor) {
      if (!this.#stopped) {
        this.#totalMs += this.#decidableMs(this.#cursor, to);
      }
      this.#cursor = to;
    }
  }

  /** Lo que podía decidir en `[desde, hasta)`, con el mercado abierto y sin detenerse. */
  #decidableMs(fromMs: number, toMs: number): number {
    let total = 0;
    for (let day = Math.floor(fromMs / DAY_MS); day <= Math.floor((toMs - 1) / DAY_MS); day += 1) {
      // 1970-01-01 fue jueves, el día 3 si el lunes es el 0 (`entryHolds`).
      if (this.#weekdays !== null && !this.#weekdays.has((day + 3) % 7)) {
        continue;
      }
      const intervals = this.#schedules.get(dateOf(day));
      if (intervals === undefined) {
        continue;
      }
      const dayStart = day * DAY_MS;
      const lo = Math.max(fromMs, dayStart);
      const hi = Math.min(toMs, dayStart + DAY_MS);
      for (const [open, close] of intervals) {
        const from = Math.max(lo, open);
        const to = Math.min(hi, close);
        if (to > from) {
          total += this.#withinEntry(dayStart, from, to);
        }
      }
    }
    return total;
  }

  /** Lo de `[desde, hasta)`, de un mismo día, en las horas de la entrada y fuera de lo bloqueado. */
  #withinEntry(dayStart: number, fromMs: number, toMs: number): number {
    if (this.#hours === null) {
      return this.#unblocked(fromMs, toMs);
    }
    let total = 0;
    for (const hour of this.#hours) {
      const from = Math.max(fromMs, dayStart + hour * HOUR_MS);
      const to = Math.min(toMs, dayStart + (hour + 1) * HOUR_MS);
      if (to > from) {
        total += this.#unblocked(from, to);
      }
    }
    return total;
  }

  #unblocked(fromMs: number, toMs: number): number {
    let total = toMs - fromMs;
    for (const [from, to] of this.#blocked) {
      if (from >= toMs) {
        break;
      }
      const overlap = Math.min(to, toMs) - Math.max(from, fromMs);
      if (overlap > 0) {
        total -= overlap;
      }
    }
    return total;
  }
}

/** Lo que da una prueba de dos colas. */
export interface TwoTailedTest {
  /** `P(X ≤ k)`. */
  readonly lower_tail: number;
  /** `P(X ≥ k)`. */
  readonly upper_tail: number;
  /** El doble de la menor de las dos colas, con un máximo de 1 (§8). */
  readonly p_value: number;
}

/**
 * La prueba de dos colas de `k` éxitos en una binomial de `n` intentos con probabilidad `p`, y
 * `q = 1 − p` dada aparte, para que no pierda cifras al restar. `P(X = k)` sale de
 * `e^(k ln p + (n−k) ln q + ln C(n, k))`, sumados en ese orden, con `ln C(n, k)` como la suma, de 1 a
 * `m`, de `ln(n − m + i) − ln i`, con `m` el menor de `k` y `n − k`; la cola de abajo suma de `k` a 0 con
 * `P(X = j − 1) = P(X = j) · j/(n − j + 1) · (q/p)`, y la de arriba de `k` a `n` con
 * `P(X = j + 1) = P(X = j) · (n − j)/(j + 1) · (p/q)`, cada una entera. Si `P(X = k)` se desborda por
 * abajo, la cola de su lado es 0 y la otra 1, como en la de Poisson (`poissonTest`).
 */
export function binomialTwoTailed(k: number, n: number, p: number, q: number): TwoTailedTest {
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new RangeError(`${String(n)} no es un número de intentos.`);
  }
  if (!Number.isSafeInteger(k) || k < 0 || k > n) {
    throw new RangeError(`${String(k)} no es un número de éxitos de ${String(n)}.`);
  }
  if (!(p >= 0 && p <= 1 && q >= 0 && q <= 1) || Math.abs(p + q - 1) > 4 * Number.EPSILON) {
    throw new RangeError(`${String(p)} y ${String(q)} no son una probabilidad y su complemento.`);
  }
  if (p === 0 || q === 0) {
    // Con p = 0, X es 0 siempre; con q = 0, es n.
    const certain = p === 0 ? 0 : n;
    const lower = k >= certain ? 1 : 0;
    const upper = k <= certain ? 1 : 0;
    return {
      lower_tail: lower,
      upper_tail: upper,
      p_value: Math.min(1, 2 * Math.min(lower, upper)),
    };
  }
  // ln C(n, k) = ln C(n, m), con m el menor de k y n − k: la suma de ln((n − m + i)/i), de 1 a m.
  const m = Math.min(k, n - k);
  let logMass = k * log(p) + (n - k) * log(q);
  for (let i = 1; i <= m; i += 1) logMass += log(n - m + i) - log(i);
  const mass = exp(logMass);
  if (mass === 0) {
    const lowerSide = k < n * p;
    return { lower_tail: lowerSide ? 0 : 1, upper_tail: lowerSide ? 1 : 0, p_value: 0 };
  }
  const down = q / p;
  const up = p / q;
  let lower = 0;
  let term = mass;
  for (let j = k; j > 0; j -= 1) {
    lower += term;
    term = ((term * j) / (n - j + 1)) * down;
  }
  lower += term;
  let upper = 0;
  term = mass;
  for (let j = k; j < n; j += 1) {
    upper += term;
    term = ((term * (n - j)) / (j + 1)) * up;
  }
  upper += term;
  lower = Math.min(1, lower);
  upper = Math.min(1, upper);
  return { lower_tail: lower, upper_tail: upper, p_value: Math.min(1, 2 * Math.min(lower, upper)) };
}

/** Lo que compara la prueba de la frecuencia. */
export interface DriftFrequencyInput {
  /** Las operaciones de la validación y de la prueba fuera de muestra, juntas. */
  readonly reference_trades: number;
  /** Las horas en que podía decidir en esos dos períodos, en milisegundos. */
  readonly reference_ms: number;
  readonly shadow_trades: number;
  readonly shadow_ms: number;
}

/**
 * La prueba de la frecuencia (ADR-0025 §9, precisión del PR 7b de ADR-0026 §13): la de Poisson de
 * dos colas de dos muestras, condicionada a su total. Si las dos tienen el mismo ritmo por hora en
 * que podía decidir, las operaciones de `shadow`, dado el total de las dos, siguen una binomial con
 * la parte de las horas que es de `shadow`. Así cuenta también el azar del ritmo de referencia.
 */
export function driftFrequencyTest(input: DriftFrequencyInput): TwoTailedTest {
  const { reference_trades: refTrades, reference_ms: refMs } = input;
  const { shadow_trades: shadowTrades, shadow_ms: shadowMs } = input;
  for (const [value, name] of [
    [refTrades, 'reference_trades'],
    [refMs, 'reference_ms'],
    [shadowTrades, 'shadow_trades'],
    [shadowMs, 'shadow_ms'],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`${name}: ${String(value)} no es un entero no negativo.`);
    }
  }
  const totalMs = refMs + shadowMs;
  if (totalMs === 0) {
    throw new RangeError('No hay horas en que pudiera decidir.');
  }
  return binomialTwoTailed(
    shadowTrades,
    refTrades + shadowTrades,
    shadowMs / totalMs,
    refMs / totalMs,
  );
}

/** Las permutaciones de la prueba del resultado, como los remuestreos de ADR-0025 §7. */
export const DRIFT_PERMUTATIONS = 10_000;

export interface PermutationComparison {
  readonly permutations: number;
  /** Cuántas permutaciones dan a `shadow` una suma igual o menor que la suya. */
  readonly at_or_below: number;
}

export interface DriftResultInput {
  /** Los resultados en centavos de la validación y de la prueba fuera de muestra, en su orden. */
  readonly reference_cents: readonly number[];
  /** Los de `shadow`, en el orden de su liquidación. */
  readonly shadow_cents: readonly number[];
  readonly strategy_version: string;
  readonly test_name: string;
  readonly permutations?: number;
}

function sumCents(values: readonly number[], name: string): number {
  let total = 0;
  for (const value of values) {
    if (!Number.isSafeInteger(value)) {
      throw new RangeError(`${name}: ${String(value)} no son centavos.`);
    }
    total += value;
    if (!Number.isSafeInteger(total)) {
      throw new RangeError(`${name}: la suma no es exacta.`);
    }
  }
  return total;
}

/**
 * La prueba del resultado (ADR-0025 §9, precisión del PR 7b de ADR-0026 §13): una prueba de
 * permutaciones de dos muestras. Junta las operaciones de referencia y las de `shadow`, en ese
 * orden, y en cada permutación toma al azar, sin reemplazo, tantas como tiene `shadow`, con
 * `xoshiro256**` y su semilla (§8): cuenta cuántas veces suman lo mismo o menos que las de `shadow`.
 * Si `shadow` es más de la mitad, sortea las de referencia y resta su suma del total, que da lo mismo
 * con menos sorteos. Cada permutación sigue barajando la lista que dejó la anterior (Fisher-Yates
 * parcial), y lo primero de la lista es siempre una muestra uniforme. Las sumas son enteras, en
 * centavos, así que son exactas. Sin operaciones de referencia, cada permutación es `shadow` entera.
 */
export function driftResultTest(input: DriftResultInput): PermutationComparison {
  const permutations = input.permutations ?? DRIFT_PERMUTATIONS;
  if (!Number.isSafeInteger(permutations) || permutations < 1) {
    throw new RangeError(`${String(permutations)} permutaciones no es un entero positivo.`);
  }
  const observed = sumCents(input.shadow_cents, 'shadow_cents');
  const pool = [...input.reference_cents, ...input.shadow_cents];
  const total = sumCents(pool, 'las operaciones');
  const size = pool.length;
  const shadow = input.shadow_cents.length;
  if (shadow === 0) {
    throw new RangeError('No hay operaciones de shadow que comparar.');
  }
  const draws = Math.min(shadow, size - shadow);
  const complement = draws !== shadow;
  const generator = seededGenerator(input.strategy_version, input.test_name);
  let atOrBelow = 0;
  for (let permutation = 0; permutation < permutations; permutation += 1) {
    let sum = 0;
    for (let i = 0; i < draws; i += 1) {
      const j = i + generator.index(size - i);
      const chosen = pool[j];
      const current = pool[i];
      if (chosen === undefined || current === undefined) {
        throw new RangeError('El índice se salió de las operaciones.');
      }
      pool[j] = current;
      pool[i] = chosen;
      sum += chosen;
    }
    if ((complement ? total - sum : sum) <= observed) atOrBelow += 1;
  }
  return { permutations, at_or_below: atOrBelow };
}

/**
 * Los niveles de cada prueba diaria (ADR-0025 §9, precisión del PR 7b de ADR-0026 §13): el 1 % de
 * la ADR, bajado por los pasos 1 %, 0,5 %, 0,1 %, 0,05 %… hasta que cada prueba, sola, pausa por
 * azar una versión sin deriva como mucho un 2,5 % de las veces en 56 días de pruebas diarias, la
 * mitad del 5 % de ADR-0026 §7, así que las dos juntas no pasan del 5 %. Lo miden los vectores de
 * `scripts/evidencia-f2-10/medir-falsas-alarmas.mjs`. La del resultado es una fracción exacta de las
 * permutaciones.
 */
export const DRIFT_LEVELS = {
  /** La frecuencia: hay deriva con `p < frequency`. */
  frequency: 1e-5,
  /** El resultado: hay deriva si menos de `1 / result_denominator` de las permutaciones suman lo mismo o menos. */
  result_denominator: 1000,
} as const;

/** Lo mínimo para cada prueba: 72 horas en que podía decidir y 10 operaciones en `shadow` (§9). */
export const DRIFT_MINIMUMS = {
  frequency_ms: 72 * HOUR_MS,
  result_trades: 10,
} as const;

/** Si la prueba del resultado da deriva: menos de `1/result_denominator` de las permutaciones. */
export function resultDrifts(comparison: PermutationComparison): boolean {
  return comparison.at_or_below * DRIFT_LEVELS.result_denominator < comparison.permutations;
}

/** Si la prueba de la frecuencia da deriva. */
export function frequencyDrifts(test: TwoTailedTest): boolean {
  return test.p_value < DRIFT_LEVELS.frequency;
}
