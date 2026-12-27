import {
  BACKTEST_SCHEMA_VERSION,
  BACKTEST_VERSIONS,
  backtestSpecSchema,
  canonicalJson,
  deriveBacktestId,
  sha256Hex,
  validateStrategyDefinition,
  type BacktestSpec,
  type JsonValue,
  type StrategyDefinition,
} from '@buoh/contracts';
import {
  equivalentPublicationProfile,
  mergeHostInputsAsync,
  missingScheduleDays,
  type EvaluatorProfile,
  type HostInput,
  type HostPrelude,
} from '@buoh/strategy-sdk';

import { BacktestError, type BacktestErrorCode } from './errors.js';
import {
  dataCoverage,
  dataSource,
  quoteSource,
  readSeriesPrelude,
  recordSource,
  type SeriesPrelude,
} from './inputs.js';
import type { ObjectReader } from './parts.js';
import type { ResultStore } from './result.js';
import { failedResult, SpecRun, type BacktestEnvironment, type BacktestOutput } from './run.js';
import { checkSeries, type Series, type SeriesDataset } from './series.js';

/**
 * Varios backtests de la misma serie en un solo recorrido de sus datos (ADR-0024 §1, §4, §5, §7 y
 * §10): comprueba la serie, hace el recorrido previo, comprueba lo de cada backtest que depende de
 * su estrategia o de su ventana, y después pasa cada registro a todos los que siguen en curso. Cada
 * uno termina al cerrarse su ventana y da su resultado, el mismo que si corriera solo; la lectura
 * para cuando terminan todos. Un fallo de los datos deja `failed`, con su código, a los que no
 * habían terminado. Es lo que corre un encargo del motor en el VPS y la réplica de la API, por la
 * ruta `@buoh/backtest/ejecutar`.
 */

/** Como mucho, los `BacktestSpec` de un encargo (§9). */
export const MAX_BACKTESTS_PER_RUN = 50;

const CANDLE_HISTORY = 'lotes_historia_velas';
/** Con `tick`, el intervalo de la temporalidad cuenta como 2 s (§7). */
const TIMEFRAME_MS: Readonly<Record<string, number>> = {
  '15m': 900_000,
  '15s': 15_000,
  '1m': 60_000,
  '5m': 300_000,
  '5s': 5_000,
  '60m': 3_600_000,
  tick: 2_000,
};
const DAY_MS = 86_400_000;

export interface BacktestRequest {
  readonly spec: BacktestSpec;
  /** La versión de la estrategia que nombra el `BacktestSpec`, por su hash (ADR-0022 §9). */
  readonly definition: unknown;
}

export interface RunBacktestsInput {
  readonly reader: ObjectReader;
  /** Los datasets de la serie, con su lugar en `dataset_log_ranges` y su manifiesto. */
  readonly datasets: readonly SeriesDataset[];
  readonly backtests: readonly BacktestRequest[];
  readonly store: ResultStore;
  readonly environment: BacktestEnvironment;
}

type Checked =
  | { readonly ok: true; readonly spec: BacktestSpec; readonly definition: StrategyDefinition }
  | { readonly ok: false; readonly spec: BacktestSpec; readonly code: BacktestErrorCode };

/** Si el `BacktestSpec` nombra una versión que no es la que conoce este código. */
function unknownVersion(spec: BacktestSpec): boolean {
  const value = spec as unknown as Record<string, unknown>;
  const versions = value['versions'];
  if (value['schema_version'] !== BACKTEST_SCHEMA_VERSION) {
    return true;
  }
  if (typeof versions !== 'object' || versions === null) {
    return false;
  }
  return Object.entries(BACKTEST_VERSIONS).some(
    ([name, known]) => (versions as Record<string, unknown>)[name] !== known,
  );
}

/** Lo que llega: cada `BacktestSpec` válido, con su estrategia, y todos de la misma serie. */
function checkRequests(backtests: readonly BacktestRequest[]): Checked[] {
  if (backtests.length < 1 || backtests.length > MAX_BACKTESTS_PER_RUN) {
    throw new TypeError(`Un recorrido lleva de 1 a ${String(MAX_BACKTESTS_PER_RUN)} backtests.`);
  }
  const ids = new Set<string>();
  let series: string | null = null;
  return backtests.map(({ definition, spec: raw }) => {
    // Una versión del `BacktestSpec` o de sus piezas que el código no conoce se rechaza, sin
    // adivinar (§7): ese backtest falla, y los demás siguen.
    if (unknownVersion(raw)) {
      return { code: 'version_unsupported', ok: false, spec: raw };
    }
    const parsed = backtestSpecSchema.safeParse(raw);
    if (!parsed.success) {
      throw new TypeError(`Un BacktestSpec no es válido: ${parsed.error.message}`);
    }
    const spec = parsed.data;
    const id = deriveBacktestId(spec);
    if (ids.has(id)) {
      throw new TypeError('Un BacktestSpec aparece dos veces.');
    }
    ids.add(id);
    const own = canonicalJson(spec.series);
    if (series !== null && own !== series) {
      throw new TypeError('Los backtests de un recorrido son de la misma serie.');
    }
    series = own;
    if (
      `sha256:${sha256Hex(canonicalJson(definition as JsonValue))}` !== spec.strategy_version_id
    ) {
      throw new TypeError('La estrategia no es la versión que nombra el BacktestSpec.');
    }
    const validation = validateStrategyDefinition(definition);
    if (!validation.ok) {
      // Una versión de la gramática, de la biblioteca o del contrato que el código no conoce (§7).
      if (validation.errors.some((error) => error.code === 'version_unsupported')) {
        return { code: 'version_unsupported', ok: false, spec };
      }
      throw new TypeError('La estrategia no es una StrategyDefinition válida.');
    }
    return { definition: validation.definition, ok: true, spec };
  });
}

/**
 * Comprueba lo que llega como `runBacktests`, sin correr nada: lanza el mismo error con lo que haría
 * fallar el recorrido entero. Así un encargo repartido en varios recorridos falla igual que en uno
 * (`runBacktestJob`), antes de lanzar ningún hilo.
 */
export function checkBacktestRequests(backtests: readonly BacktestRequest[]): void {
  checkRequests(backtests);
}

const sameProfile = (left: EvaluatorProfile, right: EvaluatorProfile): boolean =>
  left.id === right.id && left.sha256 === right.sha256;

/**
 * El perfil de los datos (§4): los de la historia descargada, todos con el mismo perfil y del símbolo
 * de la estrategia; los demás, el que declara o uno de publicación equivalente, el v1 o el v2 del
 * mismo símbolo (ADR-0031 §6; `equivalentPublicationProfile` de `packages/strategy-sdk`). Da el de la
 * historia, o `null` sin historia, o el código si no se soporta.
 */
export function checkProfile(
  definition: StrategyDefinition,
  series: Series,
  prelude: SeriesPrelude,
): { readonly history: EvaluatorProfile | null } | { readonly code: 'profile_not_supported' } {
  const { market } = definition;
  const declared = { id: market.quality_profile_id, sha256: market.quality_profile_sha256 };
  const data = series.sequences.filter((item) => item.data !== 'records');
  const candles = market.data === 'deriv_candles';
  let history: EvaluatorProfile | null = null;
  let hasSymbol = false;
  for (const sequence of data) {
    if ((sequence.data === 'candles') !== candles) {
      return { code: 'profile_not_supported' };
    }
    if (!candles && sequence.symbol !== market.symbol) {
      return { code: 'profile_not_supported' };
    }
    const isHistory = sequence.data === 'history_ticks' || sequence.sequence === CANDLE_HISTORY;
    for (const log of sequence.logs) {
      for (const dataset of log.datasets) {
        const summary = prelude.summaries.get(dataset.dataset_id);
        if (summary === undefined) {
          throw new TypeError('Falta el resumen de un dataset.');
        }
        hasSymbol ||= summary.symbols.includes(market.symbol);
        if (isHistory) {
          history ??= summary.profile;
          if (!sameProfile(summary.profile, history)) {
            return { code: 'profile_not_supported' };
          }
        } else if (
          !sameProfile(summary.profile, declared) &&
          !equivalentPublicationProfile(summary.profile, declared)
        ) {
          return { code: 'profile_not_supported' };
        }
      }
    }
  }
  if (!hasSymbol) {
    return { code: 'profile_not_supported' };
  }
  return { history };
}

/** El tiempo dentro del horario de `[desde, hasta)`, con el último horario recibido de cada día. */
function hoursWithin(
  symbol: string,
  records: readonly HostInput[],
  fromMs: number,
  toMs: number,
): number {
  const days = new Map<string, readonly { fromMs: number; toMs: number }[]>();
  for (const input of records) {
    if (input.kind === 'session' && input.symbol === symbol) {
      days.set(input.date, input.intervals);
    }
  }
  let total = 0;
  for (let day = Math.floor(fromMs / DAY_MS); day * DAY_MS < toMs; day += 1) {
    const intervals = days.get(new Date(day * DAY_MS).toISOString().slice(0, 10)) ?? [];
    for (const interval of intervals) {
      total += Math.max(0, Math.min(interval.toMs, toMs) - Math.max(interval.fromMs, fromMs));
    }
  }
  return total;
}

/**
 * Lo que depende de la estrategia o de la ventana (§4, §5 y §7; precisión del PR 4b en §12), en
 * este orden: el perfil; la ventana, dentro de los datos de la serie, de la hora de su primer dato
 * a la de su último más 1 ms, o al fin de su última vela; un día sin horario antes del paso de los
 * lotes, de `indicators_from_utc` a `window_to_utc`; y el arranque mínimo.
 */
function checkSpec(
  spec: BacktestSpec,
  definition: StrategyDefinition,
  hostPrelude: HostPrelude,
  series: Series,
  prelude: SeriesPrelude,
): { readonly history: EvaluatorProfile | null } | { readonly code: BacktestErrorCode } {
  const profile = checkProfile(definition, series, prelude);
  if ('code' in profile) {
    return profile;
  }
  const indicatorsFrom = Date.parse(spec.indicators_from_utc);
  const windowFrom = Date.parse(spec.window_from_utc);
  const windowTo = Date.parse(spec.window_to_utc);
  const coverage = dataCoverage(series, prelude);
  if (coverage === null || windowFrom < coverage.fromMs || windowTo > coverage.toMs) {
    return { code: 'window_outside_series' };
  }
  if (missingScheduleDays(hostPrelude, indicatorsFrom, windowTo).length > 0) {
    return { code: 'schedule_missing' };
  }
  const n = Math.max(
    1,
    ...definition.indicators.map((indicator) => ('n' in indicator ? indicator.n : 1)),
  );
  const interval = TIMEFRAME_MS[definition.market.timeframe] ?? 0;
  const hours = hoursWithin(definition.market.symbol, prelude.records, indicatorsFrom, windowFrom);
  if (hours < 3 * (n + 1) * interval) {
    return { code: 'warmup_too_short' };
  }
  return profile;
}

/** Corre los backtests y da sus resultados, en el orden en que llegan. */
export async function runBacktests(input: RunBacktestsInput): Promise<readonly BacktestOutput[]> {
  const checked = checkRequests(input.backtests);
  const outputs: (BacktestOutput | null)[] = checked.map((item) =>
    item.ok ? null : failedResult(item.spec, item.code, input.environment),
  );
  const valid = checked.flatMap((item, index) => (item.ok ? [{ ...item, index }] : []));
  // La serie es la de los backtests válidos: uno rechazado por su versión no la decide (§1).
  const first = valid[0];
  if (first === undefined) {
    return outputs as BacktestOutput[];
  }
  const failAll = (code: BacktestErrorCode) => {
    for (const item of valid) {
      outputs[item.index] ??= failedResult(item.spec, code, input.environment);
    }
    return outputs as BacktestOutput[];
  };

  let series: Series;
  let prelude: SeriesPrelude;
  try {
    series = await checkSeries(input.reader, first.spec.series, input.datasets);
    prelude = await readSeriesPrelude(
      input.reader,
      series,
      valid.map((item) => item.definition),
    );
  } catch (error) {
    if (error instanceof BacktestError) {
      return failAll(error.code);
    }
    throw error;
  }

  const runs: { run: SpecRun; index: number }[] = [];
  valid.forEach((item, position) => {
    const hostPrelude = prelude.preludes[position];
    if (hostPrelude === undefined) {
      throw new TypeError('Falta el preludio de un backtest.');
    }
    const failure = prelude.failures[position] ?? null;
    const result =
      failure === null
        ? checkSpec(item.spec, item.definition, hostPrelude, series, prelude)
        : { code: failure };
    if ('code' in result) {
      outputs[item.index] = failedResult(item.spec, result.code, input.environment);
      return;
    }
    runs.push({
      index: item.index,
      run: new SpecRun(
        {
          definition: item.definition,
          historyProfile: result.history,
          prelude: hostPrelude,
          spec: item.spec,
        },
        input.store,
        input.environment,
      ),
    });
  });

  let active = runs;
  const settle = async () => {
    const still: typeof runs = [];
    for (const entry of active) {
      if (entry.run.done()) {
        outputs[entry.index] = await entry.run.finish(prelude.incidents);
      } else {
        if (entry.run.hasPendingWrites()) {
          await entry.run.drain();
        }
        still.push(entry);
      }
    }
    active = still;
  };
  try {
    if (active.length > 0) {
      const sources = [
        dataSource(input.reader, series, prelude),
        recordSource(prelude),
        quoteSource(input.reader, series, prelude),
      ];
      for await (const item of mergeHostInputsAsync(sources)) {
        let finished = false;
        let writes = false;
        for (const entry of active) {
          entry.run.step(item);
          finished ||= entry.run.done();
          writes ||= entry.run.hasPendingWrites();
        }
        if (finished || writes) {
          await settle();
        }
        if (active.length === 0) {
          break;
        }
      }
    }
  } catch (error) {
    if (!(error instanceof BacktestError)) {
      throw error;
    }
    for (const entry of active) {
      entry.run.fail(error.code);
    }
  }
  for (const entry of active) {
    entry.run.end();
  }
  await settle();
  return outputs as BacktestOutput[];
}
