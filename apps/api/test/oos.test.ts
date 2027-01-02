import { readFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';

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
import {
  baselineOf,
  composeEvidenceReport,
  dailySharpeOf,
  outcomeOf,
  outOfSampleStatistics,
} from '../src/research/evidence.js';
import { outOfSampleJobSchema, outOfSampleOutcomeSchema } from '../src/research/oos.js';
import {
  checkOutOfSampleInput,
  OUT_OF_SAMPLE_DATA_WAIT_MS,
  outOfSampleSpec,
  prepareOutOfSample,
  type OutOfSampleInput,
} from '../src/research/oos-plan.js';
import { runOutOfSample } from '../src/research/oos-run.js';
import {
  outOfSampleTrades,
  positionCentsOf,
  type OutOfSampleTrade,
} from '../src/research/result-parts.js';
import { listSymbolFreezes } from '../src/queue/oos-store.js';
import { confirmationFixture } from './confirmation-fixture.js';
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

const confirmedVectors = JSON.parse(
  readFileSync(
    new URL('../../../test-vectors/evaluation-freeze/v1/confirmed.json', import.meta.url),
    'utf8',
  ),
) as typeof freezeVectors;

const KEYS = ['train', 'validation', 'cost_scale_1.5', 'cost_scale_2', 'latency_0', 'latency_2000'];

/** Lo registrado de una versión revisada, desde un caso aceptado de los vectores de la congelación. */
function registered(
  replicaVersion = '1.1.0',
  file = freezeVectors,
  name = 'r100-d-42-exacto-familia-recalculada',
): OutOfSampleInput {
  const vector = must(file.cases.find((item) => item.name === name));
  const pre = must(vector.expected.pre_registration);
  const freeze = researchCandidateFreezeSchema.parse({
    ...vector.freeze,
    definition: file.definitions[vector.freeze.definition],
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
    confirmation: null,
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
    expect(OUT_OF_SAMPLE_DATA_WAIT_MS).toBe(7 * 86_400_000);
  });

  it('una versión confirmada se prueba con la serie de ticks de su confirmación (ADR-0033 §6)', () => {
    const input = registered('1.1.0', confirmedVectors, 'confirmada-d-27');
    const confirmationId = must(
      (JSON.parse(input.freezeJcs) as { confirmation_id?: string }).confirmation_id,
    );
    // La búsqueda es en velas, y su serie del mercado, la de las velas de Deriv.
    const { search, spec } = confirmationFixture();
    const ready = checkOutOfSampleInput({
      ...input,
      searchSpecJcs: canonicalJson(search),
      confirmation: { confirmationId, specJcs: canonicalJson(spec) },
    });
    expect(ready.marketSequences).toEqual(spec.series.sequences);
    expect(ready.marketSequences).not.toEqual(search.series[0]?.sequences);
    // Sin su confirmación, o con otra, no se prueba.
    expect(() => checkOutOfSampleInput(input)).toThrow(TypeError);
    expect(() =>
      checkOutOfSampleInput({
        ...input,
        confirmation: { confirmationId: `sha256:${'e'.repeat(64)}`, specJcs: canonicalJson(spec) },
      }),
    ).toThrow(TypeError);
  });

  it('una versión sin confirmación sigue con la serie de su búsqueda, aunque la búsqueda tenga una', () => {
    const input = registered();
    const { spec } = confirmationFixture();
    const search = JSON.parse(input.searchSpecJcs) as { series: { sequences: string[] }[] };
    const ready = checkOutOfSampleInput({
      ...input,
      confirmation: { confirmationId: `sha256:${'c'.repeat(64)}`, specJcs: canonicalJson(spec) },
    });
    expect(ready.marketSequences).toEqual(search.series[0]?.sequences);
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

    it('con partes de más de su techo no las devuelve, ni lo que calcula', async () => {
      const { datasets, reader, series } = scenario();
      const definition = definitionWith();
      const job = outOfSampleJobSchema.parse(
        overIpc({
          spec: specOf(definition, series),
          definition,
          datasets,
          validation_trade_cents: [],
        }),
      );
      const done = await runOutOfSample(job, reader);
      if (done.kind !== 'completed') {
        throw new TypeError('La prueba no terminó.');
      }
      const bytes = done.result.parts.reduce((sum, part) => sum + part.object_bytes, 0);
      expect(await runOutOfSample(job, reader, bytes)).toMatchObject({ parts_too_large: false });
      expect(await runOutOfSample(job, reader, bytes - 1)).toMatchObject({
        kind: 'completed',
        parts: [],
        parts_too_large: true,
        statistics: null,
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

// --- El criterio de promoción en sus bordes (ADR-0025 §7) ---

describe('el criterio de promoción en sus bordes (ADR-0025 §7)', () => {
  const pre = checkOutOfSampleInput(registered()).preRegistration;
  const base = (fixture('backtest-contracts') as { result: BacktestResult }).result;
  const outcome = (
    wealth: string,
    metrics: { trades?: number; net?: number; drawdown?: string } = {},
    invalid: 'overlapping_trades' | null = null,
    demonstration = false,
  ) =>
    outcomeOf(
      { ...pre, demonstration, promotion: demonstration ? null : pre.promotion },
      {
        window: {
          backtestId: `sha256:${'c'.repeat(64)}`,
          logicalSha256: 'c'.repeat(64),
          metrics: {
            ...must(base.metrics),
            trade_count: metrics.trades ?? 30,
            net_result_cents: metrics.net ?? 1,
            max_drawdown: {
              ...must(base.metrics).max_drawdown,
              percent: metrics.drawdown ?? '49.999999',
            },
          },
          assumptions: [],
          dailySharpe: { days: 0, sharpe: null, skewness: null, kurtosis: null },
        },
        statistics: {
          betting: { trades: metrics.trades ?? 30, wealth, invalid },
          context: { probabilistic_sharpe: null, validation_comparison: '0.500000' },
          baseline: { no_edge_cents: 0, tie_fraction: null },
          daily_sharpe: { days: 0, sharpe: null, skewness: null, kurtosis: null },
        },
      },
    );

  it('pasa con la riqueza en 200, 30 operaciones, un centavo y la caída por debajo de su tope', () => {
    expect(outcome('200.000000')).toEqual({ outcome: 'passed', code: null });
    expect(outcome('199.999999')).toEqual({ outcome: 'failed', code: null });
    expect(outcome('200.000000', { net: 0 })).toEqual({ outcome: 'failed', code: null });
    expect(outcome('200.000000', { drawdown: '50.000000' })).toEqual({
      outcome: 'failed',
      code: null,
    });
    expect(outcome('200.000000', { trades: 29 })).toEqual({
      outcome: 'not_validated',
      code: 'insufficient_sample',
    });
  });

  it('una prueba que no vale va antes que la muestra, y una de demostración no tiene criterio', () => {
    expect(outcome('900.000000', { trades: 29 }, 'overlapping_trades')).toEqual({
      outcome: 'not_validated',
      code: 'betting_invalid',
    });
    expect(outcome('0.100000', { trades: 3, net: -500 }, 'overlapping_trades', true)).toEqual({
      outcome: 'demonstration',
      code: null,
    });
    expect(outcomeOf(pre, { code: 'data_unavailable' })).toEqual({
      outcome: 'not_validated',
      code: 'data_unavailable',
    });
  });

  it('una prueba que no vale guarda la riqueza de las operaciones de antes de la que la invalida', () => {
    const trades = [0, 1, 2, 3].map((index) =>
      trade({ start_utc_ms: 10 * index, settled_utc_ms: 10 * index + 5, result_cents: 500 }),
    );
    const valid = outOfSampleStatistics({
      versionId: pre.strategy.version_id,
      trades: trades.slice(0, 3),
      dailyCents: [],
      validationTradeCents: [],
    }).betting;
    // La cuarta empieza antes de liquidarse la tercera.
    const overlapping = [...trades.slice(0, 3), { ...must(trades[3]), start_utc_ms: 24 }];
    const invalid = outOfSampleStatistics({
      versionId: pre.strategy.version_id,
      trades: overlapping,
      dailyCents: [],
      validationTradeCents: [],
    }).betting;
    expect(Number(valid.wealth)).toBeGreaterThan(1);
    expect(invalid).toEqual({ trades: 4, wealth: valid.wealth, invalid: 'overlapping_trades' });
  });

  it('sin operaciones en la validación, una ventana que no pierde queda arriba de todos los remuestreos', () => {
    const stats = (cents: readonly number[]) =>
      outOfSampleStatistics({
        versionId: pre.strategy.version_id,
        trades: cents.map((result, index) =>
          trade({ start_utc_ms: 2 * index, settled_utc_ms: 2 * index + 1, result_cents: result }),
        ),
        dailyCents: [],
        validationTradeCents: [],
      }).context.validation_comparison;
    expect(stats([])).toBe('1.000000');
    expect(stats([0])).toBe('1.000000');
    expect(stats([-1])).toBe('0.000000');
  });
});

// --- Las operaciones de las partes (ADR-0024 §10; ADR-0025 §7 y §11) ---

describe('las operaciones de las partes de la prueba', () => {
  it('cada posición, en su orden, con la liquidación de su decisión y sus empates en un sube/baja', () => {
    const rows = fixture('backtest-contracts') as {
      decisions: Record<string, unknown>[];
      positions: Record<string, unknown>[];
    };
    const [multiplier, call] = rows.positions;
    const settle = must(rows.decisions[1]);
    const liquidar = (number: number, instant: string, position: number, cents: number) => ({
      ...settle,
      decision_number: number,
      instant_utc: instant,
      contract: must(call)['contract'],
      position_number: position,
      result_cents: cents,
    });
    const tie = {
      ...must(call),
      position_number: 2,
      close_decision_number: 8,
      won: false,
      result_cents: -1000,
      exit: { ...(must(call)['exit'] as object), price: '1240.1' },
    };
    const decisions = [
      ...rows.decisions,
      liquidar(7, '2026-11-03T00:01:11.000Z', 1, 950),
      liquidar(8, '2026-11-03T00:05:11.000Z', 2, -1000),
    ];
    const part = (partClass: 'decisions' | 'positions', items: unknown[]) => {
      const bytes = gzipSync(
        Buffer.from(items.map((item) => `${canonicalJson(item as never)}\n`).join('')),
      );
      return {
        part_class: partClass,
        row_count: items.length,
        object_sha256: sha256Hex(bytes),
        bytes,
      };
    };
    const parts = [part('decisions', decisions), part('positions', [multiplier, call, tie])];
    const result = { parts } as unknown as BacktestResult;
    const trades = outOfSampleTrades(
      result,
      new Map(parts.map((item) => [item.object_sha256, item.bytes])),
    );
    expect(trades).toEqual([
      {
        start_utc_ms: Date.parse('2026-11-02T00:00:11.000Z'),
        settled_utc_ms: Date.parse('2026-11-02T00:00:30.040Z'),
        result_cents: -500,
        stake_cents: 1000,
        cost_kind: 'commission',
        cost_applied: '0.36',
        tie: null,
      },
      {
        start_utc_ms: Date.parse('2026-11-03T00:00:11.000Z'),
        settled_utc_ms: Date.parse('2026-11-03T00:01:11.000Z'),
        result_cents: 950,
        stake_cents: 1000,
        cost_kind: 'payout',
        cost_applied: '19.5',
        tie: false,
      },
      expect.objectContaining({ result_cents: -1000, tie: true }),
    ]);
    // Una posición sin su decisión de liquidar no vale.
    const lost = [part('decisions', rows.decisions), parts[1]];
    expect(() =>
      outOfSampleTrades(
        { parts: lost } as unknown as BacktestResult,
        new Map(lost.map((item) => [must(item).object_sha256, must(item).bytes])),
      ),
    ).toThrow(TypeError);

    // Lo que remuestrea la deriva (PR 7b de ADR-0026 §13): el resultado de cada posición, en su
    // orden, sin leer las partes de decisiones; un backtest sin terminar, una parte de posiciones
    // que falta o una con otro número de filas no valen.
    const [decisionsPart, positionsPart] = parts.map((item) => must(item));
    const onlyPositions = new Map([[must(positionsPart).object_sha256, must(positionsPart).bytes]]);
    const completed = { status: 'completed', parts } as unknown as BacktestResult;
    expect(positionCentsOf(completed, onlyPositions)).toEqual([-500, 950, -1000]);
    expect(() => positionCentsOf({ ...completed, status: 'failed' }, onlyPositions)).toThrow(
      TypeError,
    );
    expect(() =>
      positionCentsOf(
        completed,
        new Map([[must(decisionsPart).object_sha256, must(decisionsPart).bytes]]),
      ),
    ).toThrow(TypeError);
    const short = { ...must(positionsPart), row_count: must(positionsPart).row_count + 1 };
    expect(() =>
      positionCentsOf(
        { status: 'completed', parts: [short] } as unknown as BacktestResult,
        onlyPositions,
      ),
    ).toThrow(TypeError);
  });
});

// --- El Sharpe deflactado del informe sin V (ADR-0025 §4 y §11, precisión del PR 5b) ---

describe('el Sharpe deflactado del informe con menos de 2 mediciones', () => {
  it('muestra V y SR₀ en 0, y el deflactado solo con N de 1', () => {
    const vector = must(
      (
        JSON.parse(
          readFileSync(
            new URL('../../../test-vectors/evaluation-oos/v1/oos.json', import.meta.url),
            'utf8',
          ),
        ) as { cases: { name: string; input: Record<string, unknown> }[] }
      ).cases.find((item) => item.name === 'sin-datos'),
    ).input as {
      composed_at_utc: string;
      freeze: unknown;
      pre_registration: StrategyPreRegistration;
      train: {
        backtest_id: string;
        logical_sha256: string;
        metrics: never;
        assumptions: [];
        daily_cents: number[];
      };
      validation: {
        backtest_id: string;
        logical_sha256: string;
        metrics: never;
        assumptions: [];
        daily_cents: number[];
      };
      variants: never;
      subwindows: never;
    };
    const window = (item: typeof vector.train) => ({
      backtestId: item.backtest_id,
      logicalSha256: item.logical_sha256,
      metrics: item.metrics,
      assumptions: item.assumptions,
      dailySharpe: dailySharpeOf(item.daily_cents),
      dailyCents: item.daily_cents,
    });
    const deflated = (n: number) =>
      composeEvidenceReport({
        composedAtUtc: vector.composed_at_utc,
        preRegistration: {
          ...vector.pre_registration,
          family: {
            ...vector.pre_registration.family,
            validation: {
              n,
              statistics: { count: 1, sum_micros: '500', sum_squares_micros: '250000' },
            },
          },
        },
        freeze: researchCandidateFreezeSchema.parse(vector.freeze),
        train: window(vector.train),
        validation: window(vector.validation),
        variants: vector.variants,
        subwindows: vector.subwindows,
        outOfSample: { code: 'data_unavailable' },
        others: [],
      }).report.deflated_sharpe.validation;
    expect(deflated(2)).toEqual({
      n: 2,
      variance: '0.000000',
      expected_max: '0.000000',
      value: null,
    });
    const single = deflated(1);
    expect(single).toMatchObject({ n: 1, variance: '0.000000', expected_max: '0.000000' });
    expect(single.value).not.toBeNull();
  });
});

// --- Las demás versiones del símbolo en el informe (ADR-0025 §3 y §11) ---

describe('las demás versiones congeladas del símbolo', () => {
  it('cada una con cómo terminó, y de su familia con su clase de datos y la validación solapada', async () => {
    const validation = { from_utc: '2026-09-01T00:00:00.000Z', to_utc: '2026-12-01T00:00:00.000Z' };
    const row = (overrides: Record<string, unknown>) => ({
      version_id: `sha256:${'1'.repeat(64)}`,
      frozen_at_utc: '2026-12-05T00:00:00.000Z',
      validation_from: '2026-10-01T00:00:00.000Z',
      validation_to: '2026-12-20T00:00:00.000Z',
      data: 'ticks',
      review_outcome: 'passed',
      review_code: null,
      oos_outcome: null,
      oos_code: null,
      ...overrides,
    });
    const rows = [
      row({ review_outcome: 'failed', review_code: 'hash_mismatch' }),
      row({ oos_outcome: 'not_validated', oos_code: 'data_unavailable' }),
      row({ oos_outcome: 'passed' }),
      row({ review_outcome: null }),
      row({ data: 'deriv_candles' }),
      // Termina justo cuando empieza la validación: no se solapa.
      row({
        validation_from: '2026-06-01T00:00:00.000Z',
        validation_to: '2026-09-01T00:00:00.000Z',
      }),
    ];
    const queries: unknown[][] = [];
    const client = {
      query: (_text: string, values: unknown[]) => {
        queries.push(values);
        return Promise.resolve({ rows });
      },
    };
    const versions = await listSymbolFreezes(client as never, {
      accountId: '01900000-0000-7000-8000-00000000a001',
      symbol: 'R_100',
      versionId: `sha256:${'2'.repeat(64)}`,
      data: 'ticks',
      validation,
    });
    expect(queries).toEqual([
      ['01900000-0000-7000-8000-00000000a001', 'R_100', `sha256:${'2'.repeat(64)}`],
    ]);
    expect(versions.map((item) => [item.outcome, item.code, item.same_family])).toEqual([
      ['not_validated', 'hash_mismatch', true],
      ['not_validated', 'data_unavailable', true],
      ['passed', null, true],
      [null, null, true],
      [null, null, false],
      [null, null, false],
    ]);
  });
});
