import {
  type BACKTEST_CLOSE_CAUSES,
  type BACKTEST_OMIT_CAUSES,
  type BACKTEST_STOP_CAUSES,
  type BacktestPosition,
  type BacktestResult,
} from '@buoh/contracts';
import { parseFixed } from '@buoh/strategy-sdk';

/**
 * Las métricas que el backtest calcula por sí mismo (ADR-0024 §10; contratos de dominio,
 * «Backtest»), con enteros: los importes en centavos, los tiempos en milisegundos y las fracciones
 * con 6 decimales, redondeadas al par. Ninguna pasa por binario64. Lo que miden, con la precisión
 * del PR 4c de §12:
 *
 * - la muestra: los eventos que el anfitrión pasó al evaluador con la ventana abierta, sin su
 *   apertura ni su cierre; de ellos, los ticks y las velas de 1 minuto de Deriv; y los días UTC con
 *   alguno, por su instante;
 * - la peor caída: sobre el resultado acumulado más el del multiplicador abierto a su último precio
 *   (`positionMarkCents`), como la caída máxima del evaluador, tomado al terminar cada registro con
 *   la ventana abierta y al cerrarla. El máximo es el último instante en que el resultado igualó o
 *   pasó el máximo anterior, y la recuperación va del valle al primer instante en que lo vuelve a
 *   igualar;
 * - la exposición: de la apertura de cada posición, el instante del registro con el que entra, a su
 *   liquidación;
 * - el tiempo detenida: de cada `detener` al `reanudar` o al `detener` siguiente, o al cierre de la
 *   ventana.
 */

export type BacktestMetrics = NonNullable<BacktestResult['metrics']>;
type StopCause = (typeof BACKTEST_STOP_CAUSES)[number];
type OmitCause = (typeof BACKTEST_OMIT_CAUSES)[number];
type CloseCause = (typeof BACKTEST_CLOSE_CAUSES)[number];

const DAY_MS = 86_400_000;
const MICRO = 1_000_000n;
/** Centavos por unidad de 18 decimales (`FIXED_DECIMALS`), para pasar de punto fijo a centavos. */
const CENTS_DIVISOR = 10n ** 16n;

/** `numerator / denominator`, al entero más cercano, con los empates al par. */
export function divideHalfEven(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) {
    throw new RangeError('El divisor es positivo.');
  }
  const negative = numerator < 0n;
  const n = negative ? -numerator : numerator;
  let quotient = n / denominator;
  const twice = (n % denominator) * 2n;
  if (twice > denominator || (twice === denominator && quotient % 2n === 1n)) {
    quotient += 1n;
  }
  return negative ? -quotient : quotient;
}

/** Unas millonésimas como `Fixed6`, sin `-0.000000`. */
export function fixed6(micros: bigint): string {
  const negative = micros < 0n;
  const value = negative ? -micros : micros;
  const text = `${(value / MICRO).toString()}.${(value % MICRO).toString().padStart(6, '0')}`;
  return negative && value !== 0n ? `-${text}` : text;
}

/** Unos centavos en % del capital inicial de 1000 USD (`initial_capital`), exacto. */
export function percentOfCapital(cents: number): string {
  // 1 centavo es el 0,001 % de 100 000 centavos: 1000 millonésimas.
  return fixed6(BigInt(cents) * 1000n);
}

function toCents(value: bigint): number {
  return Number(divideHalfEven(value, CENTS_DIVISOR));
}

/** Una lista de conteos en el orden de su clave, solo con las que se dieron. */
function sortedCounts<K extends string>(
  counts: ReadonlyMap<K, number>,
  key: 'cause' | 'incident_type',
  value: 'count' | 'ms',
): Record<string, K | number>[] {
  return [...counts.entries()]
    .filter(([, count]) => count > 0)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([name, count]) => ({ [key]: name, [value]: count }));
}

/** Las ganancias o las pérdidas, por su número, su suma, su media, su mediana y la mayor. */
class Outcomes {
  private count = 0;
  private sum = 0;
  /** Cuántas veces salió cada resultado: la mediana sin guardar cada posición. */
  private readonly histogram = new Map<number, number>();

  add(cents: number): void {
    this.count += 1;
    this.sum += cents;
    this.histogram.set(cents, (this.histogram.get(cents) ?? 0) + 1);
  }

  summary(largestIsMinimum: boolean): BacktestMetrics['wins'] {
    if (this.count === 0) {
      return { count: 0, largest_cents: null, mean_cents: null, median_cents: null, sum_cents: 0 };
    }
    const values = [...this.histogram.keys()].sort((left, right) => left - right);
    const at = (index: number): number => {
      let seen = 0;
      for (const value of values) {
        seen += this.histogram.get(value) ?? 0;
        if (index < seen) {
          return value;
        }
      }
      throw new RangeError('La posición no está en el histograma.');
    };
    const middle = Math.floor(this.count / 2);
    const median =
      this.count % 2 === 1
        ? at(middle)
        : Number(divideHalfEven(BigInt(at(middle - 1)) + BigInt(at(middle)), 2n));
    return {
      count: this.count,
      largest_cents: (largestIsMinimum ? values[0] : values.at(-1)) ?? null,
      mean_cents: Number(divideHalfEven(BigInt(this.sum), BigInt(this.count))),
      median_cents: median,
      sum_cents: this.sum,
    };
  }
}

/** Lo que se va sumando de un backtest para sus métricas. */
export class MetricsAccumulator {
  private eventCount = 0;
  private usedTicks = 0;
  private usedCandles = 0;
  private readonly days = new Set<number>();
  private readonly byCloseCause = new Map<CloseCause, number>();
  private readonly omitted = new Map<OmitCause, number>();
  private readonly stoppedMs = new Map<StopCause, number>();
  private stopped: { cause: StopCause; since: number } | null = null;
  private trades = 0;
  private commissions = 0n;
  private quotedPayouts = 0n;
  private payoutTrades = 0;
  private readonly wins = new Outcomes();
  private readonly losses = new Outcomes();
  private estimated = 0;
  private windowClose = 0;
  private staleQuote = 0;
  private costAssumption = 0;
  private offerAssumption = 0;
  private exposedMs = 0;
  // La caída, sobre el resultado acumulado con la posición abierta a su último precio.
  private peak = 0;
  private peakAt: number | null = null;
  private worst: {
    cents: number;
    peakAt: number;
    troughAt: number;
    recoveryMs: number | null;
  } | null = null;

  constructor(
    private readonly windowFromMs: number,
    private readonly windowToMs: number,
  ) {}

  /** Un evento que el anfitrión pasó al evaluador con la ventana abierta. */
  event(kind: 'tick' | 'candle' | 'other', instantMs: number): void {
    this.eventCount += 1;
    if (kind === 'tick') {
      this.usedTicks += 1;
    } else if (kind === 'candle') {
      this.usedCandles += 1;
    }
    if (kind !== 'other') {
      this.days.add(Math.floor(instantMs / DAY_MS));
    }
  }

  /**
   * `count` decisiones omitidas con esa causa: una en el backtest, que las cuenta de una en una, y
   * las de una fila agrupada en `shadow` (precisión del PR 7c de ADR-0026 §13).
   */
  omit(cause: OmitCause, count = 1): void {
    if (!Number.isSafeInteger(count) || count < 1) {
      throw new RangeError(`${String(count)} no son decisiones omitidas.`);
    }
    this.omitted.set(cause, (this.omitted.get(cause) ?? 0) + count);
  }

  stop(cause: StopCause, instantMs: number): void {
    this.endStop(instantMs);
    this.stopped = { cause, since: instantMs };
  }

  resume(instantMs: number): void {
    this.endStop(instantMs);
  }

  private endStop(instantMs: number): void {
    const stopped = this.stopped;
    if (stopped !== null) {
      this.stoppedMs.set(
        stopped.cause,
        (this.stoppedMs.get(stopped.cause) ?? 0) + (instantMs - stopped.since),
      );
      this.stopped = null;
    }
  }

  position(row: BacktestPosition, openedAtMs: number, closedAtMs: number): void {
    this.trades += 1;
    const cause = row.exit.cause;
    this.byCloseCause.set(cause, (this.byCloseCause.get(cause) ?? 0) + 1);
    if (row.costs.kind === 'commission') {
      this.commissions += parseFixed(row.costs.applied);
    } else {
      this.quotedPayouts += parseFixed(row.costs.quoted);
      this.payoutTrades += 1;
    }
    if (row.result_cents > 0) {
      this.wins.add(row.result_cents);
    } else if (row.result_cents < 0) {
      this.losses.add(row.result_cents);
    }
    this.estimated += row.estimated ? 1 : 0;
    this.windowClose += row.liquidated_at_window_close ? 1 : 0;
    this.staleQuote += row.stale_quote ? 1 : 0;
    this.costAssumption += row.costs.basis === 'first_quote_backwards' ? 1 : 0;
    this.offerAssumption += row.offer_basis === 'first_offer_backwards' ? 1 : 0;
    this.exposedMs += Math.max(0, closedAtMs - openedAtMs);
  }

  /** El resultado acumulado, con el multiplicador abierto a su último precio, en un instante. */
  equity(cents: number, instantMs: number): void {
    if (this.peakAt === null || cents >= this.peak) {
      // Volver al máximo termina la caída en curso: si era la peor, se recuperó aquí. Una peor de
      // una caída anterior ya se había recuperado al terminar la suya.
      if (this.peakAt !== null && this.worst !== null && this.worst.recoveryMs === null) {
        this.worst = { ...this.worst, recoveryMs: instantMs - this.worst.troughAt };
      }
      this.peak = this.peakAt === null ? cents : Math.max(this.peak, cents);
      this.peakAt = instantMs;
      return;
    }
    const depth = this.peak - cents;
    if (this.worst === null || depth > this.worst.cents) {
      this.worst = { cents: depth, peakAt: this.peakAt, recoveryMs: null, troughAt: instantMs };
    }
  }

  /** Las métricas al cerrar la ventana, con las incidencias de los datasets de la serie. */
  finish(incidents: ReadonlyMap<string, number>): BacktestMetrics {
    this.endStop(this.windowToMs);
    const windowMs = BigInt(this.windowToMs - this.windowFromMs);
    const days = this.days.size;
    const wins = this.wins.summary(false);
    const losses = this.losses.summary(true);
    const net = wins.sum_cents + losses.sum_cents;
    const drawdown = this.worst;
    return {
      commissions_paid_cents: toCents(this.commissions),
      cost_assumption_positions: this.costAssumption,
      dataset_incidents: sortedCounts(
        incidents,
        'incident_type',
        'count',
      ) as BacktestMetrics['dataset_incidents'],
      estimated_positions: this.estimated,
      exposure_percent: fixed6(divideHalfEven(BigInt(this.exposedMs) * 100n * MICRO, windowMs)),
      hit_rate_percent:
        this.trades === 0
          ? null
          : fixed6(divideHalfEven(BigInt(wins.count) * 100n * MICRO, BigInt(this.trades))),
      losses,
      max_drawdown:
        drawdown === null
          ? { peak_utc: null, percent: '0.000000', recovery_ms: null, trough_utc: null }
          : {
              peak_utc: new Date(drawdown.peakAt).toISOString(),
              percent: percentOfCapital(drawdown.cents),
              recovery_ms: drawdown.recoveryMs,
              trough_utc: new Date(drawdown.troughAt).toISOString(),
            },
      mean_quoted_payout_cents:
        this.payoutTrades === 0
          ? null
          : Number(divideHalfEven(this.quotedPayouts, BigInt(this.payoutTrades) * CENTS_DIVISOR)),
      net_result_cents: net,
      net_result_percent: percentOfCapital(net),
      offer_assumption_positions: this.offerAssumption,
      omitted_by_cause: sortedCounts(
        this.omitted,
        'cause',
        'count',
      ) as BacktestMetrics['omitted_by_cause'],
      sample: {
        days_with_data: days,
        event_count: this.eventCount,
        used_candles: this.usedCandles,
        used_ticks: this.usedTicks,
      },
      stale_quote_positions: this.staleQuote,
      stopped_ms_by_cause: sortedCounts(
        this.stoppedMs,
        'cause',
        'ms',
      ) as BacktestMetrics['stopped_ms_by_cause'],
      trade_count: this.trades,
      trades_by_close_cause: sortedCounts(
        this.byCloseCause,
        'cause',
        'count',
      ) as BacktestMetrics['trades_by_close_cause'],
      trades_per_day:
        days === 0 ? null : fixed6(divideHalfEven(BigInt(this.trades) * MICRO, BigInt(days))),
      wins,
      window_close_positions: this.windowClose,
    };
  }
}
