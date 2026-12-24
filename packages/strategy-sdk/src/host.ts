/**
 * El anfitrión de ADR-0024 §3 (`strategy-host-1.0.0`), con sus precisiones del PR 4a en §12. Es una
 * función pura, la misma para el backtest y para el motor `shadow`: une por su instante la serie de
 * datos (la historia descargada y la vista de cada log, o las velas de Deriv) con los registros de
 * los lotes (§4), y la convierte en los eventos del evaluador de ADR-0022 §8, a los que suma la
 * apertura y el cierre de la ventana y el paso del tiempo en cada plazo (`nextDeadline`). Arma las
 * velas de buoh con los ticks que se usan, los agregados de las velas de Deriv, el horario de cada
 * día y si se ofrece el contrato de la estrategia, y pasa solo su cotización.
 *
 * No lee el reloj, la red, el azar ni ningún archivo: quien lee los datasets le da sus registros,
 * con la forma de `HostInput`. Su estado es JSON, como el del evaluador.
 */
import type { ContractTypeOffer, StrategyDefinition } from '@buoh/contracts';

import { parseFixed } from './amounts.js';
import {
  evaluate,
  initialEvaluatorState,
  nextDeadline,
  type EvaluatorCandle,
  type EvaluatorDecision,
  type EvaluatorEvent,
  type EvaluatorExecution,
  type EvaluatorHealth,
  type EvaluatorProfile,
  type EvaluatorQuote,
  type EvaluatorState,
} from './evaluator.js';
import { decimalToBinary64 } from './indicators.js';

export const STRATEGY_HOST_VERSION = 'strategy-host-1.0.0';

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const TIMEFRAME_MS: Readonly<Record<string, number>> = {
  '15m': 900_000,
  '15s': 15_000,
  '1m': 60_000,
  '5m': 300_000,
  '5s': 5_000,
  '60m': 3_600_000,
  tick: 0,
};

/** El lugar de un dato o de una cotización: su secuencia, su log y el `observation_id` de su frame. */
export interface HostPlace {
  readonly sequence: string;
  readonly logNumber: number;
  readonly observationId: string;
}

/** El contrato que cotiza un `ContractQuote`, en la forma que necesita el anfitrión. */
export type HostQuotedContract =
  | {
      readonly category: 'multiplier';
      readonly contractType: 'MULTUP' | 'MULTDOWN';
      /** `multiplier_decimal`. */
      readonly multiplier: string;
    }
  | {
      readonly category: 'callput';
      readonly contractType: 'CALL' | 'PUT';
      readonly duration: {
        readonly duration: number;
        readonly durationUnit: 't' | 's' | 'm' | 'h' | 'd';
      };
    };

/**
 * Lo que recibe el anfitrión, de cada fuente en su orden (§4):
 *
 * - de la serie de datos, `history_tick` y `unrecorded` (los ticks de la historia descargada y sus
 *   tramos sin datos, `tick_gap`, por la hora de su último segundo), seguidos de `view_tick` y
 *   `health` (los `DataViewEvent` de cada log, desde su segmento 0); o, con velas de Deriv,
 *   `deriv_candle`, las de la historia y después las de `lotes_velas`;
 * - de los horarios, `session` y `offer` (`TradingSession` y `ContractOffer`);
 * - de las cotizaciones, `quote` y `rejection` (`ContractQuote` y las incidencias `contract_rejected`,
 *   por su observación).
 */
export type HostInput =
  | {
      readonly kind: 'view_tick';
      /** `instant_utc` del `DataViewEvent` (ADR-0024 §3). */
      readonly instantMs: number;
      readonly symbol: string;
      readonly price: string;
      readonly sourceTimeMs: number;
      readonly origin: 'stream' | 'history_recovery';
      readonly place: HostPlace;
      readonly afterUnrecorded: boolean;
      /** El perfil de publicación del dataset. */
      readonly profile: EvaluatorProfile;
    }
  | {
      /** Un tick de la historia descargada (`MarketTick` 1.1.0): su instante es su hora de la fuente. */
      readonly kind: 'history_tick';
      readonly symbol: string;
      readonly price: string;
      readonly sourceTimeMs: number;
      readonly place: HostPlace;
      readonly profile: EvaluatorProfile;
    }
  | {
      /** Un tramo sin ticks de la historia (`tick_gap`): el tick siguiente lleva `after_unrecorded`. */
      readonly kind: 'unrecorded';
      readonly symbol: string;
      readonly fromMs: number;
      readonly toMs: number;
    }
  | { readonly kind: 'health'; readonly instantMs: number; readonly health: EvaluatorHealth }
  | {
      /** Una vela de 1 minuto de Deriv (`MarketCandle`): su instante es su fin. */
      readonly kind: 'deriv_candle';
      readonly symbol: string;
      /** De la historia descargada, cuyo perfil es equivalente al declarado (ADR-0024 §4). */
      readonly history: boolean;
      readonly startMs: number;
      readonly open: string;
      readonly high: string;
      readonly low: string;
      readonly close: string;
      readonly place: HostPlace;
      readonly profile: EvaluatorProfile;
    }
  | {
      readonly kind: 'session';
      readonly symbol: string;
      readonly receivedAtMs: number;
      readonly date: string;
      readonly intervals: readonly { readonly fromMs: number; readonly toMs: number }[];
    }
  | {
      readonly kind: 'offer';
      readonly symbol: string;
      readonly receivedAtMs: number;
      readonly offers: readonly ContractTypeOffer[];
    }
  | {
      readonly kind: 'quote';
      readonly symbol: string;
      readonly receivedAtMs: number;
      readonly place: HostPlace;
      readonly contract: HostQuotedContract;
      readonly stake: string;
      /** La comisión de un multiplicador o el pago de un sube/baja, en USD. */
      readonly amount: string;
    }
  | {
      readonly kind: 'rejection';
      readonly symbol: string;
      readonly receivedAtMs: number;
      readonly contractType: 'MULTUP' | 'MULTDOWN';
      readonly multiplier: string;
    };

/** Un registro con su instante en la serie, que nunca retrocede dentro de su fuente (§3). */
export interface HostItem {
  readonly input: HostInput;
  readonly instantMs: number;
}

interface Head extends HostItem {
  readonly rank: number;
}

/**
 * El orden con el mismo instante (ADR-0024 §3): el cierre de la ventana, el cambio de día UTC, los
 * horarios y los contratos, la apertura de la ventana, el principio de los indicadores, los datos y
 * las cotizaciones. El cambio de día no es un evento: el evaluador cuenta el día por el instante.
 */
const RANK = {
  close: 0,
  records: 1,
  open: 2,
  indicators: 3,
  data: 4,
  quotes: 5,
} as const;

function checkTime(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} es un entero de milisegundos no negativo.`);
  }
}

const dayOf = (instantMs: number): number => Math.floor(instantMs / DAY_MS);
const dateOf = (day: number): string => new Date(day * DAY_MS).toISOString().slice(0, 10);
const dayOfDate = (date: string): number => Date.parse(`${date}T00:00:00.000Z`) / DAY_MS;

/** El instante de un registro, antes de que su fuente lo deje sin retroceder (§3 y §4). */
export function hostInputInstant(input: HostInput): number {
  switch (input.kind) {
    case 'view_tick':
    case 'health':
      return input.instantMs;
    case 'history_tick':
      return input.sourceTimeMs;
    case 'unrecorded':
      return input.toMs;
    case 'deriv_candle':
      return input.startMs + MINUTE_MS;
    case 'session':
    case 'offer':
    case 'quote':
    case 'rejection':
      return input.receivedAtMs;
  }
}

function rankOf(input: HostInput): number {
  switch (input.kind) {
    case 'session':
    case 'offer':
      return RANK.records;
    case 'quote':
    case 'rejection':
      return RANK.quotes;
    case 'view_tick':
    case 'history_tick':
    case 'unrecorded':
    case 'health':
    case 'deriv_candle':
      return RANK.data;
  }
}

/**
 * Une las fuentes por su instante (§3). Dentro de cada una se conserva su orden y su reloj nunca
 * retrocede: un registro con un instante anterior al del previo de su fuente lleva el del previo.
 * Con el mismo instante, van por su lugar en el orden de §3 y, después, por su fuente.
 */
export function* mergeHostInputs(sources: readonly Iterable<HostInput>[]): Generator<HostItem> {
  const iterators = sources.map((source) => source[Symbol.iterator]());
  const heads: (Head | null)[] = [];
  const lastInstants: (number | null)[] = sources.map(() => null);
  const advance = (index: number): Head | null => {
    const iterator = iterators[index];
    const next = iterator?.next();
    if (next === undefined || next.done === true) {
      return null;
    }
    const raw = hostInputInstant(next.value);
    checkTime(raw, 'El instante');
    const previous = lastInstants[index] ?? null;
    const instantMs = previous !== null && raw < previous ? previous : raw;
    lastInstants[index] = instantMs;
    return { input: next.value, instantMs, rank: rankOf(next.value) };
  };
  for (let index = 0; index < iterators.length; index += 1) {
    heads.push(advance(index));
  }
  for (;;) {
    let best = -1;
    for (let index = 0; index < heads.length; index += 1) {
      const head = heads[index];
      const current = best === -1 ? null : heads[best];
      if (
        head !== null &&
        head !== undefined &&
        (current === null ||
          current === undefined ||
          head.instantMs < current.instantMs ||
          (head.instantMs === current.instantMs && head.rank < current.rank))
      ) {
        best = index;
      }
    }
    const chosen = best === -1 ? null : heads[best];
    if (chosen === null || chosen === undefined) {
      return;
    }
    yield { input: chosen.input, instantMs: chosen.instantMs };
    heads[best] = advance(best);
  }
}

/**
 * `mergeHostInputs` sobre fuentes que se leen por partes (precisión del PR 4c de ADR-0024 §12):
 * el mismo orden, con un registro adelantado de cada fuente como mucho.
 */
export async function* mergeHostInputsAsync(
  sources: readonly AsyncIterable<HostInput>[],
): AsyncGenerator<HostItem> {
  const iterators = sources.map((source) => source[Symbol.asyncIterator]());
  const heads: (Head | null)[] = [];
  const lastInstants: (number | null)[] = sources.map(() => null);
  const advance = async (index: number): Promise<Head | null> => {
    const iterator = iterators[index];
    const next = await iterator?.next();
    if (next === undefined || next.done === true) {
      return null;
    }
    const raw = hostInputInstant(next.value);
    checkTime(raw, 'El instante');
    const previous = lastInstants[index] ?? null;
    const instantMs = previous !== null && raw < previous ? previous : raw;
    lastInstants[index] = instantMs;
    return { input: next.value, instantMs, rank: rankOf(next.value) };
  };
  try {
    for (let index = 0; index < iterators.length; index += 1) {
      heads.push(await advance(index));
    }
    for (;;) {
      let best = -1;
      for (let index = 0; index < heads.length; index += 1) {
        const head = heads[index];
        const current = best === -1 ? null : heads[best];
        if (
          head !== null &&
          head !== undefined &&
          (current === null ||
            current === undefined ||
            head.instantMs < current.instantMs ||
            (head.instantMs === current.instantMs && head.rank < current.rank))
        ) {
          best = index;
        }
      }
      const chosen = best === -1 ? null : heads[best];
      if (chosen === null || chosen === undefined) {
        return;
      }
      yield { input: chosen.input, instantMs: chosen.instantMs };
      heads[best] = await advance(best);
    }
  } finally {
    // Quien deja de leer antes del final cierra cada fuente, para que suelte lo que tenga abierto.
    await Promise.all(iterators.map((iterator) => Promise.resolve(iterator.return?.())));
  }
}

// ---------------------------------------------------------------------------------------------
// Lo que el anfitrión sabe antes de empezar (ADR-0024 §4)

interface DaySession {
  readonly date: string;
  readonly intervals: readonly (readonly [number, number])[];
}

/**
 * Lo que se aplica hacia atrás o desde las 00:00, antes del paso de los lotes (ADR-0024 §4): sale
 * de un recorrido previo de los registros de los lotes, que son pocos, con `prepareHost`.
 */
export interface HostPrelude {
  /**
   * El primer día cuyo horario vale desde su recepción: el siguiente al primero en que el paso de
   * los lotes guardó un horario del mercado (uno recibido el día que describe o antes). `null` si
   * no guardó ninguno.
   */
  readonly receiptFromDay: number | null;
  /** El último horario recibido de cada día anterior a `receiptFromDay`, en orden. */
  readonly sessions: readonly DaySession[];
  /** La primera cotización del contrato, que vale hacia atrás (ADR-0024 §6). */
  readonly firstQuote: EvaluatorQuote | null;
  /** Si el primer `ContractOffer` del mercado ofrece el tipo y la duración de la estrategia. */
  readonly firstOffer: boolean | null;
  /** Con un multiplicador, si la primera respuesta a su `proposal` fue una cotización o un rechazo. */
  readonly firstMultiplierQuoted: boolean | null;
}

function durationScale(unit: string): { readonly ticks: boolean; readonly factor: number } {
  switch (unit) {
    case 't':
      return { factor: 1, ticks: true };
    case 's':
      return { factor: 1, ticks: false };
    case 'm':
      return { factor: 60, ticks: false };
    case 'h':
      return { factor: 3600, ticks: false };
    default:
      return { factor: 86_400, ticks: false };
  }
}

/** Si un `ContractOffer` ofrece el tipo de contrato de la estrategia y, en un sube/baja, su duración. */
function offerAllows(
  definition: StrategyDefinition,
  offers: readonly ContractTypeOffer[],
): boolean {
  const contract = definition.contract;
  if ('multiplier' in contract) {
    return offers.some(
      (offer) =>
        offer.contract_category === 'multiplier' && offer.contract_type === contract.contract_type,
    );
  }
  const wanted = durationScale(contract.duration.duration_unit);
  const magnitude = contract.duration.duration * wanted.factor;
  return offers.some((offer) => {
    if (offer.contract_category !== 'callput' || offer.contract_type !== contract.contract_type) {
      return false;
    }
    const min = durationScale(offer.min_contract_duration.duration_unit);
    const max = durationScale(offer.max_contract_duration.duration_unit);
    return (
      min.ticks === wanted.ticks &&
      max.ticks === wanted.ticks &&
      offer.min_contract_duration.duration * min.factor <= magnitude &&
      magnitude <= offer.max_contract_duration.duration * max.factor
    );
  });
}

/** Si una cotización es la del contrato de la estrategia, con su apuesta (ADR-0024 §4). */
function quoteMatches(
  definition: StrategyDefinition,
  input: Extract<HostInput, { kind: 'quote' }>,
): boolean {
  if (
    input.symbol !== definition.market.symbol ||
    parseFixed(input.stake) !== parseFixed(definition.position.stake)
  ) {
    return false;
  }
  const contract = definition.contract;
  const quoted = input.contract;
  if ('multiplier' in contract) {
    return (
      quoted.category === 'multiplier' &&
      quoted.contractType === contract.contract_type &&
      parseFixed(quoted.multiplier) === parseFixed(String(contract.multiplier))
    );
  }
  return (
    quoted.category === 'callput' &&
    quoted.contractType === contract.contract_type &&
    quoted.duration.duration === contract.duration.duration &&
    quoted.duration.durationUnit === contract.duration.duration_unit
  );
}

function rejectionMatches(
  definition: StrategyDefinition,
  input: Extract<HostInput, { kind: 'rejection' }>,
): boolean {
  const contract = definition.contract;
  return (
    'multiplier' in contract &&
    input.symbol === definition.market.symbol &&
    input.contractType === contract.contract_type &&
    parseFixed(input.multiplier) === parseFixed(String(contract.multiplier))
  );
}

/**
 * Si un registro de los lotes (`session`, `offer`, `quote` o `rejection`) cambia algo para la
 * estrategia: un horario o los contratos de su mercado, o la cotización o el rechazo de su contrato
 * (precisión del PR 3a de ADR-0026 §13). Los demás el anfitrión los deja pasar sin efecto, y el motor
 * `shadow` no los aplica ni los guarda. Los demás tipos de registro no son de los lotes: `false`.
 */
export function hostRecordApplies(definition: StrategyDefinition, input: HostInput): boolean {
  switch (input.kind) {
    case 'session':
    case 'offer':
      return input.symbol === definition.market.symbol;
    case 'quote':
      return quoteMatches(definition, input);
    case 'rejection':
      return rejectionMatches(definition, input);
    case 'view_tick':
    case 'history_tick':
    case 'unrecorded':
    case 'health':
    case 'deriv_candle':
      return false;
  }
}

function quoteOf(input: Extract<HostInput, { kind: 'quote' }>, basis: EvaluatorQuote['basis']) {
  return {
    amount: input.amount,
    basis,
    ref: { ...input.place, receivedAtMs: input.receivedAtMs },
  } satisfies EvaluatorQuote;
}

function sessionOf(input: Extract<HostInput, { kind: 'session' }>): DaySession {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(input.date)) {
    throw new RangeError('El día del horario es AAAA-MM-DD.');
  }
  return { date: input.date, intervals: input.intervals.map(({ fromMs, toMs }) => [fromMs, toMs]) };
}

/**
 * `prepareHost` de registro en registro, para quien los lee por partes (precisión del PR 4c de
 * ADR-0024 §12): `add` recibe cada uno en su orden, `quoteKnown` dice si ya llegó la primera
 * cotización del contrato, después de la cual las cotizaciones y los rechazos ya no cambian nada, y
 * `finish` da lo mismo que `prepareHost` con esos registros.
 */
export interface HostPreludeBuilder {
  add(input: HostInput): void;
  quoteKnown(): boolean;
  finish(): HostPrelude;
}

export function createHostPrelude(definition: StrategyDefinition): HostPreludeBuilder {
  const symbol = definition.market.symbol;
  const sessions = new Map<string, DaySession>();
  let firstReceiptDay: number | null = null;
  let firstQuote: EvaluatorQuote | null = null;
  let firstOffer: boolean | null = null;
  let firstMultiplierQuoted: boolean | null = null;
  const add = (input: HostInput): void => {
    switch (input.kind) {
      case 'session': {
        if (input.symbol !== symbol) {
          break;
        }
        const session = sessionOf(input);
        sessions.set(session.date, session);
        const receivedDay = dayOf(input.receivedAtMs);
        if (firstReceiptDay === null && dayOfDate(session.date) >= receivedDay) {
          firstReceiptDay = receivedDay;
        }
        break;
      }
      case 'offer':
        if (input.symbol === symbol && firstOffer === null) {
          firstOffer = offerAllows(definition, input.offers);
        }
        break;
      case 'quote':
        if (quoteMatches(definition, input)) {
          firstQuote ??= quoteOf(input, 'first_quote_backwards');
          firstMultiplierQuoted ??= 'multiplier' in definition.contract ? true : null;
        }
        break;
      case 'rejection':
        if (rejectionMatches(definition, input)) {
          firstMultiplierQuoted ??= false;
        }
        break;
      case 'view_tick':
      case 'history_tick':
      case 'unrecorded':
      case 'health':
      case 'deriv_candle':
        break;
    }
  };
  const finish = (): HostPrelude => {
    const receiptFromDay = firstReceiptDay === null ? null : firstReceiptDay + 1;
    const before = [...sessions.values()]
      .filter((item) => receiptFromDay === null || dayOfDate(item.date) < receiptFromDay)
      .sort((left, right) => (left.date < right.date ? -1 : 1));
    return { firstMultiplierQuoted, firstOffer, firstQuote, receiptFromDay, sessions: before };
  };
  return { add, finish, quoteKnown: () => firstQuote !== null };
}

/**
 * Recorre los registros de los lotes (`session`, `offer`, `quote` y `rejection`, en su orden; los
 * demás no cuentan) y da lo que el anfitrión aplica hacia atrás o desde las 00:00 (ADR-0024 §4).
 */
export function prepareHost(
  definition: StrategyDefinition,
  records: Iterable<HostInput>,
): HostPrelude {
  const builder = createHostPrelude(definition);
  for (const input of records) {
    builder.add(input);
  }
  return builder.finish();
}

/**
 * Los días de `[desdeMs, hastaMs)` anteriores al paso de los lotes que no tienen horario: con
 * alguno, el backtest se rechaza con `schedule_missing` (ADR-0024 §4).
 */
export function missingScheduleDays(
  prelude: HostPrelude,
  fromMs: number,
  toMs: number,
): readonly string[] {
  checkTime(fromMs, 'El inicio');
  checkTime(toMs, 'El fin');
  const known = new Set(prelude.sessions.map((item) => item.date));
  const missing: string[] = [];
  const last = prelude.receiptFromDay === null ? dayOf(toMs - 1) : prelude.receiptFromDay - 1;
  for (let day = dayOf(fromMs); toMs > fromMs && day <= Math.min(last, dayOf(toMs - 1)); day += 1) {
    if (!known.has(dateOf(day))) {
      missing.push(dateOf(day));
    }
  }
  return missing;
}

// ---------------------------------------------------------------------------------------------
// El estado

/**
 * Los perfiles de publicación equivalentes entre sí (ADR-0031 §6): el v1 y el v2 de cada símbolo,
 * con la misma fuente, el mismo esquema y los mismos umbrales; el v2 solo recupera además las
 * paradas previstas (reglas 5.0.0). Cada uno, por su id y el SHA-256 de su JCS, el de
 * `derivPublicationQualityProfile` en `apps/market-data-worker`. La misma tabla está en
 * `research/python/buoh_research/host.py`, y las dos las fija
 * `test-vectors/strategy-host/v1/profiles.json`.
 */
export const EQUIVALENT_PUBLICATION_PROFILES: readonly (readonly EvaluatorProfile[])[] = [
  [
    {
      id: 'deriv_options-publication-v1-R_100',
      sha256: '1c81b3aba106d53bae9acfd7c666bad14c16830025aa4e095c55307960aea775',
    },
    {
      id: 'deriv_options-publication-v2-R_100',
      sha256: 'f017bd4d9949d9f05495b2d592da55b3ec97c16ea017218200e8cdff0da6a13f',
    },
  ],
  [
    {
      id: 'deriv_options-publication-v1-frxXAUUSD',
      sha256: 'd55f170d962775132e3f4f66ec242fc4767f4c5ea1f450cde96ec9916f5e9a9d',
    },
    {
      id: 'deriv_options-publication-v2-frxXAUUSD',
      sha256: '753c2e71c5b9c05ad5d76ede17514875504b1b82e0e894fee95596cf5526ebae',
    },
  ],
];

function sameProfile(left: EvaluatorProfile, right: EvaluatorProfile): boolean {
  return left.id === right.id && left.sha256 === right.sha256;
}

/**
 * Si el perfil de un dato es un perfil de publicación equivalente al declarado, y no el mismo
 * (ADR-0031 §6): los dos en el mismo grupo de `EQUIVALENT_PUBLICATION_PROFILES`.
 */
export function equivalentPublicationProfile(
  profile: EvaluatorProfile,
  declared: EvaluatorProfile,
): boolean {
  return (
    !sameProfile(profile, declared) &&
    EQUIVALENT_PUBLICATION_PROFILES.some(
      (group) =>
        group.some((item) => sameProfile(item, profile)) &&
        group.some((item) => sameProfile(item, declared)),
    )
  );
}

function declaredProfile(definition: StrategyDefinition): EvaluatorProfile {
  return {
    id: definition.market.quality_profile_id,
    sha256: definition.market.quality_profile_sha256,
  };
}

/** Lo que fija el `BacktestSpec` (ADR-0024 §1), o el motor `shadow`, que no cierra la ventana. */
export interface HostConfig {
  readonly indicatorsFromMs: number;
  readonly windowFromMs: number;
  /** `null` en `shadow`. */
  readonly windowToMs: number | null;
  readonly execution: EvaluatorExecution;
  /**
   * El perfil de la historia descargada del mercado, equivalente al declarado (§4). Los de
   * publicación equivalentes son los de `EQUIVALENT_PUBLICATION_PROFILES` (ADR-0031 §6).
   */
  readonly historyProfile: EvaluatorProfile | null;
}

interface BuildingCandle {
  readonly startMs: number;
  readonly endMs: number;
  readonly open: string;
  readonly high: string;
  readonly low: string;
  readonly close: string;
  readonly incomplete: boolean;
}

export interface HostState {
  readonly version: typeof STRATEGY_HOST_VERSION;
  readonly config: HostConfig;
  readonly prelude: HostPrelude;
  readonly evaluator: EvaluatorState;
  /** El instante del último registro aplicado, o hasta el que se pasó el tiempo. */
  readonly lastInstantMs: number | null;
  readonly started: boolean;
  readonly windowOpened: boolean;
  readonly windowClosed: boolean;
  readonly indicatorsStarted: boolean;
  /** El último día cuyo horario se pasó desde las 00:00, antes del paso de los lotes. */
  readonly sessionsThroughDay: number | null;
  /** Los horarios pasados al evaluador desde el día que todavía pueden servir. */
  readonly schedules: readonly DaySession[];
  /** Del último `ContractOffer` recibido, o `null` si todavía ninguno. */
  readonly offerAllows: boolean | null;
  /** De la última cotización o el último rechazo del multiplicador, o `null` si todavía ninguno. */
  readonly multiplierQuoted: boolean | null;
  readonly lastOffer: { readonly offered: boolean; readonly basis: string } | null;
  /** La última cotización recibida del contrato. */
  readonly quote: EvaluatorQuote | null;
  /** La hora de la fuente del último tick de la serie, se haya usado o no. */
  readonly lastTickMs: number | null;
  readonly lastTickHistory: boolean | null;
  /** Un tramo sin ticks de la historia que marca el tick siguiente. */
  readonly pendingUnrecorded: boolean;
  readonly candle: BuildingCandle | null;
  /** El fin de la última vela de Deriv de la serie, se haya usado o no. */
  readonly lastDerivEndMs: number | null;
  readonly lastDerivProfile: (EvaluatorProfile & { readonly equivalent: boolean }) | null;
  readonly aggregate: BuildingCandle | null;
}

export interface HostStep {
  readonly state: HostState;
  /** Los eventos que pasó al evaluador, en orden. */
  readonly events: readonly EvaluatorEvent[];
  readonly decisions: readonly EvaluatorDecision[];
  /**
   * El índice en `events` del evento que dio cada decisión, en el orden de `decisions` (precisión
   * del PR 4c de ADR-0024 §12): el backtest cuenta cada una con el estado de ese evento.
   */
  readonly decisionEvents: readonly number[];
}

/** El estado antes del primer registro. */
export function initialHostState(
  definition: StrategyDefinition,
  config: HostConfig,
  prelude: HostPrelude,
): HostState {
  checkTime(config.indicatorsFromMs, 'indicators_from_utc');
  checkTime(config.windowFromMs, 'window_from_utc');
  if (config.indicatorsFromMs > config.windowFromMs) {
    throw new RangeError('indicators_from_utc no puede ser posterior a window_from_utc.');
  }
  if (config.windowToMs !== null) {
    checkTime(config.windowToMs, 'window_to_utc');
    if (!(config.windowToMs > config.windowFromMs)) {
      throw new RangeError('La ventana no puede estar vacía.');
    }
  }
  return {
    aggregate: null,
    candle: null,
    config,
    evaluator: initialEvaluatorState(definition, config.execution),
    indicatorsStarted: false,
    lastDerivEndMs: null,
    lastDerivProfile: null,
    lastInstantMs: null,
    lastOffer: null,
    lastTickHistory: null,
    lastTickMs: null,
    multiplierQuoted: null,
    offerAllows: null,
    pendingUnrecorded: false,
    prelude,
    quote: null,
    schedules: [],
    sessionsThroughDay: null,
    started: false,
    version: STRATEGY_HOST_VERSION,
    windowClosed: false,
    windowOpened: false,
  };
}

interface Draft {
  state: HostState;
  readonly events: EvaluatorEvent[];
  readonly decisions: EvaluatorDecision[];
  readonly decisionEvents: number[];
}

/**
 * Pasa un evento al evaluador, después del paso del tiempo de cada plazo anterior a su instante
 * (ADR-0024 §3): un evento con el mismo instante que un plazo llega dentro de él.
 */
function pass(definition: StrategyDefinition, draft: Draft, event: EvaluatorEvent): void {
  start(definition, draft, event.instantMs);
  for (;;) {
    const deadline = nextDeadline(definition, draft.state.evaluator);
    if (deadline === null || deadline >= event.instantMs) {
      break;
    }
    apply(definition, draft, { instantMs: deadline, kind: 'time' });
  }
  apply(definition, draft, event);
}

function apply(definition: StrategyDefinition, draft: Draft, event: EvaluatorEvent): void {
  const step = evaluate(definition, draft.state.evaluator, event);
  draft.state = { ...draft.state, evaluator: step.state };
  draft.events.push(event);
  draft.decisions.push(...step.decisions);
  draft.decisionEvents.push(...step.decisions.map(() => draft.events.length - 1));
  if (event.kind === 'schedule') {
    const schedules = draft.state.schedules.filter((item) => item.date !== event.date);
    schedules.push({
      date: event.date,
      intervals: event.intervals.map(({ fromMs, toMs }) => [fromMs, toMs]),
    });
    schedules.sort((left, right) => (left.date < right.date ? -1 : 1));
    draft.state = { ...draft.state, schedules };
  }
}

/** Antes del primer evento: el contrato que se ofrece y el horario de hoy y de mañana (§4). */
function start(definition: StrategyDefinition, draft: Draft, instantMs: number): void {
  if (draft.state.started) {
    return;
  }
  draft.state = { ...draft.state, started: true };
  emitOffer(definition, draft, instantMs);
  emitSessionsThrough(definition, draft, instantMs, dayOf(instantMs) + 1);
}

/** Antes del paso de los lotes, el horario de cada día vale desde las 00:00, y el del siguiente también. */
function emitSessionsThrough(
  definition: StrategyDefinition,
  draft: Draft,
  instantMs: number,
  throughDay: number,
): void {
  // `prelude.sessions` solo tiene los días anteriores al paso de los lotes.
  const { prelude } = draft.state;
  const limit = throughDay;
  const from = (draft.state.sessionsThroughDay ?? dayOf(instantMs) - 1) + 1;
  for (const session of prelude.sessions) {
    const day = dayOfDate(session.date);
    if (day >= from && day <= limit) {
      pass(definition, draft, {
        date: session.date,
        instantMs,
        intervals: session.intervals.map(([fromMs, toMs]) => ({ fromMs, toMs })),
        kind: 'schedule',
      });
    }
  }
  draft.state = { ...draft.state, sessionsThroughDay: Math.max(limit, from - 1) };
}

function offerNow(
  definition: StrategyDefinition,
  state: HostState,
): { readonly offered: boolean; readonly basis: 'offer' | 'first_offer_backwards' } {
  const { prelude } = state;
  let backwards = false;
  let allows = state.offerAllows;
  if (allows === null) {
    allows = prelude.firstOffer;
    backwards = allows !== null;
  }
  if (allows === null || prelude.firstQuote === null) {
    // Sin ningún `ContractOffer`, o sin ninguna cotización del contrato, no se ofrece.
    return { basis: backwards ? 'first_offer_backwards' : 'offer', offered: false };
  }
  if ('multiplier' in definition.contract) {
    let quoted = state.multiplierQuoted;
    if (quoted === null) {
      quoted = prelude.firstMultiplierQuoted;
      backwards ||= quoted !== null;
    }
    allows &&= quoted === true;
  }
  return { basis: backwards ? 'first_offer_backwards' : 'offer', offered: allows };
}

function emitOffer(definition: StrategyDefinition, draft: Draft, instantMs: number): void {
  // Con el primer evento, el contrato va antes que el horario, también si lo cambia un registro.
  start(definition, draft, instantMs);
  const offer = offerNow(definition, draft.state);
  const last = draft.state.lastOffer;
  if (last !== null && last.offered === offer.offered && last.basis === offer.basis) {
    return;
  }
  draft.state = { ...draft.state, lastOffer: offer };
  pass(definition, draft, { basis: offer.basis, instantMs, kind: 'offer', offered: offer.offered });
}

// ---------------------------------------------------------------------------------------------
// El horario que ve el anfitrión, para las velas incompletas

/** Si un intervalo sin datos `(desde, hasta)` se solapa con el horario; sin horario, sí (prudente). */
function overlapsHours(state: HostState, fromMs: number, toMs: number): boolean {
  if (!(toMs - fromMs > 1)) {
    return false;
  }
  for (let day = dayOf(fromMs + 1); day <= dayOf(toMs - 1); day += 1) {
    const date = dateOf(day);
    const schedule = state.schedules.find((item) => item.date === date);
    if (schedule === undefined) {
      return true;
    }
    if (schedule.intervals.some(([from, to]) => from < toMs && to > fromMs + 1)) {
      return true;
    }
  }
  return false;
}

/** Si el intervalo sin datos `(desde, hasta)` toca la vela `[inicio, fin)` dentro del horario. */
function gapTouches(
  state: HostState,
  fromMs: number,
  toMs: number,
  candle: { readonly startMs: number; readonly endMs: number },
): boolean {
  return overlapsHours(state, Math.max(fromMs, candle.startMs - 1), Math.min(toMs, candle.endMs));
}

/** Los horarios que pueden servir: desde el día del último dato o desde ayer. */
function pruneSchedules(state: HostState, instantMs: number): HostState {
  let keepFrom = dayOf(instantMs) - 1;
  for (const value of [state.lastTickMs, state.lastDerivEndMs]) {
    if (value !== null) {
      keepFrom = Math.min(keepFrom, dayOf(value));
    }
  }
  const first = dateOf(keepFrom);
  return { ...state, schedules: state.schedules.filter((item) => item.date >= first) };
}

function higher(left: string, right: string): string {
  return decimalToBinary64(right) > decimalToBinary64(left) ? right : left;
}

function lower(left: string, right: string): string {
  return decimalToBinary64(right) < decimalToBinary64(left) ? right : left;
}

function extend(candle: BuildingCandle, price: { high: string; low: string; close: string }) {
  return {
    ...candle,
    close: price.close,
    high: higher(candle.high, price.high),
    low: lower(candle.low, price.low),
  };
}

function closed(candle: BuildingCandle): EvaluatorCandle {
  return { ...candle };
}

// ---------------------------------------------------------------------------------------------
// Lo que pasa sin que llegue un registro (ADR-0024 §3)

type Synthetic =
  | { readonly kind: 'close'; readonly instantMs: number; readonly rank: number }
  | { readonly kind: 'sessions'; readonly instantMs: number; readonly rank: number }
  | { readonly kind: 'open'; readonly instantMs: number; readonly rank: number }
  | { readonly kind: 'indicators'; readonly instantMs: number; readonly rank: number }
  | { readonly kind: 'aggregate'; readonly instantMs: number; readonly rank: number };

function nextSynthetic(state: HostState): Synthetic | null {
  const { config, prelude } = state;
  const candidates: Synthetic[] = [];
  if (config.windowToMs !== null && !state.windowClosed) {
    candidates.push({ instantMs: config.windowToMs, kind: 'close', rank: RANK.close });
  }
  const through = state.sessionsThroughDay;
  const lastSession = prelude.sessions.at(-1);
  if (
    state.started &&
    through !== null &&
    lastSession !== undefined &&
    dayOfDate(lastSession.date) > through &&
    (prelude.receiptFromDay === null || through + 1 < prelude.receiptFromDay)
  ) {
    candidates.push({ instantMs: through * DAY_MS, kind: 'sessions', rank: RANK.records });
  }
  if (!state.windowOpened) {
    candidates.push({ instantMs: config.windowFromMs, kind: 'open', rank: RANK.open });
  }
  if (!state.indicatorsStarted) {
    candidates.push({
      instantMs: config.indicatorsFromMs,
      kind: 'indicators',
      rank: RANK.indicators,
    });
  }
  if (state.aggregate !== null) {
    candidates.push({ instantMs: state.aggregate.endMs, kind: 'aggregate', rank: RANK.data });
  }
  let best: Synthetic | null = null;
  for (const item of candidates) {
    if (
      best === null ||
      item.instantMs < best.instantMs ||
      (item.instantMs === best.instantMs && item.rank < best.rank)
    ) {
      best = item;
    }
  }
  return best;
}

function runSynthetic(definition: StrategyDefinition, draft: Draft, item: Synthetic): void {
  const instantMs = item.instantMs;
  switch (item.kind) {
    case 'close':
      draft.state = { ...draft.state, windowClosed: true };
      pass(definition, draft, { instantMs, kind: 'window_close' });
      break;
    case 'sessions':
      emitSessionsThrough(definition, draft, instantMs, dayOf(instantMs) + 1);
      break;
    case 'open':
      draft.state = { ...draft.state, windowOpened: true };
      pass(definition, draft, {
        instantMs,
        kind: 'window_open',
        windowToMs: draft.state.config.windowToMs,
      });
      break;
    case 'indicators': {
      draft.state = { ...draft.state, indicatorsStarted: true };
      const quote = draft.state.quote ?? draft.state.prelude.firstQuote;
      if (quote !== null) {
        pass(definition, draft, { instantMs, kind: 'quote', quote });
      }
      break;
    }
    case 'aggregate': {
      const aggregate = draft.state.aggregate;
      const profile = draft.state.lastDerivProfile;
      if (aggregate === null || profile === null) {
        throw new TypeError('Falta el agregado.');
      }
      // Le faltan sus últimos minutos: el intervalo sin datos va del fin de la última vela al suyo.
      const last = draft.state.lastDerivEndMs ?? aggregate.startMs;
      const incomplete =
        aggregate.incomplete || overlapsHours(draft.state, last - 1, aggregate.endMs);
      draft.state = { ...draft.state, aggregate: null };
      pass(definition, draft, {
        candle: null,
        closedCandle: closed({ ...aggregate, incomplete }),
        instantMs,
        kind: 'deriv_candle',
        profile,
      });
      break;
    }
  }
}

/** Pasa lo que llega antes de la clave `(instante, lugar)`, o con ella si no es el agregado. */
function runSyntheticBefore(
  definition: StrategyDefinition,
  draft: Draft,
  instantMs: number,
  rank: number,
  input: HostInput | null,
): void {
  for (;;) {
    if (draft.state.windowClosed) {
      return;
    }
    const item = nextSynthetic(draft.state);
    if (item === null) {
      return;
    }
    const before = item.instantMs < instantMs || (item.instantMs === instantMs && item.rank < rank);
    const same = item.instantMs === instantMs && item.rank === rank;
    // La vela del último minuto de un agregado llega con él (precisión del PR 3c2 de ADR-0022 §13).
    const joins =
      same &&
      item.kind === 'aggregate' &&
      input?.kind === 'deriv_candle' &&
      input.startMs + MINUTE_MS === instantMs;
    if (!before && !(same && !joins)) {
      return;
    }
    runSynthetic(definition, draft, item);
  }
}

// ---------------------------------------------------------------------------------------------
// Cada registro

function onTick(
  definition: StrategyDefinition,
  draft: Draft,
  input: Extract<HostInput, { kind: 'view_tick' | 'history_tick' }>,
  instantMs: number,
): void {
  const state = draft.state;
  if (input.symbol !== definition.market.symbol) {
    return;
  }
  checkTime(input.sourceTimeMs, 'La hora de la fuente');
  const history = input.kind === 'history_tick';
  // En la historia, un tick repetido no se usa (§4).
  if (history && state.lastTickMs !== null && input.sourceTimeMs <= state.lastTickMs) {
    return;
  }
  // La historia llega hasta el primer tick en vivo: ese no lleva `after_unrecorded` por ser el
  // primero de su log, sino solo si la historia termina con un tramo sin datos (§12, PR 4a).
  const afterUnrecorded =
    history || state.lastTickHistory === true
      ? state.pendingUnrecorded
      : input.afterUnrecorded || state.pendingUnrecorded;
  const previous = state.lastTickMs;
  draft.state = {
    ...state,
    lastTickHistory: history,
    lastTickMs: input.sourceTimeMs,
    pendingUnrecorded: false,
  };
  if (!state.indicatorsStarted) {
    return;
  }
  const interval = TIMEFRAME_MS[definition.market.timeframe] ?? 0;
  let closedCandle: EvaluatorCandle | null = null;
  if (interval > 0) {
    let current = state.candle;
    const gap = afterUnrecorded && previous !== null;
    if (current !== null && gap && gapTouches(state, previous, input.sourceTimeMs, current)) {
      current = { ...current, incomplete: true };
    }
    const bucket = Math.floor(input.sourceTimeMs / interval) * interval;
    if (current !== null && bucket > current.startMs) {
      closedCandle = closed(current);
      current = null;
    }
    if (current === null) {
      // La primera vela es la del primer intervalo que empieza en `indicators_from_utc` o después.
      if (bucket >= state.config.indicatorsFromMs) {
        const range = { endMs: bucket + interval, startMs: bucket };
        current = {
          ...range,
          close: input.price,
          high: input.price,
          incomplete: gap && gapTouches(state, previous, input.sourceTimeMs, range),
          low: input.price,
          open: input.price,
        };
      }
    } else {
      current = extend(current, { close: input.price, high: input.price, low: input.price });
    }
    draft.state = { ...draft.state, candle: current };
  }
  const profile = input.profile;
  const equivalent =
    (history &&
      state.config.historyProfile !== null &&
      profile.id === state.config.historyProfile.id &&
      profile.sha256 === state.config.historyProfile.sha256) ||
    equivalentPublicationProfile(profile, declaredProfile(definition));
  pass(definition, draft, {
    closedCandle,
    instantMs,
    kind: 'tick',
    profile: { ...profile, equivalent },
    tick: {
      afterUnrecorded,
      origin: history ? 'history_download' : input.origin,
      place: input.place,
      price: input.price,
      sourceTimeMs: input.sourceTimeMs,
    },
  });
}

function onDerivCandle(
  definition: StrategyDefinition,
  draft: Draft,
  input: Extract<HostInput, { kind: 'deriv_candle' }>,
  instantMs: number,
): void {
  const state = draft.state;
  if (input.symbol !== definition.market.symbol) {
    return;
  }
  checkTime(input.startMs, 'La apertura de la vela');
  const previous = state.lastDerivEndMs;
  // Una vela repetida, como las de la historia y las de los lotes que se solapan, no se usa.
  if (previous !== null && input.startMs < previous) {
    return;
  }
  const endMs = input.startMs + MINUTE_MS;
  // Una vela que no sigue a la anterior deja un intervalo sin datos (ADR-0024 §5).
  const afterUnrecorded = previous !== null && input.startMs > previous;
  const history = state.config.historyProfile;
  const profile = {
    ...input.profile,
    equivalent:
      (input.history &&
        history !== null &&
        input.profile.id === history.id &&
        input.profile.sha256 === history.sha256) ||
      equivalentPublicationProfile(input.profile, declaredProfile(definition)),
  };
  draft.state = { ...state, lastDerivEndMs: endMs, lastDerivProfile: profile };
  if (!state.indicatorsStarted) {
    return;
  }
  const interval = TIMEFRAME_MS[definition.market.timeframe] ?? MINUTE_MS;
  let closedCandle: EvaluatorCandle | null = null;
  if (interval > MINUTE_MS) {
    let current = state.aggregate;
    if (
      current !== null &&
      afterUnrecorded &&
      gapTouches(state, previous - 1, input.startMs, current)
    ) {
      current = { ...current, incomplete: true };
    }
    if (current === null) {
      const bucket = Math.floor(input.startMs / interval) * interval;
      if (bucket >= state.config.indicatorsFromMs) {
        const range = { endMs: bucket + interval, startMs: bucket };
        current = {
          ...range,
          close: input.close,
          high: input.high,
          incomplete: afterUnrecorded && gapTouches(state, previous - 1, input.startMs, range),
          low: input.low,
          open: input.open,
        };
      }
    } else {
      current = extend(current, input);
    }
    if (current !== null && current.endMs === endMs) {
      closedCandle = closed(current);
      current = null;
    }
    draft.state = { ...draft.state, aggregate: current };
  }
  pass(definition, draft, {
    candle: {
      afterUnrecorded,
      close: input.close,
      endMs,
      high: input.high,
      low: input.low,
      open: input.open,
      place: input.place,
      startMs: input.startMs,
    },
    closedCandle,
    instantMs,
    kind: 'deriv_candle',
    profile,
  });
}

function onRecord(
  definition: StrategyDefinition,
  draft: Draft,
  input: HostInput,
  instantMs: number,
): void {
  const symbol = definition.market.symbol;
  switch (input.kind) {
    case 'view_tick':
    case 'history_tick':
      onTick(definition, draft, input, instantMs);
      break;
    case 'deriv_candle':
      onDerivCandle(definition, draft, input, instantMs);
      break;
    case 'unrecorded':
      if (input.symbol === symbol) {
        draft.state = { ...draft.state, pendingUnrecorded: true };
      }
      break;
    case 'health':
      pass(definition, draft, { health: input.health, instantMs, kind: 'health' });
      break;
    case 'session': {
      const receiptFrom = draft.state.prelude.receiptFromDay;
      // Antes del paso de los lotes, el horario vale desde las 00:00; después, desde su recepción.
      if (input.symbol === symbol && receiptFrom !== null && dayOfDate(input.date) >= receiptFrom) {
        const session = sessionOf(input);
        pass(definition, draft, {
          date: session.date,
          instantMs,
          intervals: input.intervals,
          kind: 'schedule',
        });
      }
      break;
    }
    case 'offer':
      if (input.symbol === symbol) {
        draft.state = { ...draft.state, offerAllows: offerAllows(definition, input.offers) };
        emitOffer(definition, draft, instantMs);
      }
      break;
    case 'quote':
      if (quoteMatches(definition, input)) {
        const quote = quoteOf(input, 'quote');
        draft.state = {
          ...draft.state,
          multiplierQuoted: 'multiplier' in definition.contract ? true : null,
          quote,
        };
        emitOffer(definition, draft, instantMs);
        if (draft.state.indicatorsStarted) {
          pass(definition, draft, { instantMs, kind: 'quote', quote });
        }
      }
      break;
    case 'rejection':
      if (rejectionMatches(definition, input)) {
        draft.state = { ...draft.state, multiplierQuoted: false };
        emitOffer(definition, draft, instantMs);
      }
      break;
  }
}

function checkState(definition: StrategyDefinition, state: HostState): void {
  if ((state.version as string) !== STRATEGY_HOST_VERSION) {
    throw new RangeError('Versión del anfitrión desconocida.');
  }
  if (definition.market.data === 'deriv_candles' && state.config.windowToMs === null) {
    throw new RangeError('Con velas de Deriv, la ventana se cierra: no van a shadow.');
  }
}

/**
 * Aplica un registro, en el orden de `mergeHostInputs` en un backtest o con el instante de ADR-0026 §3
 * en `shadow`. Uno con un instante anterior al último lleva el del último (ADR-0024 §3). Pasa antes
 * lo que ocurre sin registros hasta su instante
 * (la ventana, los horarios desde las 00:00, el principio de los indicadores, un agregado sin su
 * último minuto y el paso del tiempo en cada plazo) y después lo que el registro da al evaluador.
 */
export function hostStep(
  definition: StrategyDefinition,
  state: HostState,
  item: HostItem,
): HostStep {
  checkState(definition, state);
  checkTime(item.instantMs, 'El instante');
  // El reloj de la serie nunca retrocede. En un backtest, `mergeHostInputs` da también el orden con
  // el mismo instante; en `shadow`, el lugar de un registro en ese orden puede ir antes que el del
  // último aplicado.
  const instantMs = Math.max(item.instantMs, state.lastInstantMs ?? 0);
  const rank = rankOf(item.input);
  const draft: Draft = {
    decisionEvents: [],
    decisions: [],
    events: [],
    state: { ...state, lastInstantMs: instantMs },
  };
  if (state.windowClosed) {
    return { decisionEvents: [], decisions: [], events: [], state: draft.state };
  }
  runSyntheticBefore(definition, draft, instantMs, rank, item.input);
  if (!draft.state.windowClosed) {
    draft.state = pruneSchedules(draft.state, instantMs);
    onRecord(definition, draft, item.input, instantMs);
  }
  return {
    decisionEvents: draft.decisionEvents,
    decisions: draft.decisions,
    events: draft.events,
    state: draft.state,
  };
}

/**
 * Pasa lo que ocurre sin registros hasta `untilMs`, incluido: al terminar la serie de un backtest,
 * hasta `window_to_utc`, que cierra la ventana; en `shadow`, hasta el plazo que el reloj del motor
 * da por cumplido (ADR-0026 §2). Después admite registros con ese instante o uno posterior.
 */
export function advanceHost(
  definition: StrategyDefinition,
  state: HostState,
  untilMs: number,
): HostStep {
  checkState(definition, state);
  checkTime(untilMs, 'El instante');
  if (state.windowClosed) {
    return { decisionEvents: [], decisions: [], events: [], state };
  }
  if (state.lastInstantMs !== null && untilMs < state.lastInstantMs) {
    throw new RangeError('El tiempo no retrocede.');
  }
  const draft: Draft = { decisionEvents: [], decisions: [], events: [], state };
  runSyntheticBefore(definition, draft, untilMs, Number.POSITIVE_INFINITY, null);
  if (!draft.state.windowClosed && draft.state.started) {
    for (;;) {
      const deadline = nextDeadline(definition, draft.state.evaluator);
      if (deadline === null || deadline > untilMs) {
        break;
      }
      apply(definition, draft, { instantMs: deadline, kind: 'time' });
    }
  }
  draft.state = { ...draft.state, lastInstantMs: untilMs };
  return {
    decisionEvents: draft.decisionEvents,
    decisions: draft.decisions,
    events: draft.events,
    state: draft.state,
  };
}
