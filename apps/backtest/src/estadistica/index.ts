/**
 * `@buoh/backtest/estadistica`: la biblioteca pura de la estadística de la evidencia (ADR-0025 §8),
 * que usan la API y `buoh-backtest` en el VPS, con los filtros de su §4 y, desde el PR 7b de
 * ADR-0026 §13, la deriva de su §9. Desde el PR 7c, también el acumulador de las métricas del
 * backtest (ADR-0024 §10), con el que la API calcula las de una versión en `shadow`. Sin red, sin
 * reloj y sin azar sin semilla.
 */

export { type BacktestMetrics, MetricsAccumulator } from '../metrics.js';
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
export {
  binomialTwoTailed,
  DecidableClock,
  DRIFT_LEVELS,
  DRIFT_MINIMUMS,
  DRIFT_PERMUTATIONS,
  type DriftFrequencyInput,
  driftFrequencyTest,
  type DriftResultInput,
  driftResultTest,
  type EntryWindow,
  frequencyDrifts,
  type MsInterval,
  type PermutationComparison,
  resultDrifts,
  type TwoTailedTest,
} from './deriva.js';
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
