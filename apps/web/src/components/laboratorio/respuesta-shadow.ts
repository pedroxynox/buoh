/**
 * La forma de la respuesta de `GET /api/v1/estrategias/{id}/shadow` (`StrategyShadowReport`),
 * comprobada en el navegador antes de dibujarla (`F2-POSITION-001`; PR 7c de ADR-0026 §13;
 * CONTRIBUTING, «Reglas de implementación»). Como las demás del Laboratorio, no usa los esquemas de
 * `@buoh/contracts`, cuya entrada principal carga módulos de Node, y repite sus reglas de forma:
 * objetos estrictos, los valores, formatos y rangos de cada campo. De las reglas entre campos
 * comprueba las que la vista necesita para no engañar: que la respuesta es de la versión pedida, que
 * el período corta a las 00:00 UTC del día de la última fila de la cadena, después de la activación,
 * que solo sin operaciones no hay tasa de acierto, que una base calculada trae lo que espera y una
 * fallida su código, que solo hay última prueba con alguna, que no hay más pausas por deriva que
 * pruebas, que solo una prueba fallida lleva código y va sin estadísticos, y que solo una con deriva
 * lleva su motivo.
 *
 * No comprueba las demás (las sumas de las cifras, su orden, el % del capital, la peor caída, el
 * Sharpe con menos de 2 días, el corte de la muestra de la deriva o qué prueba dio el motivo): la API
 * ya responde `internal` a una respuesta que no cumple el esquema de su ruta, que las comprueba todas.
 * `test/laboratorio-shadow.test.tsx` la contrasta con el esquema.
 */
import type { StrategyShadowReport } from '@buoh/contracts';

import { CLOSE_CAUSES, OMIT_CAUSES, STOP_CAUSES } from '../senales/respuesta';

const DAY_MS = 86_400_000;
/** Los patrones de los escalares del contrato (`scalars.ts`, `backtest.ts` y `signals.ts`). */
const UTC_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const SHA256_ID = /^sha256:[0-9a-f]{64}$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const FIXED6 = /^(?:0|[1-9][0-9]{0,14})\.[0-9]{6}$/u;
const SIGNED_FIXED6 =
  /^(?:(?:0|[1-9][0-9]{0,14})\.[0-9]{6}|-[1-9][0-9]{0,14}\.[0-9]{6}|-0\.(?:[1-9][0-9]{5}|0[1-9][0-9]{4}|00[1-9][0-9]{3}|000[1-9][0-9]{2}|0000[1-9][0-9]|00000[1-9]))$/u;
const DECIMAL = /^(?:0|[1-9][0-9]*)(?:\.[0-9]*[1-9])?$/u;

/** `SHADOW_DRIFT_BASIS_FAILURES`. */
const BASIS_CODES = {
  basis_mismatch: true,
  data_unavailable: true,
  interrupted: true,
  out_of_memory: true,
  out_of_sample_unavailable: true,
  part_integrity_failed: true,
  timeout: true,
} as const satisfies Record<
  NonNullable<NonNullable<StrategyShadowReport['drift']['basis']>['code']>,
  true
>;
type Test = NonNullable<StrategyShadowReport['drift']['latest_test']>;
const TEST_OUTCOMES = { no_drift: true, drift: true, failed: true } as const satisfies Record<
  Test['outcome'],
  true
>;
const TEST_CODES = {
  interrupted: true,
  out_of_memory: true,
  timeout: true,
} as const satisfies Record<NonNullable<Test['code']>, true>;
const TEST_REASONS = { frequency: true, result: true } as const satisfies Record<
  NonNullable<Test['reason']>,
  true
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactly(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value).sort();
  return own.length === keys.length && [...keys].sort().every((key, index) => own[index] === key);
}

/** Un objeto con exactamente esas claves. */
function isStrict(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && hasExactly(value, keys);
}

function isKeyOf<T extends object>(table: T, value: unknown): value is keyof T {
  return typeof value === 'string' && Object.hasOwn(table, value);
}

function matches(pattern: RegExp, value: unknown): value is string {
  return typeof value === 'string' && pattern.test(value);
}

/** Un instante UTC real con milisegundos, que se vuelve a escribir idéntico (`UtcTimestampMs`). */
function isUtc(value: unknown): value is string {
  if (!matches(UTC_MS, value)) {
    return false;
  }
  const parsed = new Date(value);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString() === value;
}

function isInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function isCount(value: unknown): value is number {
  return isInteger(value, 0, Number.MAX_SAFE_INTEGER);
}

function isPositive(value: unknown): value is number {
  return isInteger(value, 1, Number.MAX_SAFE_INTEGER);
}

function isCents(value: unknown): value is number {
  return isInteger(value, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
}

function isNullOr(value: unknown, check: (entry: unknown) => boolean): boolean {
  return value === null || check(value);
}

/** Una lista de `{ cause: <nombre>, <cifra>: positivo }`, como las de las métricas. */
function isCountedList(value: unknown, names: object, amount: 'count' | 'ms'): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        isStrict(item, ['cause', amount]) && isKeyOf(names, item.cause) && isPositive(item[amount]),
    )
  );
}

function isOutcome(value: unknown): boolean {
  return (
    isStrict(value, ['count', 'sum_cents', 'mean_cents', 'median_cents', 'largest_cents']) &&
    isCount(value.count) &&
    isCents(value.sum_cents) &&
    isNullOr(value.mean_cents, isCents) &&
    isNullOr(value.median_cents, isCents) &&
    isNullOr(value.largest_cents, isCents)
  );
}

const RESULTS_KEYS = [
  'from_utc',
  'to_utc',
  'execution',
  'trade_count',
  'trades_by_close_cause',
  'net_result_cents',
  'net_result_percent',
  'commissions_paid_cents',
  'mean_quoted_payout_cents',
  'max_drawdown',
  'wins',
  'losses',
  'hit_rate_percent',
  'daily_sharpe',
  'omitted_by_cause',
  'stopped_ms_by_cause',
  'engine_unavailable_ms',
  'estimated_positions',
  'stale_quote_positions',
  'cost_assumption_positions',
  'offer_assumption_positions',
] as const satisfies readonly (keyof NonNullable<StrategyShadowReport['results']>)[];

/** Lo liquidado en el período, que corta a las 00:00 UTC del día de la última fila. */
function isResults(value: unknown, lastRowUtc: unknown): boolean {
  if (!isStrict(value, RESULTS_KEYS)) {
    return false;
  }
  const { execution, max_drawdown: drawdown, daily_sharpe: sharpe } = value;
  if (!(
    isUtc(value.from_utc) &&
    isUtc(value.to_utc) &&
    isStrict(execution, ['latency_ms', 'cost_scale']) &&
    isInteger(execution.latency_ms, 0, 5000) &&
    execution.cost_scale === '1' &&
    isCount(value.trade_count) &&
    isCountedList(value.trades_by_close_cause, CLOSE_CAUSES, 'count') &&
    isCents(value.net_result_cents) &&
    matches(SIGNED_FIXED6, value.net_result_percent) &&
    isCount(value.commissions_paid_cents) &&
    isNullOr(value.mean_quoted_payout_cents, isCount) &&
    isStrict(drawdown, ['percent', 'peak_utc', 'trough_utc', 'recovery_ms']) &&
    matches(FIXED6, drawdown.percent) &&
    isNullOr(drawdown.peak_utc, isUtc) &&
    isNullOr(drawdown.trough_utc, isUtc) &&
    isNullOr(drawdown.recovery_ms, isCount) &&
    isOutcome(value.wins) &&
    isOutcome(value.losses) &&
    isNullOr(value.hit_rate_percent, (rate) => matches(FIXED6, rate)) &&
    isStrict(sharpe, ['days', 'sharpe', 'skewness', 'kurtosis']) &&
    isCount(sharpe.days) &&
    isNullOr(sharpe.sharpe, (item) => matches(SIGNED_FIXED6, item)) &&
    isNullOr(sharpe.skewness, (item) => matches(SIGNED_FIXED6, item)) &&
    isNullOr(sharpe.kurtosis, (item) => matches(FIXED6, item)) &&
    isCountedList(value.omitted_by_cause, OMIT_CAUSES, 'count') &&
    isCountedList(value.stopped_ms_by_cause, STOP_CAUSES, 'ms') &&
    isCount(value.engine_unavailable_ms) &&
    isCount(value.estimated_positions) &&
    isCount(value.stale_quote_positions) &&
    isCount(value.cost_assumption_positions) &&
    isCount(value.offer_assumption_positions)
  )) {
    return false;
  }
  const from = Date.parse(value.from_utc);
  const to = Date.parse(value.to_utc);
  return (
    isUtc(lastRowUtc) &&
    to === Math.floor(Date.parse(lastRowUtc) / DAY_MS) * DAY_MS &&
    to > from &&
    (value.hit_rate_percent === null) === (value.trade_count === 0)
  );
}

function isCounts(value: unknown, net: boolean): value is Record<string, unknown> {
  return (
    isStrict(
      value,
      net ? ['trades', 'decidable_ms', 'net_result_cents'] : ['trades', 'decidable_ms'],
    ) &&
    isCount(value.trades) &&
    isCount(value.decidable_ms) &&
    (!net || isCents(value.net_result_cents))
  );
}

function isStatistics(value: unknown): boolean {
  if (
    !isStrict(value, [
      'sample_from_utc',
      'cutoff_utc',
      'reference',
      'shadow',
      'frequency',
      'result',
      'levels',
    ])
  ) {
    return false;
  }
  return (
    isUtc(value.sample_from_utc) &&
    isUtc(value.cutoff_utc) &&
    isCounts(value.reference, false) &&
    isCounts(value.shadow, true) &&
    isNullOr(
      value.frequency,
      (item) =>
        isStrict(item, ['p_value', 'drift']) &&
        matches(DECIMAL, item.p_value) &&
        typeof item.drift === 'boolean',
    ) &&
    isNullOr(
      value.result,
      (item) =>
        isStrict(item, ['permutations', 'at_or_below', 'drift']) &&
        isPositive(item.permutations) &&
        isCount(item.at_or_below) &&
        typeof item.drift === 'boolean',
    ) &&
    isStrict(value.levels, ['frequency', 'result']) &&
    matches(DECIMAL, value.levels.frequency) &&
    matches(DECIMAL, value.levels.result)
  );
}

/** La base de la deriva: calculada, con lo que espera, o fallida, con su código. */
function isBasis(value: unknown): boolean {
  return (
    isStrict(value, ['outcome', 'code', 'computed_at_utc', 'reference']) &&
    (value.outcome === 'computed' || value.outcome === 'failed') &&
    isNullOr(value.code, (code) => isKeyOf(BASIS_CODES, code)) &&
    isUtc(value.computed_at_utc) &&
    isNullOr(value.reference, (item) => isCounts(item, true)) &&
    (value.outcome === 'computed') === (value.code === null) &&
    (value.outcome === 'computed') === (value.reference !== null)
  );
}

/** La última prueba diaria: fallida, con su código y sin estadísticos; con deriva, con su motivo. */
function isTest(value: unknown): boolean {
  return (
    isStrict(value, ['test_date', 'outcome', 'reason', 'code', 'completed_at_utc', 'statistics']) &&
    matches(DATE, value.test_date) &&
    isKeyOf(TEST_OUTCOMES, value.outcome) &&
    isNullOr(value.reason, (reason) => isKeyOf(TEST_REASONS, reason)) &&
    isNullOr(value.code, (code) => isKeyOf(TEST_CODES, code)) &&
    isUtc(value.completed_at_utc) &&
    isNullOr(value.statistics, isStatistics) &&
    (value.outcome === 'failed') === (value.code !== null) &&
    (value.outcome === 'failed') === (value.statistics === null) &&
    (value.outcome === 'drift') === (value.reason !== null)
  );
}

function isDrift(value: unknown): boolean {
  return (
    isStrict(value, ['basis', 'latest_test', 'tests', 'drift_pauses']) &&
    isNullOr(value.basis, isBasis) &&
    isNullOr(value.latest_test, isTest) &&
    isCount(value.tests) &&
    isCount(value.drift_pauses) &&
    (value.tests === 0) === (value.latest_test === null) &&
    value.drift_pauses <= value.tests
  );
}

/**
 * Lo que liquidó en `shadow` la versión pedida y su deriva, o `null` si la respuesta no es un
 * `StrategyShadowReport` de ella con las reglas de arriba.
 */
export function readStrategyShadowReport(
  value: unknown,
  versionId: string,
): StrategyShadowReport | null {
  if (
    !isStrict(value, [
      'version_id',
      'read_at_utc',
      'engine_version',
      'last_row_utc',
      'results',
      'drift',
    ]) ||
    value.version_id !== versionId ||
    !matches(SHA256_ID, value.version_id) ||
    !isUtc(value.read_at_utc) ||
    value.engine_version !== 'shadow-engine-1.0.0' ||
    !isNullOr(value.last_row_utc, isUtc) ||
    !isNullOr(value.results, (results) => isResults(results, value.last_row_utc)) ||
    !isDrift(value.drift)
  ) {
    return null;
  }
  return value as StrategyShadowReport;
}
