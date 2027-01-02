import {
  canonicalJson,
  deriveResearchConfirmationId,
  EVALUATION_SCHEMA_VERSION,
  FAMILY_SEARCHES_MAX,
  researchConfirmationFamilySchema,
  researchConfirmationSpecSchema,
  researchConfirmationSummarySchema,
  researchFamilyStatsSchema,
  researchSearchSpecSchema,
  type ResearchConfirmationFamily,
  type ResearchConfirmationSpec,
  type ResearchFamilyStats,
  type ResearchSearchSpec,
} from '@buoh/contracts';

import type { Queryable } from '../accounts/store.js';
import { listFamilyCandidates, type FamilyCandidateRow } from '../queue/store.js';
import {
  findResearchConfirmation,
  listFamilyConfirmations,
  type FamilyConfirmationRow,
} from './confirmation-store.js';
import { searchStatisticsSchema, type SearchStatistics } from './statistics.js';
import { findResearchSearch } from './store.js';

/**
 * La familia de una búsqueda (ADR-0025 §3), la respuesta de
 * `GET /api/v1/investigacion/familias/{busqueda}`: de cada serie de la búsqueda, las búsquedas de
 * la cuenta con una serie del mismo papel y del mismo símbolo, de la misma clase de datos y con la
 * ventana de validación solapada, también la consultada, con su estado y sus estadísticos, y lo que
 * suman. Desde el PR 3b2 de ADR-0033 §9, la serie del mercado de una búsqueda del oro en ticks suma
 * también las confirmaciones con la validación solapada (ADR-0033 §5), por su identidad; y, con la
 * identidad de una confirmación, la ruta da la unión de su familia en velas y su familia en ticks
 * (`ResearchConfirmationFamily`). Lee solo PostgreSQL.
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

/** Un documento guardado, validado con su contrato: su JCS tiene que ser el guardado. */
function parseStored<T>(
  text: string,
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ResearchFamilyIntegrityError();
  }
  const document = schema.safeParse(parsed);
  if (!document.success || canonicalJson(document.data as never) !== text) {
    throw new ResearchFamilyIntegrityError();
  }
  return document.data;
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

/** Una serie: su papel y su símbolo. */
interface FamilyTarget {
  readonly role: FamilySeries['role'];
  readonly symbol: FamilySeries['symbol'];
}

/** Una búsqueda candidata, con su especificación, su estado y sus estadísticos, validados. */
interface ParsedCandidate {
  readonly row: FamilyCandidateRow;
  readonly spec: ResearchSearchSpec;
  readonly state: FamilySearch['state'];
  readonly statistics: SearchStatistics | null;
}

function parseCandidates(candidates: readonly FamilyCandidateRow[]): ParsedCandidate[] {
  return candidates.map((row) => ({
    row,
    spec: parseSpec(row.specJcs),
    state: stateOf(row),
    statistics:
      row.statisticsJcs === null ? null : parseStoredStatistics(row.statisticsJcs, row.searchId),
  }));
}

/** Las búsquedas candidatas con una serie de ese papel y ese símbolo, como filas de la familia. */
function searchEntries(target: FamilyTarget, parsed: readonly ParsedCandidate[]): FamilySearch[] {
  const searches: FamilySearch[] = [];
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
    searches.push({
      search_id: item.row.searchId,
      state: item.state,
      validation_finalists: own.validation_finalists,
      statistics:
        shown && stored !== undefined
          ? { train: stored.train, validation: stored.validation }
          : null,
    });
  }
  return searches;
}

/**
 * Las confirmaciones candidatas como filas de la familia de ticks del oro (ADR-0033 §5), por su
 * identidad: `running` sin resumen; `consistent`, con los estadísticos de su resumen, que son los que
 * la API recalculó desde sus filas al registrarlo; e `inconsistent`, sin ellos, si no coincidían.
 */
function confirmationEntries(confirmations: readonly FamilyConfirmationRow[]): FamilySearch[] {
  return confirmations.map((row) => {
    const spec = parseConfirmation(row);
    if (row.summaryJcs === null || row.statistics === null) {
      if (row.summaryJcs !== row.statistics) {
        throw new ResearchFamilyIntegrityError();
      }
      return {
        search_id: row.confirmationId,
        state: 'running',
        validation_finalists: spec.validation_finalists,
        statistics: null,
      };
    }
    const summary = parseStored(row.summaryJcs, researchConfirmationSummarySchema);
    if (summary.confirmation_id !== row.confirmationId) {
      throw new ResearchFamilyIntegrityError();
    }
    return {
      search_id: row.confirmationId,
      state: row.statistics,
      validation_finalists: spec.validation_finalists,
      statistics: row.statistics === 'consistent' ? summary.statistics : null,
    };
  });
}

function parseConfirmation(row: {
  readonly confirmationId: string;
  readonly specJcs: string;
}): ResearchConfirmationSpec {
  const spec = parseStored(row.specJcs, researchConfirmationSpecSchema);
  if (deriveResearchConfirmationId(spec) !== row.confirmationId) {
    throw new ResearchFamilyIntegrityError();
  }
  return spec;
}

type FamilyPart = Pick<FamilySeries, 'searches' | 'train' | 'validation'>;

/**
 * Las filas de una familia, por su identidad, y lo que suman (ADR-0025 §3): `N_val`, de cada una, el
 * mayor de sus `validation_finalists` y de lo medido, y de una sin estadísticos, lo registrado; y las
 * sumas de las que los tienen.
 */
function familyPart(searches: FamilySearch[]): FamilyPart {
  let n = 0;
  let validation = EMPTY;
  let train = EMPTY;
  for (const search of searches) {
    const statistics = search.statistics;
    if (statistics === null) {
      n += search.validation_finalists;
    } else {
      n += Math.max(search.validation_finalists, statistics.validation.count);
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
    searches,
    validation: { n, statistics: validation },
    train: { n: train.count, statistics: train },
  };
}

/** Si la serie es la del mercado del oro en ticks, la que suma las confirmaciones (ADR-0033 §5). */
function countsConfirmations(data: ResearchSearchSpec['market']['data'], target: FamilyTarget) {
  return data === 'ticks' && target.role === 'market' && target.symbol === 'frxXAUUSD';
}

const MARKET_OF_GOLD: FamilyTarget = { role: 'market', symbol: 'frxXAUUSD' };

function statesOf(parts: readonly FamilyPart[]): { pending: boolean; blocked: boolean } {
  const states = parts.flatMap((part) => part.searches.map((search) => search.state));
  return {
    pending: states.includes('pending'),
    blocked: states.includes('inconsistent') || states.includes('failed'),
  };
}

/**
 * Compone la familia de `spec` con sus candidatas: las búsquedas de la misma clase de datos con la
 * validación solapada, también la consultada, y, en la serie del mercado de una del oro en ticks,
 * las confirmaciones con la validación solapada (ADR-0033 §5). Es pura, sin PostgreSQL.
 */
export function composeFamily(
  searchId: string,
  spec: ResearchSearchSpec,
  candidates: readonly FamilyCandidateRow[],
  confirmations: readonly FamilyConfirmationRow[] = [],
): ResearchFamilyStats {
  const parsed = parseCandidates(candidates);
  const confirmed = confirmationEntries(confirmations);
  const series = spec.series.map((target): FamilySeries => {
    const searches = searchEntries(target, parsed);
    if (countsConfirmations(spec.market.data, target)) {
      searches.push(...confirmed);
    }
    return { role: target.role, symbol: target.symbol, ...familyPart(searches) };
  });
  return researchFamilyStatsSchema.parse({
    schema_version: EVALUATION_SCHEMA_VERSION,
    search_id: searchId,
    data: spec.market.data,
    series,
    ...statesOf(series),
  });
}

/**
 * Compone la familia de una finalista confirmada (ADR-0033 §5): la de la serie del mercado de su
 * búsqueda en velas, con sus candidatas sobre `deriv_candles`; la de la confirmación en la familia de
 * ticks del oro, con las búsquedas del oro en ticks y las confirmaciones con su validación solapada,
 * también la consultada; y su unión, que suma las dos. Es pura, sin PostgreSQL.
 */
export function composeConfirmationFamily(
  confirmationId: string,
  searchId: string,
  candleCandidates: readonly FamilyCandidateRow[],
  tickCandidates: readonly FamilyCandidateRow[],
  confirmations: readonly FamilyConfirmationRow[],
): ResearchConfirmationFamily {
  const candles = familyPart(searchEntries(MARKET_OF_GOLD, parseCandidates(candleCandidates)));
  const ticks = familyPart([
    ...searchEntries(MARKET_OF_GOLD, parseCandidates(tickCandidates)),
    ...confirmationEntries(confirmations),
  ]);
  const union = (window: 'train' | 'validation') => ({
    n: candles[window].n + ticks[window].n,
    statistics: add(candles[window].statistics, ticks[window].statistics),
  });
  return researchConfirmationFamilySchema.parse({
    schema_version: EVALUATION_SCHEMA_VERSION,
    confirmation_id: confirmationId,
    search_id: searchId,
    symbol: 'frxXAUUSD',
    candles,
    ticks,
    union: { validation: union('validation'), train: union('train') },
    ...statesOf([candles, ticks]),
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
  const window = {
    accountId,
    fromUtc: spec.windows.validation.from_utc,
    toUtc: spec.windows.validation.to_utc,
  };
  const candidates = await listFamilyCandidates(client, { ...window, data: spec.market.data });
  const confirmations = spec.series.some((target) => countsConfirmations(spec.market.data, target))
    ? await listFamilyConfirmations(client, window)
    : [];
  return composeFamily(searchId, spec, candidates, confirmations);
}

/**
 * La familia de una finalista confirmada, con la identidad de su confirmación, o `null` si la cuenta
 * no tiene la confirmación (ADR-0033 §5).
 */
export async function readConfirmationFamily(
  client: Queryable,
  accountId: string,
  confirmationId: string,
): Promise<ResearchConfirmationFamily | null> {
  const row = await findResearchConfirmation(client, accountId, confirmationId);
  if (row === null) {
    return null;
  }
  const spec = parseConfirmation(row);
  const search = await findResearchSearch(client, accountId, row.searchId);
  if (search === null || spec.search_id !== row.searchId) {
    throw new ResearchFamilyIntegrityError();
  }
  const candleSpec = parseSpec(search.specJcs);
  const candleCandidates = await listFamilyCandidates(client, {
    accountId,
    data: candleSpec.market.data,
    fromUtc: candleSpec.windows.validation.from_utc,
    toUtc: candleSpec.windows.validation.to_utc,
  });
  const window = {
    accountId,
    fromUtc: spec.windows.validation.from_utc,
    toUtc: spec.windows.validation.to_utc,
  };
  const tickCandidates = await listFamilyCandidates(client, { ...window, data: 'ticks' });
  const confirmations = await listFamilyConfirmations(client, window);
  return composeConfirmationFamily(
    confirmationId,
    row.searchId,
    candleCandidates,
    tickCandidates,
    confirmations,
  );
}
