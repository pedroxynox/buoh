import { readFileSync } from 'node:fs';

import {
  canonicalJson,
  deriveResearchSearchId,
  researchConfirmationFamilySchema,
  researchFamilyStatsSchema,
  researchSearchSpecSchema,
  STRATEGY_MARKETS,
  type ResearchSearchSpec,
} from '@buoh/contracts';
import { describe, expect, it } from 'vitest';

import type { FamilyCandidateRow } from '../src/queue/store.js';
import type { FamilyConfirmationRow } from '../src/research/confirmation-store.js';
import {
  composeConfirmationFamily,
  composeFamily,
  ResearchFamilyIntegrityError,
} from '../src/research/family.js';
import { confirmationFixture } from './confirmation-fixture.js';
import { useDeterminismGuards } from './support.js';

// Las confirmaciones en la familia de ticks del oro y la familia unida de una finalista confirmada
// (ADR-0033 §5; PR 3b2 de su §9), compuestas sin PostgreSQL. Las consultas, con la validación
// solapada, se prueban contra PostgreSQL en integration/research.test.ts.
useDeterminismGuards();

const FIXTURE = JSON.parse(
  readFileSync(
    new URL('../../../packages/contracts/test/fixtures/research-contracts.json', import.meta.url),
    'utf8',
  ),
) as { spec: ResearchSearchSpec };

/** Una búsqueda del oro en ticks con sus tres series, con su semilla. */
const gold = (seed: number): ResearchSearchSpec =>
  researchSearchSpecSchema.parse({ ...structuredClone(FIXTURE.spec), seed: String(seed) });

const stats = (count: number, sum: bigint, squares: bigint) => ({
  count,
  sum_micros: sum.toString(),
  sum_squares_micros: squares.toString(),
});

/** Una búsqueda candidata consistente, con los mismos estadísticos en cada serie. */
function consistent(spec: ResearchSearchSpec, validation: number, train: number) {
  const searchId = deriveResearchSearchId(spec);
  return {
    searchId,
    specJcs: canonicalJson(spec),
    summarized: true,
    outcome: 'consistent',
    statisticsJcs: canonicalJson({
      search_id: searchId,
      series: spec.series.map((series) => ({
        role: series.role,
        symbol: series.symbol,
        train: stats(train, 7n, 49n * BigInt(train)),
        validation: stats(validation, -2n, 4n * BigInt(validation)),
      })),
    }),
  } satisfies FamilyCandidateRow;
}

const running = (spec: ResearchSearchSpec): FamilyCandidateRow => ({
  searchId: deriveResearchSearchId(spec),
  specJcs: canonicalJson(spec),
  summarized: false,
  outcome: null,
  statisticsJcs: null,
});

/** La confirmación de la fixture, sin resumen, consistente o inconsistente. */
function confirmation(
  state: 'running' | 'consistent' | 'inconsistent',
  fixture = confirmationFixture(),
): FamilyConfirmationRow {
  return {
    confirmationId: fixture.confirmationId,
    specJcs: canonicalJson(fixture.spec),
    summaryJcs: state === 'running' ? null : canonicalJson(fixture.summary),
    statistics: state === 'running' ? null : state,
  };
}

describe('las confirmaciones en la familia de ticks del oro', () => {
  it('suman en la serie del mercado de una búsqueda del oro en ticks, no en sus controles', () => {
    const spec = gold(1);
    const fixture = confirmationFixture();
    const search = consistent(spec, 30, 100);
    const family = composeFamily(
      deriveResearchSearchId(spec),
      spec,
      [search],
      [confirmation('consistent', fixture)],
    );
    expect(researchFamilyStatsSchema.parse(family)).toEqual(family);
    const [market, shuffled, r100] = family.series;
    expect(market?.searches.map((item) => item.search_id).sort()).toEqual(
      [search.searchId, fixture.confirmationId].sort(),
    );
    const own = market?.searches.find((item) => item.search_id === fixture.confirmationId);
    // Su fila, con las 3 finalistas de su especificación y los estadísticos de su resumen.
    expect(own).toEqual({
      search_id: fixture.confirmationId,
      state: 'consistent',
      validation_finalists: 3,
      statistics: fixture.summary.statistics,
    });
    const measured = fixture.summary.statistics.validation;
    expect(market?.validation.n).toBe(40 + Math.max(3, measured.count));
    expect(market?.validation.statistics).toEqual({
      count: 30 + measured.count,
      sum_micros: (-2n + BigInt(measured.sum_micros)).toString(),
      sum_squares_micros: (120n + BigInt(measured.sum_squares_micros)).toString(),
    });
    expect(market?.train.n).toBe(100 + fixture.summary.statistics.train.count);
    for (const series of [shuffled, r100]) {
      expect(series?.searches.map((item) => item.search_id)).toEqual([search.searchId]);
    }
  });

  it('sin resumen cuenta sus finalistas; inconsistente, las cuenta y bloquea la familia', () => {
    const spec = gold(2);
    const id = deriveResearchSearchId(spec);
    const open = composeFamily(id, spec, [running(spec)], [confirmation('running')]);
    expect(open.series[0]?.validation.n).toBe(40 + 3);
    expect(open.series[0]?.searches.map((item) => item.state).sort()).toEqual([
      'running',
      'running',
    ]);
    expect([open.pending, open.blocked]).toEqual([false, false]);
    const inconsistent = composeFamily(id, spec, [running(spec)], [confirmation('inconsistent')]);
    expect(inconsistent.series[0]?.validation.n).toBe(40 + 3);
    expect(
      inconsistent.series[0]?.searches.find((item) => item.state === 'inconsistent')?.statistics,
    ).toBeNull();
    expect([inconsistent.pending, inconsistent.blocked]).toEqual([false, true]);
  });

  it('no suman en la familia de una búsqueda de R_100 ni en la de una búsqueda en velas', () => {
    const spec = structuredClone(FIXTURE.spec);
    const r100 = researchSearchSpecSchema.parse({
      ...spec,
      market: { ...spec.market, symbol: 'R_100', quality_profile_id: 'deriv_options-v1-r_100' },
      grammar: {
        ...spec.grammar,
        multiplier:
          spec.grammar.multiplier === null
            ? null
            : { ...spec.grammar.multiplier, multipliers: [...STRATEGY_MARKETS.R_100.multipliers] },
      },
      series: spec.series
        .filter((series) => series.role !== 'r_100')
        .map((series) => ({
          ...series,
          symbol: 'R_100',
          sequences: ['R_100', 'lotes_cotizaciones', 'lotes_historia_r_100', 'lotes_horarios'],
        })),
    });
    const other = composeFamily(
      deriveResearchSearchId(r100),
      r100,
      [running(r100)],
      [confirmation('consistent')],
    );
    expect(other.series.flatMap((series) => series.searches).length).toBe(2);
    expect(other.series[0]?.validation.n).toBe(40);
    const fixture = confirmationFixture();
    const candles = composeFamily(
      fixture.searchId,
      fixture.search,
      [running(fixture.search)],
      [confirmation('consistent', fixture)],
    );
    expect(candles.data).toBe('deriv_candles');
    expect(
      candles.series.flatMap((series) => series.searches.map((item) => item.search_id)),
    ).not.toContain(fixture.confirmationId);
  });

  it('una confirmación guardada que no pasa sus comprobaciones es un error de integridad', () => {
    const fixture = confirmationFixture();
    const spec = gold(3);
    const compose = (row: FamilyConfirmationRow) => () =>
      composeFamily(deriveResearchSearchId(spec), spec, [running(spec)], [row]);
    const good = confirmation('consistent', fixture);
    const other = confirmationFixture({ seed: '99' });
    for (const row of [
      // El resumen de otra confirmación.
      { ...good, summaryJcs: canonicalJson(other.summary) },
      // Otra especificación, con otra identidad.
      { ...good, specJcs: canonicalJson(other.spec) },
      // Un JCS que no es el guardado.
      { ...good, specJcs: JSON.stringify(fixture.spec, null, 1) },
      // Un resumen sin cómo quedaron sus estadísticos.
      { ...good, statistics: null },
    ]) {
      expect(compose(row)).toThrow(ResearchFamilyIntegrityError);
    }
  });
});

describe('composeConfirmationFamily', () => {
  it('une la familia en velas y la de ticks, y la unión suma las dos', () => {
    const fixture = confirmationFixture();
    const candle = consistent(fixture.search, 50, 1000);
    const tick = running(gold(4));
    const family = composeConfirmationFamily(
      fixture.confirmationId,
      fixture.searchId,
      [candle],
      [tick],
      [confirmation('consistent', fixture)],
    );
    expect(researchConfirmationFamilySchema.parse(family)).toEqual(family);
    const summary = fixture.summary.statistics;
    // En velas, la búsqueda: el mayor de sus 3 finalistas registradas y sus 50 medidas.
    expect(family.candles.searches.map((item) => item.search_id)).toEqual([fixture.searchId]);
    expect(family.candles.validation).toEqual({ n: 50, statistics: stats(50, -2n, 200n) });
    expect(family.candles.train).toEqual({ n: 1000, statistics: stats(1000, 7n, 49_000n) });
    // En ticks, la búsqueda del oro en curso, con sus 40, y la confirmación.
    expect(family.ticks.searches.map((item) => item.search_id).sort()).toEqual(
      [tick.searchId, fixture.confirmationId].sort(),
    );
    expect(family.ticks.validation.n).toBe(40 + Math.max(3, summary.validation.count));
    expect(family.union.validation).toEqual({
      n: 50 + 40 + Math.max(3, summary.validation.count),
      statistics: {
        count: 50 + summary.validation.count,
        sum_micros: (-2n + BigInt(summary.validation.sum_micros)).toString(),
        sum_squares_micros: (200n + BigInt(summary.validation.sum_squares_micros)).toString(),
      },
    });
    expect(family.union.train).toEqual({
      n: 1000 + summary.train.count,
      statistics: {
        count: 1000 + summary.train.count,
        sum_micros: (7n + BigInt(summary.train.sum_micros)).toString(),
        sum_squares_micros: (49_000n + BigInt(summary.train.sum_squares_micros)).toString(),
      },
    });
    expect([family.pending, family.blocked]).toEqual([false, false]);
  });

  it('pending y blocked salen de cualquiera de las dos familias', () => {
    const fixture = confirmationFixture();
    const compose = (candle: FamilyCandidateRow, state: 'running' | 'inconsistent') =>
      composeConfirmationFamily(
        fixture.confirmationId,
        fixture.searchId,
        [candle],
        [],
        [confirmation(state, fixture)],
      );
    const pending = compose({ ...running(fixture.search), summarized: true }, 'running');
    expect([pending.pending, pending.blocked]).toEqual([true, false]);
    const blocked = compose(consistent(fixture.search, 5, 10), 'inconsistent');
    expect([blocked.pending, blocked.blocked]).toEqual([false, true]);
    const failed = compose(
      { ...running(fixture.search), summarized: true, outcome: 'failed' },
      'running',
    );
    expect([failed.pending, failed.blocked]).toEqual([false, true]);
  });
});
