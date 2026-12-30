import { DailyAccumulator, MetricsAccumulator } from '@buoh/backtest/estadistica';
import {
  tradingSessionSchema,
  type BACKTEST_OMIT_CAUSES,
  type BACKTEST_STOP_CAUSES,
  type ShadowChainRow,
  type ShadowDrift,
  type ShadowOmitCause,
  type ShadowPosition,
  type ShadowResults,
  type ShadowStopCause,
} from '@buoh/contracts';

import { driftBasisSchema, driftStatisticsSchema } from '../research/drift.js';
import { dailySharpeOf } from '../research/evidence.js';

/**
 * Lo que liquidó una versión en `shadow` y su deriva, para su informe en el Laboratorio
 * (`F2-POSITION-001`; PR 7c de ADR-0026 §13), sin PostgreSQL ni reloj: las cifras salen de la cadena
 * de la versión y de sus posiciones con el acumulador de las métricas del backtest
 * (`MetricsAccumulator`, ADR-0024 §10) y el de sus resultados diarios (`DailyAccumulator`), y la
 * deriva, de lo que guardó la cola (ADR-0025 §9). Las lecturas están en `reader.ts`.
 */

const DAY_MS = 86_400_000;

/**
 * Lo que mira el informe de cada fila de la cadena, en su orden: el horario de cada día, cada
 * `detener` y `reanudar`, cada fila de omisiones, con cuántas agrupa, y cada falta del motor.
 */
export type ShadowReportRow =
  | { readonly kind: 'schedule'; readonly date: string; readonly open: boolean }
  | { readonly kind: 'stop'; readonly instantMs: number; readonly cause: ShadowStopCause }
  | { readonly kind: 'resume'; readonly instantMs: number }
  | { readonly kind: 'omit'; readonly cause: ShadowOmitCause; readonly count: number }
  | { readonly kind: 'unavailable'; readonly fromMs: number; readonly toMs: number };

/**
 * Las filas de la cadena que mira el informe, con el predicado de la consulta: cada `detener`,
 * `reanudar` y fila de omisiones, cada falta del motor y cada horario de los lotes, que trae su
 * registro.
 */
export const SHADOW_REPORT_ROWS_PREDICATE = `((row_jcs::jsonb ->> 'input') = 'engine_unavailable'
     OR (row_jcs::jsonb ->> 'decision') IN ('detener', 'reanudar', 'omitir')
     OR (record_jcs IS NOT NULL AND (row_jcs::jsonb #>> '{record,record_class}') = 'trading_session'))`;

/** Una fila de la cadena como la mira el informe, o `null` si no cuenta. */
export function shadowReportRowOf(
  row: ShadowChainRow,
  recordJcs: string | null,
): ShadowReportRow | null {
  if ('input' in row) {
    if (row.input === 'engine_unavailable') {
      return {
        kind: 'unavailable',
        fromMs: Date.parse(row.unavailable_from_utc),
        toMs: Date.parse(row.unavailable_until_utc),
      };
    }
    if (row.input === 'batch_record' && row.record.record_class === 'trading_session') {
      if (recordJcs === null) {
        throw new TypeError('Un horario de la cadena no tiene su registro.');
      }
      const session = tradingSessionSchema.parse(JSON.parse(recordJcs) as unknown);
      return { kind: 'schedule', date: session.trading_date, open: session.intervals.length > 0 };
    }
    return null;
  }
  switch (row.decision) {
    case 'detener':
      return { kind: 'stop', instantMs: Date.parse(row.instant_utc), cause: row.cause };
    case 'reanudar':
      return { kind: 'resume', instantMs: Date.parse(row.instant_utc) };
    case 'omitir':
      return { kind: 'omit', cause: row.cause, count: row.count };
    case 'entrar':
    case 'salir':
    case 'liquidar':
      // Una posición cuenta con su fila de `positions`, que lleva el instante de su `liquidar`.
      return null;
  }
}

/** Las 00:00 UTC del día de un instante: el corte del informe con la última fila de la cadena. */
export function shadowCutoffMs(lastRowMs: number): number {
  return Math.floor(lastRowMs / DAY_MS) * DAY_MS;
}

export interface ShadowResultsInput {
  /** La activación, la fila 0 de la cadena. */
  readonly fromMs: number;
  /** El corte, posterior a la activación. */
  readonly toMs: number;
  /** La ejecución de su arranque, de su fila de activación. */
  readonly execution: ShadowResults['execution'];
  /** Las filas que mira el informe, anteriores al corte, en el orden de la cadena. */
  readonly rows: readonly ShadowReportRow[];
  /** Cada posición liquidada antes del corte, con el instante de su `liquidar`, en su orden. */
  readonly positions: readonly {
    readonly position: ShadowPosition;
    readonly settledMs: number;
  }[];
}

type BacktestStopCause = (typeof BACKTEST_STOP_CAUSES)[number];
type BacktestOmitCause = (typeof BACKTEST_OMIT_CAUSES)[number];

/**
 * Las cifras del período (PR 7c de ADR-0026 §13), con el acumulador del backtest. Como en el backtest,
 * el tiempo detenida va de cada `detener` al `reanudar` o al `detener` siguiente, o al corte, y una
 * posición cuenta con su `liquidar`; a diferencia del backtest, la peor caída es la del resultado
 * liquidado acumulado, tomado en cada liquidación desde 0 en la activación, porque el motor no guarda
 * la posición abierta a su último precio, y una fila de omisiones cuenta entera, con su primera. El
 * Sharpe diario cuenta cada día del período con horario en la cadena o con alguna liquidada
 * (`DailyAccumulator`), y el horario del arranque no está en ella: el día de la activación entra solo
 * si su horario llegó a la cadena después de la activación o si liquidó alguna. Tras una fila que no
 * sale igual en un reinicio, el motor deja de guardar las posiciones (`replay_diverged`), y lo que
 * liquide después no cuenta. El acumulador cuenta cada causa por su nombre, así que acepta también
 * las de `shadow`.
 */
export function shadowResultsOf(input: ShadowResultsInput): ShadowResults {
  const { fromMs, toMs } = input;
  if (!(toMs > fromMs)) {
    throw new RangeError('El corte va después de la activación.');
  }
  const metrics = new MetricsAccumulator(fromMs, toMs);
  const daily = new DailyAccumulator(fromMs, toMs);
  let unavailableMs = 0;
  for (const row of input.rows) {
    switch (row.kind) {
      case 'schedule':
        daily.schedule(row.date, row.open);
        break;
      case 'stop':
        metrics.stop(row.cause as BacktestStopCause, row.instantMs);
        break;
      case 'resume':
        metrics.resume(row.instantMs);
        break;
      case 'omit':
        metrics.omit(row.cause as BacktestOmitCause, row.count);
        break;
      case 'unavailable':
        unavailableMs += Math.max(0, Math.min(row.toMs, toMs) - Math.max(row.fromMs, fromMs));
        break;
    }
  }
  metrics.equity(0, fromMs);
  let realized = 0;
  for (const { position, settledMs } of input.positions) {
    metrics.position(position, settledMs, settledMs);
    daily.settle(settledMs, position.result_cents);
    realized += position.result_cents;
    metrics.equity(realized, settledMs);
  }
  const all = metrics.finish(new Map());
  return {
    from_utc: new Date(fromMs).toISOString(),
    to_utc: new Date(toMs).toISOString(),
    execution: input.execution,
    trade_count: all.trade_count,
    trades_by_close_cause: all.trades_by_close_cause as ShadowResults['trades_by_close_cause'],
    net_result_cents: all.net_result_cents,
    net_result_percent: all.net_result_percent,
    commissions_paid_cents: all.commissions_paid_cents,
    mean_quoted_payout_cents: all.mean_quoted_payout_cents,
    max_drawdown: all.max_drawdown,
    wins: all.wins,
    losses: all.losses,
    hit_rate_percent: all.hit_rate_percent,
    daily_sharpe: dailySharpeOf(daily.finish().daily_cents),
    omitted_by_cause: all.omitted_by_cause as ShadowResults['omitted_by_cause'],
    stopped_ms_by_cause: all.stopped_ms_by_cause,
    engine_unavailable_ms: unavailableMs,
    estimated_positions: all.estimated_positions,
    stale_quote_positions: all.stale_quote_positions,
    cost_assumption_positions: all.cost_assumption_positions,
    offer_assumption_positions: all.offer_assumption_positions,
  };
}

/** Lo que guardó la cola de la deriva de una versión, como lo lee `reader.ts`. */
export interface StoredDrift {
  readonly basis: {
    readonly outcome: 'computed' | 'failed';
    readonly code: string | null;
    readonly basis_jcs: string | null;
    readonly computed_at_utc: string;
  } | null;
  readonly latest: {
    readonly test_date: string;
    readonly outcome: 'no_drift' | 'drift' | 'failed';
    readonly reason: 'frequency' | 'result' | null;
    readonly code: 'interrupted' | 'out_of_memory' | 'timeout' | null;
    readonly statistics_jcs: string | null;
    readonly completed_at_utc: string;
  } | null;
  readonly tests: number;
  readonly driftPauses: number;
}

/**
 * La deriva de una versión para su informe: de su base, lo que espera (sus operaciones, sus horas en
 * que podía decidir y su suma, de la validación y de la prueba fuera de muestra, como la referencia
 * de cada prueba diaria); de su última prueba, lo que comparó; y cuántas pruebas tiene y cuántas veces
 * la pausó. Lo guardado se comprueba con el esquema con que lo escribió la cola.
 */
export function shadowDriftOf(stored: StoredDrift): ShadowDrift {
  const { basis, latest } = stored;
  const parsedBasis =
    basis?.basis_jcs == null
      ? null
      : driftBasisSchema.parse(JSON.parse(basis.basis_jcs) as unknown);
  const statistics =
    latest?.statistics_jcs == null
      ? null
      : driftStatisticsSchema.parse(JSON.parse(latest.statistics_jcs) as unknown);
  return {
    basis:
      basis === null
        ? null
        : {
            outcome: basis.outcome,
            code: basis.code as NonNullable<ShadowDrift['basis']>['code'],
            computed_at_utc: basis.computed_at_utc,
            reference:
              parsedBasis === null
                ? null
                : {
                    trades: parsedBasis.validation.trades + parsedBasis.out_of_sample.trades,
                    decidable_ms:
                      parsedBasis.validation.decidable_ms + parsedBasis.out_of_sample.decidable_ms,
                    net_result_cents: parsedBasis.trade_cents.reduce(
                      (sum, cents) => sum + cents,
                      0,
                    ),
                  },
          },
    latest_test:
      latest === null
        ? null
        : {
            test_date: latest.test_date,
            outcome: latest.outcome,
            reason: latest.reason,
            code: latest.code,
            completed_at_utc: latest.completed_at_utc,
            statistics:
              statistics === null
                ? null
                : {
                    sample_from_utc: statistics.sample_from_utc,
                    cutoff_utc: statistics.cutoff_utc,
                    reference: statistics.reference,
                    shadow: statistics.shadow,
                    frequency:
                      statistics.frequency === null
                        ? null
                        : {
                            p_value: statistics.frequency.p_value,
                            drift: statistics.frequency.drift,
                          },
                    result: statistics.result,
                    levels: statistics.levels,
                  },
          },
    tests: stored.tests,
    drift_pauses: stored.driftPauses,
  };
}
