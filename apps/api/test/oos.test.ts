import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

import {
  backtestPositionSchema,
  backtestResultSchema,
  canonicalJson,
  deriveBacktestId,
  researchCandidateFreezeSchema,
  sha256Hex,
  type BacktestResult,
  type StrategyDefinition,
  type StrategyPreRegistration,
} from '@buoh/contracts';
import { describe, expect, it } from 'vitest';

import { at } from '../../backtest/test/support/datasets.js';
import { definitionWith, scenario, specOf } from '../../backtest/test/support/scenario.js';
import type { ResearchStoredDataset } from '../src/research/datasets.js';
import { selectOutOfSampleDatasets } from '../src/research/datasets.js';
import { baselineOf } from '../src/research/evidence.js';
import { outOfSampleJobSchema, outOfSampleOutcomeSchema } from '../src/research/oos.js';
import {
  checkOutOfSampleInput,
  dataDeadlineMs,
  outOfSampleSpec,
  prepareOutOfSample,
  type OutOfSampleInput,
} from '../src/research/oos-plan.js';
import { runOutOfSample } from '../src/research/oos-run.js';
import type { OutOfSampleTrade } from '../src/research/result-parts.js';
import { useDeterminismGuards } from './support.js';

// La prueba fuera de muestra sin PostgreSQL (ADR-0025 §7, §10 y §11; PR 5b de su §15): qué datasets
// cubren su ventana, lo que comprueba el padre de lo registrado, la prueba en el hijo con los
// datasets sintéticos de apps/backtest y la línea base. Los vectores de evaluation-oos/v1 prueban la
// estadística y el informe (`evidence-vectors.test.ts`), y la cola, integration/reviews.test.ts.
useDeterminismGuards();

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new TypeError('Falta un valor.');
  }
  return value;
}

const overIpc = (value: unknown): unknown => JSON.parse(JSON.stringify(value)) as unknown;

// --- Qué datasets cubren la ventana (ADR-0025 §7) ---

const hex = (n: number) => n.toString(16).padStart(64, '0');
let counter = 0;

/** Un dataset publicado, con sus ticks entre dos instantes si es de datos. */
function stored(
  sequence: string,
  log: number,
  segment: number,
  ticks: readonly [string, string] | null,
  overrides: Partial<ResearchStoredDataset> = {},
): ResearchStoredDataset {
  counter += 1;
  const id = `sha256:${hex(counter)}`;
  return {
    dataset_id: id,
    sequence,
    log,
    first_segment: segment,
    last_segment: segment,
    published_at_utc: '2027-03-01T00:30:00.000Z',
    verified: true,
    ticks: ticks === null ? null : { from_utc: ticks[0], to_utc: ticks[1] },
    candles: null,
    manifest: {
      dataset_id: id,
      sequence,
      log_number: log,
      first_segment: segment,
      last_segment: segment,
      manifest_key: `manifiestos/${hex(counter)}.json`,
      manifest_document_sha256: hex(counter + 1000),
      manifest_object_bytes_sha256: hex(counter + 2000),
    },
    ...overrides,
  };
}

const SEQUENCES = ['R_100', 'lotes_cotizaciones', 'lotes_historia_r_100', 'lotes_horarios'];
const PERIOD = { from_utc: '2027-01-10T00:00:00.000Z', to_utc: '2027-02-20T00:00:00.000Z' };

function published(): ResearchStoredDataset[] {
  return [
    stored('lotes_historia_r_100', 1, 0, ['2025-12-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z']),
    stored('R_100', 1, 0, ['2026-11-01T00:00:01.000Z', '2027-01-04T00:00:00.000Z']),
    stored('R_100', 1, 1, ['2027-01-04T00:00:01.000Z', '2027-02-01T00:00:00.000Z']),
    stored('R_100', 2, 0, ['2027-02-01T00:00:01.000Z', '2027-02-22T00:00:00.000Z']),
    stored('lotes_cotizaciones', 1, 0, null),
    stored('lotes_horarios', 1, 0, null, { published_at_utc: '2027-02-22T00:30:00.000Z' }),
  ];
}

describe('los datasets de la ventana fuera de muestra (ADR-0025 §7)', () => {
  it('toma la captura en vivo desde el log del arranque y los registros, sin la historia', () => {
    const datasets = published();
    const selection = must(selectOutOfSampleDatasets(SEQUENCES, 'ticks', datasets, PERIOD));
    expect(selection.series.map((item) => item.sequence)).toEqual([
      'R_100',
      'lotes_cotizaciones',
      'lotes_horarios',
    ]);
    expect(selection.series[0]?.dataset_ids).toEqual(
      datasets.slice(1, 4).map((item) => item.dataset_id),
    );
    expect(selection.datasets).toHaveLength(5);
  });

  it('no la cubren unos ticks que no llegan a su fin, un dataset sin verificar ni unos horarios publicados antes', () => {
    const short = published().map((item) =>
      item.sequence === 'R_100' && item.log === 2
        ? {
            ...item,
            ticks: { from_utc: '2027-02-01T00:00:01.000Z', to_utc: '2027-02-19T23:59:59.999Z' },
          }
        : item,
    );
    expect(selectOutOfSampleDatasets(SEQUENCES, 'ticks', short, PERIOD)).toBeNull();
    const unverified = published().map((item) =>
      item.sequence === 'R_100' && item.log === 1 && item.first_segment === 1
        ? { ...item, verified: false }
        : item,
    );
    expect(selectOutOfSampleDatasets(SEQUENCES, 'ticks', unverified, PERIOD)).toBeNull();
    const early = published().map((item) =>
      item.sequence === 'lotes_horarios'
        ? { ...item, published_at_utc: '2027-02-19T23:59:59.999Z' }
        : item,
    );
    expect(selectOutOfSampleDatasets(SEQUENCES, 'ticks', early, PERIOD)).toBeNull();
    expect(
      selectOutOfSampleDatasets(SEQUENCES, 'ticks', published().slice(0, 4), PERIOD),
    ).toBeNull();
  });
});

// --- Lo que comprueba el padre de lo registrado ---

const fixture = (name: string): unknown =>
  JSON.parse(
    readFileSync(
      new URL(`../../../packages/contracts/test/fixtures/${name}.json`, import.meta.url),
      'utf8',
    ),
  ) as unknown;

const freezeVectors = JSON.parse(
  readFileSync(
    new URL('../../../test-vectors/evaluation-freeze/v1/freeze.json', import.meta.url),
    'utf8',
  ),
) as {
  definitions: Record<string, StrategyDefinition>;
  cases: {
    name: string;
    freeze: Record<string, unknown> & { definition: string };
    freeze_id: string;
    expected: { pre_registration?: StrategyPreRegistration; pre_registration_id?: string };
  }[];
};

const KEYS = ['train', 'validation', 'cost_scale_1.5', 'cost_scale_2', 'latency_0', 'latency_2000'];

/** Lo registrado de una versión revisada, desde un caso aceptado de los vectores de la congelación. */
function registered(replicaVersion = '1.1.0'): OutOfSampleInput {
  const vector = must(
    freezeVectors.cases.find((item) => item.name === 'r100-d-42-exacto-familia-recalculada'),
  );
  const pre = must(vector.expected.pre_registration);
  const freeze = researchCandidateFreezeSchema.parse({
    ...vector.freeze,
    definition: freezeVectors.definitions[vector.freeze.definition],
  });
  const base = (fixture('backtest-contracts') as { result: BacktestResult }).result;
  const results = KEYS.map((key, index) =>
    canonicalJson(
      backtestResultSchema.parse({
        ...base,
        backtest_id: freeze.backtests[key as keyof typeof freeze.backtests],
        environment: { ...base.environment, runner: 'api' },
        metrics: {
          ...must(base.metrics),
          net_result_cents: 450 + index,
          wins: { ...must(base.metrics).wins, sum_cents: 950 + index },
          net_result_percent: (0.45 + index / 1000).toFixed(6),
        },
      }),
    ),
  );
  const replica = {
    schema_version: replicaVersion,
    version_id: freeze.strategy_version_id,
    freeze_id: vector.freeze_id,
    pre_registration_id: must(vector.expected.pre_registration_id),
    backtests: KEYS.map((key, index) => ({
      key,
      backtest_id: freeze.backtests[key as keyof typeof freeze.backtests],
      status: 'completed',
      error_code: null,
      result_sha256: sha256Hex(must(results[index])),
      logical_sha256: 'ab'.repeat(32),
      repetition_logical_sha256: 'ab'.repeat(32),
      repetition_parity: index < 2 ? 'match' : 'not_compared',
    })),
    filters: {
      subwindows: [
        {
          from_utc: '2026-09-01T00:00:00.000Z',
          to_utc: '2026-10-01T00:00:00.000Z',
          net_result_cents: 1,
        },
        {
          from_utc: '2026-10-01T00:00:00.000Z',
          to_utc: '2026-10-31T00:00:00.000Z',
          net_result_cents: 2,
        },
        {
          from_utc: '2026-10-31T00:00:00.000Z',
          to_utc: '2026-12-01T00:00:00.000Z',
          net_result_cents: 3,
        },
      ],
    },
    ...(replicaVersion === '1.1.0'
      ? {
          series: {
            train_daily_cents: [10, -5, 20],
            validation_daily_cents: [5, 5, -2],
            validation_trade_cents: [450, -2],
          },
        }
      : {}),
  };
  const spec = (fixture('research-contracts') as { spec: { series: { sequences: string[] }[] } })
    .spec;
  return {
    versionId: freeze.strategy_version_id,
    freezeId: vector.freeze_id,
    freezeJcs: canonicalJson(freeze),
    definitionJcs: canonicalJson(freeze.definition),
    preRegistrationId: must(vector.expected.pre_registration_id),
    preRegistrationJcs: canonicalJson(pre),
    searchSpecJcs: canonicalJson(spec),
    replicaJcs: JSON.stringify(replica),
    replicaResults: results,
  };
}

describe('lo que comprueba el padre antes de la prueba (ADR-0025 §7)', () => {
  it('reúne de la réplica sus ventanas, sus series, sus variantes y sus tramos', () => {
    const ready = checkOutOfSampleInput(registered());
    expect(ready.marketSequences).toEqual([
      'frxXAUUSD',
      'lotes_cotizaciones',
      'lotes_historia_frxxauusd',
      'lotes_horarios',
    ]);
    expect(ready.train.backtestId).toBe(ready.freeze.backtests.train);
    expect(ready.train.dailyCents).toEqual([10, -5, 20]);
    expect(ready.validation.metrics.net_result_cents).toBe(451);
    expect(ready.validationTradeCents).toEqual([450, -2]);
    expect(ready.variants).toEqual({
      'cost_scale_1.5': 452,
      cost_scale_2: 453,
      latency_0: 454,
      latency_2000: 455,
    });
    expect(ready.subwindows).toHaveLength(3);
    // La espera a los datasets vence 7 días después del fin de la ventana.
    expect(dataDeadlineMs(ready)).toBe(Date.parse('2027-02-10T12:00:00.000Z'));
  });

  it('una réplica del PR 5a, sin sus series, no se puede probar', () => {
    expect(() => checkOutOfSampleInput(registered('1.0.0'))).toThrow(TypeError);
  });

  it('el BacktestSpec de la ventana es la versión congelada con la ejecución de su búsqueda', () => {
    const ready = checkOutOfSampleInput(registered());
    const series = [{ sequence: 'R_100', dataset_ids: [`sha256:${'1'.repeat(64)}`] }];
    expect(outOfSampleSpec(ready, series)).toEqual({
      schema_version: '1.0.0',
      strategy_version_id: ready.versionId,
      series,
      indicators_from_utc: '2026-12-16T12:00:00.000Z',
      window_from_utc: '2026-12-23T12:00:00.000Z',
      window_to_utc: '2027-02-03T12:00:00.000Z',
      execution: { latency_ms: ready.preRegistration.execution.latency_ms, cost_scale: '1' },
      versions: ready.preRegistration.backtest_versions,
    });
    expect(prepareOutOfSample(ready, [])).toBeNull();
  });
});

// --- La prueba en el hijo (ADR-0025 §7) ---

describe(
  'la prueba en el hijo, con los datasets sintéticos (ADR-0025 §7)',
  { timeout: 60_000 },
  () => {
    it('da su resultado, sus partes y lo que calcula de cada operación', async () => {
      const { datasets, reader, series } = scenario();
      const definition = definitionWith();
      const spec = specOf(definition, series);
      const job = outOfSampleJobSchema.parse(
        overIpc({ spec, definition, datasets, validation_trade_cents: [120, -40, 300] }),
      );
      const outcome = outOfSampleOutcomeSchema.parse(overIpc(await runOutOfSample(job, reader)));
      if (outcome.kind !== 'completed') {
        throw new TypeError('La prueba no terminó.');
      }
      const { result, parts, statistics } = outcome;
      expect(result.backtest_id).toBe(deriveBacktestId(spec));
      expect(result.environment.runner).toBe('api');
      expect(result.status).toBe('completed');
      const metrics = must(result.metrics);
      expect(metrics.trade_count).toBeGreaterThan(1);
      expect(must(statistics).betting.trades).toBe(metrics.trade_count);
      // Cada parte es la que cita su resultado, por su SHA-256.
      const objects = new Map(
        parts.map((part) => [part.object_sha256, Buffer.from(part.base64, 'base64')]),
      );
      for (const part of result.parts) {
        const bytes = must(objects.get(part.object_sha256));
        expect(sha256Hex(bytes)).toBe(part.object_sha256);
        expect(bytes.byteLength).toBe(part.object_bytes);
      }
      // La línea base de un multiplicador es menos su comisión, de 0,36 USD en la cotización.
      expect(must(statistics).baseline).toEqual({
        no_edge_cents: -36 * metrics.trade_count,
        tie_fraction: null,
      });
      const positions = result.parts
        .filter((part) => part.part_class === 'positions')
        .flatMap((part) =>
          gunzipSync(must(objects.get(part.object_sha256)))
            .toString('utf8')
            .trim()
            .split('\n')
            .map((line) => backtestPositionSchema.parse(JSON.parse(line))),
        );
      expect(positions.reduce((sum, item) => sum + item.result_cents, 0)).toBe(
        metrics.net_result_cents,
      );
      expect(must(statistics).daily_sharpe.days).toBeGreaterThan(0);
    });

    it('un dataset sin verificar deja el backtest fallido con su código, sin partes ni estadística', async () => {
      const { datasets, reader, series } = scenario();
      const definition = definitionWith();
      const job = outOfSampleJobSchema.parse(
        overIpc({
          spec: specOf(definition, series),
          definition,
          datasets: datasets.map((item, index) =>
            index === 0 ? { ...item, verified: false } : item,
          ),
          validation_trade_cents: [],
        }),
      );
      const outcome = await runOutOfSample(job, reader);
      expect(outcome).toMatchObject({
        kind: 'completed',
        parts: [],
        parts_too_large: false,
        statistics: null,
        result: { status: 'failed', error_code: 'dataset_not_verified' },
      });
    });

    it('un lector que no responde es storage_unavailable, que se repite', async () => {
      const { datasets, series } = scenario();
      const definition = definitionWith();
      const job = outOfSampleJobSchema.parse(
        overIpc({
          spec: specOf(definition, series, { window_to_utc: at(300) }),
          definition,
          datasets,
          validation_trade_cents: [],
        }),
      );
      const failing = { get: () => Promise.reject(new Error('sin respuesta')) };
      expect(await runOutOfSample(job, failing)).toEqual({ kind: 'storage_unavailable' });
    });
  },
);

// --- La línea base (ADR-0025 §11) ---

const trade = (overrides: Partial<OutOfSampleTrade>): OutOfSampleTrade => ({
  start_utc_ms: 0,
  settled_utc_ms: 1,
  result_cents: 0,
  stake_cents: 1000,
  cost_kind: 'commission',
  cost_applied: '0.36',
  tie: null,
  ...overrides,
});

describe('la línea base (ADR-0025 §11)', () => {
  it('sin operaciones es 0, como no operar', () => {
    expect(baselineOf([])).toEqual({ no_edge_cents: 0, tie_fraction: null });
  });

  it('un multiplicador pierde su comisión, sumada en exacto y redondeada al centavo al par', () => {
    const trades = [trade({ cost_applied: '0.005' }), trade({ cost_applied: '0.01' })];
    // 0,015 USD son 1,5 centavos, que van al par: −2.
    expect(baselineOf(trades)).toEqual({ no_edge_cents: -2, tie_fraction: null });
    expect(baselineOf([trade({ cost_applied: '0.025' })])).toEqual({
      no_edge_cents: -2,
      tie_fraction: null,
    });
  });

  it('un sube/baja da (1 − e) · pago / 2 − apuesta, con e la fracción de sus empates', () => {
    const payout = (tie: boolean) =>
      trade({ cost_kind: 'payout', cost_applied: '19.5', tie, result_cents: tie ? -1000 : 950 });
    const trades = [payout(true), payout(false), payout(false)];
    // e = 1/3: (2/3) · 19,5 / 2 − 10 = −3,5 USD por operación, −1050 centavos en total.
    expect(baselineOf(trades)).toEqual({ no_edge_cents: -1050, tie_fraction: '0.333333' });
  });
});
