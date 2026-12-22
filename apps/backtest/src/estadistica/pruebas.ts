import { exp, log } from './funciones.js';

/**
 * La prueba de Poisson de la deriva por frecuencia (ADR-0025 §8 y §9) y la binomial de los
 * controles (§4), con la exponencial y el logaritmo propios.
 */

export interface PoissonTest {
  /** `P(X ≤ k)`. */
  readonly lower_tail: number;
  /** `P(X ≥ k)`. */
  readonly upper_tail: number;
  /** El p de dos colas: el doble de la menor de las dos colas, con un máximo de 1. */
  readonly p_value: number;
}

const HALF_EPSILON = Number.EPSILON / 2;
const MIN_NORMAL = 2 ** -1022;

/**
 * La prueba de Poisson de dos colas de `observed` operaciones frente a las `expected` que espera su
 * ritmo. `P(X = k)` sale de `e^(−μ + k ln μ − ln k!)`, con `ln k!` como la suma de `ln i` de 1 a `k`;
 * la cola de abajo suma de `k` a 0 con `P(X = j − 1) = P(X = j) · j/μ`, y la de arriba de `k` en
 * adelante con `P(X = j + 1) = P(X = j) · μ/(j + 1)`, hasta que, pasado `μ`, un término ya no cambia
 * la suma. Si `P(X = k)` se desborda por abajo, la cola de su lado es 0 y la otra 1.
 */
export function poissonTest(observed: number, expected: number): PoissonTest {
  if (!Number.isSafeInteger(observed) || observed < 0) {
    throw new RangeError(`${String(observed)} no es un número de operaciones.`);
  }
  if (!(expected >= 0) || !Number.isFinite(expected)) {
    throw new RangeError(`${String(expected)} no es un número esperado de operaciones.`);
  }
  if (expected === 0) {
    const upper = observed === 0 ? 1 : 0;
    return { lower_tail: 1, upper_tail: upper, p_value: Math.min(1, 2 * upper) };
  }
  let logFactorial = 0;
  for (let i = 1; i <= observed; i += 1) logFactorial += log(i);
  const mass = exp(-expected + observed * log(expected) - logFactorial);
  if (mass === 0) {
    // `P(X = k)` se desborda por abajo, así que `k` está lejos de `μ`: la cola de su lado es menor
    // que el menor binario64 positivo dividido por lo que decrece cada término, y la otra, 1.
    const lowerSide = observed < expected;
    return { lower_tail: lowerSide ? 0 : 1, upper_tail: lowerSide ? 1 : 0, p_value: 0 };
  }
  let lower = 0;
  let term = mass;
  for (let j = observed; j >= 0; j -= 1) {
    lower += term;
    term = (term * j) / expected;
  }
  let upper = 0;
  term = mass;
  for (let j = observed; ; j += 1) {
    upper += term;
    term = (term * expected) / (j + 1);
    if (term === 0 || (j + 1 > expected && term <= upper * HALF_EPSILON)) break;
  }
  lower = Math.min(1, lower);
  upper = Math.min(1, upper);
  return { lower_tail: lower, upper_tail: upper, p_value: Math.min(1, 2 * Math.min(lower, upper)) };
}

/**
 * `P(X ≥ k)` de una binomial de `n` intentos con probabilidad `p`, como la de los controles: con 20
 * y un 5 %, `P(X ≥ 4)` ≈ 1,6 % (ADR-0025 §4). `P(X = 0)` es `(1 − p)^n`, multiplicado de uno en uno,
 * `P(X = j + 1) = P(X = j) · (n − j)/(j + 1) · p/(1 − p)`, y la cola suma de `k` a `n`. Si
 * `(1 − p)^n` no es un binario64 normal, es un error.
 */
export function binomialUpperTail(successes: number, trials: number, probability: number): number {
  if (!Number.isSafeInteger(trials) || trials < 0) {
    throw new RangeError(`${String(trials)} no es un número de intentos.`);
  }
  if (!Number.isSafeInteger(successes) || successes < 0) {
    throw new RangeError(`${String(successes)} no es un número de éxitos.`);
  }
  if (!(probability >= 0 && probability <= 1)) {
    throw new RangeError(`La probabilidad ${String(probability)} no está en [0, 1].`);
  }
  if (successes === 0) return 1;
  if (successes > trials) return 0;
  if (probability === 1) return 1;
  if (probability === 0) return 0;
  const ratio = probability / (1 - probability);
  let term = 1;
  for (let i = 0; i < trials; i += 1) term *= 1 - probability;
  if (term < MIN_NORMAL) {
    // Con `(1 − p)^n` subnormal, la recurrencia perdería sus cifras: es para las `n` pequeñas de
    // los controles.
    throw new RangeError(`(1 − ${String(probability)})^${String(trials)} se desborda por abajo.`);
  }
  let tail = 0;
  for (let j = 0; j <= trials; j += 1) {
    if (j >= successes) tail += term;
    term = ((term * (trials - j)) / (j + 1)) * ratio;
  }
  return Math.min(1, tail);
}
