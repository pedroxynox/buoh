import { micros } from './redondeo.js';
import { dailyMoments, type DailyMoments, deflatedSharpe, expectedMaxSharpe } from './sharpe.js';

/**
 * Los filtros de ADR-0025 §4 que dependen de la candidata, sobre su repetición (ADR-0025 §1, paso 3):
 * la muestra mínima, el Sharpe deflactado con la familia, los costos y la latencia, las vecinas y
 * las subventanas. Los calcula `buoh-backtest` en el VPS y, con su réplica, la API (§6).
 *
 * - **Los resultados diarios** (`DailyAccumulator`), como `daily_cents` y `schedule_days` de
 *   `research/python/buoh_research/statistics.py`: `r_d` suma los centavos de las posiciones
 *   liquidadas el día UTC `d`, para cada día de la ventana con horario, con el último horario de su
 *   día que llegó antes del cierre de la ventana; un día sin operaciones cuenta 0; una liquidada al
 *   cerrar la ventana cuenta su último día; y un día sin horario con alguna liquidada cuenta también.
 * - **Las subventanas**: tres tramos seguidos de la validación, los dos primeros con los mismos días
 *   naturales, enteros, y el último con los que sobran. Con menos de 3 días no hay tramos. Cada
 *   liquidada cuenta en el tramo de su instante, y la de cierre, en el último.
 * - **`V_val`** (`familyVariance`) es la varianza muestral de los Sharpe de la familia desde sus
 *   estadísticos enteros, en millonésimas: el binario64 más cercano a
 *   `(m·Σx² − (Σx)²) / (m·(m − 1)·10¹²)`, con `m` las mediciones, como `float(Fraction(…))` en Python.
 *   Con menos de 2 mediciones no está definida.
 * - **El Sharpe deflactado** pasa con 0,950000 o más, redondeado a 6 decimales como se muestra.
 */

const DAY_MS = 86_400_000;

/** Los umbrales de ADR-0025 §4, los de `RESEARCH_FILTER_THRESHOLDS` en `packages/contracts`. */
export const FILTER_MIN_DAYS = 30;
export const FILTER_MIN_TRADES = 30;
export const FILTER_DEFLATED_SHARPE_MICROS = 950_000n;
export const FILTER_SUBWINDOWS = 2;

export interface Subwindow {
  readonly from_ms: number;
  readonly to_ms: number;
  readonly net_result_cents: number;
}

/** Lo que da una ventana para los filtros. */
export interface DailyResults {
  /** `r_d`, en centavos, día a día en orden. */
  readonly daily_cents: readonly number[];
  /** Los días UTC de la ventana con horario. */
  readonly schedule_days: number;
  /** Las posiciones liquidadas. */
  readonly trades: number;
  /** Los tres tramos, o `null` si la ventana dura menos de 3 días. */
  readonly subwindows: readonly Subwindow[] | null;
}

function checkMs(value: number, name: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${name} no es un instante en milisegundos.`);
  }
}

/** Los límites de los tres tramos de `[desde, hasta)`, o `null` con menos de 3 días. */
export function subwindowBounds(
  fromMs: number,
  toMs: number,
): readonly { readonly from_ms: number; readonly to_ms: number }[] | null {
  checkMs(fromMs, 'El inicio');
  checkMs(toMs, 'El fin');
  const third = Math.floor((toMs - fromMs) / (3 * DAY_MS)) * DAY_MS;
  if (third <= 0) return null;
  return [
    { from_ms: fromMs, to_ms: fromMs + third },
    { from_ms: fromMs + third, to_ms: fromMs + 2 * third },
    { from_ms: fromMs + 2 * third, to_ms: toMs },
  ];
}

/** El día UTC de una fecha `AAAA-MM-DD`. */
function dayOfDate(date: string): number {
  const ms = Date.parse(`${date}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date) || Number.isNaN(ms)) {
    throw new RangeError(`${date} no es una fecha.`);
  }
  return ms / DAY_MS;
}

/**
 * Los resultados diarios y por tramo de una ventana, a medida que llegan los horarios y las
 * liquidaciones: guarda solo un número por día con horario o con alguna liquidada.
 */
export class DailyAccumulator {
  private readonly open = new Map<number, boolean>();
  private readonly settled = new Map<number, number>();
  private readonly bounds: ReturnType<typeof subwindowBounds>;
  private readonly tramos = [0, 0, 0];
  private trades = 0;
  private closed = false;

  constructor(
    private readonly fromMs: number,
    private readonly toMs: number,
  ) {
    if (!(toMs > fromMs)) throw new RangeError('La ventana termina después de empezar.');
    this.bounds = subwindowBounds(fromMs, toMs);
  }

  /** El horario de un día: abre si tiene algún intervalo. Vale el último antes del cierre. */
  schedule(date: string, open: boolean): void {
    if (!this.closed) this.open.set(dayOfDate(date), open);
  }

  /** Se cerró la ventana: los horarios que lleguen después ya no cuentan. */
  close(): void {
    this.closed = true;
  }

  /** Una posición liquidada en ese instante, con su resultado en centavos. */
  settle(instantMs: number, cents: number): void {
    checkMs(instantMs, 'La liquidación');
    if (!Number.isSafeInteger(cents)) throw new RangeError(`${String(cents)} no son centavos.`);
    const instant = Math.min(instantMs, this.toMs - 1);
    const day = Math.floor(instant / DAY_MS);
    this.settled.set(day, (this.settled.get(day) ?? 0) + cents);
    this.trades += 1;
    if (this.bounds !== null) {
      // El instante ya es anterior al fin de la ventana, el del último tramo.
      const index = this.bounds.findIndex((item) => instant < item.to_ms);
      this.tramos[index] = (this.tramos[index] ?? 0) + cents;
    }
  }

  finish(): DailyResults {
    const first = Math.floor(this.fromMs / DAY_MS);
    const last = Math.floor((this.toMs - 1) / DAY_MS);
    const totals = new Map<number, number>();
    let scheduleDays = 0;
    for (let day = first; day <= last; day += 1) {
      if (this.open.get(day) === true) {
        totals.set(day, 0);
        scheduleDays += 1;
      }
    }
    for (const [day, cents] of this.settled) totals.set(day, (totals.get(day) ?? 0) + cents);
    const days = [...totals.keys()].sort((left, right) => left - right);
    return {
      daily_cents: days.map((day) => totals.get(day) ?? 0),
      schedule_days: scheduleDays,
      subwindows:
        this.bounds?.map((item, index) => ({
          ...item,
          net_result_cents: this.tramos[index] ?? 0,
        })) ?? null,
      trades: this.trades,
    };
  }
}

const bitLength = (value: bigint): number => value.toString(2).length;
const bits = new DataView(new ArrayBuffer(8));

/**
 * `2^e` exacto, desde sus bits, normal o subnormal: la especificación de ECMAScript no fija bit a
 * bit `**`. Fuera de los binario64 positivos, es un error.
 */
function powerOfTwo(exponent: number): number {
  if (!Number.isInteger(exponent) || exponent < -1074 || exponent > 1023) {
    throw new RangeError('La fracción no cabe en un binario64.');
  }
  bits.setBigUint64(
    0,
    exponent >= -1022 ? BigInt(exponent + 1023) << 52n : 1n << BigInt(exponent + 1074),
  );
  return bits.getFloat64(0);
}

/** El binario64 más cercano a `numerador / denominador`, con los empates al par. */
function nearest(numerator: bigint, denominator: bigint): number {
  if (numerator < 0n || denominator <= 0n) throw new RangeError('La fracción no es positiva.');
  if (numerator === 0n) return 0;
  // Un cociente de 54 o 55 bits: 53 de la mantisa, uno para redondear y el resto, aparte.
  let shift = 54 - (bitLength(numerator) - bitLength(denominator));
  const scaledNumerator = shift >= 0 ? numerator << BigInt(shift) : numerator;
  const scaledDenominator = shift >= 0 ? denominator : denominator << BigInt(-shift);
  let quotient = scaledNumerator / scaledDenominator;
  let sticky = scaledNumerator % scaledDenominator !== 0n;
  if (quotient >= 1n << 54n) {
    sticky ||= (quotient & 1n) === 1n;
    quotient >>= 1n;
    shift -= 1;
  }
  const half = (quotient & 1n) === 1n;
  quotient >>= 1n;
  shift -= 1;
  if (half && (sticky || (quotient & 1n) === 1n)) quotient += 1n;
  // `quotient` tiene 53 bits o es 2^53, así que es exacto, y el producto también si es normal.
  const value = Number(quotient) * powerOfTwo(-shift);
  if (!(value >= powerOfTwo(-1022)) || !Number.isFinite(value)) {
    throw new RangeError('La fracción no cabe en un binario64 normal.');
  }
  return value;
}

/** Los estadísticos suficientes de unas mediciones, como `ResearchStatistics`. */
export interface FamilyStatistics {
  readonly count: number;
  readonly sum_micros: string;
  readonly sum_squares_micros: string;
}

/** `V_val`: la varianza muestral de los Sharpe de la familia, o `null` con menos de 2. */
export function familyVariance(statistics: FamilyStatistics): number | null {
  const count = BigInt(statistics.count);
  const sum = BigInt(statistics.sum_micros);
  const squares = BigInt(statistics.sum_squares_micros);
  if (statistics.count < 2) return null;
  const numerator = count * squares - sum * sum;
  if (numerator < 0n) throw new RangeError('Los estadísticos no salen de unas mediciones.');
  return nearest(numerator, count * (count - 1n) * 1_000_000_000_000n);
}

/** Si un Sharpe deflactado pasa: 0,950000 o más, redondeado a 6 decimales como se muestra. */
export function passesDeflatedSharpe(value: number | null): boolean {
  return value !== null && micros(value) >= FILTER_DEFLATED_SHARPE_MICROS;
}

/** Lo que entra en los filtros de una finalista, ya leído de su repetición. */
export interface CandidateFilterInput {
  /** Su validación, o `null` si su backtest falló. */
  readonly validation: DailyResults | null;
  /** `N_val` y los estadísticos de las mediciones en validación de su familia (ADR-0025 §3). */
  readonly family: { readonly n: number; readonly statistics: FamilyStatistics };
  /** El resultado neto en validación de sus dos variantes, o `null` si su backtest falló. */
  readonly variants: {
    readonly cost_scale_1_5: number | null;
    readonly latency_2000: number | null;
  };
  /** El de cada vecina, en su orden, o `null` si su backtest falló. */
  readonly neighbors: readonly (number | null)[];
}

/** Los filtros de una finalista, con lo que los decide. */
export interface CandidateFilters {
  readonly moments: DailyMoments | null;
  readonly deflated: {
    readonly n: number;
    readonly variance: number | null;
    readonly expected_max: number | null;
    readonly value: number | null;
  };
  /** Los filtros que no pasa, con los nombres de `RESEARCH_FILTERS`, en su orden. */
  readonly failed: readonly (
    'costs_and_latency' | 'deflated_sharpe' | 'min_sample' | 'neighbors' | 'subwindows'
  )[];
}

/** Calcula los filtros de una finalista (ADR-0025 §4). */
export function candidateFilters(input: CandidateFilterInput): CandidateFilters {
  const { family, neighbors, validation, variants } = input;
  if (!Number.isSafeInteger(family.n) || family.n < 1) {
    throw new RangeError(`N_val ${String(family.n)} no es un entero positivo.`);
  }
  const variance = familyVariance(family.statistics);
  // Con N_val = 1 no hay selección, y SR₀ = 0 sin mirar V_val (§4).
  const expectedMax =
    family.n === 1 ? 0 : variance === null ? null : expectedMaxSharpe(family.n, variance);
  const moments = validation === null ? null : dailyMoments(validation.daily_cents);
  const value =
    validation === null || expectedMax === null
      ? null
      : deflatedSharpe(validation.daily_cents, family.n, family.n === 1 ? 0 : (variance ?? 0))
          .value;
  const failed: CandidateFilters['failed'][number][] = [];
  if (
    variants.cost_scale_1_5 === null ||
    variants.cost_scale_1_5 <= 0 ||
    variants.latency_2000 === null ||
    variants.latency_2000 <= 0
  ) {
    failed.push('costs_and_latency');
  }
  if (!passesDeflatedSharpe(value)) {
    failed.push('deflated_sharpe');
  }
  if (
    validation === null ||
    validation.schedule_days < FILTER_MIN_DAYS ||
    validation.trades < FILTER_MIN_TRADES
  ) {
    failed.push('min_sample');
  }
  const positive = neighbors.filter((cents) => cents !== null && cents > 0).length;
  if (neighbors.length === 0 || 3 * positive < 2 * neighbors.length) {
    failed.push('neighbors');
  }
  const winning = (validation?.subwindows ?? []).filter((item) => item.net_result_cents > 0).length;
  if (winning < FILTER_SUBWINDOWS) {
    failed.push('subwindows');
  }
  return {
    deflated: { expected_max: expectedMax, n: family.n, value, variance },
    failed,
    moments,
  };
}
