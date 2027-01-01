import { readFileSync } from 'node:fs';

import {
  canonicalJson,
  deriveResearchConfirmationId,
  deriveResearchSearchId,
  deriveStrategyVersionId,
  deriveTickVersion,
  researchConfirmationSpecSchema,
  researchConfirmationStatistics,
  researchConfirmationSummarySchema,
  researchSearchSpecSchema,
  researchSearchSummarySchema,
  sha256Hex,
  TICK_VERSION_PROFILES,
  tickSequences,
  type ResearchCandidateList,
  type ResearchConfirmationSpec,
  type ResearchConfirmationSummary,
  type ResearchSearchSpec,
  type ResearchSearchSummary,
  type StrategyDefinition,
} from '@buoh/contracts';

/**
 * Una búsqueda del oro en velas de la versión 1.1.0 del motor, con su resumen, y su confirmación en
 * ticks con su resumen (ADR-0033 §3 y §4), todos válidos y con sus identidades calculadas: las
 * finalistas son tres definiciones en velas de los vectores de `test-vectors/research-tick-version/v1`,
 * con sus números 3, 17 y 42, y sus versiones en ticks (`deriveTickVersion`). Las listas de la
 * búsqueda, con sus manifiestos en JCS y sus partes, se guardan en `temporal/`, y su copia, en
 * `permanente/` (`stores`).
 */

const VECTORS = JSON.parse(
  readFileSync(
    new URL('../../../test-vectors/research-tick-version/v1/versions.json', import.meta.url),
    'utf8',
  ),
) as { cases: { definition: StrategyDefinition }[] };
const SEARCH_EXAMPLE = (
  JSON.parse(
    readFileSync(
      new URL('../../../packages/contracts/test/fixtures/research-contracts.json', import.meta.url),
      'utf8',
    ),
  ) as { spec: ResearchSearchSpec }
).spec;

/** Las secuencias de la serie en velas del oro: las velas de Deriv con su historia. */
export const CANDLE_SEQUENCES = [
  'lotes_cotizaciones',
  'lotes_historia_velas',
  'lotes_horarios',
  'lotes_velas',
];
/** Los números de las finalistas de la búsqueda, en su orden. */
export const FINALIST_NUMBERS = [3, 17, 42] as const;
const ROWS = 60_000;

const interval = (from: string, to: string) => ({ from_utc: from, to_utc: to });

export interface ConfirmationFixtureOptions {
  readonly period?: { readonly from_utc: string; readonly to_utc: string };
  readonly train?: { readonly from_utc: string; readonly to_utc: string };
  readonly validation?: { readonly from_utc: string; readonly to_utc: string };
  /** La semilla de la búsqueda, para que cada prueba tenga la suya. */
  readonly seed?: string;
}

export interface ConfirmationFixture {
  readonly search: ResearchSearchSpec;
  readonly searchId: string;
  /** El resumen de la búsqueda, con sus listas en `temporal/`. */
  readonly searchSummary: ResearchSearchSummary;
  /** El manifiesto de cada lista, en JCS, con su SHA-256, y sus partes, en el orden de sus series. */
  readonly lists: readonly {
    readonly sha256: string;
    readonly text: string;
    readonly list: ResearchCandidateList;
  }[];
  readonly candles: readonly StrategyDefinition[];
  readonly ticks: readonly StrategyDefinition[];
  readonly spec: ResearchConfirmationSpec;
  readonly confirmationId: string;
  readonly summary: ResearchConfirmationSummary;
}

/** Las partes de una lista de `rows` filas: de 50 000 salvo la última, con un hash por serie. */
function partsOf(seed: string, role: string, rows: number): ResearchCandidateList['parts'] {
  const parts: ResearchCandidateList['parts'] = [];
  for (let index = 0; index * 50_000 < rows; index += 1) {
    parts.push({
      part_index: index,
      row_count: Math.min(50_000, rows - index * 50_000),
      object_sha256: sha256Hex(`parte ${seed} ${role} ${String(index)}`),
      object_bytes: 1000 + index,
      logical_sha256: sha256Hex(`filas ${seed} ${role} ${String(index)}`),
      logical_bytes: 5000 + index,
    });
  }
  return parts;
}

export function confirmationFixture(options: ConfirmationFixtureOptions = {}): ConfirmationFixture {
  const period = options.period ?? interval('2025-12-26T00:00:00.000Z', '2026-12-28T00:00:00.000Z');
  const train = options.train ?? interval('2026-01-02T00:00:00.000Z', '2026-09-29T00:00:00.000Z');
  const validation = options.validation ?? interval('2026-09-29T00:00:00.000Z', period.to_utc);
  const seed = options.seed ?? '7';
  const search = researchSearchSpecSchema.parse({
    ...structuredClone(SEARCH_EXAMPLE),
    market: {
      source: 'deriv_options',
      symbol: 'frxXAUUSD',
      data: 'deriv_candles',
      quality_profile_id: 'deriv_options-lotes-v1-velas',
      quality_profile_sha256: 'cfd28f452e86d54ec22e908a761ff6e53163bdbf1bcd14332941ce326dc3bbec',
    },
    grammar: { ...structuredClone(SEARCH_EXAMPLE.grammar), timeframes: ['1m', '5m'] },
    period,
    windows: { train, validation },
    series: [
      { role: 'market', symbol: 'frxXAUUSD', sequences: CANDLE_SEQUENCES, validation_finalists: 3 },
      {
        role: 'shuffled',
        symbol: 'frxXAUUSD',
        sequences: CANDLE_SEQUENCES,
        validation_finalists: 3,
      },
    ],
    versions: { engine: '1.1.0', evaluator: '1.0.0' },
    seed,
  });
  const searchId = deriveResearchSearchId(search);
  const candles = VECTORS.cases.slice(0, 3).map((item) => item.definition);
  const ticks = candles.map((definition) => deriveTickVersion(definition));
  const lists = (['market', 'shuffled'] as const).map((role) => {
    const list: ResearchCandidateList = {
      schema_version: '1.0.0',
      search_id: searchId,
      role,
      symbol: 'frxXAUUSD',
      row_count: ROWS,
      parts: partsOf(seed, role, ROWS),
    };
    const text = canonicalJson(list);
    return { sha256: sha256Hex(text), text, list };
  });
  const statistics = {
    train: { count: ROWS, sum_micros: '0', sum_squares_micros: '0' },
    validation: { count: 3, sum_micros: '0', sum_squares_micros: '0' },
  };
  const searchSummary = researchSearchSummarySchema.parse({
    schema_version: '1.0.0',
    search_id: searchId,
    outcome: 'completed',
    started_at_utc: '2026-12-30T10:00:00.000Z',
    finished_at_utc: '2026-12-30T12:00:00.000Z',
    series: lists.map((item, index) => ({
      role: item.list.role,
      symbol: 'frxXAUUSD',
      evaluated: { random: ROWS, evolutionary: 0, optuna: 0 },
      duplicates: 0,
      validation_measurements: 3,
      filters: [],
      control: index === 0 ? null : 'not_approved',
      list: { manifest_sha256: item.sha256, row_count: ROWS, location: 'temporal' },
      statistics,
    })),
    finalists: candles.map((definition, index) => ({
      candidate_number: FINALIST_NUMBERS[index] ?? 0,
      strategy_version_id: deriveStrategyVersionId(definition),
    })),
    pbo: '0.250000',
    environment: {
      python_version: '3.14.10',
      engine_version: '1.1.0',
      cpu_model: 'AMD EPYC-Milan Processor',
      packages: [{ name: 'numpy', version: '2.5.5' }],
    },
  });
  const market = search.series[0];
  const spec = researchConfirmationSpecSchema.parse({
    schema_version: '1.0.0',
    search_id: searchId,
    candidate_numbers: [...FINALIST_NUMBERS],
    market: {
      source: 'deriv_options',
      symbol: 'frxXAUUSD',
      data: 'ticks',
      ...TICK_VERSION_PROFILES.frxXAUUSD,
    },
    period,
    windows: { train, validation },
    series: { symbol: 'frxXAUUSD', sequences: tickSequences('frxXAUUSD', market?.sequences ?? []) },
    validation_finalists: 3,
    lists: {
      location: 'permanente',
      manifests: lists.map((item) => ({ role: item.list.role, manifest_sha256: item.sha256 })),
    },
    execution: search.execution,
    versions: { engine: '1.1.0', evaluator: '1.0.0' },
    engine_commit: '893667071a8ea2e22d3c7af7785df1914b4d517c',
  });
  const confirmationId = deriveResearchConfirmationId(spec);
  const metrics = [
    { train: 1_250_000, validation: -340_000 },
    { train: -75_000, validation: 910_000 },
    { train: 3_000_001, validation: 0 },
  ];
  const rows = ticks.map((definition, index) => ({
    candidate_number: FINALIST_NUMBERS[index] ?? 0,
    strategy_version_id: deriveStrategyVersionId(definition),
    train: {
      metric_micros: metrics[index]?.train ?? 0,
      trade_count: 800,
      decisions_fingerprint: sha256Hex(`decisiones ${String(index)}`),
    },
    validation: { metric_micros: metrics[index]?.validation ?? 0, trade_count: 200 },
  }));
  const summary = researchConfirmationSummarySchema.parse({
    schema_version: '1.0.0',
    confirmation_id: confirmationId,
    outcome: 'completed',
    started_at_utc: '2027-01-05T10:00:00.000Z',
    finished_at_utc: '2027-01-05T14:30:00.000Z',
    finalists: rows,
    statistics: researchConfirmationStatistics({ finalists: rows }),
    environment: {
      python_version: '3.14.10',
      engine_version: '1.1.0',
      cpu_model: 'AMD EPYC-Milan Processor',
      packages: [{ name: 'numpy', version: '2.5.5' }],
    },
  });
  return {
    search,
    searchId,
    searchSummary,
    lists,
    candles,
    ticks,
    spec,
    confirmationId,
    summary,
  };
}

/**
 * Los objetos de `buoh-investigacion` de la confirmación: cada manifiesto, en `temporal/` y su copia
 * en `permanente/`, con el tamaño de cada parte en los dos prefijos, y la versión en ticks de cada
 * finalista en `permanente/estrategias/`, por su huella.
 */
export function confirmationObjects(fixture: ConfirmationFixture): {
  readonly bytes: ReadonlyMap<string, string>;
  readonly sizes: ReadonlyMap<string, number>;
} {
  const bytes = new Map<string, string>();
  const sizes = new Map<string, number>();
  for (const location of ['temporal', 'permanente']) {
    for (const item of fixture.lists) {
      bytes.set(`${location}/${item.sha256}`, item.text);
      for (const part of item.list.parts) {
        sizes.set(`${location}/${part.object_sha256}`, part.object_bytes);
      }
    }
  }
  for (const definition of fixture.ticks) {
    const text = canonicalJson(definition);
    bytes.set(`permanente/estrategias/${sha256Hex(text)}`, text);
  }
  return { bytes, sizes };
}
