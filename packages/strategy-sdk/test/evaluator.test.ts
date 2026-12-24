import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import type { StrategyDefinition } from '@buoh/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  deferTickSales,
  evaluate,
  liquidateCandlePosition,
  liquidateTickPosition,
  openCandlePosition,
  openTickPosition,
  stepCandlePosition,
  stepTickPosition,
  initialEvaluatorState,
  deadlineClasses,
  nextDeadline,
  STRATEGY_EVALUATOR_VERSION,
  type EvaluatorDecision,
  type EvaluatorEvent,
  type EvaluatorExecution,
  type EvaluatorState,
} from '../src/index.js';

// Vectores compartidos con el motor de investigación (ADR-0022 §11). Las decisiones esperadas se
// escribieron a mano desde ADR-0022 §5 a §8, ADR-0024 §3 a §6 y ADR-0026 §2 a §5, no desde este
// paquete.
const root = new URL('../../../test-vectors/strategy-evaluator/v1/', import.meta.url);
const read = (name: string): Buffer => readFileSync(new URL(name, root));

type Json = Record<string, unknown>;

interface VectorCandle {
  close: string;
  end_ms: number;
  high: string;
  incomplete: boolean;
  low: string;
  open: string;
  start_ms: number;
}

interface VectorDerivCandle {
  after_unrecorded: boolean;
  close: string;
  end_ms: number;
  high: string;
  id: string;
  low: string;
  open: string;
  start_ms: number;
}

interface Projected {
  cause: string;
  decision: string;
  instant_ms: number;
  place: string | null;
  profile?: string;
  purchase_ms?: number;
  signal_expires_ms?: number | null;
  position_number?: number;
  omitted?: string;
  result_cents?: number;
  position?: Json;
}

function at<T>(list: readonly T[], index: number): T {
  const item = list[index];
  if (item === undefined) {
    throw new Error(`Falta el elemento ${String(index)}.`);
  }
  return item;
}

function present<T>(value: T | null): T {
  if (value === null) {
    throw new Error('Falta el valor.');
  }
  return value;
}

interface VectorEvent extends Json {
  kind: string;
  instant_ms: number;
  expected: Json[];
  deadline?: number;
}

interface VectorCase {
  name: string;
  definition: StrategyDefinition;
  execution: { latency_ms: number; cost_scale: EvaluatorExecution['costScale'] };
  events: VectorEvent[];
}

const PROFILES: Record<string, { id: string; sha256: string; equivalent: boolean }> = {
  equivalent: {
    equivalent: true,
    id: 'deriv_options-history-v1-R_100',
    sha256: 'ab'.repeat(32),
  },
  other: {
    equivalent: false,
    id: 'deriv_options-measurement-v1-R_100',
    sha256: 'cd'.repeat(32),
  },
};

function toCandle(candle: VectorCandle | null) {
  return candle === null
    ? null
    : {
        close: candle.close,
        endMs: candle.end_ms,
        high: candle.high,
        incomplete: candle.incomplete,
        low: candle.low,
        open: candle.open,
        startMs: candle.start_ms,
      };
}

function toEvent(definition: StrategyDefinition, raw: VectorEvent): EvaluatorEvent {
  const instantMs = raw.instant_ms;
  // Cada campo tiene el tipo que pide `EvaluatorEvent`; los vectores lo fijan.
  const field = (name: string): never => raw[name] as never;
  const profileOf = () => {
    const label: string = field('profile');
    return (
      label === 'declared'
        ? {
            equivalent: false,
            id: definition.market.quality_profile_id,
            sha256: definition.market.quality_profile_sha256,
          }
        : PROFILES[label]
    ) as { id: string; sha256: string; equivalent: boolean };
  };
  switch (raw.kind) {
    case 'deriv_candle': {
      const candle = raw['candle'] as VectorDerivCandle | null;
      return {
        candle:
          candle === null
            ? null
            : {
                afterUnrecorded: candle.after_unrecorded,
                close: candle.close,
                endMs: candle.end_ms,
                high: candle.high,
                low: candle.low,
                open: candle.open,
                place: { logNumber: 1, observationId: candle.id, sequence: 'lotes_velas' },
                startMs: candle.start_ms,
              },
        closedCandle: toCandle(raw['closed_candle'] as VectorCandle | null),
        instantMs,
        kind: 'deriv_candle',
        profile: profileOf(),
      };
    }
    case 'tick': {
      return {
        closedCandle: toCandle(raw['candle'] as VectorCandle | null),
        instantMs,
        kind: 'tick',
        profile: profileOf(),
        tick: {
          afterUnrecorded: field('after_unrecorded'),
          origin: field('origin'),
          place: {
            logNumber: 1,
            observationId: field('id'),
            sequence: definition.market.symbol,
          },
          price: field('price'),
          sourceTimeMs: field('source_time_ms'),
        },
      };
    }
    case 'schedule':
      return {
        date: field('date'),
        instantMs,
        intervals: (field('intervals') as [number, number][]).map(([fromMs, toMs]) => ({
          fromMs,
          toMs,
        })),
        kind: 'schedule',
      };
    case 'offer':
      return { basis: field('basis'), instantMs, kind: 'offer', offered: field('offered') };
    case 'quote':
      return {
        instantMs,
        kind: 'quote',
        quote: {
          amount: field('amount'),
          basis: field('basis'),
          ref: {
            logNumber: 1,
            observationId: field('ref'),
            receivedAtMs: instantMs,
            sequence: 'lotes_cotizaciones',
          },
        },
      };
    case 'health':
      return {
        health: {
          failure: field('failure'),
          openConditionTypes: field('open_condition_types'),
          pendingContinuity: field('pending_continuity'),
          serviceHealth: field('service_health'),
        },
        instantMs,
        kind: 'health',
      };
    case 'window_open':
      return { instantMs, kind: 'window_open', windowToMs: field('window_to_ms') };
    case 'engine_unavailable':
      return { instantMs, kind: 'engine_unavailable', untilMs: field('until_ms') };
    case 'pause':
    case 'integrity':
      return { cause: field('cause'), instantMs, kind: raw.kind };
    case 'time':
    case 'window_close':
    case 'resume':
      return { instantMs, kind: raw.kind };
    default:
      throw new Error(`Evento desconocido: ${raw.kind}`);
  }
}

/** La proyección de cada decisión que fijan los vectores (README de los vectores). */
function project(definition: StrategyDefinition, decision: EvaluatorDecision): Projected {
  const out: Projected = {
    cause: decision.cause,
    decision: decision.decision,
    instant_ms: decision.instantMs,
    place: decision.place?.observationId ?? null,
  };
  if (decision.profile.id !== definition.market.quality_profile_id) {
    out.profile =
      Object.entries(PROFILES).find(([, value]) => value.id === decision.profile.id)?.[0] ??
      'unknown';
  }
  switch (decision.decision) {
    case 'entrar':
      out.purchase_ms = decision.purchaseMs;
      out.signal_expires_ms = decision.signalExpiresMs;
      break;
    case 'salir':
      out.position_number = decision.positionNumber;
      break;
    case 'omitir':
      out.omitted = decision.omitted;
      break;
    case 'liquidar':
      out.position_number = decision.positionNumber;
      out.result_cents = decision.resultCents;
      out.position = {
        applied: decision.position.costs.applied,
        entry_price: decision.position.entry.price,
        estimated: decision.position.estimated,
        exit_place: decision.position.exit.place.observationId,
        exit_price: decision.position.exit.price,
        liquidated_at_window_close: decision.position.liquidatedAtWindowClose,
        won: decision.position.won,
      };
      break;
    case 'detener':
    case 'reanudar':
      break;
  }
  return out;
}

const tickCases = JSON.parse(read('evaluator.json').toString('utf8')) as VectorCase[];
const candleCases = JSON.parse(read('candles.json').toString('utf8')) as VectorCase[];
const cases = [...tickCases, ...candleCases];

/** Las decisiones esperadas de unos vectores, como `decision:cause`. */
const seenIn = (list: readonly VectorCase[]): Set<string> =>
  new Set(
    list.flatMap((vector) =>
      vector.events.flatMap((event) =>
        event.expected.map((item) => `${String(item['decision'])}:${String(item['cause'])}`),
      ),
    ),
  );

function run(vector: VectorCase): { state: EvaluatorState; decisions: Projected[][] } {
  let state = initialEvaluatorState(vector.definition, {
    costScale: vector.execution.cost_scale,
    latencyMs: vector.execution.latency_ms,
  });
  const decisions: Projected[][] = [];
  for (const raw of vector.events) {
    const step = evaluate(vector.definition, state, toEvent(vector.definition, raw));
    state = step.state;
    decisions.push(step.decisions.map((item) => project(vector.definition, item)));
  }
  return { decisions, state };
}

describe('vectores strategy-evaluator/v1', () => {
  beforeEach(() => {
    // Sin reloj real, red ni azar (F1-VECTOR-001).
    vi.spyOn(Date, 'now').mockImplementation(() => {
      throw new Error('El evaluador no lee el reloj.');
    });
    vi.spyOn(Math, 'random').mockImplementation(() => {
      throw new Error('El evaluador no usa azar.');
    });
    vi.stubGlobal('fetch', () => {
      throw new Error('El evaluador no usa la red.');
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('el manifiesto fija el tamaño y el SHA-256 de cada archivo', () => {
    const manifest = JSON.parse(read('manifest.json').toString('utf8')) as {
      files: { bytes: number; path: string; sha256: string }[];
      strategy_evaluator_version: string;
    };
    expect(manifest.strategy_evaluator_version).toBe(STRATEGY_EVALUATOR_VERSION);
    for (const file of manifest.files) {
      const bytes = read(file.path);
      expect(bytes.length).toBe(file.bytes);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(file.sha256);
    }
  });

  it.each(cases.map((vector) => [vector.name, vector] as const))('%s', (_name, vector) => {
    const { decisions } = run(vector);
    vector.events.forEach((raw, index) => {
      expect({ event: index, decisions: decisions[index] }).toEqual({
        decisions: raw.expected,
        event: index,
      });
    });
  });

  it.each(cases.map((vector) => [vector.name, vector] as const))(
    '%s: el próximo plazo',
    (_name, vector) => {
      let state = initialEvaluatorState(vector.definition, {
        costScale: vector.execution.cost_scale,
        latencyMs: vector.execution.latency_ms,
      });
      for (const raw of vector.events) {
        state = evaluate(vector.definition, state, toEvent(vector.definition, raw)).state;
        if (raw.deadline !== undefined) {
          expect(nextDeadline(vector.definition, state)).toBe(raw.deadline);
        }
        // Las clases del plazo (precisión del PR 3a de ADR-0026 §13): el mismo instante, y cada
        // clase, la de un candidato que cae en él.
        const deadline = deadlineClasses(vector.definition, state);
        expect(deadline?.instantMs ?? null).toBe(nextDeadline(vector.definition, state));
        if (deadline !== null) {
          expect(deadline.classes.length).toBeGreaterThan(0);
          expect([...deadline.classes]).toEqual([...new Set(deadline.classes)].sort());
          const boundaries = state.schedules.flatMap((item) => item.intervals.flat());
          for (const kind of deadline.classes) {
            if (kind === 'utc_day') {
              expect(deadline.instantMs % 86_400_000).toBe(0);
            }
            if (kind === 'schedule_change') {
              expect(boundaries).toContain(deadline.instantMs);
            }
            if (kind === 'data_age') {
              expect(state.lastData !== null || deadline.classes.includes('reopen_grace')).toBe(
                true,
              );
            }
          }
        }
      }
    },
  );

  it('el estado es JSON: guardarlo y seguir da las mismas decisiones', () => {
    for (const vector of cases) {
      const direct = run(vector).decisions.flat();
      let state = initialEvaluatorState(vector.definition, {
        costScale: vector.execution.cost_scale,
        latencyMs: vector.execution.latency_ms,
      });
      const resumed: Projected[] = [];
      for (const raw of vector.events) {
        state = JSON.parse(JSON.stringify(state)) as EvaluatorState;
        const step = evaluate(vector.definition, state, toEvent(vector.definition, raw));
        state = step.state;
        resumed.push(...step.decisions.map((item) => project(vector.definition, item)));
      }
      expect(resumed).toEqual(direct);
    }
  });

  it('los vectores de velas de Deriv dan cada causa de cierre y las suyas de detención y de omisión', () => {
    const seen = seenIn(candleCases);
    for (const expected of [
      'entrar:entry_rule',
      'salir:exit_rule',
      'liquidar:exit_rule',
      'liquidar:expiry',
      'liquidar:stop_loss',
      'liquidar:max_duration',
      'liquidar:stop_out',
      'liquidar:take_profit',
      'liquidar:window_close',
      'detener:data_stale',
      'detener:max_drawdown',
      'reanudar:data_policy_met',
      'omitir:candle_incomplete',
      'omitir:data_stale',
      'omitir:market_closed',
      'omitir:max_drawdown',
      'omitir:signal_expired',
      'omitir:window_closing',
    ]) {
      expect(seen).toContain(expected);
    }
    expect(candleCases.every((vector) => vector.definition.market.data === 'deriv_candles')).toBe(
      true,
    );
  });

  it('los vectores dan cada causa de cierre y de detención y las omisiones del backtest y de shadow', () => {
    const seen = seenIn(tickCases);
    for (const expected of [
      'entrar:entry_rule',
      'salir:exit_rule',
      'liquidar:exit_rule',
      'liquidar:expiry',
      'liquidar:stop_loss',
      'liquidar:max_duration',
      'liquidar:stop_out',
      'liquidar:take_profit',
      'liquidar:window_close',
      'detener:connection_lost',
      'detener:data_stale',
      'detener:drift',
      'detener:event_gap_unresolved',
      'detener:health_not_healthy',
      'detener:integrity_incident',
      'detener:log_not_derivable',
      'detener:max_drawdown',
      'detener:owner_pause',
      'detener:pending_continuity',
      'detener:profile_mismatch',
      'detener:schema_incompatible',
      'reanudar:data_policy_met',
      'reanudar:owner_resume',
      'omitir:candle_incomplete',
      'omitir:contract_not_offered',
      'omitir:engine_unavailable',
      'omitir:market_closed',
      'omitir:max_entries_per_day',
      'omitir:min_seconds_between_entries',
      'omitir:schedule_unknown',
      'omitir:signal_pending',
      'omitir:signal_expired',
      'omitir:stop_loss_below_minimum',
      'omitir:take_profit_below_minimum',
      'omitir:window_closing',
    ]) {
      expect(seen).toContain(expected);
    }
  });
});

describe('evaluador: lo que rechaza', () => {
  const vector = at(cases, 0);
  const execution: EvaluatorExecution = { costScale: '1', latencyMs: 1000 };
  const start = (): EvaluatorState => initialEvaluatorState(vector.definition, execution);

  it('rechaza una definición inválida y unos supuestos fuera de rango', () => {
    expect(() =>
      initialEvaluatorState({ ...vector.definition, indicators: [] }, execution),
    ).toThrow(/no es válida/u);
    expect(() =>
      initialEvaluatorState(vector.definition, { costScale: '1', latencyMs: 5001 }),
    ).toThrow(RangeError);
    expect(() =>
      initialEvaluatorState(vector.definition, {
        costScale: '3' as EvaluatorExecution['costScale'],
        latencyMs: 0,
      }),
    ).toThrow(RangeError);
  });

  it('rechaza un evento anterior al último, un tick anterior al último usado y el estado de otra estrategia', () => {
    const first = toEvent(vector.definition, at(vector.events, 4));
    const state = evaluate(vector.definition, start(), first).state;
    expect(() =>
      evaluate(vector.definition, state, { instantMs: first.instantMs - 1, kind: 'time' }),
    ).toThrow(RangeError);
    const tick = first as Extract<EvaluatorEvent, { kind: 'tick' }>;
    expect(() =>
      evaluate(vector.definition, state, {
        ...tick,
        tick: { ...tick.tick, sourceTimeMs: tick.tick.sourceTimeMs - 1 },
      }),
    ).toThrow(RangeError);
    const other = { ...vector.definition, description: 'Otra versión.' };
    expect(() => evaluate(other, state, { instantMs: first.instantMs, kind: 'time' })).toThrow(
      TypeError,
    );
    expect(() =>
      evaluate(
        vector.definition,
        { ...state, version: 'strategy-evaluator-9.9.9' as typeof STRATEGY_EVALUATOR_VERSION },
        {
          instantMs: first.instantMs,
          kind: 'time',
        },
      ),
    ).toThrow(RangeError);
  });

  it('una estrategia sobre ticks no recibe velas de Deriv', () => {
    const candle = at(candleCases, 0);
    const event = toEvent(candle.definition, at(candle.events, 3));
    expect(() => evaluate(vector.definition, start(), event)).toThrow(/velas de Deriv/u);
  });

  it('no modifica el estado que recibe', () => {
    let state = start();
    for (const raw of vector.events) {
      const frozen = JSON.stringify(state);
      const next = evaluate(vector.definition, state, toEvent(vector.definition, raw)).state;
      expect(JSON.stringify(state)).toBe(frozen);
      state = next;
    }
  });

  it('sin decisiones antes de abrir la ventana ni después de cerrarla', () => {
    let state = start();
    const before = vector.events.slice(0, 5);
    for (const raw of before) {
      expect(evaluate(vector.definition, state, toEvent(vector.definition, raw)).decisions).toEqual(
        [],
      );
      state = evaluate(vector.definition, state, toEvent(vector.definition, raw)).state;
    }
    for (const raw of vector.events.slice(5)) {
      state = evaluate(vector.definition, state, toEvent(vector.definition, raw)).state;
    }
    const later = toEvent(vector.definition, {
      ...at(vector.events, 6),
      instant_ms: 1767571300000,
      source_time_ms: 1767571300000,
    });
    expect(evaluate(vector.definition, state, later).decisions).toEqual([]);
    expect(nextDeadline(vector.definition, state)).toBeNull();
  });
});

describe('evaluador con velas de Deriv: lo que rechaza', () => {
  const vector = at(candleCases, 0);
  const aggregated = at(
    candleCases.filter((item) => item.definition.market.timeframe === '5m'),
    0,
  );
  const execution: EvaluatorExecution = { costScale: '1', latencyMs: 1000 };
  const start = (item: VectorCase = vector): EvaluatorState =>
    initialEvaluatorState(item.definition, execution);
  const first = toEvent(vector.definition, at(vector.events, 3)) as Extract<
    EvaluatorEvent,
    { kind: 'deriv_candle' }
  >;
  const candle = present(first.candle);

  it('sin salud ni eventos de shadow, y la ventana se cierra', () => {
    const instantMs = first.instantMs;
    for (const event of [
      {
        health: {
          failure: null,
          openConditionTypes: [],
          pendingContinuity: false,
          serviceHealth: 'healthy',
        },
        instantMs,
        kind: 'health',
      },
      { instantMs, kind: 'resume' },
      { cause: 'owner_pause', instantMs, kind: 'pause' },
      { cause: 'integrity_incident', instantMs, kind: 'integrity' },
      { instantMs, kind: 'engine_unavailable', untilMs: instantMs + 1 },
      toEvent(at(tickCases, 0).definition, at(at(tickCases, 0).events, 4)),
    ] as EvaluatorEvent[]) {
      expect(() => evaluate(vector.definition, start(), event)).toThrow(/velas de Deriv/u);
    }
    expect(() =>
      evaluate(vector.definition, start(), { instantMs, kind: 'window_open', windowToMs: null }),
    ).toThrow(/no van a shadow/u);
  });

  it('una vela que no es de 1 minuto, no llega en su fin, se solapa o tiene mal sus precios', () => {
    const bad =
      (change: Partial<typeof candle>, instantMs = first.instantMs) =>
      () =>
        evaluate(vector.definition, start(), {
          ...first,
          candle: { ...candle, ...change },
          instantMs,
        });
    expect(bad({}, first.instantMs + 1)).toThrow(RangeError);
    expect(bad({ startMs: candle.startMs + 1 })).toThrow(RangeError);
    expect(bad({ high: '1999' })).toThrow(RangeError);
    expect(bad({ low: '2001' })).toThrow(RangeError);
    expect(bad({ low: '0' })).toThrow(RangeError);
    const after = evaluate(vector.definition, start(), first).state;
    expect(() => evaluate(vector.definition, after, first)).toThrow(/sin solaparse/u);
    expect(() =>
      evaluate(vector.definition, after, { ...first, candle: null, closedCandle: null }),
    ).toThrow(RangeError);
    expect(() =>
      evaluate(vector.definition, after, {
        ...first,
        closedCandle: { ...candle, incomplete: false },
      }),
    ).toThrow(RangeError);
  });

  it('un agregado de otra temporalidad, que no cierra en su fin o sin ninguna vela antes', () => {
    const closing = toEvent(
      aggregated.definition,
      at(
        aggregated.events.filter(
          (item) => item.kind === 'deriv_candle' && item['closed_candle'] !== null,
        ),
        0,
      ),
    ) as Extract<EvaluatorEvent, { kind: 'deriv_candle' }>;
    const closed = present(closing.closedCandle);
    const state = start(aggregated);
    expect(() =>
      evaluate(aggregated.definition, state, {
        ...closing,
        closedCandle: { ...closed, startMs: closed.startMs + 60_000 },
      }),
    ).toThrow(RangeError);
    expect(() =>
      evaluate(aggregated.definition, state, {
        ...closing,
        candle: null,
        instantMs: closing.instantMs + 1,
      }),
    ).toThrow(/cierra en su fin/u);
    expect(() => evaluate(aggregated.definition, state, { ...closing, candle: null })).toThrow(
      /alguna de sus velas/u,
    );
    // Con solo la vela de un agregado anterior, el siguiente no tiene ninguna suya.
    const after = evaluate(aggregated.definition, state, closing).state;
    expect(() =>
      evaluate(aggregated.definition, after, {
        ...closing,
        candle: null,
        closedCandle: {
          ...closed,
          endMs: closed.endMs + 300_000,
          startMs: closed.startMs + 300_000,
        },
        instantMs: closing.instantMs + 300_000,
      }),
    ).toThrow(/alguna de sus velas/u);
  });
});

describe('posición con velas de Deriv: la liquidación al cerrar la ventana', () => {
  const candle = (open: string, close: string, startMs: number) => ({
    close,
    endMs: startMs + 60_000,
    high: open > close ? open : close,
    low: open < close ? open : close,
    open,
    startMs,
  });

  it('un multiplicador, con el cierre de su última vela y window_close', () => {
    const opened = openCandlePosition({
      contract: {
        contract_type: 'MULTUP',
        max_duration_ms: 3_600_000,
        multiplier: 100,
        stop_loss: null,
        take_profit: null,
      },
      costs: { commission: '0.2' },
      entryOpen: '2000',
      entryStartMs: 0,
      stake: '10',
    });
    expect(() => liquidateCandlePosition(opened, 60_000)).toThrow(/vela de entrada/u);
    const later = stepCandlePosition(opened, candle('2000', '2002', 0)).state;
    expect(liquidateCandlePosition(later, 60_000).close).toEqual({
      cause: 'window_close',
      exitPrice: '2002',
      exitTimeMs: 60_000,
      resultCents: 80,
    });
  });

  it('un sube/baja, con el cierre de su última vela: expiry si ya venció', () => {
    const opened = openCandlePosition({
      contract: { contract_type: 'PUT', duration: { duration: 5, duration_unit: 'm' } },
      costs: { payout: '17.5' },
      entryOpen: '2000',
      entryStartMs: 0,
      stake: '10',
    });
    const later = stepCandlePosition(opened, candle('2000', '1999', 0)).state;
    expect(liquidateCandlePosition(later, 300_000).close).toMatchObject({
      cause: 'expiry',
      exitPrice: '1999',
      resultCents: 750,
      won: true,
    });
    expect(liquidateCandlePosition(later, 299_999).close).toMatchObject({
      cause: 'window_close',
      won: true,
    });
    const ticks = openTickPosition({
      contract: { contract_type: 'PUT', duration: { duration: 5, duration_unit: 'm' } },
      costs: { payout: '17.5' },
      entry: { fromRecovery: false, price: '2000', sourceTimeMs: 0 },
      latencyMs: 0,
      purchaseMs: 0,
      stake: '10',
    }).state;
    expect(() => liquidateCandlePosition(ticks, 300_000)).toThrow(/ticks/u);
  });

  it('un sube/baja vence a su duración desde la compra, y su vela de entrada empieza antes', () => {
    const input = {
      contract: { contract_type: 'CALL', duration: { duration: 5, duration_unit: 'm' } },
      costs: { payout: '17.5' },
      entryOpen: '2000',
      stake: '10',
    } as const;
    expect(openCandlePosition({ ...input, entryStartMs: 60_000, purchaseMs: 0 })).toMatchObject({
      entryTimeMs: 60_000,
      expiryMs: 300_000,
    });
    expect(openCandlePosition({ ...input, entryStartMs: 60_000 })).toMatchObject({
      expiryMs: 360_000,
    });
    expect(() => openCandlePosition({ ...input, entryStartMs: 300_000, purchaseMs: 0 })).toThrow(
      /antes del vencimiento/u,
    );
    expect(() => openCandlePosition({ ...input, entryStartMs: 0, purchaseMs: 60_000 })).toThrow(
      /en la compra o después/u,
    );
  });
});

describe('posición: la liquidación al cerrar la ventana y la falta del motor', () => {
  const multiplier = {
    contract_type: 'MULTUP',
    max_duration_ms: 1000,
    multiplier: 100,
    stop_loss: null,
    take_profit: null,
  } as const;
  const entry = { fromRecovery: false, price: '1000', sourceTimeMs: 2000 };
  const tick = (price: string, sourceTimeMs: number) => ({
    fromRecovery: false,
    price,
    sourceTimeMs,
  });

  it('un multiplicador se liquida con su último tick y window_close', () => {
    const opened = openTickPosition({
      contract: multiplier,
      costs: { commission: '0.36' },
      entry,
      latencyMs: 0,
      purchaseMs: 2000,
      stake: '10',
    }).state;
    const later = stepTickPosition(opened, tick('1001', 2500)).state;
    expect(liquidateTickPosition(later, 9000).close).toEqual({
      cause: 'window_close',
      exitPrice: '1001',
      exitTimeMs: 2500,
      resultCents: 64,
    });
  });

  it('un sube/baja de tiempo sale con el tick a su vencimiento o antes: expiry si ya venció', () => {
    const call = { contract_type: 'CALL', duration: { duration: 15, duration_unit: 's' } } as const;
    const opened = openTickPosition({
      contract: call,
      costs: { payout: '19.5' },
      entry,
      latencyMs: 0,
      purchaseMs: 2000,
      stake: '10',
    }).state;
    const atExpiry = stepTickPosition(opened, tick('1000.5', 17000)).state;
    expect(liquidateTickPosition(atExpiry, 17000).close).toMatchObject({
      cause: 'expiry',
      exitPrice: '1000.5',
      won: true,
    });
    expect(liquidateTickPosition(atExpiry, 16999).close).toMatchObject({
      cause: 'window_close',
      exitPrice: '1000.5',
    });
  });

  it('la falta del motor retrasa el tiempo máximo hasta su vuelta más la latencia', () => {
    const opened = openTickPosition({
      contract: multiplier,
      costs: { commission: '0.36' },
      entry,
      latencyMs: 500,
      purchaseMs: 2000,
      stake: '10',
    }).state;
    const deferred = deferTickSales(opened, 6000);
    // Sin la falta, cerraría a las 3,5 s (entrada, tiempo máximo y latencia).
    expect(stepTickPosition(opened, tick('1000', 3500)).close?.cause).toBe('max_duration');
    expect(stepTickPosition(deferred, tick('1000', 6499)).close).toBeNull();
    expect(stepTickPosition(deferred, tick('1000', 6500)).close?.cause).toBe('max_duration');
    // Una falta más corta no adelanta la vuelta ya fijada.
    expect(deferTickSales(deferred, 4000)).toEqual(deferred);
  });
});
