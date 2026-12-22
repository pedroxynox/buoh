/**
 * `@buoh/backtest/estadistica`: la biblioteca pura de la estadística de la evidencia (ADR-0025 §8),
 * que usan la API y `buoh-backtest` en el VPS. Sin red, sin reloj y sin azar sin semilla.
 */

export {
  type BettingTestResult,
  type BettingTrade,
  bettingTest,
  WEALTH_THRESHOLD,
} from './apuestas.js';
export {
  RESAMPLES,
  type ResampleComparison,
  type ResampleInput,
  resampleComparison,
  seededGenerator,
  Xoshiro256StarStar,
} from './azar.js';
export { exp, log, normalCdf, normalQuantile } from './funciones.js';
export { binomialUpperTail, type PoissonTest, poissonTest } from './pruebas.js';
export { fixed6, micros } from './redondeo.js';
export {
  CAPITAL_CENTS,
  dailyMoments,
  type DailyMoments,
  dailySharpe,
  deflatedSharpe,
  type DeflatedSharpe,
  expectedMaxSharpe,
  probabilisticSharpe,
} from './sharpe.js';
