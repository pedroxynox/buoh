/**
 * El evaluador de ADR-0022 §8 (`strategy-evaluator-1.0.0`), con lo que le suman ADR-0024 §3 a §6 y
 * ADR-0026 §2 a §5, y la precisión del PR 3c en §13. Es una función pura: `evaluate(definición,
 * estado, evento)` da el estado siguiente, JSON, sin modificar el anterior, y las decisiones de ese
 * evento. No lee el reloj, la red, el azar ni ningún archivo: lo que necesita llega en cada evento.
 * El backtest y el motor `shadow` lo llaman igual, con el anfitrión de ADR-0024 §3 (PR 4 de
 * ADR-0024), que arma las velas de buoh, filtra las cotizaciones y pasa el paso del tiempo con
 * `nextDeadline`.
 *
 * Cubre las estrategias sobre `ticks` (PR 3c1), las únicas que pueden ir a `shadow` (§2), y las de
 * `deriv_candles` (PR 3c2), solo para investigar, que reciben cada vela de 1 minuto de Deriv con el
 * agregado que cierra.
 */
import {
  deriveStrategyVersionId,
  validateStrategyDefinition,
  type StrategyCondition,
  type StrategyDefinition,
} from '@buoh/contracts';

import { fixedProduct, formatFixed, parseFixed } from './amounts.js';
import {
  decimalToBinary64,
  initialIndicatorState,
  stepIndicator,
  type IndicatorPoint,
  type IndicatorState,
} from './indicators.js';
import {
  deferTickSales,
  drawdownReached,
  initialDrawdownState,
  liquidateCandlePosition,
  liquidateTickPosition,
  openCandlePosition,
  openTickPosition,
  positionMarkCents,
  requestTickSale,
  sellCandlePositionAtClose,
  stepCandlePosition,
  stepDrawdown,
  stepTickPosition,
  type DrawdownState,
  type PositionClose,
  type PositionCloseCause,
  type PositionState,
  type PositionStep,
} from './position.js';

export const STRATEGY_EVALUATOR_VERSION = 'strategy-evaluator-1.0.0';

/** Las causas que vuelven solas cuando los datos cumplen la política (ADR-0022 §7). */
export const EVALUATOR_DATA_STOP_CAUSES = [
  'connection_lost',
  'event_gap_unresolved',
  'pending_continuity',
  'health_not_healthy',
  'data_stale',
] as const;

/**
 * Las que solo vuelven a mano, con la reanudación del propietario (§5, §7 y §10; ADR-0025 §9;
 * ADR-0026 §4), en su orden de precedencia. En un backtest solo puede darse `max_drawdown`: un
 * perfil distinto rechaza el backtest y un log que no se deriva lo hace fallar (ADR-0024 §5).
 */
export const EVALUATOR_MANUAL_STOP_CAUSES = [
  'log_not_derivable',
  'schema_incompatible',
  'profile_mismatch',
  'integrity_incident',
  'owner_pause',
  'drift',
  'max_drawdown',
] as const;

export type EvaluatorDataStopCause = (typeof EVALUATOR_DATA_STOP_CAUSES)[number];
export type EvaluatorManualStopCause = (typeof EVALUATOR_MANUAL_STOP_CAUSES)[number];
export type EvaluatorStopCause = EvaluatorDataStopCause | EvaluatorManualStopCause;

export type EvaluatorOmitCause =
  | EvaluatorStopCause
  | 'candle_incomplete'
  | 'contract_not_offered'
  | 'engine_unavailable'
  | 'market_closed'
  | 'max_entries_per_day'
  | 'min_seconds_between_entries'
  | 'schedule_unknown'
  | 'signal_expired'
  | 'signal_pending'
  | 'stop_loss_below_minimum'
  | 'take_profit_below_minimum'
  | 'window_closing';

/** Lo que el backtest varía (ADR-0024 §6), en el estado inicial (precisión de §8). */
export interface EvaluatorExecution {
  /** De la hora de la fuente del tick que decide a la orden, de 0 a 5000 ms. */
  readonly latencyMs: number;
  readonly costScale: '1' | '1.5' | '2';
}

/** El dato de la serie que decidió o con el que entra o sale una posición (`BacktestDecision`). */
export interface EvaluatorPlace {
  readonly sequence: string;
  readonly logNumber: number;
  readonly observationId: string;
  readonly sourceTimeMs: number;
}

export interface EvaluatorProfile {
  readonly id: string;
  readonly sha256: string;
}

/**
 * Una vela de buoh que el anfitrión cierra con el tick que la acompaña, o un agregado de 5, 15 o 60
 * minutos de las velas de Deriv, que cierra en su fin (ADR-0024 §3 y §4).
 */
export interface EvaluatorCandle {
  readonly startMs: number;
  readonly endMs: number;
  readonly open: string;
  readonly high: string;
  readonly low: string;
  readonly close: string;
  /** Se solapa con un intervalo sin datos registrados dentro del horario: su cierre no decide. */
  readonly incomplete: boolean;
}

export interface EvaluatorTick {
  readonly price: string;
  readonly sourceTimeMs: number;
  readonly origin: 'stream' | 'history_recovery' | 'history_download';
  readonly place: Omit<EvaluatorPlace, 'sourceTimeMs'>;
  /** La marca `after_unrecorded` (ADR-0024 §2): hubo un intervalo sin datos desde el tick usado anterior. */
  readonly afterUnrecorded: boolean;
}

/** Una vela de 1 minuto de Deriv (`MarketCandle`), con su lugar y su marca (ADR-0024 §4 y §5). */
export interface EvaluatorDerivCandle {
  readonly startMs: number;
  readonly endMs: number;
  readonly open: string;
  readonly high: string;
  readonly low: string;
  readonly close: string;
  /** El lugar de su frame; su hora de la fuente es su apertura (`Place`). */
  readonly place: Omit<EvaluatorPlace, 'sourceTimeMs'>;
  /** Hubo un intervalo sin datos desde la vela usada anterior, como una vela que falta (ADR-0024 §5). */
  readonly afterUnrecorded: boolean;
}

/** La salud que se deriva del log y lo que la impone (ADR-0024 §2; precisión de ADR-0026 §2). */
export interface EvaluatorHealth {
  readonly serviceHealth: 'starting' | 'healthy' | 'degraded' | 'recovering' | 'paused' | 'failed';
  /** Los tipos de las condiciones abiertas, como `connection_lost`. */
  readonly openConditionTypes: readonly string[];
  readonly pendingContinuity: boolean;
  /** Con `failed`, si es por un log que no se deriva o un esquema incompatible: vuelve solo a mano. */
  readonly failure: 'log_not_derivable' | 'schema_incompatible' | null;
}

/** La cotización del contrato de la estrategia, o la primera aplicada hacia atrás (ADR-0024 §4 y §6). */
export interface EvaluatorQuote {
  /** La comisión de un multiplicador o el pago de un sube/baja, en USD, con la apuesta de 10 USD. */
  readonly amount: string;
  readonly basis: 'quote' | 'first_quote_backwards';
  readonly ref: {
    readonly sequence: string;
    readonly logNumber: number;
    readonly observationId: string;
    readonly receivedAtMs: number;
  };
}

export type EvaluatorEvent =
  | {
      readonly kind: 'tick';
      readonly instantMs: number;
      readonly tick: EvaluatorTick;
      /** El perfil del dato, y si el anfitrión lo declara equivalente al declarado (ADR-0024 §4). */
      readonly profile: EvaluatorProfile & { readonly equivalent: boolean };
      /** Con velas de buoh, la vela que cierra este tick; si no, `null`. */
      readonly closedCandle: EvaluatorCandle | null;
    }
  | {
      /** Con `deriv_candles`, en el fin de una vela, que es su instante (ADR-0024 §4). */
      readonly kind: 'deriv_candle';
      readonly instantMs: number;
      /** La vela de 1 minuto que termina en este instante, o `null` si solo cierra un agregado. */
      readonly candle: EvaluatorDerivCandle | null;
      readonly profile: EvaluatorProfile & { readonly equivalent: boolean };
      /** Con 5, 15 o 60 minutos, el agregado que cierra en este instante; si no, `null`. */
      readonly closedCandle: EvaluatorCandle | null;
    }
  | { readonly kind: 'health'; readonly instantMs: number; readonly health: EvaluatorHealth }
  | {
      /** El horario de un día UTC (`TradingSession`): intervalos `[desde, hasta)`, en orden. */
      readonly kind: 'schedule';
      readonly instantMs: number;
      readonly date: string;
      readonly intervals: readonly { readonly fromMs: number; readonly toMs: number }[];
    }
  | {
      /** Si se ofrece el contrato de la estrategia (ADR-0024 §4). */
      readonly kind: 'offer';
      readonly instantMs: number;
      readonly offered: boolean;
      readonly basis: 'offer' | 'first_offer_backwards';
    }
  | { readonly kind: 'quote'; readonly instantMs: number; readonly quote: EvaluatorQuote }
  | { readonly kind: 'time'; readonly instantMs: number }
  | {
      /** `window_from_utc`, con `window_to_utc` para omitir lo que vencería después (ADR-0024 §3). */
      readonly kind: 'window_open';
      readonly instantMs: number;
      /** `null` en `shadow`, que sigue sin cerrar la ventana. */
      readonly windowToMs: number | null;
    }
  | { readonly kind: 'window_close'; readonly instantMs: number }
  | { readonly kind: 'resume'; readonly instantMs: number }
  | { readonly kind: 'pause'; readonly instantMs: number; readonly cause: 'owner_pause' | 'drift' }
  | {
      readonly kind: 'integrity';
      readonly instantMs: number;
      readonly cause: 'integrity_incident' | 'log_not_derivable';
    }
  | {
      /**
       * La falta del motor `shadow` (ADR-0026 §5): llega con el instante de su inicio, el del último
       * evento aplicado antes, y `untilMs`, su vuelta.
       */
      readonly kind: 'engine_unavailable';
      readonly instantMs: number;
      readonly untilMs: number;
    };

/** Lo que guarda `BacktestPosition` de cada posición, al liquidarla. */
export interface EvaluatorPosition {
  readonly positionNumber: number;
  readonly contract: StrategyDefinition['contract'];
  readonly purchaseMs: number;
  readonly entry: { readonly place: EvaluatorPlace; readonly price: string };
  readonly exit: {
    readonly cause: PositionCloseCause;
    readonly place: EvaluatorPlace;
    /** `null` si una vela de Deriv tocó un umbral y vale el umbral exacto. */
    readonly price: string | null;
  };
  readonly resultCents: number;
  readonly won: boolean | null;
  readonly costs: {
    readonly kind: 'commission' | 'payout';
    readonly quoted: string;
    readonly applied: string;
    readonly basis: EvaluatorQuote['basis'];
    readonly quote: EvaluatorQuote['ref'];
  };
  readonly offerBasis: 'offer' | 'first_offer_backwards';
  readonly estimated: boolean;
  readonly liquidatedAtWindowClose: boolean;
}

interface DecisionCommon {
  readonly instantMs: number;
  /** El dato que decidió, o `null` si decidió otro evento. */
  readonly place: EvaluatorPlace | null;
  readonly profile: EvaluatorProfile;
}

export type EvaluatorDecision =
  | (DecisionCommon & {
      readonly decision: 'entrar';
      readonly cause: 'entry_rule';
      readonly place: EvaluatorPlace;
      readonly contract: StrategyDefinition['contract'];
      readonly purchaseMs: number;
      /** `null` con velas de Deriv, que entran sin latencia con la vela siguiente. */
      readonly signalExpiresMs: number | null;
    })
  | (DecisionCommon & {
      readonly decision: 'salir';
      readonly cause: 'exit_rule';
      readonly positionNumber: number;
    })
  | (DecisionCommon & {
      readonly decision: 'liquidar';
      readonly cause: PositionCloseCause;
      readonly positionNumber: number;
      readonly resultCents: number;
      readonly position: EvaluatorPosition;
    })
  | (DecisionCommon & {
      readonly decision: 'omitir';
      readonly cause: EvaluatorOmitCause;
      readonly omitted: 'entrar' | 'salir';
    })
  | (DecisionCommon & { readonly decision: 'detener'; readonly cause: EvaluatorStopCause })
  | (DecisionCommon & {
      readonly decision: 'reanudar';
      readonly cause: 'data_policy_met' | 'owner_resume';
    });

interface DaySchedule {
  readonly date: string;
  readonly intervals: readonly (readonly [number, number])[];
}

interface OpenPosition {
  readonly number: number;
  readonly state: PositionState;
  readonly purchaseMs: number;
  readonly entryPlace: EvaluatorPlace;
  readonly lastPlace: EvaluatorPlace;
  /** En un sube/baja de tiempo, el último tick o la última vela a la hora del vencimiento o antes. */
  readonly placeAtOrBeforeExpiry: EvaluatorPlace;
  readonly costs: EvaluatorPosition['costs'];
  readonly offerBasis: EvaluatorPosition['offerBasis'];
  readonly estimated: boolean;
}

interface PendingSignal {
  readonly decisionMs: number;
  readonly decidingSourceTimeMs: number;
  readonly purchaseMs: number;
  /** `null` con velas de Deriv. */
  readonly expiresMs: number | null;
  /** Con velas de Deriv, la cotización y la oferta de la decisión, que es la compra. */
  readonly atPurchase: {
    readonly quote: EvaluatorQuote;
    readonly offerBasis: EvaluatorPosition['offerBasis'];
  } | null;
}

export interface EvaluatorState {
  readonly version: typeof STRATEGY_EVALUATOR_VERSION;
  readonly strategyVersionId: string;
  readonly execution: EvaluatorExecution;
  readonly lastInstantMs: number | null;
  readonly window: 'before' | 'open' | 'closed';
  readonly windowToMs: number | null;
  readonly indicators: readonly IndicatorState[];
  readonly values: readonly (number | null)[];
  readonly previousValues: readonly (number | null)[];
  /**
   * El último dato usado. `timeMs` es su hora, desde la que se cuenta su antigüedad: la hora de la
   * fuente de un tick, o el fin de una vela de Deriv, cuando se conoce su cierre.
   */
  readonly lastData: {
    readonly price: string;
    readonly timeMs: number;
    readonly place: EvaluatorPlace;
  } | null;
  readonly profile: EvaluatorProfile;
  readonly health: EvaluatorHealth | null;
  /** La salud distinta de `healthy` llegó con el mercado cerrado (precisión de ADR-0026 §4). */
  readonly healthDegradedWhileClosed: boolean;
  readonly schedules: readonly DaySchedule[];
  readonly offer: {
    readonly offered: boolean;
    readonly basis: EvaluatorPosition['offerBasis'];
  } | null;
  readonly quote: EvaluatorQuote | null;
  /** La causa de datos degradados vigente; fuera del horario se conserva sin cambiar (§7). */
  readonly dataCause: EvaluatorDataStopCause | null;
  readonly manualCauses: readonly EvaluatorManualStopCause[];
  /** La causa con la que está detenida, la de mayor precedencia, o `null`. */
  readonly stopCause: EvaluatorStopCause | null;
  readonly engineUnavailableUntilMs: number | null;
  readonly pending: PendingSignal | null;
  readonly position: OpenPosition | null;
  readonly positionCount: number;
  readonly lastEntryDecisionMs: number | null;
  readonly entriesToday: { readonly day: number; readonly count: number };
  readonly realizedCents: number;
  readonly drawdown: DrawdownState;
}

export interface EvaluatorStep {
  readonly state: EvaluatorState;
  readonly decisions: readonly EvaluatorDecision[];
}

const DAY_MS = 86_400_000;
const TIMEFRAME_MS: Readonly<Record<string, number>> = {
  '15s': 15_000,
  '1m': 60_000,
  '15m': 900_000,
  '5m': 300_000,
  '5s': 5_000,
  '60m': 3_600_000,
  tick: 0,
};
const STOP_ORDER: readonly EvaluatorStopCause[] = [
  ...EVALUATOR_MANUAL_STOP_CAUSES,
  ...EVALUATOR_DATA_STOP_CAUSES,
];
const MINUTE_MS = 60_000;
/**
 * Los eventos de una estrategia sobre velas de Deriv: solo de backtest, porque no va a `shadow`
 * (§2), y sin salud en vivo (ADR-0024 §5).
 */
const CANDLE_EVENTS: ReadonlySet<EvaluatorEvent['kind']> = new Set([
  'deriv_candle',
  'offer',
  'quote',
  'schedule',
  'time',
  'window_close',
  'window_open',
]);
/** El mínimo de un take profit de Deriv, en USD (`validation_params` de `proposal`; §13, PR 3b). */
const TAKE_PROFIT_MINIMUM = parseFixed('0.1');
/** El stop loss mínimo es la comisión cotizada más un centavo (§13, PR 3b y PR 3c). */
const STOP_LOSS_MARGIN = parseFixed('0.01');

/**
 * La identidad de cada definición, para no recalcular su SHA-256 en cada evento. Una definición es
 * un valor que no cambia (§9): otra versión es otro objeto.
 */
const versionIds = new WeakMap<StrategyDefinition, string>();

function versionIdOf(definition: StrategyDefinition): string {
  let id = versionIds.get(definition);
  if (id === undefined) {
    id = deriveStrategyVersionId(definition);
    versionIds.set(definition, id);
  }
  return id;
}

function checkTime(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} es un entero de milisegundos no negativo.`);
  }
}

const dayOf = (instantMs: number): number => Math.floor(instantMs / DAY_MS);
const dateOf = (day: number): string => new Date(day * DAY_MS).toISOString().slice(0, 10);

/** El estado antes del primer evento, con los supuestos de ejecución (precisión de ADR-0024 en §8). */
export function initialEvaluatorState(
  input: unknown,
  execution: EvaluatorExecution,
): EvaluatorState {
  const validation = validateStrategyDefinition(input);
  if (!validation.ok) {
    throw new TypeError(
      `La definición no es válida: ${validation.errors.map((item) => item.code).join(', ')}.`,
    );
  }
  const definition = validation.definition;
  checkTime(execution.latencyMs, 'La latencia');
  if (execution.latencyMs > 5000) {
    throw new RangeError('La latencia va de 0 a 5000 ms.');
  }
  if (!['1', '1.5', '2'].includes(execution.costScale)) {
    throw new RangeError('cost_scale es 1, 1.5 o 2.');
  }
  const empty = definition.indicators.map(() => null);
  return {
    dataCause: null,
    drawdown: initialDrawdownState(0),
    engineUnavailableUntilMs: null,
    entriesToday: { count: 0, day: -1 },
    execution: { costScale: execution.costScale, latencyMs: execution.latencyMs },
    health: null,
    healthDegradedWhileClosed: false,
    indicators: definition.indicators.map((indicator) => initialIndicatorState(indicator)),
    lastEntryDecisionMs: null,
    lastData: null,
    lastInstantMs: null,
    manualCauses: [],
    offer: null,
    pending: null,
    position: null,
    positionCount: 0,
    previousValues: empty,
    profile: {
      id: definition.market.quality_profile_id,
      sha256: definition.market.quality_profile_sha256,
    },
    quote: null,
    realizedCents: 0,
    schedules: [],
    stopCause: null,
    strategyVersionId: validation.version_id,
    values: empty,
    version: STRATEGY_EVALUATOR_VERSION,
    window: 'before',
    windowToMs: null,
  };
}

// ---------------------------------------------------------------------------------------------
// El horario (ADR-0021 §3; ADR-0024 §4)

type MarketStatus = 'open' | 'closed' | 'unknown';

function scheduleOf(state: EvaluatorState, day: number): DaySchedule | undefined {
  const date = dateOf(day);
  return state.schedules.find((item) => item.date === date);
}

function statusAt(state: EvaluatorState, instantMs: number): MarketStatus {
  const schedule = scheduleOf(state, dayOf(instantMs));
  if (schedule === undefined) {
    return 'unknown';
  }
  return schedule.intervals.some(([from, to]) => from <= instantMs && instantMs < to)
    ? 'open'
    : 'closed';
}

/**
 * La reapertura del intervalo abierto en `instantMs`: su inicio, si el milisegundo anterior el
 * mercado estaba cerrado según el horario guardado. Si estaba abierto, como a las 00:00 en R_100,
 * o su día no tiene horario, no es una reapertura y devuelve `null`.
 */
function reopenAt(state: EvaluatorState, instantMs: number): number | null {
  const schedule = scheduleOf(state, dayOf(instantMs));
  const interval = schedule?.intervals.find(([from, to]) => from <= instantMs && instantMs < to);
  if (interval === undefined) {
    return null;
  }
  return statusAt(state, interval[0] - 1) === 'closed' ? interval[0] : null;
}

/** Si un intervalo sin datos `(desde, hasta)` se solapa con el horario; sin horario, sí (prudente). */
function overlapsHours(state: EvaluatorState, fromMs: number, toMs: number): boolean {
  if (!(toMs - fromMs > 1)) {
    return false;
  }
  for (let day = dayOf(fromMs + 1); day <= dayOf(toMs - 1); day += 1) {
    const schedule = scheduleOf(state, day);
    if (schedule === undefined) {
      return true;
    }
    if (schedule.intervals.some(([from, to]) => from < toMs && to > fromMs + 1)) {
      return true;
    }
  }
  return false;
}

/** Los horarios que sirven: desde el día anterior, o desde la entrada de la posición abierta. */
function pruneSchedules(state: EvaluatorState, instantMs: number): readonly DaySchedule[] {
  let keepFrom = dayOf(instantMs) - 1;
  if (state.position !== null) {
    keepFrom = Math.min(keepFrom, dayOf(state.position.entryPlace.sourceTimeMs));
  }
  const first = dateOf(keepFrom);
  return state.schedules.filter((item) => item.date >= first);
}

// ---------------------------------------------------------------------------------------------
// La política de datos (ADR-0022 §7; ADR-0024 §5; ADR-0026 §4)

function maxDataAgeMs(definition: StrategyDefinition): number {
  return definition.data_policy.max_data_age_ms + (TIMEFRAME_MS[definition.market.timeframe] ?? 0);
}

function healthCause(health: EvaluatorHealth | null): EvaluatorDataStopCause | null {
  // Sin ninguna salud todavía, como en la historia descargada, que no tiene salud en vivo (ADR-0024
  // §5), la política solo mira la antigüedad de los datos. En la captura no llega un tick sin su
  // salud: la vista da la del log con su primer evento (precisión del PR 4c de ADR-0024 §12).
  if (health === null) {
    return null;
  }
  if (health.openConditionTypes.includes('connection_lost')) {
    return 'connection_lost';
  }
  if (health.openConditionTypes.includes('event_gap_unresolved')) {
    return 'event_gap_unresolved';
  }
  if (health.pendingContinuity) {
    return 'pending_continuity';
  }
  return health.serviceHealth === 'healthy' ? null : 'health_not_healthy';
}

interface Policy {
  /** La causa de datos degradados en este instante; fuera del horario, la que había. */
  readonly dataCause: EvaluatorDataStopCause | null;
  /** Por qué no decide sin estar detenida: fuera del horario o en la gracia de la reapertura. */
  readonly blockCause: 'market_closed' | 'schedule_unknown' | null;
}

function policyAt(
  definition: StrategyDefinition,
  state: EvaluatorState,
  instantMs: number,
): Policy {
  const status = statusAt(state, instantMs);
  if (status === 'unknown') {
    return { blockCause: 'schedule_unknown', dataCause: state.dataCause };
  }
  if (status === 'closed') {
    return { blockCause: 'market_closed', dataCause: state.dataCause };
  }
  const maxAge = maxDataAgeMs(definition);
  const reopen = reopenAt(state, instantMs);
  const inGrace = reopen !== null && instantMs <= reopen + maxAge;
  const base = Math.max(state.lastData?.timeMs ?? -Infinity, reopen ?? -Infinity);
  const stale = !(instantMs - base <= maxAge);
  // Las velas de Deriv no tienen salud en vivo: un tramo sin datos las detiene por datos viejos
  // (ADR-0024 §5).
  const health = definition.market.data === 'ticks' ? healthCause(state.health) : null;
  if (health !== null && inGrace && state.healthDegradedWhileClosed) {
    // Una salud que empezó con el mercado cerrado no la detiene durante la gracia: no decide, y la
    // causa de datos no cambia, como fuera del horario.
    return { blockCause: 'market_closed', dataCause: state.dataCause };
  }
  return { blockCause: null, dataCause: health ?? (stale ? 'data_stale' : null) };
}

function primaryCause(
  dataCause: EvaluatorDataStopCause | null,
  manual: readonly EvaluatorManualStopCause[],
): EvaluatorStopCause | null {
  const active = new Set<EvaluatorStopCause>(manual);
  if (dataCause !== null) {
    active.add(dataCause);
  }
  return STOP_ORDER.find((cause) => active.has(cause)) ?? null;
}

// ---------------------------------------------------------------------------------------------
// Las reglas (ADR-0022 §4)

function conditionHolds(
  condition: StrategyCondition,
  values: readonly (number | null)[],
  previous: readonly (number | null)[],
): boolean {
  const right = (list: readonly (number | null)[]): number | null =>
    condition.right.kind === 'indicator'
      ? (list[condition.right.index] ?? null)
      : decimalToBinary64(condition.right.value);
  const left = values[condition.left] ?? null;
  const now = right(values);
  if (left === null || now === null) {
    return false;
  }
  switch (condition.operator) {
    case 'gt':
      return left > now;
    case 'gte':
      return left >= now;
    case 'lt':
      return left < now;
    case 'lte':
      return left <= now;
    case 'crosses_above':
    case 'crosses_below': {
      const before = previous[condition.left] ?? null;
      const beforeRight = right(previous);
      if (before === null || beforeRight === null) {
        return false;
      }
      return condition.operator === 'crosses_above'
        ? before <= beforeRight && left > now
        : before >= beforeRight && left < now;
    }
  }
}

const groupHolds = (
  group: readonly StrategyCondition[],
  values: readonly (number | null)[],
  previous: readonly (number | null)[],
): boolean => group.every((condition) => conditionHolds(condition, values, previous));

function entryHolds(
  definition: StrategyDefinition,
  state: EvaluatorState,
  instantMs: number,
): boolean {
  const { groups, hours_utc: hours, weekdays_utc: weekdays } = definition.entry;
  const date = new Date(instantMs);
  if (hours !== null && !hours.includes(date.getUTCHours())) {
    return false;
  }
  // 0 es el lunes (§3), y `getUTCDay` da 0 el domingo.
  if (weekdays !== null && !weekdays.includes((date.getUTCDay() + 6) % 7)) {
    return false;
  }
  return groups.some((group) => groupHolds(group, state.values, state.previousValues));
}

// ---------------------------------------------------------------------------------------------
// Evaluar

interface Draft {
  state: EvaluatorState;
  readonly decisions: EvaluatorDecision[];
}

type DecisionBody = EvaluatorDecision extends infer D
  ? D extends EvaluatorDecision
    ? Omit<D, 'instantMs' | 'place' | 'profile'>
    : never
  : never;

/** Solo hay decisiones con la ventana abierta: antes, el evaluador no decide (ADR-0024 §3). */
function emit(
  draft: Draft,
  decision: DecisionBody,
  instantMs: number,
  place: EvaluatorPlace | null,
): void {
  if (draft.state.window !== 'open') {
    return;
  }
  draft.decisions.push({
    ...decision,
    instantMs,
    place,
    profile: draft.state.profile,
  } as EvaluatorDecision);
}

/** Aplica la política en este instante: detiene, cambia de causa o reanuda. */
function applyPolicy(
  definition: StrategyDefinition,
  draft: Draft,
  instantMs: number,
  place: EvaluatorPlace | null,
  resumeCause: 'data_policy_met' | 'owner_resume' = 'data_policy_met',
): Policy {
  const policy = policyAt(definition, draft.state, instantMs);
  const before = draft.state.stopCause;
  const after = primaryCause(policy.dataCause, draft.state.manualCauses);
  draft.state = { ...draft.state, dataCause: policy.dataCause, stopCause: after };
  if (after !== null && after !== before) {
    emit(draft, { cause: after, decision: 'detener' }, instantMs, place);
    if (before === null) {
      omitPending(draft, after, instantMs, place);
    }
  } else if (after === null && before !== null) {
    emit(draft, { cause: resumeCause, decision: 'reanudar' }, instantMs, place);
  }
  return policy;
}

/** Una señal pendiente queda omitida, con su causa (ADR-0024 §6). */
function omitPending(
  draft: Draft,
  cause: EvaluatorOmitCause,
  instantMs: number,
  place: EvaluatorPlace | null,
): void {
  if (draft.state.pending === null) {
    return;
  }
  draft.state = { ...draft.state, pending: null };
  emit(draft, { cause, decision: 'omitir', omitted: 'entrar' }, instantMs, place);
}

function latchManual(draft: Draft, cause: EvaluatorManualStopCause): void {
  if (!draft.state.manualCauses.includes(cause)) {
    draft.state = { ...draft.state, manualCauses: [...draft.state.manualCauses, cause] };
  }
}

/** Liquida y suma el resultado a la curva; si la caída llega a su tope, la detiene (§5). */
function settle(
  definition: StrategyDefinition,
  draft: Draft,
  close: PositionClose,
  exitPlace: EvaluatorPlace,
  instantMs: number,
  decisionPlace: EvaluatorPlace | null,
  atWindowClose: boolean,
): void {
  const open = draft.state.position;
  if (open === null) {
    return;
  }
  const position: EvaluatorPosition = {
    contract: definition.contract,
    costs: open.costs,
    entry: { place: open.entryPlace, price: open.state.entryPrice },
    estimated: open.estimated,
    exit: { cause: close.cause, place: exitPlace, price: close.exitPrice },
    liquidatedAtWindowClose: atWindowClose,
    offerBasis: open.offerBasis,
    positionNumber: open.number,
    purchaseMs: open.purchaseMs,
    resultCents: close.resultCents,
    won: close.won ?? null,
  };
  draft.state = {
    ...draft.state,
    position: null,
    realizedCents: draft.state.realizedCents + close.resultCents,
  };
  emit(
    draft,
    {
      cause: close.cause,
      decision: 'liquidar',
      position,
      positionNumber: open.number,
      resultCents: close.resultCents,
    },
    instantMs,
    decisionPlace,
  );
}

function markDrawdown(definition: StrategyDefinition, draft: Draft): void {
  if (draft.state.window !== 'open') {
    return;
  }
  const mark = draft.state.position === null ? null : positionMarkCents(draft.state.position.state);
  const step = stepDrawdown(draft.state.drawdown, draft.state.realizedCents + (mark ?? 0));
  draft.state = { ...draft.state, drawdown: step.state };
  if (
    drawdownReached(
      step.drawdownCents,
      definition.position.max_drawdown_percent,
      definition.position.initial_capital,
    )
  ) {
    latchManual(draft, 'max_drawdown');
  }
}

function appliedCost(
  definition: StrategyDefinition,
  quoted: string,
  costScale: EvaluatorExecution['costScale'],
): string {
  const scale = parseFixed(costScale);
  const amount = parseFixed(quoted);
  if ('multiplier' in definition.contract) {
    return formatFixed(fixedProduct(amount, scale));
  }
  // El pago pasa a `2·apuesta − cost_scale·(2·apuesta − pago)`, y nunca menos que la apuesta (§6).
  const stake = parseFixed(definition.position.stake);
  const double = stake * 2n;
  const payout = double - fixedProduct(scale, double - amount);
  return formatFixed(payout < stake ? stake : payout);
}

/** Lo que haría que Deriv no aceptara la señal o que no se abra (ADR-0024 §3 a §6; §13). */
function entryObstacle(
  definition: StrategyDefinition,
  state: EvaluatorState,
  instantMs: number,
  purchaseMs: number,
): EvaluatorOmitCause | null {
  const windowToMs = state.windowToMs;
  if (state.offer?.offered !== true) {
    return 'contract_not_offered';
  }
  if (state.quote === null) {
    throw new RangeError(
      'Falta la cotización del contrato: el anfitrión la pasa antes de la ventana.',
    );
  }
  const contract = definition.contract;
  if ('multiplier' in contract) {
    const commission = parseFixed(state.quote.amount);
    if (
      contract.stop_loss !== null &&
      parseFixed(contract.stop_loss) < commission + STOP_LOSS_MARGIN
    ) {
      return 'stop_loss_below_minimum';
    }
    if (contract.take_profit !== null && parseFixed(contract.take_profit) < TAKE_PROFIT_MINIMUM) {
      return 'take_profit_below_minimum';
    }
  }
  const { min_seconds_between_entries: minSeconds, max_entries_per_day: maxPerDay } =
    definition.signals;
  if (
    state.lastEntryDecisionMs !== null &&
    instantMs - state.lastEntryDecisionMs < minSeconds * 1000
  ) {
    return 'min_seconds_between_entries';
  }
  if (state.entriesToday.day === dayOf(instantMs) && state.entriesToday.count >= maxPerDay) {
    return 'max_entries_per_day';
  }
  // Como el vencimiento de abajo, solo una compra con el mercado cerrado según el horario guardado.
  if (statusAt(state, purchaseMs) === 'closed') {
    return 'market_closed';
  }
  if ('duration' in contract && contract.duration.duration_unit !== 't') {
    const unit = contract.duration.duration_unit === 's' ? 1000 : 60_000;
    const expiry = purchaseMs + contract.duration.duration * unit;
    // Con velas de Deriv, la vela que termina en el cierre de la ventana llega en ese instante, fuera
    // de ella: un sube/baja que vencería en el cierre tampoco se abre.
    const candles = definition.market.data === 'deriv_candles';
    if (windowToMs !== null && (candles ? expiry >= windowToMs : expiry > windowToMs)) {
      return 'window_closing';
    }
    // Solo un vencimiento con el mercado cerrado según el horario guardado: el de un día sin
    // horario todavía, como el siguiente antes del paso de los lotes (ADR-0024 §4), no la omite.
    if (statusAt(state, expiry) === 'closed') {
      return 'market_closed';
    }
  }
  return null;
}

/**
 * Evalúa un evento. Rechaza un evento anterior al último, un tick anterior al último usado o un
 * estado de otra estrategia.
 */
export function evaluate(
  definition: StrategyDefinition,
  state: EvaluatorState,
  event: EvaluatorEvent,
): EvaluatorStep {
  if ((state.version as string) !== STRATEGY_EVALUATOR_VERSION) {
    throw new RangeError('Versión del evaluador desconocida.');
  }
  if (state.strategyVersionId !== versionIdOf(definition)) {
    throw new TypeError('El estado no es el de esta definición.');
  }
  checkTime(event.instantMs, 'El instante');
  if (state.lastInstantMs !== null && event.instantMs < state.lastInstantMs) {
    throw new RangeError('Los eventos llegan en el orden de su instante.');
  }
  const draft: Draft = {
    decisions: [],
    state: { ...state, lastInstantMs: event.instantMs },
  };
  if (state.window === 'closed') {
    return { decisions: [], state: draft.state };
  }
  const candles = definition.market.data === 'deriv_candles';
  if (candles ? !CANDLE_EVENTS.has(event.kind) : event.kind === 'deriv_candle') {
    throw new RangeError(
      candles
        ? `Con velas de Deriv, que no van a shadow ni tienen salud en vivo, no hay eventos ${event.kind}.`
        : 'Una estrategia sobre ticks no recibe velas de Deriv.',
    );
  }
  draft.state = { ...draft.state, schedules: pruneSchedules(draft.state, event.instantMs) };
  const instant = event.instantMs;
  switch (event.kind) {
    case 'tick':
      onTick(definition, draft, event);
      break;
    case 'deriv_candle':
      onDerivCandle(definition, draft, event);
      break;
    case 'health': {
      // La degradación empieza al pasar de `healthy`, o de ninguna, a otra salud; un cambio entre
      // dos saludes degradadas conserva cuándo empezó (precisión de ADR-0026 §4).
      const degraded = healthCause(event.health) !== null;
      const wasDegraded = draft.state.health !== null && healthCause(draft.state.health) !== null;
      const whileClosed = wasDegraded
        ? draft.state.healthDegradedWhileClosed
        : statusAt(draft.state, instant) !== 'open';
      draft.state = {
        ...draft.state,
        health: event.health,
        healthDegradedWhileClosed: degraded && whileClosed,
      };
      if (event.health.serviceHealth === 'failed' && event.health.failure !== null) {
        latchManual(draft, event.health.failure);
      }
      applyPolicy(definition, draft, instant, null);
      break;
    }
    case 'schedule': {
      const intervals = event.intervals.map(({ fromMs, toMs }) => {
        checkTime(fromMs, 'El inicio del intervalo');
        checkTime(toMs, 'El fin del intervalo');
        if (!(fromMs < toMs)) {
          throw new RangeError('Un intervalo del horario no puede estar vacío.');
        }
        return [fromMs, toMs] as const;
      });
      if (!/^\d{4}-\d{2}-\d{2}$/u.test(event.date)) {
        throw new RangeError('El día del horario es AAAA-MM-DD.');
      }
      const schedules = draft.state.schedules.filter((item) => item.date !== event.date);
      schedules.push({ date: event.date, intervals });
      schedules.sort((left, right) => (left.date < right.date ? -1 : 1));
      draft.state = {
        ...draft.state,
        schedules: pruneSchedules({ ...draft.state, schedules }, instant),
      };
      applyPolicy(definition, draft, instant, null);
      break;
    }
    case 'offer':
      draft.state = { ...draft.state, offer: { basis: event.basis, offered: event.offered } };
      applyPolicy(definition, draft, instant, null);
      break;
    case 'quote':
      parseFixed(event.quote.amount);
      draft.state = { ...draft.state, quote: event.quote };
      applyPolicy(definition, draft, instant, null);
      break;
    case 'time':
      applyPolicy(definition, draft, instant, null);
      break;
    case 'window_open': {
      if (state.window !== 'before') {
        throw new RangeError('La ventana se abre una sola vez.');
      }
      if (event.windowToMs === null && candles) {
        throw new RangeError('Con velas de Deriv, la ventana se cierra: no van a shadow.');
      }
      if (event.windowToMs !== null) {
        checkTime(event.windowToMs, 'El cierre de la ventana');
        if (!(event.windowToMs > instant)) {
          throw new RangeError('La ventana no puede estar vacía.');
        }
      }
      applyPolicy(definition, draft, instant, null);
      draft.state = { ...draft.state, window: 'open', windowToMs: event.windowToMs };
      if (draft.state.stopCause !== null) {
        emit(draft, { cause: draft.state.stopCause, decision: 'detener' }, instant, null);
      }
      break;
    }
    case 'window_close':
      onWindowClose(definition, draft, instant);
      break;
    case 'resume': {
      const hadDrawdown = draft.state.manualCauses.includes('max_drawdown');
      draft.state = { ...draft.state, manualCauses: [] };
      if (hadDrawdown) {
        // La caída se vuelve a contar desde el resultado de este instante (ADR-0026 §4).
        const mark =
          draft.state.position === null ? null : positionMarkCents(draft.state.position.state);
        draft.state = {
          ...draft.state,
          drawdown: initialDrawdownState(draft.state.realizedCents + (mark ?? 0)),
        };
      }
      applyPolicy(definition, draft, instant, null, 'owner_resume');
      break;
    }
    case 'pause':
    case 'integrity':
      latchManual(draft, event.cause);
      applyPolicy(definition, draft, instant, null);
      break;
    case 'engine_unavailable': {
      checkTime(event.untilMs, 'La vuelta del motor');
      if (event.untilMs < instant) {
        throw new RangeError('La vuelta del motor no es anterior al instante.');
      }
      draft.state = { ...draft.state, engineUnavailableUntilMs: event.untilMs };
      omitPending(draft, 'engine_unavailable', instant, null);
      const open = draft.state.position;
      if (open !== null) {
        draft.state = {
          ...draft.state,
          position: { ...open, state: deferTickSales(open.state, event.untilMs) },
        };
      }
      applyPolicy(definition, draft, instant, null);
      break;
    }
  }
  return { decisions: draft.decisions, state: draft.state };
}

function placeOf(tick: EvaluatorTick): EvaluatorPlace {
  return { ...tick.place, sourceTimeMs: tick.sourceTimeMs };
}

/** El perfil del dato: uno que no es el declarado ni equivalente la detiene hasta una reanudación (§7). */
function applyProfile(
  definition: StrategyDefinition,
  draft: Draft,
  profile: EvaluatorProfile & { readonly equivalent: boolean },
): void {
  const declared =
    profile.id === definition.market.quality_profile_id &&
    profile.sha256 === definition.market.quality_profile_sha256;
  draft.state = { ...draft.state, profile: { id: profile.id, sha256: profile.sha256 } };
  if (!declared && !profile.equivalent) {
    latchManual(draft, 'profile_mismatch');
  }
}

function stepPosition(
  definition: StrategyDefinition,
  draft: Draft,
  tick: EvaluatorTick,
  place: EvaluatorPlace,
  instantMs: number,
): void {
  const open = draft.state.position;
  if (open === null) {
    return;
  }
  let estimated = open.estimated;
  const previous = draft.state.lastData;
  if (tick.afterUnrecorded && previous !== null && !estimated) {
    const from = previous.timeMs;
    const to = tick.sourceTimeMs;
    if (overlapsHours(draft.state, from, to)) {
      const positionState = open.state;
      if (positionState.kind === 'tick_callput' && positionState.expiryMs !== null) {
        estimated = from < positionState.expiryMs && positionState.expiryMs < to;
      } else {
        estimated = true;
      }
    }
  }
  const expiryBefore =
    open.state.kind === 'tick_callput' && open.state.expiryMs !== null ? open.state.expiryMs : null;
  const step: PositionStep = stepTickPosition(open.state, {
    fromRecovery: tick.origin === 'history_recovery',
    price: tick.price,
    sourceTimeMs: tick.sourceTimeMs,
  });
  const atOrBefore =
    expiryBefore !== null && tick.sourceTimeMs <= expiryBefore ? place : open.placeAtOrBeforeExpiry;
  draft.state = {
    ...draft.state,
    position: {
      ...open,
      estimated,
      lastPlace: place,
      placeAtOrBeforeExpiry: atOrBefore,
      state: step.state,
    },
  };
  if (step.close !== null) {
    const exitPlace =
      step.close.cause === 'expiry' && expiryBefore !== null ? open.placeAtOrBeforeExpiry : place;
    settle(definition, draft, step.close, exitPlace, instantMs, place, false);
  }
}

/** Los indicadores, con cada tick, con la vela que cierra o con la de Deriv, siempre (§7). */
function stepIndicators(definition: StrategyDefinition, draft: Draft, point: IndicatorPoint): void {
  const steps = definition.indicators.map((indicator, index) => {
    const current = draft.state.indicators[index];
    if (current === undefined) {
      throw new TypeError('El estado no tiene los indicadores de la definición.');
    }
    return stepIndicator(indicator, current, point);
  });
  draft.state = {
    ...draft.state,
    indicators: steps.map((step) => step.state),
    previousValues: draft.state.values,
    values: steps.map((step) => step.value),
  };
}

function onTick(
  definition: StrategyDefinition,
  draft: Draft,
  event: Extract<EvaluatorEvent, { kind: 'tick' }>,
): void {
  const { tick, instantMs } = event;
  checkTime(tick.sourceTimeMs, 'La hora de la fuente');
  decimalToBinary64(tick.price);
  if (draft.state.lastData !== null && tick.sourceTimeMs < draft.state.lastData.timeMs) {
    throw new RangeError('Los ticks llegan en el orden de su hora de la fuente.');
  }
  const interval = TIMEFRAME_MS[definition.market.timeframe] ?? 0;
  if (interval === 0 && event.closedCandle !== null) {
    throw new RangeError('Con la temporalidad tick no hay velas.');
  }
  const place = placeOf(tick);
  applyProfile(definition, draft, event.profile);

  // 1. La posición abierta sigue con cada tick, también detenida (§7).
  stepPosition(definition, draft, tick, place, instantMs);
  draft.state = {
    ...draft.state,
    lastData: { place, price: tick.price, timeMs: tick.sourceTimeMs },
  };
  markDrawdown(definition, draft);

  // 2. La política, con el tick ya usado: un dato fresco la reanuda y decide con él (ADR-0024 §5).
  applyPolicy(definition, draft, instantMs, place);

  // 3. La señal pendiente: vence o abre en su tick de entrada (ADR-0024 §3 y §6).
  const pending = draft.state.pending;
  if (pending !== null && tick.origin !== 'history_recovery') {
    if (pending.expiresMs !== null && tick.sourceTimeMs > pending.expiresMs) {
      omitPending(draft, 'signal_expired', instantMs, place);
    } else if (tick.sourceTimeMs >= pending.purchaseMs) {
      openPosition(definition, draft, pending, tick, place, instantMs);
    }
  }
  // Una entrada que cierra al abrir puede llevar la caída a su tope: la política otra vez.
  const policyAfter = applyPolicy(definition, draft, instantMs, place);

  // 4. Los indicadores, con cada tick o con la vela que cierra, siempre (§7).
  const candle = event.closedCandle;
  if (interval === 0) {
    const price = decimalToBinary64(tick.price);
    stepIndicators(definition, draft, { close: price, high: price, instantMs, low: price });
  } else if (candle !== null) {
    if (candle.endMs - candle.startMs !== interval || candle.startMs % interval !== 0) {
      throw new RangeError('La vela no es de la temporalidad de la estrategia.');
    }
    if (tick.sourceTimeMs < candle.endMs) {
      throw new RangeError('La vela la cierra el primer tick de un intervalo posterior.');
    }
    stepIndicators(definition, draft, {
      close: decimalToBinary64(candle.close),
      high: decimalToBinary64(candle.high),
      instantMs,
      low: decimalToBinary64(candle.low),
    });
  } else {
    return;
  }

  // 5. Decide, si está en la ventana (ADR-0024 §3).
  decide(definition, draft, instantMs, place, policyAfter, candle?.incomplete === true);
}

/** Valida los precios de una vela: decimales canónicos, y el máximo y el mínimo la contienen. */
function checkCandlePrices(candle: {
  readonly open: string;
  readonly high: string;
  readonly low: string;
  readonly close: string;
}): void {
  for (const value of [candle.open, candle.high, candle.low, candle.close]) {
    decimalToBinary64(value);
  }
  const open = parseFixed(candle.open);
  const high = parseFixed(candle.high);
  const low = parseFixed(candle.low);
  const close = parseFixed(candle.close);
  const top = open > close ? open : close;
  const bottom = open < close ? open : close;
  if (low <= 0n || high < top || low > bottom) {
    throw new RangeError(
      'Los precios de la vela son positivos y su máximo y su mínimo la contienen.',
    );
  }
}

/**
 * Con velas de Deriv (§5 y ADR-0024 §6): el mismo orden que con un tick (precisión del PR 3c en
 * §13), con la vela de 1 minuto que llega en su fin. La posición recibe cada una, y la señal
 * pendiente entra con la apertura de la primera que llega, sin latencia.
 */
function onDerivCandle(
  definition: StrategyDefinition,
  draft: Draft,
  event: Extract<EvaluatorEvent, { kind: 'deriv_candle' }>,
): void {
  const { candle, closedCandle, instantMs } = event;
  const interval = TIMEFRAME_MS[definition.market.timeframe] ?? 0;
  if (candle === null && closedCandle === null) {
    throw new RangeError('El evento trae la vela de 1 minuto, el agregado que cierra o los dos.');
  }
  if (interval === MINUTE_MS && (candle === null || closedCandle !== null)) {
    throw new RangeError('Con 1 minuto, el evento trae su vela de 1 minuto y ningún agregado.');
  }
  if (candle !== null) {
    if (
      candle.endMs !== instantMs ||
      candle.endMs - candle.startMs !== MINUTE_MS ||
      candle.startMs % MINUTE_MS !== 0
    ) {
      throw new RangeError('La vela de Deriv es de 1 minuto, alineada, y llega en su fin.');
    }
    checkCandlePrices(candle);
    if (draft.state.lastData !== null && candle.startMs < draft.state.lastData.timeMs) {
      throw new RangeError('Las velas llegan en orden y sin solaparse.');
    }
  }
  if (closedCandle !== null) {
    if (
      closedCandle.endMs !== instantMs ||
      closedCandle.endMs - closedCandle.startMs !== interval ||
      closedCandle.startMs % interval !== 0
    ) {
      throw new RangeError(
        'El agregado es de la temporalidad de la estrategia y cierra en su fin.',
      );
    }
    checkCandlePrices(closedCandle);
  }
  applyProfile(definition, draft, event.profile);

  // 1. La posición abierta recibe la vela, también detenida (§7).
  let place: EvaluatorPlace;
  if (candle !== null) {
    place = { ...candle.place, sourceTimeMs: candle.startMs };
    stepCandle(definition, draft, candle, place, instantMs);
    draft.state = {
      ...draft.state,
      lastData: { place, price: candle.close, timeMs: candle.endMs },
    };
    markDrawdown(definition, draft);
  } else {
    // Un agregado sin la vela de su último minuto lo decide la última vela usada, que es suya.
    const last = draft.state.lastData;
    if (last === null || closedCandle === null || last.timeMs <= closedCandle.startMs) {
      throw new RangeError('Un agregado cierra después de alguna de sus velas de 1 minuto.');
    }
    place = last.place;
  }

  // 2. La política, con la vela ya usada.
  applyPolicy(definition, draft, instantMs, place);

  // 3. La señal pendiente entra con la apertura de esta vela, salvo un sube/baja que ya habría
  // vencido: vence a su duración desde la compra (ADR-0024 §6), y sin su precio de entrada queda
  // omitido.
  const pending = draft.state.pending;
  if (pending !== null && candle !== null) {
    const contract = definition.contract;
    if (
      'duration' in contract &&
      candle.startMs >= pending.purchaseMs + contract.duration.duration * MINUTE_MS
    ) {
      omitPending(draft, 'signal_expired', instantMs, place);
    } else {
      openCandle(definition, draft, pending, candle, place, instantMs);
    }
  }
  const policyAfter = applyPolicy(definition, draft, instantMs, place);

  // 4. Los indicadores, con la vela de 1 minuto o con el agregado que cierra.
  const point = interval === MINUTE_MS ? candle : closedCandle;
  if (point === null) {
    return;
  }
  stepIndicators(definition, draft, {
    close: decimalToBinary64(point.close),
    high: decimalToBinary64(point.high),
    instantMs,
    low: decimalToBinary64(point.low),
  });

  // 5. Decide, si está en la ventana.
  decide(definition, draft, instantMs, place, policyAfter, closedCandle?.incomplete === true);
}

function stepCandle(
  definition: StrategyDefinition,
  draft: Draft,
  candle: EvaluatorDerivCandle,
  place: EvaluatorPlace,
  instantMs: number,
): void {
  const open = draft.state.position;
  if (open === null) {
    return;
  }
  const expiry = open.state.kind === 'candle_callput' ? open.state.expiryMs : null;
  let estimated = open.estimated;
  const previous = draft.state.lastData;
  if (candle.afterUnrecorded && previous !== null && !estimated) {
    // El intervalo sin datos va del fin de la vela usada anterior a la apertura de esta. Un sube/baja
    // solo es estimado si dentro falta la vela que termina en su vencimiento (ADR-0024 §5).
    if (overlapsHours(draft.state, previous.timeMs - 1, candle.startMs)) {
      estimated = expiry === null || (previous.timeMs < expiry && expiry <= candle.startMs);
    }
  }
  const step = stepCandlePosition(open.state, {
    close: candle.close,
    endMs: candle.endMs,
    high: candle.high,
    low: candle.low,
    open: candle.open,
    startMs: candle.startMs,
  });
  const atOrBefore = expiry !== null && candle.endMs <= expiry ? place : open.placeAtOrBeforeExpiry;
  draft.state = {
    ...draft.state,
    position: {
      ...open,
      estimated,
      lastPlace: place,
      placeAtOrBeforeExpiry: atOrBefore,
      state: step.state,
    },
  };
  if (step.close !== null) {
    const exitPlace = step.close.cause === 'expiry' ? atOrBefore : place;
    settle(definition, draft, step.close, exitPlace, instantMs, place, false);
  }
}

/**
 * Decide con el dato que llega, si está en la ventana (ADR-0024 §3): la salida por reglas de la
 * posición abierta o la entrada, cada una omitida con su causa si no se puede dar.
 */
function decide(
  definition: StrategyDefinition,
  draft: Draft,
  instantMs: number,
  place: EvaluatorPlace,
  policy: Policy,
  incomplete: boolean,
): void {
  if (draft.state.window !== 'open') {
    return;
  }
  const block: EvaluatorOmitCause | null =
    draft.state.engineUnavailableUntilMs !== null &&
    instantMs < draft.state.engineUnavailableUntilMs
      ? 'engine_unavailable'
      : (draft.state.stopCause ?? policy.blockCause ?? (incomplete ? 'candle_incomplete' : null));
  const open = draft.state.position;
  if (open !== null) {
    const positionState = open.state;
    const sellable =
      positionState.kind === 'candle_multiplier' ||
      (positionState.kind === 'tick_multiplier' && positionState.saleAtMs === null);
    if (
      definition.exit !== null &&
      sellable &&
      groupHolds(definition.exit.conditions, draft.state.values, draft.state.previousValues)
    ) {
      if (block !== null) {
        emit(draft, { cause: block, decision: 'omitir', omitted: 'salir' }, instantMs, place);
      } else if (positionState.kind === 'tick_multiplier') {
        draft.state = {
          ...draft.state,
          position: { ...open, state: requestTickSale(positionState, place.sourceTimeMs) },
        };
        emit(
          draft,
          { cause: 'exit_rule', decision: 'salir', positionNumber: open.number },
          instantMs,
          place,
        );
      } else {
        // Con velas de Deriv, sale con el cierre de la vela en que se decide (ADR-0024 §6).
        emit(
          draft,
          { cause: 'exit_rule', decision: 'salir', positionNumber: open.number },
          instantMs,
          place,
        );
        const step = sellCandlePositionAtClose(positionState);
        if (step.close !== null) {
          // El cierre no está por debajo del extremo adverso de la vela, que ya contó, así que la
          // caída no crece; el máximo de la curva lo sube el evento siguiente, antes que nada.
          settle(definition, draft, step.close, open.lastPlace, instantMs, place, false);
        }
      }
    }
    return;
  }
  if (!entryHolds(definition, draft.state, instantMs)) {
    return;
  }
  if (block !== null) {
    emit(draft, { cause: block, decision: 'omitir', omitted: 'entrar' }, instantMs, place);
    return;
  }
  if (draft.state.pending !== null) {
    emit(
      draft,
      { cause: 'signal_pending', decision: 'omitir', omitted: 'entrar' },
      instantMs,
      place,
    );
    return;
  }
  // Con velas de Deriv, la compra es el fin de la vela que decide, sin latencia ni vencimiento de
  // la señal: entra con la apertura de la vela siguiente (§5).
  const candles = definition.market.data === 'deriv_candles';
  const purchaseMs = candles ? instantMs : place.sourceTimeMs + draft.state.execution.latencyMs;
  const obstacle = entryObstacle(definition, draft.state, instantMs, purchaseMs);
  if (obstacle !== null) {
    emit(draft, { cause: obstacle, decision: 'omitir', omitted: 'entrar' }, instantMs, place);
    return;
  }
  const expiresMs = candles ? null : purchaseMs + definition.signals.signal_expiry_ms;
  const { offer, quote } = draft.state;
  draft.state = {
    ...draft.state,
    pending: {
      atPurchase:
        candles && offer !== null && quote !== null ? { offerBasis: offer.basis, quote } : null,
      decidingSourceTimeMs: place.sourceTimeMs,
      decisionMs: instantMs,
      expiresMs,
      purchaseMs,
    },
  };
  emit(
    draft,
    {
      cause: 'entry_rule',
      contract: definition.contract,
      decision: 'entrar',
      purchaseMs,
      signalExpiresMs: expiresMs,
    },
    instantMs,
    place,
  );
}

/** Abre la posición de la señal pendiente, que cuenta en los límites de frecuencia (ADR-0024 §6). */
function startPosition(
  definition: StrategyDefinition,
  draft: Draft,
  pending: PendingSignal,
  entry: {
    readonly place: EvaluatorPlace;
    readonly state: PositionState;
    readonly quote: EvaluatorQuote;
    readonly offerBasis: EvaluatorPosition['offerBasis'];
    readonly applied: string;
    readonly estimated: boolean;
  },
): void {
  const day = dayOf(pending.decisionMs);
  const entriesToday =
    draft.state.entriesToday.day === day
      ? { count: draft.state.entriesToday.count + 1, day }
      : { count: 1, day };
  const number = draft.state.positionCount;
  draft.state = {
    ...draft.state,
    entriesToday,
    lastEntryDecisionMs: pending.decisionMs,
    pending: null,
    position: {
      costs: {
        applied: entry.applied,
        basis: entry.quote.basis,
        kind: 'multiplier' in definition.contract ? 'commission' : 'payout',
        quote: entry.quote.ref,
        // Deriv manda el importe con su lexema, que puede llevar ceros finales (`17.40`): la posición
        // lo da como decimal canónico, como pide `BacktestPosition` (ADR-0024 §12, precisión del PR de
        // las cotizaciones con ceros finales).
        quoted: formatFixed(parseFixed(entry.quote.amount)),
      },
      entryPlace: entry.place,
      estimated: entry.estimated,
      lastPlace: entry.place,
      number,
      offerBasis: entry.offerBasis,
      placeAtOrBeforeExpiry: entry.place,
      purchaseMs: pending.purchaseMs,
      state: entry.state,
    },
    positionCount: number + 1,
  };
}

function openPosition(
  definition: StrategyDefinition,
  draft: Draft,
  pending: PendingSignal,
  tick: EvaluatorTick,
  place: EvaluatorPlace,
  instantMs: number,
): void {
  const quote = draft.state.quote;
  const offer = draft.state.offer;
  if (quote === null || offer === null) {
    throw new RangeError('Falta la cotización o la oferta del contrato al abrir la posición.');
  }
  const applied = appliedCost(definition, quote.amount, draft.state.execution.costScale);
  const step = openTickPosition({
    contract: definition.contract,
    costs: 'multiplier' in definition.contract ? { commission: applied } : { payout: applied },
    entry: {
      fromRecovery: tick.origin === 'history_recovery',
      price: tick.price,
      sourceTimeMs: tick.sourceTimeMs,
    },
    latencyMs: draft.state.execution.latencyMs,
    purchaseMs: pending.purchaseMs,
    stake: definition.position.stake,
  });
  startPosition(definition, draft, pending, {
    applied,
    estimated: false,
    offerBasis: offer.basis,
    place,
    quote,
    state: step.state,
  });
  if (step.close !== null) {
    settle(definition, draft, step.close, place, instantMs, place, false);
  }
  markDrawdown(definition, draft);
}

/**
 * Abre con velas de Deriv, con la apertura de la vela que llega, la primera después de la decisión,
 * y la cotización y la oferta de la compra. Si no empieza en la compra, porque faltan velas en medio,
 * Deriv habría entrado a un precio que buoh no tiene, y el resultado es estimado (ADR-0024 §5).
 */
function openCandle(
  definition: StrategyDefinition,
  draft: Draft,
  pending: PendingSignal,
  candle: EvaluatorDerivCandle,
  place: EvaluatorPlace,
  instantMs: number,
): void {
  const atPurchase = pending.atPurchase;
  if (atPurchase === null) {
    throw new RangeError('Falta la cotización de la compra.');
  }
  if (candle.startMs < pending.purchaseMs) {
    throw new RangeError('La vela de entrada empieza en la compra o después.');
  }
  const applied = appliedCost(definition, atPurchase.quote.amount, draft.state.execution.costScale);
  const state = openCandlePosition({
    contract: definition.contract,
    costs: 'multiplier' in definition.contract ? { commission: applied } : { payout: applied },
    entryOpen: candle.open,
    entryStartMs: candle.startMs,
    purchaseMs: pending.purchaseMs,
    stake: definition.position.stake,
  });
  startPosition(definition, draft, pending, {
    applied,
    estimated: candle.startMs > pending.purchaseMs,
    offerBasis: atPurchase.offerBasis,
    place,
    quote: atPurchase.quote,
    state,
  });
  // La vela de entrada es la primera que recibe la posición: su apertura ya aplica los cierres. El
  // último dato usado ya es ella, así que no cuenta otro intervalo sin datos.
  stepCandle(definition, draft, candle, place, instantMs);
  markDrawdown(definition, draft);
}

function onWindowClose(definition: StrategyDefinition, draft: Draft, instantMs: number): void {
  if (draft.state.window !== 'open') {
    throw new RangeError('La ventana se cierra después de abrirse.');
  }
  omitPending(draft, 'window_closing', instantMs, null);
  const open = draft.state.position;
  if (open !== null) {
    const positionState = open.state;
    const candles =
      positionState.kind === 'candle_multiplier' || positionState.kind === 'candle_callput';
    const step = candles
      ? liquidateCandlePosition(positionState, instantMs)
      : liquidateTickPosition(positionState, instantMs);
    const last = draft.state.lastData;
    if (candles && last !== null && !open.estimated) {
      // Cada vela llega en su fin, así que al cerrar ya se sabe si falta una anterior: la del
      // vencimiento de un sube/baja, o cualquiera desde la última usada en un multiplicador. Dentro
      // del horario, el resultado es estimado (ADR-0024 §5).
      const until =
        positionState.kind === 'candle_callput'
          ? positionState.expiryMs
          : Math.floor((instantMs - 1) / MINUTE_MS) * MINUTE_MS;
      if (last.timeMs < until && overlapsHours(draft.state, last.timeMs - 1, until)) {
        draft.state = { ...draft.state, position: { ...open, estimated: true } };
      }
    }
    if (step.close !== null) {
      const exitPlace =
        positionState.kind === 'candle_callput' ||
        (positionState.kind === 'tick_callput' && positionState.expiryMs !== null)
          ? open.placeAtOrBeforeExpiry
          : open.lastPlace;
      settle(definition, draft, step.close, exitPlace, instantMs, null, true);
      markDrawdown(definition, draft);
    }
  }
  draft.state = { ...draft.state, window: 'closed' };
}

/**
 * El próximo plazo del estado (precisión de ADR-0024 §3 en §8): el primer instante posterior al
 * último evento en que cambia la política sin que llegue nada. Son el siguiente día UTC, el
 * siguiente cambio del horario guardado, el primer milisegundo con los datos más viejos que
 * `max_data_age_ms` (más el intervalo de la vela) y el fin de la gracia de una reapertura. El
 * anfitrión pasa el paso del tiempo con ese instante si el evento siguiente llega después. Los
 * plazos de una señal y de una posición se cumplen con los ticks, por su hora de la fuente.
 */
export function nextDeadline(definition: StrategyDefinition, state: EvaluatorState): number | null {
  return deadlineOf(definition, state)?.instantMs ?? null;
}

/** La clase de un plazo de `nextDeadline`, como `SHADOW_DEADLINE_CLASSES` (ADR-0026 §3). */
export type EvaluatorDeadlineClass = 'data_age' | 'reopen_grace' | 'schedule_change' | 'utc_day';

/**
 * El próximo plazo, como `nextDeadline`, con las clases de los candidatos que caen en él, en orden
 * (precisión del PR 3a de ADR-0026 §13): el motor `shadow` guarda el paso del tiempo con ellas. No
 * cambia ningún plazo ni ninguna decisión.
 */
export function deadlineClasses(
  definition: StrategyDefinition,
  state: EvaluatorState,
): { readonly instantMs: number; readonly classes: readonly EvaluatorDeadlineClass[] } | null {
  return deadlineOf(definition, state);
}

function deadlineOf(
  definition: StrategyDefinition,
  state: EvaluatorState,
): { readonly instantMs: number; readonly classes: readonly EvaluatorDeadlineClass[] } | null {
  if (state.window === 'closed' || state.lastInstantMs === null) {
    return null;
  }
  const now = state.lastInstantMs;
  const candidates: (readonly [number, EvaluatorDeadlineClass])[] = [
    [(dayOf(now) + 1) * DAY_MS, 'utc_day'],
  ];
  for (const schedule of state.schedules) {
    for (const [from, to] of schedule.intervals) {
      candidates.push([from, 'schedule_change'], [to, 'schedule_change']);
    }
  }
  if (statusAt(state, now) === 'open') {
    const maxAge = maxDataAgeMs(definition);
    const reopen = reopenAt(state, now);
    const base = Math.max(state.lastData?.timeMs ?? -Infinity, reopen ?? -Infinity);
    if (Number.isFinite(base)) {
      candidates.push([base + maxAge + 1, 'data_age']);
    }
    if (reopen !== null) {
      candidates.push([reopen + maxAge + 1, 'reopen_grace']);
    }
  }
  const future = candidates.filter(([value]) => value > now);
  if (future.length === 0) {
    return null;
  }
  const instantMs = Math.min(...future.map(([value]) => value));
  const classes = [
    ...new Set(future.filter(([value]) => value === instantMs).map(([, kind]) => kind)),
  ].sort();
  return { classes, instantMs };
}
