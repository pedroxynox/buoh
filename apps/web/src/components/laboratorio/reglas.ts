/**
 * Las reglas de una versión de estrategia en palabras (ADR-0022 §1 a §7 y §10; concepto de interfaz
 * §15): el mercado y sus datos, la dirección, la entrada, la salida, el contrato, la posición, las
 * señales y la política de datos, y los nombres de los estados y de quién los cambia. Salen de la
 * definición tal cual, sin interpretarla: no dicen si la estrategia es buena.
 */
import type { StrategyDefinition, StrategyLifecycleEvent } from '@buoh/contracts';

type Definition = StrategyDefinition;
type Indicator = Definition['indicators'][number];
type Condition = Definition['entry']['groups'][number][number];
type Timeframe = Definition['market']['timeframe'];

/** El nombre de cada mercado, con su símbolo de Deriv. */
export const SYMBOL_NAMES: Readonly<Record<Definition['market']['symbol'], string>> = {
  R_100: 'R_100',
  cryBTCUSD: 'Bitcoin (cryBTCUSD)',
  cryETHUSD: 'Ethereum (cryETHUSD)',
  frxEURUSD: 'EUR/USD (frxEURUSD)',
  frxGBPUSD: 'GBP/USD (frxGBPUSD)',
  frxUSDJPY: 'USD/JPY (frxUSDJPY)',
  frxXAGUSD: 'Plata (frxXAGUSD)',
  frxXAUUSD: 'Oro (frxXAUUSD)',
};

/** El intervalo de cada vela, en palabras. */
const TIMEFRAME_NAMES: Readonly<Record<Exclude<Timeframe, 'tick'>, string>> = {
  '5s': '5 s',
  '15s': '15 s',
  '1m': '1 min',
  '5m': '5 min',
  '15m': '15 min',
  '60m': '60 min',
};

const OPERATORS: Readonly<Record<Condition['operator'], string>> = {
  gt: 'es mayor que',
  gte: 'es mayor o igual que',
  lt: 'es menor que',
  lte: 'es menor o igual que',
  crosses_above: 'cruza hacia arriba',
  crosses_below: 'cruza hacia abajo',
};

/** Los días UTC de la definición: de 0 (lunes) a 6 (domingo). */
const WEEKDAYS = ['lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];

/** Quién cambia el estado, con los nombres de la Auditoría. */
export const LIFECYCLE_ACTORS: Readonly<Record<StrategyLifecycleEvent['actor'], string>> = {
  account: 'Propietario',
  system: 'Sistema',
  research_engine: 'Motor de investigación',
};

/** Una lista en español: «a», «a y b», «a, b y c». */
export function spanishList(items: readonly string[]): string {
  if (items.length <= 1) {
    return items.join('');
  }
  return `${items.slice(0, -1).join(', ')} y ${items.at(-1) ?? ''}`;
}

/** Un decimal canónico con coma y el signo menos tipográfico: `-0.5` es «−0,5». */
export function decimalText(value: string): string {
  return value.replace('-', '−').replace('.', ',');
}

/** Un importe en USD: sin decimales si no los tiene, y si no, con dos: `5.5` es «5,50 USD». */
function usd(amount: string): string {
  const [units = '', cents] = amount.split('.');
  return cents === undefined ? `${units} USD` : `${units},${cents.padEnd(2, '0')} USD`;
}

/** Una duración en milisegundos, en la unidad más grande que la escribe entera, o en segundos. */
export function durationText(ms: number): string {
  if (ms === 0) {
    return '0 s';
  }
  if (ms % 3_600_000 === 0) {
    return `${String(ms / 3_600_000)} h`;
  }
  if (ms % 60_000 === 0) {
    return `${String(ms / 60_000)} min`;
  }
  return `${decimalText(String(ms / 1000))} s`;
}

/** El intervalo de una temporalidad: «cada tick» o «velas de 5 min». */
export function timeframeText(timeframe: Timeframe): string {
  return timeframe === 'tick' ? 'cada tick' : `velas de ${TIMEFRAME_NAMES[timeframe]}`;
}

/** `n` ticks o `n` velas de su intervalo. */
function periods(n: number, timeframe: Timeframe): string {
  if (timeframe === 'tick') {
    return n === 1 ? '1 tick' : `${String(n)} ticks`;
  }
  return `${String(n)} ${n === 1 ? 'vela' : 'velas'} de ${TIMEFRAME_NAMES[timeframe]}`;
}

/** Un indicador de la biblioteca 1.0.0 (ADR-0022 §3), en palabras. */
export function indicatorText(indicator: Indicator, timeframe: Timeframe): string {
  switch (indicator.indicator) {
    case 'price':
      return timeframe === 'tick' ? 'el precio' : 'el cierre de la vela';
    case 'hour_utc':
      return 'la hora UTC';
    case 'weekday_utc':
      return 'el día de la semana UTC';
    case 'return':
      return `el retorno de ${periods(indicator.n, timeframe)}`;
    case 'sma':
      return `la media simple de ${periods(indicator.n, timeframe)}`;
    case 'ema':
      return `la media exponencial de ${periods(indicator.n, timeframe)}`;
    case 'rsi':
      return `el RSI de ${periods(indicator.n, timeframe)}`;
    case 'atr':
      return `el ATR de ${periods(indicator.n, timeframe)}`;
    case 'volatility':
      return `la volatilidad de ${periods(indicator.n, timeframe)}`;
    case 'highest':
      return `el máximo de ${periods(indicator.n, timeframe)} anteriores`;
    case 'lowest':
      return `el mínimo de ${periods(indicator.n, timeframe)} anteriores`;
    case 'zscore':
      return `el z-score de ${periods(indicator.n, timeframe)}`;
    case 'bollinger_pct':
      return `la posición en las bandas de Bollinger de ${periods(indicator.n, timeframe)} y ${decimalText(indicator.k)} ${indicator.k === '1' ? 'desviación' : 'desviaciones'}`;
  }
}

/** Una condición en palabras; un día de la semana lleva su nombre. */
export function conditionText(condition: Condition, definition: Definition): string {
  const { indicators, market } = definition;
  const left = indicators[condition.left];
  const describe = (indicator: Indicator | undefined) =>
    indicator === undefined ? '?' : indicatorText(indicator, market.timeframe);
  let right: string;
  if (condition.right.kind === 'indicator') {
    right = describe(indicators[condition.right.index]);
  } else {
    const value = condition.right.value;
    const day = left?.indicator === 'weekday_utc' ? WEEKDAYS[Number(value)] : undefined;
    right = day === undefined ? decimalText(value) : `${decimalText(value)} (${day})`;
  }
  return `${describe(left)} ${OPERATORS[condition.operator]} ${right}`;
}

/** Las condiciones de un grupo, que se cumplen a la vez. */
function groupText(group: readonly Condition[], definition: Definition): string {
  return spanishList(group.map((condition) => conditionText(condition, definition)));
}

/** Las horas UTC en tramos seguidos: `[8, 9, 10, 14]` es «de 8:00 a 10:59 y de 14:00 a 14:59». */
export function hoursText(hours: readonly number[]): string {
  const runs: [number, number][] = [];
  for (const hour of hours) {
    const last = runs.at(-1);
    if (last !== undefined && last[1] + 1 === hour) {
      last[1] = hour;
    } else {
      runs.push([hour, hour]);
    }
  }
  return spanishList(runs.map(([from, to]) => `de ${String(from)}:00 a ${String(to)}:59`));
}

/** El mercado, sus datos y cuándo decide (ADR-0022 §2). */
export function marketText(definition: Definition): string {
  const { data, symbol, timeframe } = definition.market;
  const name = SYMBOL_NAMES[symbol];
  if (data === 'ticks') {
    return timeframe === 'tick'
      ? `${name}, con los ticks de buoh: decide con cada tick.`
      : `${name}, con velas de ${TIMEFRAME_NAMES[timeframe]} que arma buoh con sus ticks: decide al cerrar cada vela.`;
  }
  // Con velas de Deriv, la temporalidad va de 1 a 60 minutos; la de un tick no existe (ADR-0022 §2).
  const candles =
    timeframe === 'tick'
      ? 'velas de Deriv'
      : timeframe === '1m'
        ? 'velas de 1 min de Deriv'
        : `velas de ${TIMEFRAME_NAMES[timeframe]} hechas con las de 1 min de Deriv`;
  return `${name}, con ${candles}: decide al cerrar cada vela. Sirve solo para investigar: no puede pasar a shadow.`;
}

/** El contrato y sus límites (ADR-0022 §5). */
export function contractText(contract: Definition['contract']): string {
  if ('duration' in contract) {
    const { duration, duration_unit: unit } = contract.duration;
    const length =
      unit === 't'
        ? `${String(duration)} ${duration === 1 ? 'tick' : 'ticks'}`
        : `${String(duration)} ${unit === 's' ? 's' : 'min'}`;
    const kind = contract.contract_type === 'CALL' ? 'sube (CALL)' : 'baja (PUT)';
    return `Sube/baja: ${kind}, que dura ${length}.`;
  }
  const kind = contract.contract_type === 'MULTUP' ? 'al alza (MULTUP)' : 'a la baja (MULTDOWN)';
  const stopLoss =
    contract.stop_loss === null ? 'sin stop loss' : `stop loss de ${usd(contract.stop_loss)}`;
  const takeProfit =
    contract.take_profit === null
      ? 'sin take profit'
      : `take profit de ${usd(contract.take_profit)}`;
  return `Multiplicador ${kind} ×${String(contract.multiplier)}, ${stopLoss}, ${takeProfit} y un tiempo máximo de ${durationText(contract.max_duration_ms)}.`;
}

/** Las reglas de una versión, cada una con su nombre, en el orden de ADR-0022 §1. */
export function strategyRules(definition: Definition): readonly (readonly [string, string])[] {
  const { contract, entry, exit, position, signals } = definition;
  const rules: [string, string][] = [
    ['Mercado', marketText(definition)],
    ['Dirección', definition.side === 'up' ? 'A que sube.' : 'A que baja.'],
    [
      'Entra cuando',
      `${entry.groups.map((group) => groupText(group, definition)).join('; o bien, ')}.`,
    ],
  ];
  if (entry.hours_utc !== null) {
    rules.push(['Horas', `Solo ${hoursText(entry.hours_utc)} UTC.`]);
  }
  if (entry.weekdays_utc !== null) {
    rules.push([
      'Días',
      `Solo ${spanishList(entry.weekdays_utc.map((day) => WEEKDAYS[day] ?? String(day)))}, en UTC.`,
    ]);
  }
  const isCallPut = 'duration' in contract;
  rules.push([
    'Sale cuando',
    exit !== null
      ? `${groupText(exit.conditions, definition)}. Los límites de su contrato también la cierran.`
      : isCallPut
        ? 'Al vencer el contrato.'
        : 'Sin regla de salida: la cierran los límites de su contrato.',
  ]);
  rules.push(['Contrato', contractText(contract)]);
  rules.push([
    'Posición',
    `Hipotética, nunca una orden: capital de ${usd(position.initial_capital)}, apuesta fija de ${usd(position.stake)} y como mucho una abierta. Se detiene si la caída llega al ${decimalText(position.max_drawdown_percent)} % del capital.`,
  ]);
  const gap =
    signals.min_seconds_between_entries === 0
      ? 'sin espera entre dos entradas'
      : `al menos ${durationText(signals.min_seconds_between_entries * 1000)} entre dos entradas`;
  rules.push([
    'Señales',
    `Cada una vence a los ${durationText(signals.signal_expiry_ms)}; ${gap} y como mucho ${String(signals.max_entries_per_day)} por día UTC.`,
  ]);
  const age = durationText(definition.data_policy.max_data_age_ms);
  rules.push([
    'Datos',
    definition.market.timeframe === 'tick'
      ? `Antigüedad máxima del último dato: ${age}.`
      : `Antigüedad máxima del último dato: ${age}, más el intervalo de su vela.`,
  ]);
  return rules;
}

/** La versión como «estrategia v1.2.3». */
export function versionTitle(definition: Definition): string {
  return `${definition.strategy_id} v${definition.semantic_version}`;
}
