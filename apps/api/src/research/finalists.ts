import {
  canonicalJson,
  compareLaboratoryFinalists,
  LABORATORY_FINALISTS_MIN_TRADES,
  LABORATORY_FINALISTS_SHOWN,
  type BacktestResult,
  type BacktestSpec,
  type LaboratoryBacktestEntry,
  type LaboratoryFinalist,
  type LaboratorySearchFinalists,
  type ResearchSearchSummary,
  type StrategyDefinition,
} from '@buoh/contracts';

import { LruCache } from '../data/market.js';

/**
 * Las 5 finalistas de una búsqueda con menor caída (ADR-0027 §6, «Las 5 finalistas»; PR 5b de su
 * §9): de las finalistas de su resumen, las que entran, por su repetición sobre validación, sin
 * variante, terminada, con la paridad en `match` y al menos 30 operaciones, en el orden de
 * `compareLaboratoryFinalists`, con cuántas quedan fuera por cada motivo. Lee de `permanente/` el
 * resultado de cada una que puede entrar y, de las que muestra, su `BacktestSpec` y su definición,
 * de cuatro en cuatro como mucho, y guarda en memoria lo que usa de cada objeto por su SHA-256: de
 * un resultado, lo que lo ordena, y de las que muestra, sus documentos. Esos objetos no se
 * reescriben ni se borran (ADR-0023 §7), así que lo guardado no cambia; una lectura que falla no se
 * guarda. No escribe nada.
 */

/** Cuántas lecturas de R2 hace a la vez como mucho (ADR-0027 §6). */
export const LABORATORY_FINALISTS_READS = 4;
/**
 * El tope de lo que guarda en memoria, contando cada documento por los bytes de su JCS y lo que
 * ordena un resultado por 64. Con unas 50 finalistas por búsqueda, lo de una búsqueda abierta son
 * unos 3 KB de lo que las ordena y los documentos de 5, de unos pocos KB cada uno: caben las de
 * muchas búsquedas, y un objeto de hasta 1 MiB, también.
 */
export const LABORATORY_FINALISTS_CACHE_BYTES = 2 * 1024 * 1024;
/**
 * Las repeticiones sobre validación, sin variante, que lee de una búsqueda como mucho, de la más
 * nueva a la más vieja: el doble de las 1000 finalistas que admite un resumen.
 */
export const LABORATORY_FINALIST_BACKTESTS_MAX = 2000;

/** El peso de lo que ordena un resultado, o de un objeto que no está o no vale. */
const SMALL_WEIGHT = 64;

/** Lo que ordena una finalista: de su resultado. */
interface Rank {
  readonly trades: number;
  readonly drawdownPercent: string;
  readonly netResultCents: number;
}

type CachedValue =
  | { readonly kind: 'rank'; readonly rank: Rank | null }
  | { readonly kind: 'document'; readonly document: object | null; readonly weight: number };

/**
 * Lee un documento de `permanente/` por su clave y su SHA-256: `undefined` si no está y `null` si no
 * vale. Rechaza si R2 no responde.
 */
export interface FinalistDocuments {
  result(entry: LaboratoryBacktestEntry): Promise<BacktestResult | null | undefined>;
  spec(entry: LaboratoryBacktestEntry): Promise<BacktestSpec | null | undefined>;
  definition(strategyVersionId: string): Promise<StrategyDefinition | null | undefined>;
}

/**
 * Hace como mucho `max` tareas a la vez. Desde que una rechaza, las que esperan su turno rechazan
 * igual sin empezar, para que una respuesta que ya falló no siga leyendo.
 */
function limiter(max: number) {
  let active = 0;
  let failure: { readonly error: unknown } | null = null;
  const waiting: (() => void)[] = [];
  const run = async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= max) {
      // La que termina le pasa su turno: así nunca hay más de `max` a la vez.
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      active += 1;
    }
    try {
      if (failure !== null) {
        throw failure.error;
      }
      return await task();
    } catch (error) {
      failure ??= { error };
      throw error;
    } finally {
      const next = waiting.shift();
      if (next === undefined) {
        active -= 1;
      } else {
        next();
      }
    }
  };
  /** Anota el fallo de una lectura que hizo otra respuesta y esta esperaba. */
  const fail = (error: unknown): void => {
    failure ??= { error };
  };
  return { run, fail };
}

/** Lo que ordena el resultado de una repetición terminada, o `null` si no es de ella. */
function rankOf(entry: LaboratoryBacktestEntry, result: BacktestResult | null): Rank | null {
  // Uno fallido no tiene métricas (BacktestResult, ADR-0024 §8).
  if (result?.backtest_id !== entry.backtest_id || result.metrics === null) {
    return null;
  }
  return {
    trades: result.metrics.trade_count,
    drawdownPercent: result.metrics.max_drawdown.percent,
    netResultCents: result.metrics.net_result_cents,
  };
}

interface Ranked {
  readonly candidateNumber: number;
  readonly entry: LaboratoryBacktestEntry;
  readonly rank: Rank;
  /** El resultado, si se leyó en esta respuesta. */
  readonly result: BacktestResult | null;
}

function compareRanked(a: Ranked, b: Ranked): number {
  return compareLaboratoryFinalists(
    {
      candidate_number: a.candidateNumber,
      max_drawdown_percent: a.rank.drawdownPercent,
      net_result_cents: a.rank.netResultCents,
    },
    {
      candidate_number: b.candidateNumber,
      max_drawdown_percent: b.rank.drawdownPercent,
      net_result_cents: b.rank.netResultCents,
    },
  );
}

export interface LaboratoryFinalistsReader {
  /**
   * Las finalistas de `summary` con sus repeticiones sobre validación, sin variante (`entries`, de
   * la más nueva a la más vieja), con los documentos de `documents`.
   */
  read(
    searchId: string,
    summary: Pick<ResearchSearchSummary, 'finalists'>,
    entries: readonly LaboratoryBacktestEntry[],
    documents: FinalistDocuments,
  ): Promise<LaboratorySearchFinalists>;
}

/** Con su memoria, una por proceso de la API. */
export function createLaboratoryFinalistsReader(
  cacheBytes: number = LABORATORY_FINALISTS_CACHE_BYTES,
): LaboratoryFinalistsReader {
  const cache = new LruCache<CachedValue>(cacheBytes, (value) =>
    value.kind === 'rank' ? SMALL_WEIGHT : value.weight,
  );
  /**
   * Las lecturas de R2 en curso, por su clave: dos respuestas que piden a la vez el mismo objeto,
   * como dos pestañas que abren la misma búsqueda, lo leen una sola vez.
   */
  const inFlight = new Map<string, Promise<unknown>>();

  function shared<T>(key: string, read: () => Promise<T>): Promise<T> {
    const running = inFlight.get(key) as Promise<T> | undefined;
    if (running !== undefined) {
      return running;
    }
    const promise = read().finally(() => {
      inFlight.delete(key);
    });
    inFlight.set(key, promise);
    return promise;
  }

  /** Un documento guardado, o leído con `read` y guardado si está o no vale. */
  async function documentOf<T extends object>(
    key: string,
    read: () => Promise<T | null | undefined>,
  ): Promise<T | null> {
    const cached = cache.get(key);
    if (cached?.kind === 'document') {
      return cached.document as T | null;
    }
    const document = (await read()) ?? null;
    remember(key, document);
    return document;
  }

  function remember(key: string, document: object | null): void {
    cache.set(key, {
      kind: 'document',
      document,
      weight:
        document === null
          ? SMALL_WEIGHT
          : Buffer.byteLength(canonicalJson(document as never), 'utf8'),
    });
  }

  return {
    async read(searchId, summary, entries, documents) {
      const limit = limiter(LABORATORY_FINALISTS_READS);
      /**
       * Una lectura de R2, con su turno, o la que ya hace otra respuesta; si esa falla, tampoco
       * empiezan las que esperan aquí su turno.
       */
      const read = <T>(key: string, task: () => Promise<T>): Promise<T> =>
        shared(key, () => limit.run(task)).catch((error: unknown) => {
          limit.fail(error);
          throw error;
        });
      // La repetición de cada versión de estrategia: la más nueva, si el motor registró más de una.
      const byVersion = new Map<string, LaboratoryBacktestEntry>();
      for (const entry of entries) {
        if (!byVersion.has(entry.strategy_version_id)) {
          byVersion.set(entry.strategy_version_id, entry);
        }
      }
      const excluded = { not_registered: 0, failed: 0, mismatch: 0, unreadable: 0, few_trades: 0 };
      const candidates: {
        readonly candidateNumber: number;
        readonly entry: LaboratoryBacktestEntry;
      }[] = [];
      for (const finalist of summary.finalists) {
        const entry = byVersion.get(finalist.strategy_version_id);
        if (entry === undefined) {
          excluded.not_registered += 1;
        } else if (entry.status === 'failed') {
          excluded.failed += 1;
        } else if (entry.parity !== 'match') {
          excluded.mismatch += 1;
        } else {
          candidates.push({ candidateNumber: finalist.candidate_number, entry });
        }
      }

      // Las 5 primeras, mientras llegan los resultados: solo sus documentos siguen en memoria.
      let eligible = 0;
      const top: Ranked[] = [];
      await Promise.all(
        candidates.map(async ({ candidateNumber, entry }) => {
          const key = `rank:${entry.result_sha256}`;
          const cached = cache.get(key);
          let rank: Rank | null;
          let result: BacktestResult | null = null;
          if (cached?.kind === 'rank') {
            rank = cached.rank;
          } else {
            result =
              (await read(`result:${entry.result_sha256}`, () => documents.result(entry))) ?? null;
            rank = rankOf(entry, result);
            cache.set(key, { kind: 'rank', rank });
          }
          if (rank === null) {
            excluded.unreadable += 1;
          } else if (rank.trades < LABORATORY_FINALISTS_MIN_TRADES) {
            excluded.few_trades += 1;
          } else {
            eligible += 1;
            top.push({ candidateNumber, entry, rank, result });
            top.sort(compareRanked);
            top.splice(LABORATORY_FINALISTS_SHOWN);
          }
        }),
      );

      const shown: LaboratoryFinalist[] = await Promise.all(
        top.map(async (item) => {
          const { entry } = item;
          const resultKey = `result:${entry.result_sha256}`;
          // Antes de esperar lo demás, para que otra respuesta que llega ahora no lo vuelva a leer.
          if (item.result !== null) {
            remember(resultKey, item.result);
          }
          const [result, spec, definition] = await Promise.all([
            item.result === null
              ? documentOf(resultKey, () => read(resultKey, () => documents.result(entry)))
              : Promise.resolve(item.result),
            documentOf(`spec:${entry.backtest_id}`, () =>
              read(`spec:${entry.backtest_id}`, () => documents.spec(entry)),
            ),
            documentOf(`definition:${entry.strategy_version_id}`, () =>
              read(`definition:${entry.strategy_version_id}`, () =>
                documents.definition(entry.strategy_version_id),
              ),
            ),
          ]);
          // Lo que ya ordenó la finalista no cambia: el objeto no se reescribe.
          if (rankOf(entry, result) === null || result === null) {
            throw new Error('El resultado de una finalista que entra ya no vale.');
          }
          return {
            candidate_number: item.candidateNumber,
            backtest: entry,
            result,
            spec:
              spec !== null && spec.strategy_version_id === entry.strategy_version_id ? spec : null,
            definition,
          };
        }),
      );

      return {
        search_id: searchId,
        finalists: summary.finalists.length,
        eligible,
        excluded,
        shown,
      };
    },
  };
}
