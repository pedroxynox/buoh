import {
  BACKTEST_ASSUMPTIONS,
  BETTING_WEALTH_THRESHOLD,
  canonicalJson,
  deriveEvidenceReportId,
  EVALUATION_SCHEMA_VERSION,
  evidenceReportSchema,
  PROMOTION_MIN_TRADES,
  type BacktestResult,
  type EvaluationOutcome,
  type EvidenceReport,
  type NotValidatedCode,
  type ResearchCandidateFreeze,
  type StrategyPreRegistration,
} from '@buoh/contracts';
import {
  bettingTest,
  dailyMoments,
  deflatedSharpe,
  expectedMaxSharpe,
  familyVariance,
  fixed6,
  micros,
  probabilisticSharpe,
  resampleComparison,
  type FamilyStatistics,
} from '@buoh/backtest/estadistica';

import { deflationFamily } from './freezes.js';
import type { OutOfSampleTrade } from './result-parts.js';

/**
 * La prueba fuera de muestra y el informe de evidencia (ADR-0025 §7 y §11; PR 5b de su §15), sin
 * PostgreSQL, R2 ni el hijo. `outOfSampleStatistics` lo corre el hijo, con las operaciones de su
 * backtest y las de la validación, porque el remuestreo tarda; `composeEvidenceReport` lo corre la
 * cola con lo que devuelve el hijo y lo registrado, y lo que sale se guarda en la transacción de
 * `oos_test_completed`. Los vectores de `test-vectors/evaluation-oos/v1` prueban las dos.
 */

/** El nombre de la prueba en la semilla del remuestreo (ADR-0025 §8). */
export const VALIDATION_COMPARISON_TEST = 'validation_comparison';

const WEALTH_THRESHOLD_MICROS = micros(Number(BETTING_WEALTH_THRESHOLD));
const USD_SCALE = 10n ** 18n;
const MILLION = 1_000_000n;

/** El Sharpe diario de unos días, como lo muestra el informe (ADR-0025 §2). */
export interface DailySharpeView {
  readonly days: number;
  readonly sharpe: string | null;
  readonly skewness: string | null;
  readonly kurtosis: string | null;
}

export function dailySharpeOf(dailyCents: readonly number[]): DailySharpeView {
  const moments = dailyMoments(dailyCents);
  return {
    days: dailyCents.length,
    sharpe: moments === null ? null : fixed6(moments.sharpe),
    skewness: moments === null ? null : fixed6(moments.skewness),
    kurtosis: moments === null ? null : fixed6(moments.kurtosis),
  };
}

/** Lo que calcula el hijo de la prueba fuera de muestra con sus operaciones (ADR-0025 §7 y §11). */
export interface OutOfSampleStatistics {
  readonly betting: {
    readonly trades: number;
    /** La riqueza final o, si la prueba no vale, la de antes de la operación que la invalida. */
    readonly wealth: string;
    readonly invalid: 'loss_beyond_stake' | 'overlapping_trades' | null;
  };
  readonly context: {
    readonly probabilistic_sharpe: string | null;
    readonly validation_comparison: string;
  };
  readonly baseline: { readonly no_edge_cents: number; readonly tie_fraction: string | null };
  readonly daily_sharpe: DailySharpeView;
}

/** Un USD no negativo en unidades de 10⁻¹⁸, exacto. */
function usdUnits(value: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,18}))?$/u.exec(value);
  if (match === null) {
    throw new TypeError(`${value} no es un importe en USD.`);
  }
  return BigInt(match[1] ?? '0') * USD_SCALE + BigInt((match[2] ?? '').padEnd(18, '0'));
}

/** `numerador / denominador` redondeado al entero más cercano, con los empates al par. */
function roundHalfEven(numerator: bigint, denominator: bigint): bigint {
  const negative = numerator < 0n !== denominator < 0n;
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  let quotient = n / d;
  const twice = 2n * (n % d);
  if (twice > d || (twice === d && quotient % 2n === 1n)) {
    quotient += 1n;
  }
  return negative ? -quotient : quotient;
}

/** Una fracción entre 0 y 1 con 6 decimales, redondeada al par, como `0.250000`. */
function unitFraction(numerator: bigint, denominator: bigint): string {
  const amount = roundHalfEven(numerator * MILLION, denominator);
  return `${String(amount / MILLION)}.${String(amount % MILLION).padStart(6, '0')}`;
}

/**
 * La línea base (ADR-0025 §11): «no operar» da 0, y el costo de operar sin ventaja es el resultado
 * esperado de las mismas operaciones con un precio sin tendencia. En un multiplicador es menos su
 * comisión; en un sube/baja, `(1 − e) · pago / 2 − apuesta`, con `e` la fracción de empates de sus
 * propias operaciones. Se suma en exacto, desde los USD de cada cotización, y se redondea al centavo
 * al par al final. `tie_fraction` es `e`, o `null` sin operaciones de sube/baja.
 */
export function baselineOf(trades: readonly OutOfSampleTrade[]): OutOfSampleStatistics['baseline'] {
  const riseFall = trades.filter((trade) => trade.cost_kind === 'payout');
  const m = BigInt(riseFall.length);
  const ties = BigInt(riseFall.filter((trade) => trade.tie === true).length);
  // Todo por el denominador común 2·m (2 sin sube/baja), en unidades de 10⁻¹⁸ USD.
  const common = m === 0n ? 2n : 2n * m;
  let total = 0n;
  for (const trade of trades) {
    const applied = usdUnits(trade.cost_applied);
    const stake = BigInt(trade.stake_cents) * (USD_SCALE / 100n);
    if (trade.cost_kind === 'commission') {
      total -= applied * common;
    } else {
      total += (m - ties) * applied - stake * common;
    }
  }
  const cents = roundHalfEven(total * 100n, common * USD_SCALE);
  if (cents > BigInt(Number.MAX_SAFE_INTEGER) || cents < -BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('La línea base no cabe en centavos.');
  }
  return {
    no_edge_cents: Number(cents),
    tie_fraction: m === 0n ? null : unitFraction(ties, m),
  };
}

/**
 * La comparación con la validación (ADR-0025 §7): de 10 000 remuestreos con reemplazo de las
 * operaciones de la validación, cada uno con tantas como la ventana, qué fracción suma lo mismo o
 * menos que ella. Sin operaciones en la validación, cada remuestreo suma 0.
 */
function comparisonOf(
  versionId: string,
  validationCents: readonly number[],
  observedCents: readonly number[],
): string {
  if (validationCents.length === 0) {
    const observed = observedCents.reduce((sum, value) => sum + value, 0);
    return observed >= 0 ? '1.000000' : '0.000000';
  }
  const { at_or_below: atOrBelow, resamples } = resampleComparison({
    pool_cents: validationCents,
    observed_cents: observedCents,
    strategy_version: versionId,
    test_name: VALIDATION_COMPARISON_TEST,
  });
  return unitFraction(BigInt(atOrBelow), BigInt(resamples));
}

/**
 * Lo que calcula el hijo de la prueba fuera de muestra (ADR-0025 §7, §8 y §11): la prueba por
 * apuestas sobre cada operación, en el orden de su liquidación, con la riqueza redondeada a 6
 * decimales; si una operación pierde más que su apuesta o empieza antes de liquidarse la anterior,
 * la prueba no vale, y la riqueza es la de las operaciones de antes; el Sharpe diario y el Sharpe
 * probabilístico de los días de la ventana; la comparación con la validación; y la línea base.
 */
export function outOfSampleStatistics(input: {
  readonly versionId: string;
  readonly trades: readonly OutOfSampleTrade[];
  readonly dailyCents: readonly number[];
  readonly validationTradeCents: readonly number[];
}): OutOfSampleStatistics {
  const { trades } = input;
  const betting = trades.map((trade) => ({
    start_utc_ms: trade.start_utc_ms,
    settled_utc_ms: trade.settled_utc_ms,
    result_cents: trade.result_cents,
    stake_cents: trade.stake_cents,
  }));
  const test = bettingTest(betting);
  let wealth: number;
  let invalid: OutOfSampleStatistics['betting']['invalid'] = null;
  if (test.status === 'valid') {
    wealth = test.wealth;
  } else {
    const before = bettingTest(betting.slice(0, test.trade_index));
    if (before.status !== 'valid') {
      throw new TypeError('Las operaciones de antes invalidan la prueba.');
    }
    wealth = before.wealth;
    invalid = test.reason === 'loss_exceeds_stake' ? 'loss_beyond_stake' : 'overlapping_trades';
  }
  const moments = dailyMoments(input.dailyCents);
  const probabilistic = moments === null ? null : probabilisticSharpe(moments);
  return {
    betting: { trades: trades.length, wealth: fixed6(wealth), invalid },
    context: {
      probabilistic_sharpe: probabilistic === null ? null : fixed6(probabilistic),
      validation_comparison: comparisonOf(
        input.versionId,
        input.validationTradeCents,
        trades.map((trade) => trade.result_cents),
      ),
    },
    baseline: baselineOf(trades),
    daily_sharpe: dailySharpeOf(input.dailyCents),
  };
}

/** Una ventana de la versión, con su backtest de la API (la réplica o la prueba fuera de muestra). */
export interface WindowInput {
  readonly backtestId: string;
  readonly logicalSha256: string;
  readonly metrics: NonNullable<BacktestResult['metrics']>;
  readonly assumptions: readonly { readonly assumption: string; readonly decisions: number }[];
  readonly dailySharpe: DailySharpeView;
}

/** Una versión congelada del mismo símbolo, con cómo terminó su evaluación, para el informe. */
export interface FrozenVersionInput {
  readonly version_id: string;
  readonly frozen_at_utc: string;
  readonly same_family: boolean;
  readonly outcome: EvaluationOutcome | null;
  readonly code: NotValidatedCode | null;
}

/** Lo que entra en el informe de una versión que pasó su revisión técnica (ADR-0025 §11). */
export interface EvidenceInput {
  readonly composedAtUtc: string;
  readonly preRegistration: StrategyPreRegistration;
  readonly freeze: ResearchCandidateFreeze;
  readonly train: WindowInput & { readonly dailyCents: readonly number[] };
  readonly validation: WindowInput & { readonly dailyCents: readonly number[] };
  /** El resultado neto de cada variante de la réplica, por su clave. */
  readonly variants: Readonly<
    Record<'cost_scale_1.5' | 'cost_scale_2' | 'latency_0' | 'latency_2000', number>
  >;
  /** Los tres tramos de la validación de la réplica (ADR-0025 §4). */
  readonly subwindows: readonly {
    readonly from_utc: string;
    readonly to_utc: string;
    readonly net_result_cents: number;
  }[];
  /** La prueba con su resultado, o el código con el que terminó sin él. */
  readonly outOfSample:
    | { readonly window: WindowInput; readonly statistics: OutOfSampleStatistics }
    | { readonly code: NotValidatedCode };
  /** Las demás versiones congeladas del símbolo, de la más vieja a la más nueva, sin esta. */
  readonly others: readonly FrozenVersionInput[];
}

/**
 * El Sharpe deflactado del informe (ADR-0025 §4 y §11), con `N` y los estadísticos de la familia
 * fijados al congelar; en una confirmada, los de `deflationFamily` (ADR-0033 §5; PR 3c2 de su §9).
 * Con menos de 2 mediciones `V` no está definida: el informe la muestra en 0, y `SR₀` con ella,
 * pero el deflactado solo se calcula con `N` de 1, como en los filtros, donde no hay selección.
 */
function deflatedOf(
  dailyCents: readonly number[],
  family: { readonly n: number; readonly statistics: FamilyStatistics },
): EvidenceReport['deflated_sharpe']['train'] {
  const variance = familyVariance(family.statistics);
  const trials = Math.max(1, family.n);
  const expected = expectedMaxSharpe(trials, variance ?? 0);
  const value =
    variance === null && trials > 1
      ? null
      : deflatedSharpe(dailyCents, trials, variance ?? 0).value;
  return {
    n: family.n,
    variance: fixed6(variance ?? 0),
    expected_max: fixed6(expected),
    value: value === null ? null : fixed6(value),
  };
}

/** Si un decimal no negativo es menor que otro, en exacto. */
function decimalLess(left: string, right: string): boolean {
  const scale = (value: string): [bigint, number] => {
    const [integer = '0', fraction = ''] = value.split('.');
    return [BigInt(integer + fraction), fraction.length];
  };
  const [a, aDigits] = scale(left);
  const [b, bDigits] = scale(right);
  const digits = Math.max(aDigits, bDigits);
  return a * 10n ** BigInt(digits - aDigits) < b * 10n ** BigInt(digits - bDigits);
}

/**
 * Cómo terminó la evaluación (ADR-0025 §7 y §11; `oos_test_completed`): sin resultado, «no
 * validada» con su código; con él, una de demostración termina `demonstration`; las demás,
 * `betting_invalid` con una prueba que no vale e `insufficient_sample` con menos de 30 operaciones,
 * y si no, `passed` con la riqueza en 200 o más, como se muestra, el resultado neto positivo y la
 * caída máxima por debajo de su tope, y `failed` si no. La línea base no falta nunca con
 * `BacktestPosition` 1.0.0 (§11, precisión del PR 5b), así que no da `baseline_unavailable`.
 */
export function outcomeOf(
  preRegistration: StrategyPreRegistration,
  outOfSample: EvidenceInput['outOfSample'],
): { readonly outcome: EvaluationOutcome; readonly code: NotValidatedCode | null } {
  if ('code' in outOfSample) {
    return { outcome: 'not_validated', code: outOfSample.code };
  }
  const { statistics, window } = outOfSample;
  if (preRegistration.demonstration) {
    return { outcome: 'demonstration', code: null };
  }
  if (statistics.betting.invalid !== null) {
    return { outcome: 'not_validated', code: 'betting_invalid' };
  }
  if (window.metrics.trade_count < PROMOTION_MIN_TRADES) {
    return { outcome: 'not_validated', code: 'insufficient_sample' };
  }
  const promotion = preRegistration.promotion;
  if (promotion === null) {
    throw new TypeError('Solo una de demostración va sin criterio de promoción.');
  }
  const wealth = micros(Number(statistics.betting.wealth));
  const passed =
    wealth >= WEALTH_THRESHOLD_MICROS &&
    window.metrics.net_result_cents > 0 &&
    decimalLess(window.metrics.max_drawdown.percent, promotion.max_drawdown_percent);
  return { outcome: passed ? 'passed' : 'failed', code: null };
}

/** Los supuestos de las ventanas del informe, sumados, en su orden (ADR-0024 §4 y §6). */
function assumptionsOf(windows: readonly WindowInput[]): EvidenceReport['assumptions'] {
  const totals = new Map<string, number>();
  for (const window of windows) {
    for (const item of window.assumptions) {
      totals.set(item.assumption, (totals.get(item.assumption) ?? 0) + item.decisions);
    }
  }
  return BACKTEST_ASSUMPTIONS.filter((name) => totals.has(name)).map((assumption) => ({
    assumption,
    decisions: totals.get(assumption) ?? 0,
  }));
}

const windowOf = (window: WindowInput): EvidenceReport['train'] => ({
  backtest_id: window.backtestId,
  result_logical_sha256: window.logicalSha256,
  metrics: window.metrics,
  daily_sharpe: window.dailySharpe,
});

/** El techo del informe en JCS (ADR-0025 §10). */
export const EVIDENCE_REPORT_MAX_BYTES = 1024 * 1024;

/**
 * El informe de evidencia (`EvidenceReport` 1.0.0; ADR-0025 §11), validado con su contrato: las tres
 * ventanas, el Sharpe deflactado de entrenamiento y de validación con la familia del registro previo,
 * la prueba por apuestas, el contexto y la línea base, las variantes, los tramos, lo que afirma el
 * VPS, todas las versiones congeladas del símbolo con esta, el registro previo, los supuestos de sus
 * ventanas sumados y sus limitaciones. Desde el PR 3c2 de ADR-0033 §9, en una versión confirmada en
 * ticks, también su confirmación, con la validación en velas de la finalista que afirma el VPS,
 * como contexto. Da también su JCS y su identidad.
 */
export function composeEvidenceReport(input: EvidenceInput): {
  readonly report: EvidenceReport;
  readonly jcs: string;
  readonly reportId: `sha256:${string}`;
} {
  const { freeze, preRegistration: pre } = input;
  const { outcome, code } = outcomeOf(pre, input.outOfSample);
  const result = 'window' in input.outOfSample ? input.outOfSample : null;
  const versions = [
    ...input.others,
    {
      version_id: pre.strategy.version_id,
      frozen_at_utc: pre.registered_at_utc,
      same_family: true,
      outcome,
      code,
    },
  ].sort((left, right) =>
    left.frozen_at_utc < right.frozen_at_utc
      ? -1
      : left.frozen_at_utc > right.frozen_at_utc
        ? 1
        : 0,
  );
  const neighbors = freeze.neighbors.map((item) => ({ ...item }));
  // Una versión que sale de una búsqueda en velas confirmada en ticks (ADR-0033 §6).
  const confirmed = pre.confirmation !== undefined;
  if (
    (pre.confirmation?.confirmation_id ?? null) !== (freeze.confirmation_id ?? null) ||
    (confirmed && freeze.candle_validation === undefined)
  ) {
    throw new TypeError('La congelación y el registro previo citan la misma confirmación.');
  }
  const limitations: EvidenceReport['limitations'] = [
    ...(result === null ? [] : (['baseline_approximate'] as const)),
    ...(confirmed ? (['confirmed_in_ticks'] as const) : []),
    ...(pre.demonstration ? (['demonstration_no_edge'] as const) : []),
    ...(neighbors.length === 0 ? (['no_neighbors'] as const) : []),
    ...(confirmed ? (['shuffled_control_only'] as const) : []),
    ...(pre.family.source === 'asserted' ? (['statistics_asserted'] as const) : []),
    'vps_asserted',
  ];
  const report = evidenceReportSchema.parse({
    schema_version: EVALUATION_SCHEMA_VERSION,
    evaluation_id: pre.evaluation_id,
    version_id: pre.strategy.version_id,
    composed_at_utc: input.composedAtUtc,
    outcome,
    code,
    train: windowOf(input.train),
    validation: windowOf(input.validation),
    out_of_sample: result === null ? null : windowOf(result.window),
    deflated_sharpe: {
      train: deflatedOf(input.train.dailyCents, deflationFamily(pre, 'train')),
      validation: deflatedOf(input.validation.dailyCents, deflationFamily(pre, 'validation')),
    },
    betting:
      result === null
        ? null
        : { ...result.statistics.betting, threshold: BETTING_WEALTH_THRESHOLD },
    context: result === null ? null : result.statistics.context,
    baseline: result === null ? null : result.statistics.baseline,
    variants: (['cost_scale_1.5', 'cost_scale_2', 'latency_0', 'latency_2000'] as const).map(
      (variant) => ({
        variant,
        backtest_id: freeze.backtests[variant],
        net_result_cents: input.variants[variant],
      }),
    ),
    subwindows: input.subwindows,
    vps_asserted: {
      neighbors,
      pbo: freeze.pbo,
      controls: freeze.controls,
      recent_controls: freeze.recent_controls,
      mechanism: freeze.mechanism,
    },
    frozen_versions: versions.slice(-2000),
    pre_registration: pre,
    ...(freeze.confirmation_id === undefined || freeze.candle_validation === undefined
      ? {}
      : {
          confirmation: {
            confirmation_id: freeze.confirmation_id,
            search_id: freeze.search_id,
            candle_validation: { ...freeze.candle_validation },
          },
        }),
    assumptions: assumptionsOf([
      input.train,
      input.validation,
      ...(result === null ? [] : [result.window]),
    ]),
    limitations,
  });
  const jcs = canonicalJson(report);
  if (Buffer.byteLength(jcs, 'utf8') > EVIDENCE_REPORT_MAX_BYTES) {
    throw new RangeError('El informe pasa de 1 MiB.');
  }
  return { report, jcs, reportId: deriveEvidenceReportId(report) };
}
