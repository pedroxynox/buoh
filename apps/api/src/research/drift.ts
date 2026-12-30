import {
  DecidableClock,
  DRIFT_LEVELS,
  DRIFT_MINIMUMS,
  driftFrequencyTest,
  driftResultTest,
  frequencyDrifts,
  resultDrifts,
} from '@buoh/backtest/estadistica';
import { deriveBacktestId, SHADOW_DRIFT_BASIS_FAILURES, shortestDecimal } from '@buoh/contracts';
import { z } from 'zod';

import { safeCents, safeMs, TRADES_MAX, type ReplicaJob } from './replica.js';

/**
 * La deriva de cada versión en `shadow` (ADR-0025 §9; ADR-0026 §7; precisión del PR 7b de su §13):
 * lo que comparan sus pruebas diarias, lo que recibe y devuelve el hijo de la cola que las corre, y
 * la prueba, pura, sin PostgreSQL, R2 ni reloj. La base sale una vez de la validación y de la prueba
 * fuera de muestra de la versión congelada de la que viene; cada prueba diaria, de lo que el motor de
 * señales registró de la versión hasta las 00:00 UTC de su día.
 */

const DAY_MS = 86_400_000;
const MAX_ROWS = 2_000_000;
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/u);
const prefixedSha256 = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);
const hourSchema = z.number().int().min(0).max(23);
const weekdaySchema = z.number().int().min(0).max(6);

/** El día UTC `AAAA-MM-DD` de un instante, y sus 00:00, que cierran lo que mira su prueba. */
export function driftDay(nowMs: number): { readonly testDate: string; readonly cutoffMs: number } {
  const cutoffMs = Math.floor(nowMs / DAY_MS) * DAY_MS;
  return { testDate: new Date(cutoffMs).toISOString().slice(0, 10), cutoffMs };
}

/** Una ventana de la base: su backtest, su hash lógico, sus operaciones y sus horas. */
const basisWindowSchema = z.strictObject({
  backtest_id: prefixedSha256,
  logical_sha256: sha256Hex,
  trades: z.number().int().min(0).max(TRADES_MAX),
  decidable_ms: safeMs,
});

/**
 * La base de la deriva de una versión en `shadow` (`basis_jcs` de `strategy_drift_bases`): de la
 * validación y de la prueba fuera de muestra de la versión congelada de la que viene, sus
 * operaciones, las horas en que podía decidir y el resultado de cada operación, primero las de la
 * validación y después las de la prueba, cada una en su orden.
 */
export const driftBasisSchema = z.strictObject({
  schema_version: z.literal('1.0.0'),
  version_id: prefixedSha256,
  frozen_version_id: prefixedSha256,
  validation: basisWindowSchema,
  out_of_sample: basisWindowSchema,
  trade_cents: z.array(safeCents).max(2 * TRADES_MAX),
});

export type DriftBasis = z.infer<typeof driftBasisSchema>;

/**
 * Por qué falla la base de una versión (`code` de `strategy_drift_bases`): la validación repetida no
 * sale como la de la réplica (`basis_mismatch`); un dataset de su serie ya no está publicado
 * (`data_unavailable`) o su `BacktestSpec` no está en `permanente/` como dice su nombre
 * (`part_integrity_failed`), como en la réplica; la prueba fuera de muestra no tiene resultado o no
 * guardó sus horas, porque terminó antes del PR 7b (`out_of_sample_unavailable`); la memoria o el
 * plazo del hijo; o seis intentos cortados (`interrupted`). Desde el PR 7c de ADR-0026 §13 la lista
 * está en `packages/contracts`, porque la da el informe de la versión (`StrategyShadowReport`).
 */
export const DRIFT_BASIS_FAILURES = SHADOW_DRIFT_BASIS_FAILURES;

export type DriftBasisFailure = (typeof DRIFT_BASIS_FAILURES)[number];

/**
 * El trabajo del hijo de la réplica con solo la validación de la versión congelada, del grupo de su
 * serie, sin sus operaciones, para sus horas en que podía decidir; `null` si la réplica no la tiene.
 */
export function validationJob(job: ReplicaJob, validationId: string): ReplicaJob | null {
  for (const group of job.groups) {
    const backtest = group.backtests.find((item) => deriveBacktestId(item.spec) === validationId);
    if (backtest !== undefined) {
      return {
        groups: [{ datasets: group.datasets, backtests: [{ ...backtest, trades: false }] }],
      };
    }
  }
  return null;
}

/**
 * Lo que mira la prueba de cada fila de la cadena de la versión (ADR-0026 §6), en su orden: el
 * horario de un día (`trading_session`, con su día y sus intervalos) desde el instante en que el
 * motor lo aplicó, cada `detener` y `reanudar`, y cada falta del motor, con su intervalo.
 */
export const driftRowSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('schedule'),
    instant_ms: safeMs,
    date: dateSchema,
    intervals: z.array(z.tuple([safeMs, safeMs])).max(48),
  }),
  z.strictObject({ kind: z.literal('stop'), instant_ms: safeMs }),
  z.strictObject({ kind: z.literal('resume'), instant_ms: safeMs }),
  z.strictObject({ kind: z.literal('unavailable'), from_ms: safeMs, to_ms: safeMs }),
]);

export type DriftRow = z.infer<typeof driftRowSchema>;

/** El trabajo del hijo de la deriva: una prueba diaria de una versión. */
export const driftJobSchema = z.strictObject({
  version_id: prefixedSha256,
  test_date: dateSchema,
  cutoff_ms: safeMs,
  /** La primera fila de su cadena, su activación. */
  activation_ms: safeMs,
  /** La reanudación del propietario tras su última pausa por deriva, si la hubo: la muestra empieza de nuevo. */
  resumed_ms: safeMs.nullable(),
  entry: z.strictObject({
    hours_utc: z.array(hourSchema).max(24).nullable(),
    weekdays_utc: z.array(weekdaySchema).max(7).nullable(),
  }),
  reference: z.strictObject({
    trades: z
      .number()
      .int()
      .min(0)
      .max(2 * TRADES_MAX),
    decidable_ms: safeMs,
    trade_cents: z.array(safeCents).max(2 * TRADES_MAX),
  }),
  rows: z.array(driftRowSchema).max(MAX_ROWS),
  /** Cada posición liquidada antes del corte, en el orden de su `liquidar`. */
  trades: z.array(z.strictObject({ settled_ms: safeMs, cents: safeCents })).max(TRADES_MAX),
});

export type DriftJob = z.infer<typeof driftJobSchema>;

const decimalSchema = z.string().regex(/^(?:0|[1-9][0-9]*)(?:\.[0-9]*[1-9])?$/u);
const utcSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);

/**
 * Lo que comparó una prueba diaria y lo que dio cada prueba (`statistics_jcs` de
 * `strategy_drift_tests`), que devuelve el hijo. Cada prueba es `null` si no le llegó lo mínimo: 72
 * horas en que podía decidir para la frecuencia, y 10 operaciones para el resultado. Las colas y el
 * p van como el texto decimal más corto de su binario64.
 */
export const driftStatisticsSchema = z.strictObject({
  schema_version: z.literal('1.0.0'),
  version_id: prefixedSha256,
  test_date: dateSchema,
  cutoff_utc: utcSchema,
  /** El principio de lo que mira de `shadow`. */
  sample_from_utc: utcSchema,
  reference: z.strictObject({
    trades: z
      .number()
      .int()
      .min(0)
      .max(2 * TRADES_MAX),
    decidable_ms: safeMs,
  }),
  shadow: z.strictObject({
    trades: z.number().int().min(0).max(TRADES_MAX),
    decidable_ms: safeMs,
    net_result_cents: safeCents,
  }),
  frequency: z
    .strictObject({
      lower_tail: decimalSchema,
      upper_tail: decimalSchema,
      p_value: decimalSchema,
      drift: z.boolean(),
    })
    .nullable(),
  result: z
    .strictObject({
      permutations: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
      at_or_below: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      drift: z.boolean(),
    })
    .nullable(),
  /** Los niveles con que decidió: el p de la frecuencia y la fracción del resultado. */
  levels: z.strictObject({ frequency: decimalSchema, result: decimalSchema }),
  /**
   * El motivo de la deriva (`reason` de `strategy_drift_detected`, ADR-0025 §12): la frecuencia si
   * la detectó y, si no, el resultado (precisión del PR 7b de ADR-0026 §13); `null` sin deriva.
   */
  drift: z.enum(['frequency', 'result']).nullable(),
});

export type DriftStatistics = z.infer<typeof driftStatisticsSchema>;

/** Lo que devuelve el hijo de la deriva. */
export const driftOutcomeSchema = z.strictObject({
  kind: z.literal('tested'),
  statistics: driftStatisticsSchema,
});

export type DriftOutcome = z.infer<typeof driftOutcomeSchema>;

/** El nombre de la prueba del resultado en la semilla de sus permutaciones (ADR-0025 §8), con su día. */
export function driftResultTestName(testDate: string): string {
  return `drift_result_${testDate}`;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * El principio de lo que mira de `shadow`: lo más tarde entre su activación, la reanudación tras su
 * última pausa por deriva y la primera fila con el horario del día de su propio instante. Antes de
 * esa fila, el motor decidía con el horario de su arranque, que no está en su cadena, así que ni sus
 * horas ni sus operaciones cuentan; después, cada horario que aplica el motor está en ella. Sin
 * ninguna, el corte.
 */
export function driftSampleFrom(job: DriftJob): number {
  const known = job.rows.find(
    (row) => row.kind === 'schedule' && row.date === iso(row.instant_ms).slice(0, 10),
  );
  const firstKnown = known?.kind === 'schedule' ? known.instant_ms : job.cutoff_ms;
  return Math.min(
    job.cutoff_ms,
    Math.max(job.activation_ms, job.resumed_ms ?? job.activation_ms, firstKnown),
  );
}

/**
 * La prueba diaria (ADR-0025 §9, precisión del PR 7b de ADR-0026 §13): las horas en que la versión
 * podía decidir en `shadow`, desde el principio de su muestra hasta el corte, con el horario, las
 * detenciones y las faltas del motor de su cadena (`DecidableClock`), sus operaciones liquidadas en
 * ese tramo, y las dos pruebas contra su base: la de la frecuencia con al menos 72 de esas horas, y
 * la del resultado con al menos 10 operaciones.
 */
export function driftTestOf(job: DriftJob): DriftStatistics {
  const sampleFrom = driftSampleFrom(job);
  const clock = new DecidableClock({
    entry: job.entry,
    fromMs: sampleFrom,
    toMs: job.cutoff_ms,
    blocked: job.rows.flatMap((row) =>
      row.kind === 'unavailable' ? [{ fromMs: row.from_ms, toMs: row.to_ms }] : [],
    ),
  });
  for (const row of job.rows) {
    switch (row.kind) {
      case 'schedule':
        clock.schedule(
          row.instant_ms,
          row.date,
          row.intervals.map(([fromMs, toMs]) => ({ fromMs, toMs })),
        );
        break;
      case 'stop':
        clock.stop(row.instant_ms);
        break;
      case 'resume':
        clock.resume(row.instant_ms);
        break;
      case 'unavailable':
        break;
    }
  }
  const shadowMs = clock.finish();
  const cents = job.trades
    .filter((trade) => trade.settled_ms >= sampleFrom && trade.settled_ms < job.cutoff_ms)
    .map((trade) => trade.cents);
  const net = cents.reduce((sum, value) => sum + value, 0);
  const frequencyTest =
    shadowMs >= DRIFT_MINIMUMS.frequency_ms
      ? driftFrequencyTest({
          reference_trades: job.reference.trades,
          reference_ms: job.reference.decidable_ms,
          shadow_trades: cents.length,
          shadow_ms: shadowMs,
        })
      : null;
  const resultTest =
    cents.length >= DRIFT_MINIMUMS.result_trades
      ? driftResultTest({
          reference_cents: job.reference.trade_cents,
          shadow_cents: cents,
          strategy_version: job.version_id,
          test_name: driftResultTestName(job.test_date),
        })
      : null;
  const frequency =
    frequencyTest === null
      ? null
      : {
          lower_tail: shortestDecimal(frequencyTest.lower_tail),
          upper_tail: shortestDecimal(frequencyTest.upper_tail),
          p_value: shortestDecimal(frequencyTest.p_value),
          drift: frequencyDrifts(frequencyTest),
        };
  const result =
    resultTest === null
      ? null
      : {
          permutations: resultTest.permutations,
          at_or_below: resultTest.at_or_below,
          drift: resultDrifts(resultTest),
        };
  return {
    schema_version: '1.0.0',
    version_id: job.version_id,
    test_date: job.test_date,
    cutoff_utc: iso(job.cutoff_ms),
    sample_from_utc: iso(sampleFrom),
    reference: { trades: job.reference.trades, decidable_ms: job.reference.decidable_ms },
    shadow: { trades: cents.length, decidable_ms: shadowMs, net_result_cents: net },
    frequency,
    result,
    levels: {
      frequency: shortestDecimal(DRIFT_LEVELS.frequency),
      result: shortestDecimal(1 / DRIFT_LEVELS.result_denominator),
    },
    drift: frequency?.drift === true ? 'frequency' : result?.drift === true ? 'result' : null,
  };
}
