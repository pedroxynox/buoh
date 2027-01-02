/**
 * Los backtests en palabras (ADR-0024 §6, §7, §9 y §10; concepto de interfaz §4, «Métrica con
 * contexto», §9 y §17): los nombres de sus ventanas, variantes, paridades, códigos, causas y
 * supuestos, los importes y los porcentajes, y el bloque de contexto de su resultado. Salen del
 * `BacktestSpec` y del `BacktestResult` tal cual, sin interpretarlos: una repetición en el VPS es
 * investigación, no evidencia (ADR-0024 §9), y ninguna cifra del pasado promete nada.
 */
import type {
  LaboratoryBacktest,
  LaboratoryBacktestEntry,
  LaboratorySearchFinalists,
} from '@buoh/contracts';
import type { PerformanceContext } from '@buoh/design-system/react';
import { formatUtc } from '@buoh/prototype-data';
import { incidentCountText } from '../datos/datasets';
import { durationText, spanishList } from './reglas';

type Entry = LaboratoryBacktestEntry;
type Spec = NonNullable<LaboratoryBacktest['spec']>;
type Result = NonNullable<LaboratoryBacktest['result']>;
type Metrics = NonNullable<Result['metrics']>;

export const WINDOW_NAMES: Readonly<Record<Entry['window'], string>> = {
  train: 'Entrenamiento',
  validation: 'Validación',
};

/** Las variantes de sensibilidad de la validación (ADR-0024 §6). */
export const VARIANT_NAMES: Readonly<Record<NonNullable<Entry['variant']>, string>> = {
  'cost_scale_1.5': 'Costos ×1,5',
  cost_scale_2: 'Costos ×2',
  latency_0: 'Latencia de 0 ms',
  latency_2000: 'Latencia de 2000 ms',
};

/** La paridad con las decisiones del motor en Python (ADR-0024 §9, «La paridad en datos reales»). */
export const PARITY_NAMES: Readonly<Record<Entry['parity'], string>> = {
  match: 'Coincide con el motor',
  mismatch: 'No coincide con el motor',
  not_compared: 'Sin comparar',
};

/** Los códigos de un backtest fallido (ADR-0024 §7 y §9). */
export const BACKTEST_ERROR_NAMES: Readonly<Record<NonNullable<Entry['error_code']>, string>> = {
  dataset_not_verified: 'un dataset de la serie no está verificado',
  interrupted: 'se interrumpió, por una señal o un reinicio del VPS',
  log_not_derivable: 'un log de la serie no se puede derivar desde su segmento 0',
  out_of_memory: 'se quedó sin memoria',
  part_integrity_failed: 'una parte de un dataset no pasó su verificación',
  part_too_large: 'una parte de un dataset pasa de su tope',
  profile_not_supported:
    'los datos de la serie no son los que declara la estrategia: su clase, su símbolo o su perfil de calidad, ni uno equivalente',
  result_too_large: 'el resultado pasa del millón de filas',
  schedule_missing: 'falta el horario de un día',
  series_not_contiguous: 'la serie tiene un salto entre sus datasets',
  timeout: 'pasó de su plazo',
  version_unsupported: 'una versión que el código no conoce',
  warmup_too_short: 'el arranque de los indicadores es demasiado corto',
  window_outside_series: 'la ventana se sale de la serie',
};

export const CLOSE_CAUSE_NAMES: Readonly<
  Record<Metrics['trades_by_close_cause'][number]['cause'], string>
> = {
  exit_rule: 'por sus reglas de salida',
  expiry: 'al vencer',
  max_duration: 'por su duración máxima',
  stop_loss: 'por su stop loss',
  stop_out: 'al perder la apuesta',
  take_profit: 'por su take profit',
  window_close: 'liquidadas al cerrar la ventana',
};

export const STOP_CAUSE_NAMES: Readonly<
  Record<Metrics['stopped_ms_by_cause'][number]['cause'], string>
> = {
  connection_lost: 'conexión perdida',
  data_stale: 'datos sin frescura',
  event_gap_unresolved: 'hueco sin resolver',
  health_not_healthy: 'salud de los datos no saludable',
  max_drawdown: 'caída máxima',
  pending_continuity: 'continuidad pendiente',
};

export const OMIT_CAUSE_NAMES: Readonly<
  Record<Metrics['omitted_by_cause'][number]['cause'], string>
> = {
  ...STOP_CAUSE_NAMES,
  candle_incomplete: 'vela incompleta',
  contract_not_offered: 'contrato no ofrecido',
  market_closed: 'mercado cerrado',
  max_entries_per_day: 'tope de entradas del día',
  min_seconds_between_entries: 'tiempo mínimo entre entradas',
  schedule_unknown: 'horario desconocido',
  signal_expired: 'señal vencida',
  signal_pending: 'señal pendiente',
  stop_loss_below_minimum: 'stop loss por debajo del mínimo de Deriv',
  take_profit_below_minimum: 'take profit por debajo del mínimo de Deriv',
  window_closing: 'entraría o vencería en el cierre de la ventana o después',
};

/** Los supuestos que declara un resultado (ADR-0024 §4 y §6). */
export const ASSUMPTION_NAMES: Readonly<
  Record<NonNullable<Result['assumptions']>[number]['assumption'], string>
> = {
  deriv_candles_decision_price:
    'con velas de Deriv, entra y sale al precio del instante de la decisión, una aproximación optimista',
  first_offer_backwards:
    'antes de los primeros guardados, los contratos y los multiplicadores de los primeros, hacia atrás',
  first_quote_backwards: 'antes de la primera cotización guardada, su costo, hacia atrás',
  history_profile: 'la historia descargada, con su perfil equivalente y la hora de la fuente',
  schedule_from_midnight: 'antes del paso de los lotes, el horario de cada día desde las 00:00 UTC',
};

/** Dónde corrió (ADR-0024 §9): en el VPS es investigación; en la API, la réplica, que es evidencia. */
export const RUNNER_NAMES: Readonly<Record<Result['environment']['runner'], string>> = {
  vps: 'En el VPS del motor: una repetición de investigación, no evidencia',
  api: 'En la API: la réplica, que es la evidencia',
};

/** El estado de una repetición: «Terminada» o «Falló» con su código. */
export function statusText(entry: {
  readonly status: Entry['status'];
  readonly error_code: Entry['error_code'];
}): string {
  return entry.error_code === null
    ? 'Terminada'
    : `Falló: ${BACKTEST_ERROR_NAMES[entry.error_code]} (${entry.error_code})`;
}

export function variantText(variant: Entry['variant']): string {
  return variant === null ? 'Sin variante' : VARIANT_NAMES[variant];
}

/** Centavos en USD, con coma y el signo menos tipográfico: `-500` es «−5,00 USD». */
export function centsText(cents: number): string {
  const sign = cents < 0 ? '−' : '';
  const absolute = Math.abs(cents);
  const units = Math.floor(absolute / 100);
  return `${sign}${String(units)},${String(absolute % 100).padStart(2, '0')} USD`;
}

/**
 * Un número de 6 decimales sin los ceros del final, con coma y el signo menos tipográfico:
 * `0.450000` es «0,45», `50.000000` es «50» y `-0.004960` es «−0,00496».
 */
export function fixed6Text(value: string): string {
  const [integer = '', fraction = ''] = value.split('.');
  const trimmed = fraction.replace(/0+$/u, '');
  return `${integer.replace('-', '−')}${trimmed === '' ? '' : `,${trimmed}`}`;
}

/**
 * Una cifra en millonésimas como su decimal, sin los ceros del final, con coma y el signo menos
 * tipográfico: `-1234567` es «−1,234567» y `500000` es «0,5».
 */
export function microsText(micros: number): string {
  const sign = micros < 0 ? '-' : '';
  const absolute = Math.abs(micros);
  const fraction = String(absolute % 1_000_000).padStart(6, '0');
  return fixed6Text(`${sign}${String(Math.floor(absolute / 1_000_000))}.${fraction}`);
}

/** Un Sharpe diario en millonésimas con sus operaciones: «Sharpe diario 0,45; 1 operación». */
export function sharpeAndTradesText(metricMicros: number, trades: number): string {
  return `Sharpe diario ${microsText(metricMicros)}; ${String(trades)} ${trades === 1 ? 'operación' : 'operaciones'}`;
}

/** Un porcentaje de 6 decimales: «0,45 %». */
export function fixed6PercentText(value: string): string {
  return `${fixed6Text(value)} %`;
}

/**
 * La peor caída, en % del capital inicial y con signo menos, como en su gráfico (concepto de
 * interfaz §9): «−0,5 %», con su máximo, su valle y su recuperación. Sin caída, «Ninguna».
 */
export function drawdownText(drawdown: Metrics['max_drawdown']): string {
  if (drawdown.percent === '0.000000' || drawdown.peak_utc === null) {
    return 'Ninguna';
  }
  const recovery =
    drawdown.recovery_ms === null
      ? 'sin recuperar'
      : `recuperada en ${durationText(drawdown.recovery_ms)}`;
  const trough = drawdown.trough_utc === null ? '' : `, valle el ${formatUtc(drawdown.trough_utc)}`;
  return `−${fixed6PercentText(drawdown.percent)} del capital inicial, desde el máximo del ${formatUtc(drawdown.peak_utc)}${trough}; ${recovery}`;
}

/** Ganancias o pérdidas: cuántas, cuánto suman y su media, mediana y la mayor. */
export function outcomeText(outcome: Metrics['wins']): string {
  if (outcome.count === 0) {
    return 'Ninguna';
  }
  const parts = [
    outcome.mean_cents === null ? null : `media ${centsText(outcome.mean_cents)}`,
    outcome.median_cents === null ? null : `mediana ${centsText(outcome.median_cents)}`,
    outcome.largest_cents === null ? null : `la mayor ${centsText(outcome.largest_cents)}`,
  ].filter((item): item is string => item !== null);
  return `${String(outcome.count)}, que suman ${centsText(outcome.sum_cents)}; ${parts.join(', ')}`;
}

/** El resultado neto: «4,50 USD, 0,45 % del capital inicial». */
export function netResultText(
  metrics: Pick<Metrics, 'net_result_cents' | 'net_result_percent'>,
): string {
  return `${centsText(metrics.net_result_cents)}, ${fixed6PercentText(metrics.net_result_percent)} del capital inicial`;
}

function sampleText(metrics: Metrics): string {
  const { sample } = metrics;
  return `${String(sample.event_count)} eventos, ${String(sample.used_ticks)} ticks y ${String(sample.used_candles)} velas usados, en ${String(sample.days_with_data)} ${sample.days_with_data === 1 ? 'día' : 'días'} con datos; ${String(metrics.trade_count)} ${metrics.trade_count === 1 ? 'operación' : 'operaciones'}`;
}

function costsText(spec: Spec, result: Result, metrics: Metrics): string {
  const execution = `Lo que cobraba Deriv en cada momento, ×${spec.execution.cost_scale.replace('.', ',')}, con una latencia de ${String(spec.execution.latency_ms)} ms`;
  const paid = `comisiones pagadas ${centsText(metrics.commissions_paid_cents)}`;
  const payout =
    metrics.mean_quoted_payout_cents === null
      ? ''
      : `; pago medio cotizado en un sube/baja, ${centsText(metrics.mean_quoted_payout_cents)}`;
  const assumptions =
    result.assumptions === null || result.assumptions.length === 0
      ? 'Sin supuestos'
      : `Supuestos: ${result.assumptions.map((item) => `${ASSUMPTION_NAMES[item.assumption]} (${String(item.decisions)} ${item.decisions === 1 ? 'decisión' : 'decisiones'})`).join('; ')}`;
  return `${execution}; ${paid}${payout}. ${assumptions}.`;
}

function versionText(spec: Spec, result: Result): string {
  const { environment } = result;
  const versions = `${spec.versions.backtest}, ${spec.versions.data_view}, ${spec.versions.strategy_host} y ${spec.versions.strategy_evaluator}; `;
  return `${versions}Node ${environment.node_version}, ${spanishList(environment.packages.map((item) => `${item.name} ${item.version}`))}`;
}

/** Los resultados estimados y los que usan un supuesto, contados aparte (ADR-0024 §10). */
export function apartText(metrics: Metrics): string {
  const parts: [number, string][] = [
    [
      metrics.estimated_positions,
      'con un resultado estimado, por un tramo sin datos o una vela que falta',
    ],
    [metrics.window_close_positions, 'liquidadas al cerrar la ventana'],
    [metrics.stale_quote_positions, 'con una cotización de más de 1 hora'],
    [metrics.cost_assumption_positions, 'con el costo supuesto hacia atrás'],
    [metrics.offer_assumption_positions, 'con los contratos supuestos hacia atrás'],
  ];
  if (metrics.trade_count === 0) {
    return 'Ninguno: no abrió ninguna posición.';
  }
  const of =
    metrics.trade_count === 1
      ? 'De su única posición'
      : `De sus ${String(metrics.trade_count)} posiciones`;
  return `${of}: ${parts.map(([count, text]) => `${String(count)} ${text}`).join('; ')}.`;
}

/**
 * Las limitaciones de una repetición: dónde corrió, que es hipotética y, con velas de Deriv, su
 * aproximación optimista.
 */
function limitationsText(entry: Entry, result: Result): string {
  const where =
    result.environment.runner === 'vps'
      ? 'Repetición en el VPS, con el evaluador de buoh, de lo que encontró el motor: es investigación, no evidencia. La evidencia es la réplica de la API y la prueba fuera de muestra de cada versión congelada, que dice su informe de evidencia.'
      : 'Réplica en la API, con el mismo código que el VPS.';
  const candles =
    result.assumptions?.some((item) => item.assumption === 'deriv_candles_decision_price') === true
      ? ' Con velas de Deriv, entrar y salir al precio del instante de la decisión es optimista: sirve solo para investigar.'
      : '';
  const parity =
    entry.parity === 'mismatch'
      ? ' Sus decisiones no coinciden con las del motor: la versión del motor no puede congelar ninguna candidata hasta que otra lo corrija.'
      : '';
  return `${where} Posiciones hipotéticas, sin órdenes, con un capital imaginario de 1000 USD y apuestas de 10 USD. Un resultado del pasado no promete nada.${candles}${parity}`;
}

/** El período: la ventana, en la que decide, y desde cuándo entran los datos en los indicadores. */
export function periodText(spec: Spec): string {
  return `del ${formatUtc(spec.window_from_utc)} al ${formatUtc(spec.window_to_utc)}; los indicadores, desde el ${formatUtc(spec.indicators_from_utc)}`;
}

/**
 * El bloque de contexto de un resultado terminado (concepto de interfaz §4, «Métrica con
 * contexto»): el origen `backtest`, el período, la muestra, los costos con sus supuestos, las
 * pérdidas, la peor caída, las versiones y las limitaciones. Sin su `BacktestSpec` no hay contexto
 * completo, y la vista no muestra ninguna cifra.
 */
export function backtestContext(
  entry: Entry,
  spec: Spec,
  result: Result,
  metrics: Metrics,
): PerformanceContext {
  return {
    source: 'backtest',
    period: periodText(spec),
    sample: sampleText(metrics),
    costs: costsText(spec, result, metrics),
    losses: outcomeText(metrics.losses),
    drawdown: drawdownText(metrics.max_drawdown),
    version: versionText(spec, result),
    limitations: limitationsText(entry, result),
  };
}

/** Una lista de causas con su número, o «Ninguna». */
export function causesText<T extends string>(
  items: readonly { readonly cause: T; readonly count: number }[],
  names: Readonly<Record<T, string>>,
): string {
  return items.length === 0
    ? 'Ninguna'
    : items.map((item) => `${names[item.cause]}: ${String(item.count)}`).join('; ');
}

/** El tiempo detenida, por su causa, o «Nunca». */
export function stoppedText(items: Metrics['stopped_ms_by_cause']): string {
  return items.length === 0
    ? 'Nunca'
    : items.map((item) => `${STOP_CAUSE_NAMES[item.cause]}: ${durationText(item.ms)}`).join('; ');
}

/** Las incidencias de los datasets de la serie, por tipo, o «Ninguna». */
export function incidentsText(items: Metrics['dataset_incidents']): string {
  return items.length === 0
    ? 'Ninguna'
    : items.map((item) => incidentCountText(item.incident_type, item.count)).join(', ');
}

/** Las secuencias de la serie, con cuántos datasets tiene cada una. */
export function seriesText(spec: Spec): string {
  return spanishList(
    spec.series.map(
      (item) =>
        `${item.sequence} (${String(item.dataset_ids.length)} ${item.dataset_ids.length === 1 ? 'dataset' : 'datasets'})`,
    ),
  );
}

/** Las partes del resultado: cuántas filas de decisiones y de posiciones guardó. */
export function partsText(result: Result): string {
  const rows = { decisions: 0, positions: 0 };
  for (const part of result.parts) {
    rows[part.part_class] += part.row_count;
  }
  return `${String(rows.decisions)} filas de decisiones y ${String(rows.positions)} de posiciones, en ${String(result.parts.length)} ${result.parts.length === 1 ? 'parte' : 'partes'} de permanente/`;
}

/** Por qué una finalista queda fuera de la tarjeta (ADR-0027 §6, «Cuáles entran»), en su orden. */
export const EXCLUDED_NAMES = {
  not_registered: 'Sin su repetición sobre validación registrada',
  failed: 'Su repetición falló',
  mismatch: 'Su repetición no coincide con el motor',
  unreadable: 'Su resultado falta o no vale',
  few_trades: 'Con menos de 30 operaciones',
} as const satisfies Record<keyof LaboratorySearchFinalists['excluded'], string>;

/** Las que quedan fuera por cada motivo, también los que no dejan fuera a ninguna. */
export function excludedRows(excluded: LaboratorySearchFinalists['excluded']): [string, string][] {
  return (Object.keys(EXCLUDED_NAMES) as (keyof typeof EXCLUDED_NAMES)[]).map((key) => [
    EXCLUDED_NAMES[key],
    String(excluded[key]),
  ]);
}

/** Cuántas finalistas tiene la búsqueda, cuántas entran y cuántas muestra la tarjeta. */
export function finalistsCountText(data: LaboratorySearchFinalists): string {
  if (data.finalists === 0) {
    return 'Esta búsqueda no tiene finalistas: no llegó a medir ninguna candidata en validación.';
  }
  const of = `De sus ${String(data.finalists)} ${data.finalists === 1 ? 'finalista' : 'finalistas'}`;
  if (data.eligible === 0) {
    return `${of}, no entra ninguna: no hay ninguna que mostrar.`;
  }
  const enter = `${of}, ${data.eligible === 1 ? 'entra 1' : `entran ${String(data.eligible)}`}`;
  const out = data.finalists - data.eligible;
  const rest =
    out === 0
      ? 'ninguna queda fuera'
      : `${out === 1 ? 'queda fuera 1' : `quedan fuera ${String(out)}`}, por los motivos de debajo`;
  const shown =
    data.shown.length === data.eligible
      ? data.eligible === 1
        ? 'Se muestra debajo.'
        : 'Se muestran todas debajo.'
      : `Se muestran debajo las ${String(data.shown.length)} con menor caída.`;
  return `${enter} y ${rest}. ${shown}`;
}
