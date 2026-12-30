import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  BACKTEST_VERSIONS,
  CONTROLS_FAILING_APPROVED,
  deriveStrategyVersionId,
  researchCandidateFreezeSchema,
  type BacktestSpec,
  type StrategyDefinition,
} from '@buoh/contracts';
import { mergeHostInputs, prepareHost } from '@buoh/strategy-sdk';
import { describe, expect, it } from 'vitest';

import {
  candidateFilters,
  type DailyResults,
  dailyMoments,
  deflatedSharpe,
  exp,
  fixed6,
  log,
  normalCdf,
  normalQuantile,
} from '../src/estadistica/index.js';
import { MemoryResultStore } from '../src/index.js';
import { SpecRun, type BacktestEnvironment, type BacktestOutput } from '../src/run.js';
import { toInput } from './support/vector-inputs.js';

// Los vectores de los filtros de ADR-0025 §4 que comparte `buoh-backtest` con el motor de
// investigación (PR 6b de su §15), que los usa para los controles: `research/python/tests/
// test_evidence.py` comprueba los mismos. Los `failed` y los resultados diarios del caso de varios
// días se escribieron a mano desde ADR-0025 §4; las cifras con decimales, con aritmética exacta,
// fuera de este paquete y de `research/python`. El caso de varios días recorre el backtest entero
// (`SpecRun` de `run.ts`), con sus horarios, sus días sin horario y la liquidada al cerrar la
// ventana, que las pruebas del PR 6a recorrían en un solo día.

const root = new URL('../../../test-vectors/evaluation-filters/v1/', import.meta.url);
const read = (name: string): Buffer => readFileSync(new URL(name, root));

type Json = Record<string, unknown>;

interface FilterInput {
  family: {
    n: number;
    statistics: { count: number; sum_micros: string; sum_squares_micros: string };
  };
  variants: { 'cost_scale_1.5': number | null; latency_2000: number | null };
  neighbors: (number | null)[];
}

interface PureCase {
  name: string;
  input: FilterInput & {
    validation: {
      daily_cents: number[];
      schedule_days: number;
      trades: number;
      subwindows: { from_ms: number; to_ms: number; net_result_cents: number }[] | null;
    } | null;
  };
  expected: Json;
}

interface RunCase {
  name: string;
  definition: StrategyDefinition;
  config: {
    indicators_from_ms: number;
    window_from_ms: number;
    window_to_ms: number;
    latency_ms: number;
    cost_scale: '1' | '1.5' | '2';
  };
  sources: Json[][];
  input: FilterInput;
  expected: Json & { daily_cents: number[] };
}

interface ControlsCase {
  name: string;
  expected: { considered: number; approved: number; failing: boolean };
}

interface Parity {
  exp: [number, number][];
  log: [number, number][];
  normal_cdf: [number, number][];
  normal_quantile: [number, number][];
  sharpe: {
    cents: number[];
    trials: number;
    variance: number;
    moments: { days: number; sharpe: number; skewness: number; kurtosis: number } | null;
    benchmark: number;
    deflated: number | null;
  }[];
}

const vectors = JSON.parse(read('filters.json').toString('utf8')) as {
  cases: (PureCase | RunCase)[];
  controls: ControlsCase[];
  parity: Parity;
};
const manifest = JSON.parse(read('manifest.json').toString('utf8')) as {
  files: { path: string; bytes: number; sha256: string }[];
};
const pure = vectors.cases.filter((item): item is PureCase => !('sources' in item));
const runs = vectors.cases.filter((item): item is RunCase => 'sources' in item);

const iso = (ms: number) => new Date(ms).toISOString();
const optional = (value: number | null | undefined) =>
  value === null || value === undefined ? null : fixed6(value);

/** Lo que da `ResearchCandidateFilters` de los filtros, sin las identidades, como `repeticion.ts`. */
function documentOf(validation: DailyResults | null, input: FilterInput): Json {
  const computed = candidateFilters({
    family: input.family,
    neighbors: input.neighbors,
    validation,
    variants: {
      cost_scale_1_5: input.variants['cost_scale_1.5'],
      latency_2000: input.variants.latency_2000,
    },
  });
  const { deflated, moments } = computed;
  return {
    daily_sharpe:
      validation === null
        ? null
        : {
            days: validation.daily_cents.length,
            kurtosis: optional(moments?.kurtosis),
            sharpe: optional(moments?.sharpe),
            skewness: optional(moments?.skewness),
          },
    deflated_sharpe: {
      expected_max: optional(deflated.expected_max),
      n: deflated.n,
      value: optional(deflated.value),
      variance: optional(deflated.variance),
    },
    failed: [...computed.failed],
    sample:
      validation === null
        ? null
        : { schedule_days: validation.schedule_days, trades: validation.trades },
    subwindows:
      validation?.subwindows?.map((item) => ({
        from_utc: iso(item.from_ms),
        net_result_cents: item.net_result_cents,
        to_utc: iso(item.to_ms),
      })) ?? null,
  };
}

const ENVIRONMENT: BacktestEnvironment = {
  cpu_model: 'vector',
  node_version: 'v24.22.0',
  packages: [{ name: '@buoh/backtest', version: '0.0.0' }],
  runner: 'vps',
};

/** Los resultados diarios del backtest de un caso, en su recorrido (`run.ts`). */
async function dailyOf(vector: RunCase): Promise<DailyResults> {
  const output = await outputOf(vector);
  if (output.daily === null) {
    throw new TypeError('El backtest no dio sus resultados diarios.');
  }
  return output.daily;
}

/** Lo que da el backtest de un caso, en su recorrido (`run.ts`). */
async function outputOf(vector: RunCase): Promise<BacktestOutput> {
  const { config, definition } = vector;
  const inputs = vector.sources.map((source) => source.map((raw) => toInput(definition, raw)));
  const spec: BacktestSpec = {
    execution: { cost_scale: config.cost_scale, latency_ms: config.latency_ms },
    indicators_from_utc: iso(config.indicators_from_ms),
    schema_version: '1.0.0',
    series: [{ dataset_ids: [`sha256:${'0'.repeat(64)}`], sequence: 'R_100' }],
    strategy_version_id: deriveStrategyVersionId(definition),
    versions: { ...BACKTEST_VERSIONS },
    window_from_utc: iso(config.window_from_ms),
    window_to_utc: iso(config.window_to_ms),
  };
  const run = new SpecRun(
    {
      definition,
      historyProfile: null,
      prelude: prepareHost(definition, inputs.slice(1).flat()),
      spec,
    },
    new MemoryResultStore(),
    ENVIRONMENT,
  );
  for (const item of mergeHostInputs(inputs)) {
    run.step(item);
  }
  run.end();
  const output = await run.finish(new Map());
  expect(output.result.status).toBe('completed');
  return output;
}

describe('vectores evaluation-filters/v1 (ADR-0025 §4 y §14)', () => {
  it('cada archivo tiene el tamaño y el SHA-256 de su manifiesto', () => {
    for (const file of manifest.files) {
      const bytes = read(file.path);
      expect(bytes.byteLength).toBe(file.bytes);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(file.sha256);
    }
  });

  it.each(pure.map((vector) => [vector.name, vector] as const))('%s', (_name, vector) => {
    const raw = vector.input.validation;
    const validation: DailyResults | null =
      raw === null
        ? null
        : {
            daily_cents: raw.daily_cents,
            schedule_days: raw.schedule_days,
            subwindows: raw.subwindows,
            trades: raw.trades,
          };
    expect(documentOf(validation, vector.input)).toEqual(vector.expected);
  });

  it.each(runs.map((vector) => [vector.name, vector] as const))(
    '%s, con su recorrido entero',
    async (_name, vector) => {
      const daily = await dailyOf(vector);
      const { daily_cents: dailyCents, ...expected } = vector.expected;
      expect(daily.daily_cents).toEqual(dailyCents);
      expect(documentOf(daily, vector.input)).toEqual(expected);
    },
  );

  it.each(runs.map((vector) => [vector.name, vector] as const))(
    '%s da las horas en que podía decidir: con R_100 abierto todo el día, la ventana menos lo detenido',
    async (_name, vector) => {
      // La base de tiempo de la deriva (ADR-0025 §9; PR 7b de ADR-0026 §13), contra las métricas,
      // que cuentan lo detenido por su lado: cada día de la ventana tiene su horario de 24 horas,
      // recibido antes de empezar, y la estrategia entra a cualquier hora.
      expect(vector.definition.entry).toMatchObject({ hours_utc: null, weekdays_utc: null });
      const output = await outputOf(vector);
      const stopped = (output.result.metrics?.stopped_ms_by_cause ?? []).reduce(
        (total, item) => total + item.ms,
        0,
      );
      expect(stopped).toBeGreaterThan(0);
      expect(output.decidable_ms).toBe(
        vector.config.window_to_ms - vector.config.window_from_ms - stopped,
      );
    },
  );

  it.each(runs.map((vector) => [vector.name, vector] as const))(
    '%s cuenta solo los días de su entrada: de lunes a viernes, entre lo de esos días menos lo detenido y lo de esos días',
    async (_name, vector) => {
      // La base de tiempo de la deriva también resta lo que queda fuera de la entrada (ADR-0025 §9;
      // PR 7b de ADR-0026 §13): con la entrada de lunes a viernes, el lunes en 0.
      const all = await outputOf(vector);
      const weekdays = await outputOf({
        ...vector,
        definition: {
          ...vector.definition,
          entry: { ...vector.definition.entry, weekdays_utc: [0, 1, 2, 3, 4] },
        },
      });
      const DAY_MS = 86_400_000;
      let weekdayMs = 0;
      for (let at = vector.config.window_from_ms; at < vector.config.window_to_ms;) {
        const end = Math.min((Math.floor(at / DAY_MS) + 1) * DAY_MS, vector.config.window_to_ms);
        // 1970-01-01 fue jueves, el día 3.
        if ((Math.floor(at / DAY_MS) + 3) % 7 < 5) {
          weekdayMs += end - at;
        }
        at = end;
      }
      const stopped = (weekdays.result.metrics?.stopped_ms_by_cause ?? []).reduce(
        (total, item) => total + item.ms,
        0,
      );
      const decidable = weekdays.decidable_ms ?? Number.NaN;
      expect(decidable).toBeLessThan(all.decidable_ms ?? Number.NaN);
      expect(decidable).toBeLessThanOrEqual(weekdayMs);
      expect(decidable).toBeGreaterThanOrEqual(weekdayMs - stopped);
    },
  );

  it.each(runs.map((vector) => [vector.name, vector] as const))(
    '%s cuenta solo las horas de su entrada: lo que podía decidir es de la hora 0, así que con ella sola da lo mismo y sin ella, 0',
    async (_name, vector) => {
      // La base de tiempo de la deriva también resta las horas fuera de la entrada (ADR-0025 §9; PR
      // 7b de ADR-0026 §13). Los datos del caso llegan en la hora 0 UTC de cada día y, sin un dato
      // más nuevo que max_data_age_ms, se detiene antes de la hora 1: solo podía decidir en la 0.
      const DAY_MS = 86_400_000;
      const HOUR_MS = 3_600_000;
      const instants = (vector.sources[0] ?? []).flatMap((item) =>
        typeof item['instant_ms'] === 'number' ? [item['instant_ms']] : [],
      );
      expect(instants.length).toBeGreaterThan(0);
      for (const instant of instants) {
        expect((instant % DAY_MS) + vector.definition.data_policy.max_data_age_ms).toBeLessThan(
          HOUR_MS,
        );
      }
      const withEntry = async (entry: Partial<StrategyDefinition['entry']>) =>
        (
          await outputOf({
            ...vector,
            definition: { ...vector.definition, entry: { ...vector.definition.entry, ...entry } },
          })
        ).decidable_ms;
      const all = (await outputOf(vector)).decidable_ms;
      expect(all).toBeGreaterThan(0);
      const others = Array.from({ length: 23 }, (_, index) => index + 1);
      const weekdays = [0, 1, 2, 3, 4];
      expect(await withEntry({ hours_utc: [0] })).toBe(all);
      expect(await withEntry({ hours_utc: others })).toBe(0);
      const weekdaysOnly = await withEntry({ weekdays_utc: weekdays });
      expect(weekdaysOnly).toBeGreaterThan(0);
      expect(await withEntry({ hours_utc: [0], weekdays_utc: weekdays })).toBe(weekdaysOnly);
      expect(await withEntry({ hours_utc: others, weekdays_utc: weekdays })).toBe(0);
    },
  );

  it('la regla de los controles coincide con lo que admite la congelación', () => {
    const freezes = JSON.parse(
      readFileSync(new URL('../../evaluation-freeze/v1/freeze.json', root), 'utf8'),
    ) as {
      definitions: Record<string, StrategyDefinition>;
      cases: { freeze: Json & { definition: string } }[];
    };
    const first = freezes.cases[0]?.freeze;
    if (first === undefined) {
      throw new TypeError('Sin congelaciones.');
    }
    const base = { ...first, definition: freezes.definitions[first.definition] };
    expect(researchCandidateFreezeSchema.safeParse(base).success).toBe(true);
    for (const item of vectors.controls) {
      const { approved, considered, failing } = item.expected;
      expect(failing, item.name).toBe(approved >= CONTROLS_FAILING_APPROVED);
      const parsed = researchCandidateFreezeSchema.safeParse({
        ...base,
        recent_controls: { approved, considered },
      });
      expect(parsed.success, item.name).toBe(!failing);
    }
  });

  it('las funciones elementales y el Sharpe dan los bits que comprueba Python', () => {
    const functions = { exp, log, normal_cdf: normalCdf, normal_quantile: normalQuantile };
    for (const [name, fn] of Object.entries(functions)) {
      for (const [x, expected] of vectors.parity[name as keyof typeof functions]) {
        expect(fn(x), `${name}(${String(x)})`).toBe(expected);
      }
    }
    for (const item of vectors.parity.sharpe) {
      expect(dailyMoments(item.cents)).toEqual(item.moments);
      const deflated = deflatedSharpe(item.cents, item.trials, item.variance);
      expect(deflated.benchmark).toBe(item.benchmark);
      expect(deflated.value).toBe(item.deflated);
    }
  });
});
