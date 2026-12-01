import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

import {
  BACKTEST_VERSIONS,
  backtestResultSchema,
  deriveStrategyVersionId,
  type BacktestSpec,
  type StrategyDefinition,
} from '@buoh/contracts';
import { mergeHostInputs, prepareHost, type HostInput } from '@buoh/strategy-sdk';
import { describe, expect, it } from 'vitest';

import { MemoryResultStore } from '../src/index.js';
import { SpecRun, type BacktestEnvironment } from '../src/run.js';

// Vectores compartidos con el motor de investigación (ADR-0024 §11): las filas de las decisiones y
// de las posiciones, las métricas y los supuestos de cada caso. Las entradas tienen la forma de los
// vectores del anfitrión; lo esperado se escribió a mano desde ADR-0024 §10, la precisión del PR 4c
// en §12 y las decisiones de los vectores del evaluador, no desde este paquete.
const root = new URL('../../../test-vectors/backtest/v1/', import.meta.url);
const read = (name: string): Buffer => readFileSync(new URL(name, root));

type Json = Record<string, unknown>;

interface VectorCase {
  name: string;
  description: string;
  definition: StrategyDefinition;
  config: {
    indicators_from_ms: number;
    window_from_ms: number;
    window_to_ms: number;
    latency_ms: number;
    cost_scale: '1' | '1.5' | '2';
    history_profile: boolean;
  };
  sources: Json[][];
  expected: {
    decisions: Json[];
    positions: Json[];
    metrics: Json;
    assumptions: Json[];
  };
}

const ENVIRONMENT: BacktestEnvironment = {
  cpu_model: 'vector',
  node_version: 'v24.22.0',
  packages: [{ name: '@buoh/backtest', version: '0.0.0' }],
  runner: 'vps',
};
const HISTORY = { id: 'deriv_options-history-v1', sha256: 'ab'.repeat(32) };

function profileOf(definition: StrategyDefinition, label: string): { id: string; sha256: string } {
  if (label === 'declared') {
    return {
      id: definition.market.quality_profile_id,
      sha256: definition.market.quality_profile_sha256,
    };
  }
  if (label === 'history') {
    return HISTORY;
  }
  throw new Error(`Perfil desconocido: ${label}`);
}

/** Cada registro del vector, con la forma de `HostInput` (README de los vectores). */
function toInput(definition: StrategyDefinition, raw: Json): HostInput {
  const field = (name: string): never => raw[name] as never;
  const symbol = definition.market.symbol;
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
      return {
        amount: field('amount'),
        contract: {
          category: 'multiplier',
          contractType: contract['contract_type'] as never,
          multiplier: contract['multiplier'] as string,
        },
        kind: 'quote',
        place: { logNumber: 1, observationId: field('id'), sequence: 'lotes_cotizaciones' },
        receivedAtMs: field('received_ms'),
        stake: field('stake'),
        symbol,
      };
    }
    default:
      throw new Error(`Registro desconocido: ${String(raw['kind'])}`);
  }
}

const iso = (ms: number) => new Date(ms).toISOString();

function specOf(vector: VectorCase): BacktestSpec {
  const config = vector.config;
  return {
    execution: { cost_scale: config.cost_scale, latency_ms: config.latency_ms },
    indicators_from_utc: iso(config.indicators_from_ms),
    schema_version: '1.0.0',
    series: [{ dataset_ids: [`sha256:${'0'.repeat(64)}`], sequence: 'R_100' }],
    strategy_version_id: deriveStrategyVersionId(vector.definition),
    versions: { ...BACKTEST_VERSIONS },
    window_from_utc: iso(config.window_from_ms),
    window_to_utc: iso(config.window_to_ms),
  };
}

/** Corre el backtest de un caso sobre sus registros, como lo hace `runBacktests` con los datasets. */
async function runCase(vector: VectorCase) {
  const definition = vector.definition;
  const inputs = vector.sources.map((source) => source.map((raw) => toInput(definition, raw)));
  const store = new MemoryResultStore();
  const run = new SpecRun(
    {
      definition,
      historyProfile: vector.config.history_profile ? HISTORY : null,
      prelude: prepareHost(definition, inputs.slice(1).flat()),
      spec: specOf(vector),
    },
    store,
    ENVIRONMENT,
  );
  for (const item of mergeHostInputs(inputs)) {
    run.step(item);
  }
  run.end();
  const { result } = await run.finish(new Map());
  const rows = (partClass: 'decisions' | 'positions') =>
    result.parts
      .filter((part) => part.part_class === partClass)
      .flatMap((part) =>
        gunzipSync(store.objects.get(part.object_sha256) ?? new Uint8Array())
          .toString('utf8')
          .split('\n')
          .slice(0, -1)
          .map((line) => JSON.parse(line) as Json),
      );
  return { decisions: rows('decisions'), positions: rows('positions'), result };
}

const manifest = JSON.parse(read('manifest.json').toString('utf8')) as {
  files: { path: string; bytes: number; sha256: string }[];
};
const cases = JSON.parse(read('backtest.json').toString('utf8')) as VectorCase[];

describe('vectores backtest/v1 (ADR-0024 §11)', () => {
  it('cada archivo tiene el tamaño y el SHA-256 de su manifiesto', () => {
    for (const file of manifest.files) {
      const bytes = read(file.path);
      expect(bytes.byteLength).toBe(file.bytes);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(file.sha256);
    }
  });

  it.each(cases.map((vector) => [vector.name, vector] as const))('%s', async (_name, vector) => {
    const { decisions, positions, result } = await runCase(vector);
    expect(backtestResultSchema.safeParse(result).success).toBe(true);
    expect(result.status).toBe('completed');
    expect(decisions).toEqual(vector.expected.decisions);
    expect(positions).toEqual(vector.expected.positions);
    expect(result.metrics).toEqual(vector.expected.metrics);
    expect(result.assumptions).toEqual(vector.expected.assumptions);
  });

  it('los tres primeros casos, de la misma serie, en un mismo recorrido dan lo mismo que solos (§1)', async () => {
    // Los de la misma serie: los tres primeros comparten sus registros.
    const [first, ...rest] = cases.slice(0, 3);
    if (first === undefined) {
      throw new TypeError('Sin casos.');
    }
    const definition = first.definition;
    const inputs = first.sources.map((source) => source.map((raw) => toInput(definition, raw)));
    const prelude = prepareHost(definition, inputs.slice(1).flat());
    const store = new MemoryResultStore();
    const runs = [first, ...rest].map(
      (vector) =>
        new SpecRun(
          { definition, historyProfile: null, prelude, spec: specOf(vector) },
          store,
          ENVIRONMENT,
        ),
    );
    for (const item of mergeHostInputs(inputs)) {
      for (const run of runs) {
        run.step(item);
      }
    }
    for (const [index, run] of runs.entries()) {
      run.end();
      const { result } = await run.finish(new Map());
      const alone = await runCase(cases[index] ?? first);
      expect(result).toEqual(alone.result);
    }
  });
});
