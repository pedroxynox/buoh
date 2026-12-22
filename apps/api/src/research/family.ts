import {
  canonicalJson,
  EVALUATION_SCHEMA_VERSION,
  FAMILY_SEARCHES_MAX,
  researchFamilyStatsSchema,
  researchSearchSpecSchema,
  type ResearchFamilyStats,
  type ResearchSearchSpec,
} from '@buoh/contracts';

import type { Queryable } from '../accounts/store.js';
import { listFamilyCandidates, type FamilyCandidateRow } from '../queue/store.js';
import { searchStatisticsSchema, type SearchStatistics } from './statistics.js';
import { findResearchSearch } from './store.js';

/**
 * La familia de una búsqueda (ADR-0025 §3), la respuesta de
 * `GET /api/v1/investigacion/familias/{busqueda}`: de cada serie de la búsqueda, las búsquedas de
 * la cuenta con una serie del mismo papel y del mismo símbolo, de la misma clase de datos y con la
 * ventana de validación solapada, también la consultada, con su estado y sus estadísticos, y lo que
 * suman. Lee solo PostgreSQL.
 */

type FamilySeries = ResearchFamilyStats['series'][number];
type FamilySearch = FamilySeries['searches'][number];
type Statistics = FamilySeries['validation']['statistics'];

/** Una búsqueda o unos estadísticos guardados que no pasan su contrato. No repite su contenido. */
export class ResearchFamilyIntegrityError extends TypeError {
  constructor() {
    super('Una búsqueda o unos estadísticos guardados no pasan sus comprobaciones.');
    this.name = 'ResearchFamilyIntegrityError';
  }
}

/** La familia pasa de `FAMILY_SEARCHES_MAX` búsquedas en una serie, que no caben en su contrato. */
export class FamilyTooLargeError extends RangeError {
  constructor() {
    super('La familia de la búsqueda no cabe en su respuesta.');
    this.name = 'FamilyTooLargeError';
  }
}

function parseSpec(text: string): ResearchSearchSpec {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ResearchFamilyIntegrityError();
  }
  const spec = researchSearchSpecSchema.safeParse(parsed);
  if (!spec.success || canonicalJson(spec.data) !== text) {
    throw new ResearchFamilyIntegrityError();
  }
  return spec.data;
}

/** Los estadísticos guardados de una búsqueda, validados: su JCS tiene que ser el guardado. */
export function parseStoredStatistics(text: string, searchId: string): SearchStatistics {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ResearchFamilyIntegrityError();
  }
  const statistics = searchStatisticsSchema.safeParse(parsed);
  if (
    !statistics.success ||
    canonicalJson(statistics.data) !== text ||
    statistics.data.search_id !== searchId
  ) {
    throw new ResearchFamilyIntegrityError();
  }
  return statistics.data;
}

/** El estado de una búsqueda en la familia (`FAMILY_SEARCH_STATES`). */
function stateOf(row: FamilyCandidateRow): FamilySearch['state'] {
  if (!row.summarized) {
    return 'running';
  }
  return row.outcome ?? 'pending';
}

const add = (total: Statistics, item: Statistics): Statistics => ({
  count: total.count + item.count,
  sum_micros: (BigInt(total.sum_micros) + BigInt(item.sum_micros)).toString(),
  sum_squares_micros: (
    BigInt(total.sum_squares_micros) + BigInt(item.sum_squares_micros)
  ).toString(),
});

const EMPTY: Statistics = { count: 0, sum_micros: '0', sum_squares_micros: '0' };

/**
 * Compone la familia de `spec` con sus candidatas: las búsquedas de la misma clase de datos con la
 * validación solapada, también la consultada. Es pura, sin PostgreSQL.
 */
export function composeFamily(
  searchId: string,
  spec: ResearchSearchSpec,
  candidates: readonly FamilyCandidateRow[],
): ResearchFamilyStats {
  const parsed = candidates.map((row) => ({
    row,
    spec: parseSpec(row.specJcs),
    state: stateOf(row),
    statistics:
      row.statisticsJcs === null ? null : parseStoredStatistics(row.statisticsJcs, row.searchId),
  }));
  const series = spec.series.map((target): FamilySeries => {
    const searches: FamilySearch[] = [];
    let n = 0;
    let validation = EMPTY;
    let train = EMPTY;
    for (const item of parsed) {
      const own = item.spec.series.find(
        (series) => series.role === target.role && series.symbol === target.symbol,
      );
      if (own === undefined) {
        continue;
      }
      const shown = item.state === 'consistent' || item.state === 'asserted';
      const stored = item.statistics?.series.find(
        (series) => series.role === target.role && series.symbol === target.symbol,
      );
      if (shown && stored === undefined) {
        throw new ResearchFamilyIntegrityError();
      }
      const statistics =
        shown && stored !== undefined
          ? { train: stored.train, validation: stored.validation }
          : null;
      searches.push({
        search_id: item.row.searchId,
        state: item.state,
        validation_finalists: own.validation_finalists,
        statistics,
      });
      if (statistics === null) {
        n += own.validation_finalists;
      } else {
        n += Math.max(own.validation_finalists, statistics.validation.count);
        validation = add(validation, statistics.validation);
        train = add(train, statistics.train);
      }
    }
    if (searches.length > FAMILY_SEARCHES_MAX) {
      throw new FamilyTooLargeError();
    }
    searches.sort((left, right) =>
      left.search_id < right.search_id ? -1 : left.search_id > right.search_id ? 1 : 0,
    );
    return {
      role: target.role,
      symbol: target.symbol,
      searches,
      validation: { n, statistics: validation },
      train: { n: train.count, statistics: train },
    };
  });
  const states = series.flatMap((item) => item.searches.map((search) => search.state));
  return researchFamilyStatsSchema.parse({
    schema_version: EVALUATION_SCHEMA_VERSION,
    search_id: searchId,
    data: spec.market.data,
    series,
    pending: states.includes('pending'),
    blocked: states.includes('inconsistent') || states.includes('failed'),
  });
}

/** La familia de una búsqueda de la cuenta, o `null` si la cuenta no la tiene. */
export async function readFamily(
  client: Queryable,
  accountId: string,
  searchId: string,
): Promise<ResearchFamilyStats | null> {
  const search = await findResearchSearch(client, accountId, searchId);
  if (search === null) {
    return null;
  }
  const spec = parseSpec(search.specJcs);
  const candidates = await listFamilyCandidates(client, {
    accountId,
    data: spec.market.data,
    fromUtc: spec.windows.validation.from_utc,
    toUtc: spec.windows.validation.to_utc,
  });
  return composeFamily(searchId, spec, candidates);
}
