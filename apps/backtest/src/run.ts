import {
  type BACKTEST_ASSUMPTIONS,
  BACKTEST_OMIT_CAUSES,
  BACKTEST_SCHEMA_VERSION,
  BACKTEST_STOP_CAUSES,
  backtestDecisionSchema,
  backtestPositionSchema,
  deriveBacktestId,
  type BacktestDecision,
  type BacktestPosition,
  type BacktestResult,
  type BacktestSpec,
  type StrategyDefinition,
} from '@buoh/contracts';
import {
  advanceHost,
  hostStep,
  initialHostState,
  positionMarkCents,
  type EvaluatorDecision,
  type EvaluatorPlace,
  type EvaluatorPosition,
  type EvaluatorProfile,
  type HostItem,
  type HostPrelude,
  type HostState,
  type HostStep,
} from '@buoh/strategy-sdk';

import type { BacktestErrorCode } from './errors.js';
import { DecidableClock } from './estadistica/deriva.js';
import { DailyAccumulator, type DailyResults } from './estadistica/filtros.js';
import { MetricsAccumulator } from './metrics.js';
import { PartLimitError, PartSequence, resultManifestBytes, type ResultStore } from './result.js';

/**
 * Un backtest en curso (ADR-0024 §1 y §10): su anfitrión, que recibe cada registro de la serie en
 * el orden de `mergeHostInputs`, y lo que da cada paso, escrito como `BacktestDecision` y
 * `BacktestPosition` en sus partes, con sus métricas y sus supuestos. Varios corren a la vez sobre
 * los mismos registros, cada uno con su estado: dan lo mismo que si cada uno corriera solo (§1).
 */

export type BacktestEnvironment = BacktestResult['environment'];

/**
 * Un backtest y lo que da: su manifiesto, en JCS, y sus partes, ya en el almacén; y, si terminó, sus
 * resultados diarios y por tramo para los filtros de ADR-0025 §4 y el tiempo de su ventana en que la
 * estrategia podía decidir, la base de tiempo de la deriva de su §9 (`DecidableClock`; precisión
 * del PR 7b de ADR-0026 §13), que no van en el manifiesto.
 */
export interface BacktestOutput {
  readonly result: BacktestResult;
  readonly manifest_bytes: Uint8Array;
  readonly daily: DailyResults | null;
  /** En milisegundos; `null` si no terminó. */
  readonly decidable_ms: number | null;
}

type Assumption = (typeof BACKTEST_ASSUMPTIONS)[number];
type StopCause = (typeof BACKTEST_STOP_CAUSES)[number];
type OmitCause = (typeof BACKTEST_OMIT_CAUSES)[number];

const MAX_ROWS = 1_000_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const STOP_CAUSES: ReadonlySet<string> = new Set(BACKTEST_STOP_CAUSES);
const OMIT_CAUSES: ReadonlySet<string> = new Set(BACKTEST_OMIT_CAUSES);

const iso = (ms: number): string => new Date(ms).toISOString();

function placeRow(place: EvaluatorPlace): NonNullable<BacktestDecision['place']> {
  return {
    log_number: place.logNumber,
    observation_id: place.observationId,
    sequence: place.sequence,
    source_time_utc: iso(place.sourceTimeMs),
  };
}

/** Un fallo de la serie o del backtest, con su código: deja el resultado `failed`. */
export function failedResult(
  spec: BacktestSpec,
  code: BacktestErrorCode,
  environment: BacktestEnvironment,
): BacktestOutput {
  const result: BacktestResult = {
    assumptions: null,
    backtest_id: deriveBacktestId(spec),
    environment,
    error_code: code,
    metrics: null,
    parts: [],
    schema_version: BACKTEST_SCHEMA_VERSION,
    status: 'failed',
  };
  return { daily: null, decidable_ms: null, manifest_bytes: resultManifestBytes(result), result };
}

/** Las decisiones de un paso, como filas, con las omisiones seguidas agrupadas (§10). */
class DecisionRows {
  private next = 0;
  private pending: Extract<BacktestDecision, { decision: 'omitir' }> | null = null;

  constructor(private readonly parts: PartSequence) {}

  count(): number {
    return this.next;
  }

  private flushPending(): void {
    if (this.pending !== null) {
      this.write(this.pending);
      this.pending = null;
    }
  }

  private write(row: BacktestDecision): void {
    if (!backtestDecisionSchema.safeParse(row).success) {
      throw new TypeError(`Una decisión no cumple BacktestDecision (${row.decision}).`);
    }
    this.parts.add(row);
  }

  /** Añade una decisión y da su número de fila. */
  add(decision: EvaluatorDecision, stake: string): number {
    const common = {
      instant_utc: iso(decision.instantMs),
      place: decision.place === null ? null : placeRow(decision.place),
      quality_profile_id: decision.profile.id,
      quality_profile_sha256: decision.profile.sha256,
      schema_version: BACKTEST_SCHEMA_VERSION,
    } as const;
    if (decision.decision === 'omitir') {
      if (!OMIT_CAUSES.has(decision.cause)) {
        throw new TypeError(`Un backtest no omite por ${decision.cause}.`);
      }
      const pending = this.pending;
      if (
        pending !== null &&
        pending.cause === decision.cause &&
        pending.omitted === decision.omitted
      ) {
        this.pending = {
          ...pending,
          count: pending.count + 1,
          last_instant_utc: common.instant_utc,
        };
        return pending.decision_number;
      }
      this.flushPending();
      this.pending = {
        ...common,
        cause: decision.cause as OmitCause,
        count: 1,
        decision: 'omitir',
        decision_number: this.next,
        last_instant_utc: common.instant_utc,
        omitted: decision.omitted,
      };
      this.next += 1;
      return this.pending.decision_number;
    }
    this.flushPending();
    const number = this.next;
    this.next += 1;
    const base = { ...common, decision_number: number };
    switch (decision.decision) {
      case 'entrar':
        this.write({
          ...base,
          cause: 'entry_rule',
          contract: decision.contract,
          decision: 'entrar',
          place: placeRow(decision.place),
          purchase_utc: iso(decision.purchaseMs),
          signal_expires_utc:
            decision.signalExpiresMs === null ? null : iso(decision.signalExpiresMs),
          stake: stake as '10',
        });
        break;
      case 'salir':
        this.write({
          ...base,
          cause: 'exit_rule',
          decision: 'salir',
          position_number: decision.positionNumber,
        });
        break;
      case 'liquidar':
        this.write({
          ...base,
          cause: decision.cause,
          contract: decision.position.contract,
          decision: 'liquidar',
          position_number: decision.positionNumber,
          result_cents: decision.resultCents,
        });
        break;
      case 'detener':
        if (!STOP_CAUSES.has(decision.cause)) {
          throw new TypeError(`Un backtest no se detiene por ${decision.cause}.`);
        }
        this.write({ ...base, cause: decision.cause as StopCause, decision: 'detener' });
        break;
      case 'reanudar':
        if (decision.cause !== 'data_policy_met') {
          throw new TypeError('Un backtest solo reanuda cuando los datos cumplen la política.');
        }
        this.write({ ...base, cause: 'data_policy_met', decision: 'reanudar' });
        break;
    }
    return number;
  }

  finish(): void {
    this.flushPending();
  }
}

function positionRow(
  position: EvaluatorPosition,
  stake: string,
  entryDecisionNumber: number,
  closeDecisionNumber: number,
): BacktestPosition {
  const quote = position.costs.quote;
  const row: BacktestPosition = {
    close_decision_number: closeDecisionNumber,
    contract: position.contract,
    costs: {
      applied: position.costs.applied,
      basis: position.costs.basis,
      kind: position.costs.kind,
      quote: {
        log_number: quote.logNumber,
        observation_id: quote.observationId,
        received_at_utc: iso(quote.receivedAtMs),
        sequence: quote.sequence,
      },
      quoted: position.costs.quoted,
    },
    entry: { place: placeRow(position.entry.place), price: position.entry.price },
    entry_decision_number: entryDecisionNumber,
    estimated: position.estimated,
    exit: {
      cause: position.exit.cause,
      place: placeRow(position.exit.place),
      price: position.exit.price,
    },
    liquidated_at_window_close: position.liquidatedAtWindowClose,
    offer_basis: position.offerBasis,
    position_number: position.positionNumber,
    purchase_utc: iso(position.purchaseMs),
    result_cents: position.resultCents,
    schema_version: BACKTEST_SCHEMA_VERSION,
    stake: stake as '10',
    stale_quote:
      position.costs.basis === 'quote' &&
      position.entry.place.sourceTimeMs - quote.receivedAtMs > HOUR_MS,
    won: position.won,
  };
  if (!backtestPositionSchema.safeParse(row).success) {
    throw new TypeError(
      `La posición ${String(position.positionNumber)} no cumple BacktestPosition.`,
    );
  }
  return row;
}

const sameProfile = (left: EvaluatorProfile, right: EvaluatorProfile | null): boolean =>
  right !== null && left.id === right.id && left.sha256 === right.sha256;

/** Lo que necesita un backtest para empezar, ya comprobado (precisión del PR 4c de §12). */
export interface SpecInput {
  readonly spec: BacktestSpec;
  readonly definition: StrategyDefinition;
  readonly prelude: HostPrelude;
  /** El perfil de la historia descargada de la serie, equivalente al declarado (§4), o `null`. */
  readonly historyProfile: EvaluatorProfile | null;
}

export class SpecRun {
  private state: HostState;
  private readonly decisions: PartSequence;
  private readonly positions: PartSequence;
  private readonly rows: DecisionRows;
  private readonly metrics: MetricsAccumulator;
  private readonly daily: DailyAccumulator;
  private readonly decidable: DecidableClock;
  private readonly stake: string;
  private readonly windowToMs: number;
  private readonly openedAt = new Map<number, number>();
  private readonly assumptionsInForce = new Set<Assumption>();
  private readonly assumptionDecisions = new Map<Assumption, number>();
  private lastEntry: { number: number; purchaseMs: number } | null = null;
  private windowOpen = false;
  /** Lo que el anfitrión pasó al evaluador hasta ahora: la base de la oferta y de la cotización. */
  private offerBasis: 'offer' | 'first_offer_backwards' | null = null;
  private quoteBasis: 'quote' | 'first_quote_backwards' | null = null;
  /** El perfil del último dato, o el declarado antes del primero. */
  private profile: EvaluatorProfile;
  private failure: BacktestErrorCode | null = null;
  private output: BacktestOutput | null = null;

  constructor(
    private readonly input: SpecInput,
    store: ResultStore,
    private readonly environment: BacktestEnvironment,
  ) {
    const { definition, spec } = input;
    const from = Date.parse(spec.window_from_utc);
    this.windowToMs = Date.parse(spec.window_to_utc);
    this.state = initialHostState(
      definition,
      {
        execution: {
          costScale: spec.execution.cost_scale,
          latencyMs: spec.execution.latency_ms,
        },
        historyProfile: input.historyProfile,
        indicatorsFromMs: Date.parse(spec.indicators_from_utc),
        windowFromMs: from,
        windowToMs: this.windowToMs,
      },
      input.prelude,
    );
    this.decisions = new PartSequence(store, 'decisions');
    this.positions = new PartSequence(store, 'positions');
    this.rows = new DecisionRows(this.decisions);
    this.metrics = new MetricsAccumulator(from, this.windowToMs);
    this.daily = new DailyAccumulator(from, this.windowToMs);
    this.decidable = new DecidableClock({
      entry: definition.entry,
      fromMs: from,
      toMs: this.windowToMs,
    });
    this.stake = definition.position.stake;
    this.profile = {
      id: definition.market.quality_profile_id,
      sha256: definition.market.quality_profile_sha256,
    };
  }

  /** Terminó: su ventana se cerró o falló. */
  done(): boolean {
    return this.state.windowClosed || this.failure !== null;
  }

  /** Aplica un registro de la serie. */
  step(item: HostItem): void {
    if (this.done()) {
      return;
    }
    this.apply(hostStep(this.input.definition, this.state, item));
  }

  /** La serie terminó: pasa el tiempo hasta el cierre de la ventana (`advanceHost`). */
  end(): void {
    if (this.done()) {
      return;
    }
    this.apply(advanceHost(this.input.definition, this.state, this.windowToMs));
  }

  private apply(step: HostStep): void {
    const previousCount = this.state.evaluator.positionCount;
    this.state = step.state;
    try {
      this.record(step, previousCount);
    } catch (error) {
      if (!(error instanceof PartLimitError)) {
        throw error;
      }
      this.failure = 'result_too_large';
    }
  }

  /**
   * Los supuestos en vigor con el estado del evaluador después de un evento (§4 y §6; precisión
   * del PR 4c en §12): la oferta y la cotización que le pasó el anfitrión, el perfil del último
   * dato, el día y, con velas de Deriv, siempre el precio de la decisión.
   */
  private assumptionsNow(instantMs: number, profile: EvaluatorProfile): Assumption[] {
    const { definition, historyProfile, prelude } = this.input;
    const now: Assumption[] = [];
    if (definition.market.data === 'deriv_candles') {
      now.push('deriv_candles_decision_price');
    }
    if (this.offerBasis === 'first_offer_backwards') {
      now.push('first_offer_backwards');
    }
    if (this.quoteBasis === 'first_quote_backwards') {
      now.push('first_quote_backwards');
    }
    if (sameProfile(profile, historyProfile)) {
      now.push('history_profile');
    }
    if (
      prelude.receiptFromDay === null ||
      Math.floor(instantMs / DAY_MS) < prelude.receiptFromDay
    ) {
      now.push('schedule_from_midnight');
    }
    return now;
  }

  /**
   * Lo que da un paso, evento a evento: cada decisión se escribe y se cuenta con el estado del
   * evento que la dio, no con el del final del paso, que puede traer otra cotización u otra oferta.
   */
  private record(step: HostStep, previousCount: number): void {
    const stepInstant = this.state.lastInstantMs ?? 0;
    // Una posición se abre con el registro que la deja entrar, en su instante.
    for (let number = previousCount; number < this.state.evaluator.positionCount; number += 1) {
      this.openedAt.set(number, stepInstant);
    }
    let next = 0;
    let closedThisStep = false;
    for (const [index, event] of step.events.entries()) {
      if (event.kind === 'offer') {
        this.offerBasis = event.basis;
      } else if (event.kind === 'quote') {
        this.quoteBasis = event.quote.basis;
      } else if (event.kind === 'tick' || event.kind === 'deriv_candle') {
        this.profile = { id: event.profile.id, sha256: event.profile.sha256 };
      } else if (event.kind === 'schedule') {
        this.daily.schedule(event.date, event.intervals.length > 0);
        this.decidable.schedule(event.instantMs, event.date, event.intervals);
      }
      if (event.kind === 'window_open') {
        this.windowOpen = true;
        this.metrics.equity(0, event.instantMs);
      } else if (event.kind !== 'window_close' && this.windowOpen) {
        const kind =
          event.kind === 'tick'
            ? 'tick'
            : event.kind === 'deriv_candle' && event.candle !== null
              ? 'candle'
              : 'other';
        this.metrics.event(kind, event.instantMs);
      }
      if (this.windowOpen) {
        for (const assumption of this.assumptionsNow(event.instantMs, this.profile)) {
          this.assumptionsInForce.add(assumption);
        }
      }
      for (; next < step.decisions.length && step.decisionEvents[next] === index; next += 1) {
        const decision = step.decisions[next];
        if (decision !== undefined) {
          this.decide(decision);
        }
      }
      if (event.kind === 'window_close') {
        this.windowOpen = false;
        closedThisStep = true;
        this.daily.close();
      }
    }
    if (next !== step.decisions.length) {
      throw new TypeError('Una decisión no tiene su evento.');
    }
    if (this.windowOpen || closedThisStep) {
      const evaluator = this.state.evaluator;
      const mark = evaluator.position === null ? null : positionMarkCents(evaluator.position.state);
      this.metrics.equity(
        evaluator.realizedCents + (mark ?? 0),
        closedThisStep ? this.windowToMs : stepInstant,
      );
    }
  }

  private decide(decision: EvaluatorDecision): void {
    const number = this.rows.add(decision, this.stake);
    for (const assumption of this.assumptionsNow(decision.instantMs, decision.profile)) {
      this.assumptionsInForce.add(assumption);
      this.assumptionDecisions.set(assumption, (this.assumptionDecisions.get(assumption) ?? 0) + 1);
    }
    switch (decision.decision) {
      case 'entrar':
        this.lastEntry = { number, purchaseMs: decision.purchaseMs };
        break;
      case 'liquidar': {
        const entry = this.lastEntry;
        if (entry?.purchaseMs !== decision.position.purchaseMs) {
          throw new TypeError('La posición no viene de la última entrada.');
        }
        const row = positionRow(decision.position, this.stake, entry.number, number);
        this.positions.add(row);
        const opened = this.openedAt.get(decision.positionNumber) ?? decision.instantMs;
        this.openedAt.delete(decision.positionNumber);
        this.metrics.position(row, opened, decision.instantMs);
        this.daily.settle(decision.instantMs, decision.resultCents);
        break;
      }
      case 'omitir':
        this.metrics.omit(decision.cause as OmitCause);
        break;
      case 'detener':
        this.metrics.stop(decision.cause as StopCause, decision.instantMs);
        this.decidable.stop(decision.instantMs);
        break;
      case 'reanudar':
        this.metrics.resume(decision.instantMs);
        this.decidable.resume(decision.instantMs);
        break;
      case 'salir':
        break;
    }
    if (this.rows.count() + this.positions.rowCount() > MAX_ROWS) {
      throw new PartLimitError('El resultado pasa de 1 000 000 de filas.');
    }
  }

  hasPendingWrites(): boolean {
    return this.decisions.hasPendingWrites() || this.positions.hasPendingWrites();
  }

  /** Espera a que el almacén reciba las partes que ya salieron. */
  async drain(): Promise<void> {
    await Promise.all([this.decisions.drain(), this.positions.drain()]);
  }

  /** Falla con el código de la serie, si todavía no terminó. */
  fail(code: BacktestErrorCode): void {
    if (this.output === null && !this.state.windowClosed && this.failure === null) {
      this.failure = code;
    }
  }

  /** El resultado: el completo, con sus partes cerradas, o el fallido, sin ninguna. */
  async finish(incidents: ReadonlyMap<string, number>): Promise<BacktestOutput> {
    if (this.output !== null) {
      return this.output;
    }
    if (this.failure === null && !this.state.windowClosed) {
      throw new TypeError('El backtest no terminó.');
    }
    if (this.failure === null) {
      try {
        this.rows.finish();
        const decisions = await this.decisions.finish();
        const positions = await this.positions.finish();
        const assumptions = [...this.assumptionsInForce].sort().map((assumption) => ({
          assumption,
          decisions: this.assumptionDecisions.get(assumption) ?? 0,
        }));
        const result: BacktestResult = {
          assumptions,
          backtest_id: deriveBacktestId(this.input.spec),
          environment: this.environment,
          error_code: null,
          metrics: this.metrics.finish(incidents),
          parts: [...decisions, ...positions],
          schema_version: BACKTEST_SCHEMA_VERSION,
          status: 'completed',
        };
        this.output = {
          daily: this.daily.finish(),
          decidable_ms: this.decidable.finish(),
          manifest_bytes: resultManifestBytes(result),
          result,
        };
        return this.output;
      } catch (error) {
        if (!(error instanceof PartLimitError)) {
          throw error;
        }
        this.failure = 'result_too_large';
      }
    }
    await Promise.all([this.decisions.abort(), this.positions.abort()]);
    this.output = failedResult(this.input.spec, this.failure, this.environment);
    return this.output;
  }
}
