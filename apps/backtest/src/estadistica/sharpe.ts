import { normalCdf, normalQuantile } from './funciones.js';

/**
 * El Sharpe diario, sus momentos y el Sharpe probabilístico y el deflactado (ADR-0025 §2, §4 y §8;
 * Bailey y López de Prado, «The Deflated Sharpe Ratio», 2014).
 *
 * - Cada `r_d` es su resultado en centavos entre 100 000, el capital inicial de 1000 USD, en
 *   binario64. Las sumas van de izquierda a derecha, en el orden de los días, como
 *   `daily_sharpe` de `research/python/buoh_research/statistics.py`, que da los mismos bits.
 * - El Sharpe diario es la media entre la desviación típica muestral, con `T − 1`, sin anualizar, y
 *   no está definido con menos de 2 días ni con todos los días iguales en centavos.
 * - La asimetría y la curtosis son los momentos centrales de orden 3 y 4, con `T`, entre la
 *   desviación típica poblacional al cubo y a la cuarta (γ₄ = 3 en una normal). Cada potencia se
 *   multiplica de izquierda a derecha.
 */

/** El capital inicial de 1000 USD, en centavos. */
export const CAPITAL_CENTS = 100_000;
/** La constante de Euler-Mascheroni. */
const EULER_GAMMA = 0.5772156649015329;
/** El número e. */
const E = 2.718281828459045;

export interface DailyMoments {
  /** `T`, el número de días. */
  readonly days: number;
  /** El Sharpe diario. */
  readonly sharpe: number;
  /** γ₃. */
  readonly skewness: number;
  /** γ₄, 3 en una normal. */
  readonly kurtosis: number;
}

function returnsOf(cents: readonly number[]): number[] {
  return cents.map((value) => {
    if (!Number.isSafeInteger(value))
      throw new RangeError(`${String(value)} no son centavos enteros.`);
    return value / CAPITAL_CENTS;
  });
}

function definedFor(cents: readonly number[]): boolean {
  return cents.length >= 2 && cents.some((value) => value !== cents[0]);
}

function meanOf(values: readonly number[]): number {
  let total = 0;
  for (const value of values) total += value;
  return total / values.length;
}

/** El Sharpe diario de los centavos de cada día, en orden, o `null` si no está definido. */
export function dailySharpe(cents: readonly number[]): number | null {
  const returns = returnsOf(cents);
  if (!definedFor(cents)) return null;
  const mean = meanOf(returns);
  let squares = 0;
  for (const value of returns) {
    const difference = value - mean;
    squares += difference * difference;
  }
  const deviation = Math.sqrt(squares / (returns.length - 1));
  return deviation > 0 ? mean / deviation : null;
}

/** El Sharpe diario, la asimetría y la curtosis, o `null` si el Sharpe no está definido. */
export function dailyMoments(cents: readonly number[]): DailyMoments | null {
  const sharpe = dailySharpe(cents);
  if (sharpe === null) return null;
  const returns = returnsOf(cents);
  const mean = meanOf(returns);
  let second = 0;
  let third = 0;
  let fourth = 0;
  for (const value of returns) {
    const difference = value - mean;
    const square = difference * difference;
    second += square;
    third += square * difference;
    fourth += square * difference * difference;
  }
  const count = returns.length;
  const deviation = Math.sqrt(second / count);
  return {
    days: count,
    sharpe,
    skewness: third / count / (deviation * deviation * deviation),
    kurtosis: fourth / count / (deviation * deviation * deviation * deviation),
  };
}

/**
 * El Sharpe que se espera del mejor de `N` intentos sin ventaja, con la varianza `V` de sus Sharpe
 * (`SR₀`): `√V · ((1 − γ) Φ⁻¹(1 − 1/N) + γ Φ⁻¹(1 − 1/(N e)))`. Con `N = 1` no hay selección, y es 0.
 */
export function expectedMaxSharpe(trials: number, variance: number): number {
  if (!Number.isSafeInteger(trials) || trials < 1) {
    throw new RangeError(`El número de intentos ${String(trials)} no es un entero positivo.`);
  }
  if (!(variance >= 0) || !Number.isFinite(variance)) {
    throw new RangeError(`La varianza ${String(variance)} no es finita y no negativa.`);
  }
  if (trials === 1) return 0;
  return (
    Math.sqrt(variance) *
    ((1 - EULER_GAMMA) * normalQuantile(1 - 1 / trials) +
      EULER_GAMMA * normalQuantile(1 - 1 / (trials * E)))
  );
}

/**
 * El Sharpe probabilístico frente a `benchmark`:
 * `Φ((SR − SR*) √(T − 1) / √(1 − γ₃ SR + (γ₄ − 1)/4 · SR²))`. Es `null` si el radicando del
 * denominador no es positivo.
 */
export function probabilisticSharpe(moments: DailyMoments, benchmark = 0): number | null {
  const { sharpe, days, skewness, kurtosis } = moments;
  const radicand = 1 - skewness * sharpe + ((kurtosis - 1) / 4) * sharpe * sharpe;
  if (!(radicand > 0)) return null;
  return normalCdf(((sharpe - benchmark) * Math.sqrt(days - 1)) / Math.sqrt(radicand));
}

export interface DeflatedSharpe {
  /** `SR₀`, el Sharpe que se espera del mejor de la familia sin ventaja. */
  readonly benchmark: number;
  /** El Sharpe deflactado, o `null` si no está definido. */
  readonly value: number | null;
}

/**
 * El Sharpe deflactado de unos días, con `N` y `V` de su familia (ADR-0025 §3 y §4): el
 * probabilístico frente a `SR₀`. Es `null` si el Sharpe o el radicando no están definidos; la
 * finalista no se congela.
 */
export function deflatedSharpe(
  cents: readonly number[],
  trials: number,
  variance: number,
): DeflatedSharpe {
  const benchmark = expectedMaxSharpe(trials, variance);
  const moments = dailyMoments(cents);
  return { benchmark, value: moments === null ? null : probabilisticSharpe(moments, benchmark) };
}
