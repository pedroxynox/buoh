import { readFileSync } from 'node:fs';

import {
  canonicalJson,
  deriveResearchSearchId,
  FAMILY_SEARCHES_MAX,
  researchFamilyStatsSchema,
  researchSearchSpecSchema,
  STRATEGY_MARKETS,
  type JsonValue,
  type ResearchSearchSpec,
} from '@buoh/contracts';
import { describe, expect, it } from 'vitest';

import type { FamilyCandidateRow, StatisticsOutcomeColumn } from '../src/queue/store.js';
import {
  composeFamily,
  FamilyTooLargeError,
  ResearchFamilyIntegrityError,
} from '../src/research/family.js';
import { useDeterminismGuards } from './support.js';

// La familia de una búsqueda (ADR-0025 §3) compuesta con sus candidatas, sin PostgreSQL: sus series,
// el estado de cada búsqueda, N_val con lo registrado y lo medido, las sumas, pending y blocked. La
// consulta de las candidatas, con la clase de datos y la validación solapada, se prueba contra
// PostgreSQL en integration/family.test.ts.
useDeterminismGuards();

const FIXTURE = JSON.parse(
  readFileSync(
    new URL('../../../packages/contracts/test/fixtures/research-contracts.json', import.meta.url),
    'utf8',
  ),
) as { spec: ResearchSearchSpec };

/** Una búsqueda del oro con sus tres series, y otra de R_100 con dos, con otra semilla. */
const gold = (seed: number, finalists = 40): ResearchSearchSpec =>
  researchSearchSpecSchema.parse({
    ...structuredClone(FIXTURE.spec),
    seed: String(seed),
    series: FIXTURE.spec.series.map((series) => ({ ...series, validation_finalists: finalists })),
  });
const r100 = (seed: number): ResearchSearchSpec => {
  const spec = structuredClone(FIXTURE.spec);
  return researchSearchSpecSchema.parse({
    ...spec,
    market: {
      ...spec.market,
      symbol: 'R_100',
      quality_profile_id: 'deriv_options-v1-r_100',
    },
    grammar: {
      ...spec.grammar,
      multiplier:
        spec.grammar.multiplier === null
          ? null
          : { ...spec.grammar.multiplier, multipliers: [...STRATEGY_MARKETS.R_100.multipliers] },
    },
    seed: String(seed),
    series: [
      {
        role: 'market',
        symbol: 'R_100',
        sequences: ['R_100', 'lotes_cotizaciones', 'lotes_historia_r_100', 'lotes_horarios'],
        validation_finalists: 10,
      },
      {
        role: 'shuffled',
        symbol: 'R_100',
        sequences: ['R_100', 'lotes_cotizaciones', 'lotes_historia_r_100', 'lotes_horarios'],
        validation_finalists: 10,
      },
    ],
  });
};

const stats = (count: number, sum: bigint, squares: bigint) => ({
  count,
  sum_micros: sum.toString(),
  sum_squares_micros: squares.toString(),
});

/** Los estadísticos guardados de una búsqueda: los mismos en cada serie, salvo `count`. */
function stored(spec: ResearchSearchSpec, validation: number, train = 100) {
  return canonicalJson({
    search_id: deriveResearchSearchId(spec),
    series: spec.series.map((series) => ({
      role: series.role,
      symbol: series.symbol,
      train: stats(train, 5n, 25n * BigInt(train)),
      validation: stats(validation, -3n, 9n * BigInt(validation)),
    })),
  });
}

function candidate(
  spec: ResearchSearchSpec,
  state: 'running' | 'pending' | StatisticsOutcomeColumn,
  validation = 30,
): FamilyCandidateRow {
  const withStatistics = state === 'consistent' || state === 'asserted' || state === 'inconsistent';
  return {
    searchId: deriveResearchSearchId(spec),
    specJcs: canonicalJson(spec),
    summarized: state !== 'running',
    outcome: state === 'running' || state === 'pending' ? null : state,
    statisticsJcs: withStatistics ? stored(spec, validation) : null,
  };
}

describe('composeFamily', () => {
  it('una búsqueda sola, en curso, cuenta sus finalistas registradas y no bloquea', () => {
    const spec = gold(1);
    const family = composeFamily(deriveResearchSearchId(spec), spec, [candidate(spec, 'running')]);
    expect(researchFamilyStatsSchema.parse(family)).toEqual(family);
    expect(family.data).toBe('ticks');
    expect(family.series.map((series) => [series.role, series.symbol])).toEqual([
      ['market', 'frxXAUUSD'],
      ['shuffled', 'frxXAUUSD'],
      ['r_100', 'R_100'],
    ]);
    for (const series of family.series) {
      expect(series.searches).toEqual([
        {
          search_id: deriveResearchSearchId(spec),
          state: 'running',
          validation_finalists: 40,
          statistics: null,
        },
      ]);
      expect(series.validation).toEqual({ n: 40, statistics: stats(0, 0n, 0n) });
      expect(series.train).toEqual({ n: 0, statistics: stats(0, 0n, 0n) });
    }
    expect([family.pending, family.blocked]).toEqual([false, false]);
  });

  it('N_val suma de cada una el mayor de lo registrado y lo medido, y las sumas solo las que los tienen', () => {
    const target = gold(1, 40);
    const rows = [
      candidate(target, 'consistent', 30), // 40 registradas, 30 medidas: cuenta 40.
      candidate(gold(2, 20), 'asserted', 25), // 20 registradas, 25 medidas: cuenta 25.
      candidate(gold(3, 7), 'running'), // 7, sin sumas.
    ];
    const family = composeFamily(deriveResearchSearchId(target), target, rows);
    const market = family.series[0];
    expect(market?.validation).toEqual({ n: 72, statistics: stats(55, -6n, 9n * 55n) });
    expect(market?.train).toEqual({ n: 200, statistics: stats(200, 10n, 25n * 200n) });
    expect(market?.searches.map((search) => search.search_id)).toEqual(
      rows.map((row) => row.searchId).sort(),
    );
    expect([family.pending, family.blocked]).toEqual([false, false]);
  });

  it('pending con una búsqueda que espera sus estadísticos; blocked con una inconsistente o fallida, sin sus sumas', () => {
    const target = gold(1);
    const id = deriveResearchSearchId(target);
    const pending = composeFamily(id, target, [
      candidate(target, 'consistent'),
      candidate(gold(2), 'pending'),
    ]);
    expect([pending.pending, pending.blocked]).toEqual([true, false]);
    for (const state of ['inconsistent', 'failed'] as const) {
      const family = composeFamily(id, target, [
        candidate(target, 'consistent'),
        candidate(gold(2), state),
      ]);
      expect([family.pending, family.blocked], state).toEqual([false, true]);
      const other = family.series[0]?.searches.find(
        (search) => search.search_id === deriveResearchSearchId(gold(2)),
      );
      expect(other).toMatchObject({ state, statistics: null });
      // Cuenta en N_val con lo registrado, sin sus sumas.
      expect(family.series[0]?.validation.n).toBe(80);
      expect(family.series[0]?.validation.statistics.count).toBe(30);
    }
  });

  it('cada serie cuenta solo las de su papel y su símbolo: R_100 en vivo no es el control de R_100 del oro', () => {
    const target = gold(1);
    const other = r100(5);
    const family = composeFamily(deriveResearchSearchId(target), target, [
      candidate(target, 'consistent'),
      candidate(other, 'consistent'),
    ]);
    for (const series of family.series) {
      expect(
        series.searches.map((search) => search.search_id),
        series.role,
      ).toEqual([deriveResearchSearchId(target)]);
    }
    const r100Family = composeFamily(deriveResearchSearchId(other), other, [
      candidate(target, 'consistent'),
      candidate(other, 'consistent'),
    ]);
    expect(r100Family.series.map((series) => series.searches.length)).toEqual([1, 1]);
  });

  // Valida 1001 especificaciones: con verify:pr en paralelo pasó una vez de los 5 s de Vitest.
  it('con más de FAMILY_SEARCHES_MAX búsquedas en una serie, no cabe', { timeout: 30_000 }, () => {
    const target = gold(1);
    // Sin validar cada una en la prueba: solo cambia la semilla, que la deja válida.
    const rows = Array.from({ length: FAMILY_SEARCHES_MAX + 1 }, (_, index) =>
      candidate({ ...target, seed: String(index + 1) }, 'running'),
    );
    expect(() => composeFamily(deriveResearchSearchId(target), target, rows)).toThrow(
      FamilyTooLargeError,
    );
  });

  it('unos estadísticos guardados de otra búsqueda, sin la serie, o una especificación que no es su JCS, son un error', () => {
    const target = gold(1);
    const id = deriveResearchSearchId(target);
    const own = candidate(target, 'consistent');
    for (const row of [
      { ...own, statisticsJcs: stored(gold(2), 30) },
      {
        ...own,
        statisticsJcs: canonicalJson({
          ...(JSON.parse(stored(target, 30)) as object),
          series: (JSON.parse(stored(target, 30)) as { series: JsonValue[] }).series.slice(0, 2),
        }),
      },
      { ...own, specJcs: JSON.stringify(target, null, 1) },
      { ...own, statisticsJcs: '{' },
    ]) {
      expect(() => composeFamily(id, target, [row])).toThrow(ResearchFamilyIntegrityError);
    }
  });
});
