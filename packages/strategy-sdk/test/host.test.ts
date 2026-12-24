import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import type { StrategyDefinition } from '@buoh/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  advanceHost,
  EQUIVALENT_PUBLICATION_PROFILES,
  equivalentPublicationProfile,
  hostRecordApplies,
  hostStep,
  initialHostState,
  mergeHostInputs,
  missingScheduleDays,
  prepareHost,
  STRATEGY_HOST_VERSION,
  type EvaluatorCandle,
  type EvaluatorEvent,
  type HostConfig,
  type HostInput,
  type HostItem,
  type HostState,
} from '../src/index.js';

// Vectores compartidos con el motor de investigación (ADR-0024 §11). Las entradas y los eventos
// esperados se escribieron a mano desde ADR-0024 §3 y §4 y la precisión del PR 4a en §12, no desde
// este paquete.
const root = new URL('../../../test-vectors/strategy-host/v1/', import.meta.url);
const read = (name: string): Buffer => readFileSync(new URL(name, root));

type Json = Record<string, unknown>;

interface VectorConfig {
  indicators_from_ms: number;
  window_from_ms: number;
  window_to_ms: number | null;
  latency_ms: number;
  cost_scale: '1' | '1.5' | '2';
  history_profile: boolean;
}

interface VectorCase {
  name: string;
  definition: StrategyDefinition;
  config: VectorConfig;
  sources: Json[][];
  until_ms: number;
  expected: Json[];
}

const PROFILES: Record<string, { id: string; sha256: string }> = {
  history: { id: 'deriv_options-history-v1', sha256: 'ab'.repeat(32) },
  other: { id: 'deriv_options-measurement-v1', sha256: 'cd'.repeat(32) },
};

function profileOf(definition: StrategyDefinition, label: string): { id: string; sha256: string } {
  if (label === 'declared') {
    return {
      id: definition.market.quality_profile_id,
      sha256: definition.market.quality_profile_sha256,
    };
  }
  const profile = PROFILES[label];
  if (profile === undefined) {
    throw new Error(`Perfil desconocido: ${label}`);
  }
  return profile;
}

function labelOf(definition: StrategyDefinition, id: string): string {
  if (id === definition.market.quality_profile_id) {
    return 'declared';
  }
  return Object.entries(PROFILES).find(([, value]) => value.id === id)?.[0] ?? 'unknown';
}

function configOf(vector: VectorCase): HostConfig {
  const config = vector.config;
  return {
    execution: { costScale: config.cost_scale, latencyMs: config.latency_ms },
    historyProfile: config.history_profile ? (PROFILES['history'] ?? null) : null,
    indicatorsFromMs: config.indicators_from_ms,
    windowFromMs: config.window_from_ms,
    windowToMs: config.window_to_ms,
  };
}

/** Cada registro del vector, con la forma de `HostInput` (README de los vectores). */
function toInput(definition: StrategyDefinition, raw: Json): HostInput {
  // Cada campo tiene el tipo que pide `HostInput`; los vectores lo fijan.
  const field = (name: string): never => raw[name] as never;
  const symbol = (raw['symbol'] as string | undefined) ?? definition.market.symbol;
  switch (raw['kind']) {
    case 'view_tick':
      return {
        afterUnrecorded: field('after_unrecorded'),
        instantMs: field('instant_ms'),
        kind: 'view_tick',
        origin: field('origin'),
        place: { logNumber: field('log'), observationId: field('id'), sequence: symbol },
        price: field('price'),
        profile: profileOf(definition, field('profile')),
        sourceTimeMs: field('source_time_ms'),
        symbol,
      };
    case 'history_tick':
      return {
        kind: 'history_tick',
        place: { logNumber: 1, observationId: field('id'), sequence: 'lotes_historia_r_100' },
        price: field('price'),
        profile: profileOf(definition, field('profile')),
        sourceTimeMs: field('source_time_ms'),
        symbol,
      };
    case 'unrecorded':
      return { fromMs: field('from_ms'), kind: 'unrecorded', symbol, toMs: field('to_ms') };
    case 'health':
      return {
        health: {
          failure: null,
          openConditionTypes: field('open_condition_types'),
          pendingContinuity: field('pending_continuity'),
          serviceHealth: field('service_health'),
        },
        instantMs: field('instant_ms'),
        kind: 'health',
      };
    case 'deriv_candle': {
      const history = raw['history'] === true;
      return {
        close: field('close'),
        high: field('high'),
        history,
        kind: 'deriv_candle',
        low: field('low'),
        open: field('open'),
        place: {
          logNumber: 1,
          observationId: field('id'),
          sequence: history ? 'lotes_historia_velas' : 'lotes_velas',
        },
        profile: profileOf(definition, field('profile')),
        startMs: field('start_ms'),
        symbol,
      };
    }
    case 'session':
      return {
        date: field('date'),
        intervals: (field('intervals') as [number, number][]).map(([fromMs, toMs]) => ({
          fromMs,
          toMs,
        })),
        kind: 'session',
        receivedAtMs: field('received_ms'),
        symbol,
      };
    case 'offer':
      return { kind: 'offer', offers: field('offers'), receivedAtMs: field('received_ms'), symbol };
    case 'quote': {
      const contract = raw['contract'] as Json;
      const duration = contract['duration'] as {
        duration: number;
        duration_unit: 't' | 's' | 'm';
      } | null;
      return {
        amount: field('amount'),
        contract:
          contract['category'] === 'multiplier'
            ? {
                category: 'multiplier',
                contractType: contract['contract_type'] as never,
                multiplier: contract['multiplier'] as string,
              }
            : {
                category: 'callput',
                contractType: contract['contract_type'] as never,
                duration: {
                  duration: duration?.duration ?? 0,
                  durationUnit: duration?.duration_unit ?? 't',
                },
              },
        kind: 'quote',
        place: { logNumber: 1, observationId: field('id'), sequence: 'lotes_cotizaciones' },
        receivedAtMs: field('received_ms'),
        stake: field('stake'),
        symbol,
      };
    }
    case 'rejection':
      return {
        contractType: field('contract_type'),
        kind: 'rejection',
        multiplier: field('multiplier'),
        receivedAtMs: field('received_ms'),
        symbol,
      };
    default:
      throw new Error(`Registro desconocido: ${String(raw['kind'])}`);
  }
}

function projectCandle(candle: EvaluatorCandle | null): Json | null {
  return candle === null
    ? null
    : {
        close: candle.close,
        end_ms: candle.endMs,
        high: candle.high,
        incomplete: candle.incomplete,
        low: candle.low,
        open: candle.open,
        start_ms: candle.startMs,
      };
}

/** La proyección de cada evento que fijan los vectores (README de los vectores). */
function project(definition: StrategyDefinition, event: EvaluatorEvent): Json {
  const out: Json = { instant_ms: event.instantMs, kind: event.kind };
  switch (event.kind) {
    case 'tick':
      return {
        ...out,
        after_unrecorded: event.tick.afterUnrecorded,
        candle: projectCandle(event.closedCandle),
        equivalent: event.profile.equivalent,
        id: event.tick.place.observationId,
        log: event.tick.place.logNumber,
        origin: event.tick.origin,
        price: event.tick.price,
        profile: labelOf(definition, event.profile.id),
        source_time_ms: event.tick.sourceTimeMs,
      };
    case 'deriv_candle':
      return {
        ...out,
        candle:
          event.candle === null
            ? null
            : {
                after_unrecorded: event.candle.afterUnrecorded,
                close: event.candle.close,
                end_ms: event.candle.endMs,
                high: event.candle.high,
                id: event.candle.place.observationId,
                low: event.candle.low,
                open: event.candle.open,
                start_ms: event.candle.startMs,
              },
        closed_candle: projectCandle(event.closedCandle),
        equivalent: event.profile.equivalent,
        profile: labelOf(definition, event.profile.id),
      };
    case 'health':
      return {
        ...out,
        open_condition_types: event.health.openConditionTypes,
        pending_continuity: event.health.pendingContinuity,
        service_health: event.health.serviceHealth,
      };
    case 'schedule':
      return {
        ...out,
        date: event.date,
        intervals: event.intervals.map(({ fromMs, toMs }) => [fromMs, toMs]),
      };
    case 'offer':
      return { ...out, basis: event.basis, offered: event.offered };
    case 'quote':
      return {
        ...out,
        amount: event.quote.amount,
        basis: event.quote.basis,
        received_ms: event.quote.ref.receivedAtMs,
        ref: event.quote.ref.observationId,
      };
    case 'window_open':
      return { ...out, window_to_ms: event.windowToMs };
    case 'time':
    case 'window_close':
    case 'resume':
    case 'pause':
    case 'integrity':
    case 'engine_unavailable':
      return out;
  }
}

function prepare(vector: VectorCase): HostState {
  const definition = vector.definition;
  const records = vector.sources.slice(1).flat();
  const prelude = prepareHost(
    definition,
    records.map((raw) => toInput(definition, raw)),
  );
  return initialHostState(definition, configOf(vector), prelude);
}

function items(vector: VectorCase): HostItem[] {
  const definition = vector.definition;
  return [
    ...mergeHostInputs(
      vector.sources.map((source) => source.map((raw) => toInput(definition, raw))),
    ),
  ];
}

function run(vector: VectorCase, roundTrip = false): Json[] {
  const definition = vector.definition;
  let state = prepare(vector);
  const events: Json[] = [];
  for (const item of items(vector)) {
    if (roundTrip) {
      state = JSON.parse(JSON.stringify(state)) as HostState;
    }
    const step = hostStep(definition, state, item);
    state = step.state;
    events.push(...step.events.map((event) => project(definition, event)));
  }
  const last = advanceHost(definition, state, vector.until_ms);
  events.push(...last.events.map((event) => project(definition, event)));
  return events;
}

const cases = JSON.parse(read('host.json').toString('utf8')) as VectorCase[];

describe('vectores strategy-host/v1', () => {
  beforeEach(() => {
    // Sin reloj real, red ni azar (F1-VECTOR-001).
    vi.spyOn(Date, 'now').mockImplementation(() => {
      throw new Error('El anfitrión no lee el reloj.');
    });
    vi.spyOn(Math, 'random').mockImplementation(() => {
      throw new Error('El anfitrión no usa azar.');
    });
    vi.stubGlobal('fetch', () => {
      throw new Error('El anfitrión no usa la red.');
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('el manifiesto fija el tamaño y el SHA-256 de cada archivo', () => {
    const manifest = JSON.parse(read('manifest.json').toString('utf8')) as {
      files: { bytes: number; path: string; sha256: string }[];
      strategy_host_version: string;
    };
    expect(manifest.strategy_host_version).toBe(STRATEGY_HOST_VERSION);
    expect(manifest.files.map((file) => file.path)).toEqual(['host.json', 'profiles.json']);
    for (const file of manifest.files) {
      const bytes = read(file.path);
      expect(bytes.length).toBe(file.bytes);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(file.sha256);
    }
  });

  it.each(cases.map((vector) => [vector.name, vector] as const))('%s', (_name, vector) => {
    expect(run(vector)).toEqual(vector.expected);
  });

  it('el estado es JSON: guardarlo y seguir da los mismos eventos', () => {
    for (const vector of cases) {
      expect(run(vector, true)).toEqual(vector.expected);
    }
  });
});

interface ProfileVectors {
  readonly groups: readonly (readonly { readonly id: string; readonly sha256: string }[])[];
  readonly cases: readonly {
    readonly name: string;
    readonly declared: { readonly id: string; readonly sha256: string };
    readonly profile: { readonly id: string; readonly sha256: string };
    readonly equivalent: boolean;
  }[];
}

const profileVectors = JSON.parse(read('profiles.json').toString('utf8')) as ProfileVectors;

describe('los perfiles de publicación equivalentes (ADR-0031 §6)', () => {
  it('la tabla es la de los vectores', () => {
    expect(EQUIVALENT_PUBLICATION_PROFILES).toEqual(profileVectors.groups);
  });

  it.each(profileVectors.cases.map((item) => [item.name, item] as const))('%s', (_name, item) => {
    expect(equivalentPublicationProfile(item.profile, item.declared)).toBe(item.equivalent);
  });
});

describe('el anfitrión', () => {
  const vector = cases.find((item) => item.name === 'historia_y_captura');
  if (vector === undefined) {
    throw new Error('Falta el vector historia_y_captura.');
  }
  const definition = vector.definition;

  it('une las fuentes por su instante y su lugar, y su reloj no retrocede', () => {
    const merged = [
      ...mergeHostInputs([
        [
          toInput(definition, {
            after_unrecorded: false,
            id: 'a',
            instant_ms: 2000,
            kind: 'view_tick',
            log: 1,
            origin: 'stream',
            price: '1',
            profile: 'declared',
            source_time_ms: 2000,
          }),
          toInput(definition, {
            after_unrecorded: false,
            id: 'b',
            instant_ms: 1000,
            kind: 'view_tick',
            log: 1,
            origin: 'stream',
            price: '1',
            profile: 'declared',
            source_time_ms: 2001,
          }),
        ],
        [
          toInput(definition, {
            date: '1970-01-01',
            intervals: [],
            kind: 'session',
            received_ms: 2000,
          }),
        ],
        [
          toInput(definition, {
            amount: '0.36',
            contract: { category: 'multiplier', contract_type: 'MULTUP', multiplier: '100' },
            id: 'q',
            kind: 'quote',
            received_ms: 1500,
            stake: '10',
          }),
        ],
      ]),
    ];
    expect(merged.map((item) => [item.input.kind, item.instantMs])).toEqual([
      ['quote', 1500],
      ['session', 2000],
      ['view_tick', 2000],
      ['view_tick', 2000],
    ]);
  });

  it('un registro con un instante anterior al último lleva el del último (ADR-0024 §3)', () => {
    const later = items(vector).at(-1);
    if (later === undefined) {
      throw new Error('Faltan registros.');
    }
    const state = hostStep(definition, prepare(vector), later).state;
    const early = toInput(definition, {
      after_unrecorded: false,
      id: 'early',
      instant_ms: later.instantMs - 6000,
      kind: 'view_tick',
      log: 2,
      origin: 'stream',
      price: '107',
      profile: 'declared',
      source_time_ms: later.instantMs + 500,
    });
    const step = hostStep(definition, state, { input: early, instantMs: later.instantMs - 6000 });
    expect(step.events.map((event) => [event.kind, event.instantMs])).toEqual([
      ['tick', later.instantMs],
    ]);
  });

  it('en shadow, tras el plazo que da el reloj del motor, admite registros con su instante', () => {
    const shadow = cases.find((item) => item.name === 'shadow_sin_cierre');
    if (shadow === undefined) {
      throw new Error('Falta el vector shadow_sin_cierre.');
    }
    const t0 = 1767571200000;
    let state = prepare(shadow);
    for (const item of items(shadow).filter((entry) => entry.instantMs <= t0 + 2000)) {
      state = hostStep(shadow.definition, state, item).state;
    }
    const advanced = advanceHost(shadow.definition, state, t0 + 7001);
    expect(advanced.events.map((event) => [event.kind, event.instantMs])).toEqual([
      ['time', t0 + 7001],
    ]);
    // ADR-0026 §3: un tick ya recibido que se ve después del plazo lleva el instante del plazo, y un
    // registro de los lotes, el del último evento aplicado, aunque su lugar en el orden de §3 vaya
    // antes.
    const tick = toInput(shadow.definition, {
      after_unrecorded: false,
      id: 'late',
      instant_ms: t0 + 6950,
      kind: 'view_tick',
      log: 1,
      origin: 'stream',
      price: '101',
      profile: 'declared',
      source_time_ms: t0 + 6900,
    });
    const afterTick = hostStep(shadow.definition, advanced.state, {
      input: tick,
      instantMs: t0 + 6950,
    });
    expect(afterTick.events.map((event) => [event.kind, event.instantMs])).toEqual([
      ['tick', t0 + 7001],
    ]);
    const record = toInput(shadow.definition, {
      date: '2026-01-06',
      intervals: [],
      kind: 'session',
      received_ms: t0 + 7001,
    });
    expect(() =>
      hostStep(shadow.definition, afterTick.state, {
        input: record,
        instantMs: t0 + 7001,
      }),
    ).not.toThrow();
    expect(() => advanceHost(shadow.definition, afterTick.state, t0 + 7000)).toThrow(RangeError);
  });

  it('un tick de la captura con el perfil v2 equivalente al v1 declarado lo es (ADR-0031 §6)', () => {
    const [v1, v2] = profileVectors.groups[0] ?? [];
    if (v1 === undefined || v2 === undefined) {
      throw new Error('Falta el grupo de R_100.');
    }
    const declared: StrategyDefinition = {
      ...definition,
      market: {
        ...definition.market,
        quality_profile_id: v1.id,
        quality_profile_sha256: v1.sha256,
      },
    };
    for (const [profile, equivalent] of [
      [v2, true],
      [v1, false],
      [{ id: v2.id, sha256: 'ef'.repeat(32) }, false],
    ] as const) {
      let state = prepare({ ...vector, definition: declared });
      const events: EvaluatorEvent[] = [];
      const inputs = (vector.sources[0] ?? []).map((raw) => {
        const input = toInput(declared, raw);
        return input.kind === 'view_tick' ? { ...input, profile } : input;
      });
      for (const item of mergeHostInputs([inputs])) {
        const step = hostStep(declared, state, item);
        state = step.state;
        events.push(...step.events);
      }
      const ticks = events.filter(
        (event) => event.kind === 'tick' && event.tick.origin !== 'history_download',
      );
      expect(ticks.length).toBeGreaterThan(0);
      for (const event of ticks) {
        expect(event.kind === 'tick' && event.profile).toEqual({ ...profile, equivalent });
      }
    }
  });

  it('un tick de la historia con otro perfil no es equivalente', () => {
    let state = prepare(vector);
    const events: EvaluatorEvent[] = [];
    for (const item of mergeHostInputs([
      [
        toInput(definition, {
          id: 'x',
          kind: 'history_tick',
          price: '1',
          profile: 'other',
          source_time_ms: vector.config.indicators_from_ms + 1,
        }),
      ],
    ])) {
      const step = hostStep(definition, state, item);
      state = step.state;
      events.push(...step.events);
    }
    const tick = events.find((event) => event.kind === 'tick');
    expect(tick?.kind === 'tick' && tick.profile.equivalent).toBe(false);
  });

  it('cuenta los días sin horario antes del paso de los lotes', () => {
    const day = 86_400_000;
    const prelude = prepareHost(definition, [
      toInput(definition, {
        date: '1970-01-01',
        intervals: [],
        kind: 'session',
        received_ms: 9 * day,
      }),
      toInput(definition, {
        date: '1970-01-03',
        intervals: [],
        kind: 'session',
        received_ms: 9 * day,
      }),
      toInput(definition, {
        date: '1970-01-05',
        intervals: [],
        kind: 'session',
        received_ms: 3 * day,
      }),
    ]);
    expect(prelude.receiptFromDay).toBe(4);
    expect(prelude.sessions.map((item) => item.date)).toEqual(['1970-01-01', '1970-01-03']);
    expect(missingScheduleDays(prelude, 0, 6 * day)).toEqual(['1970-01-02', '1970-01-04']);
    expect(missingScheduleDays(prelude, 2 * day, 3 * day)).toEqual([]);
  });

  it('solo los registros de los lotes de su mercado y de su contrato le tocan (precisión del PR 3a de ADR-0026 §13)', () => {
    const symbol = definition.market.symbol;
    const contract = definition.contract;
    if (!('multiplier' in contract)) {
      throw new Error('El vector es de un multiplicador.');
    }
    const place = {
      logNumber: 1,
      observationId: '019b76da-a800-7000-8000-000000000001',
      sequence: 'lotes_cotizaciones',
    };
    const quote = (multiplier: string, stake: string = definition.position.stake): HostInput => ({
      amount: '0.36',
      contract: { category: 'multiplier', contractType: contract.contract_type, multiplier },
      kind: 'quote',
      place,
      receivedAtMs: 0,
      stake,
      symbol,
    });
    const own = String(contract.multiplier);
    expect(hostRecordApplies(definition, quote(own))).toBe(true);
    expect(hostRecordApplies(definition, quote('400'))).toBe(false);
    expect(hostRecordApplies(definition, quote(own, '20'))).toBe(false);
    expect(
      hostRecordApplies(definition, {
        date: '1970-01-01',
        intervals: [],
        kind: 'session',
        receivedAtMs: 0,
        symbol,
      }),
    ).toBe(true);
    expect(
      hostRecordApplies(definition, {
        date: '1970-01-01',
        intervals: [],
        kind: 'session',
        receivedAtMs: 0,
        symbol: 'OTRO',
      }),
    ).toBe(false);
    expect(
      hostRecordApplies(definition, { kind: 'offer', offers: [], receivedAtMs: 0, symbol }),
    ).toBe(true);
    expect(
      hostRecordApplies(definition, {
        contractType: contract.contract_type,
        kind: 'rejection',
        multiplier: own,
        receivedAtMs: 0,
        symbol,
      }),
    ).toBe(true);
    expect(
      hostRecordApplies(definition, {
        health: {
          failure: null,
          openConditionTypes: [],
          pendingContinuity: false,
          serviceHealth: 'healthy',
        },
        instantMs: 0,
        kind: 'health',
      }),
    ).toBe(false);
  });

  it('con velas de Deriv, la ventana se cierra', () => {
    const candles = cases.find((item) => item.name === 'velas_de_deriv_5m');
    if (candles === undefined) {
      throw new Error('Falta el vector de velas.');
    }
    const state = initialHostState(
      candles.definition,
      { ...configOf(candles), windowToMs: null },
      prepareHost(candles.definition, []),
    );
    expect(() => advanceHost(candles.definition, state, 0)).toThrow(RangeError);
  });
});
