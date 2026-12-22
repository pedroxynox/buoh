/**
 * `@buoh/backtest/estadistica`: la biblioteca pura de la estadística de la evidencia (ADR-0025 §8),
 * que usan la API y `buoh-backtest` en el VPS, con los filtros de su §4. Sin red, sin reloj y sin
 * azar sin semilla.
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
export {
  candidateFilters,
  type CandidateFilterInput,
  type CandidateFilters,
  DailyAccumulator,
  type DailyResults,
  familyVariance,
  type FamilyStatistics,
  FILTER_DEFLATED_SHARPE_MICROS,
  FILTER_MIN_DAYS,
  FILTER_MIN_TRADES,
  FILTER_SUBWINDOWS,
  passesDeflatedSharpe,
  type Subwindow,
  subwindowBounds,
} from './filtros.js';
