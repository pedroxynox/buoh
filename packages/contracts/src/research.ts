/**
 * Los contratos del motor de investigación (ADR-0023 §5, §6 y §10, con lo que les suma ADR-0025 §2 y
 * §3; contratos de dominio, «Investigación»), todos en su versión 1.0.0: lo que registra una búsqueda
 * antes de empezar (`ResearchSearchSpec`), el conjunto de datasets que le da la API
 * (`ResearchDatasetSet`), la lista de sus candidatas (`ResearchCandidateList`, con sus filas,
 * `ResearchCandidateRow`), su resumen (`ResearchSearchSummary`), el estado de cada hora
 * (`ResearchEngineStatus`), el diagnóstico del VPS (`ResearchEngineDiagnostic`, desde el PR 5d2) y
 * el informe semanal (`ResearchWeeklyReport`). Salvo el conjunto de
 * datasets, que compone la API, los escribe el VPS, así que son dato no confiable (ADR-0023 §5):
 * solo códigos de listas cerradas, números, fechas UTC y hashes, y ningún texto libre salvo las
 * versiones, los nombres de los paquetes y la CPU del entorno, con su patrón. Las cifras de la
 * métrica van en millonésimas enteras, y sus sumas, en texto, porque pasan de 2^53.
 */
import { z } from 'zod';

import { canonicalJson, sha256Hex, type JsonValue } from './identity.js';
import {
  datasetIdSchema,
  isSortedUnique,
  nonNegativeIntegerSchema,
  sha256HexSchema,
  utcTimestampMsSchema,
} from './scalars.js';
import {
  INDICATOR_LIBRARY_VERSION,
  qualityProfileIdSchema,
  STRATEGY_CANDLE_TIMEFRAMES,
  STRATEGY_MARKETS,
  STRATEGY_SCHEMA_VERSION,
  STRATEGY_SYMBOLS,
  STRATEGY_TIMEFRAMES,
} from './strategy-definition.js';

export const RESEARCH_SCHEMA_VERSION = '1.0.0';

/** Las métricas principales de una búsqueda 1.0.0 (ADR-0025 §2). */
export const RESEARCH_PRIMARY_METRICS = ['daily_sharpe'] as const;

/** Los papeles de una serie (ADR-0023 §6): la del mercado y sus dos controles negativos. */
export const RESEARCH_SERIES_ROLES = ['market', 'shuffled', 'r_100'] as const;

/** Las tres etapas de la búsqueda (ADR-0023 §6). */
export const RESEARCH_STAGES = ['random', 'evolutionary', 'optuna'] as const;

/** Los filtros de ADR-0025 §4 que cuenta un resumen, de los que solo dependen de la candidata. */
export const RESEARCH_FILTERS = [
  'costs_and_latency',
  'deflated_sharpe',
  'min_sample',
  'neighbors',
  'subwindows',
] as const;

/** Los patrones descriptivos del estudio (ADR-0023 §1, paso 2; ADR-0025 §5, «el mecanismo»). */
export const RESEARCH_PATTERNS = [
  'autocorrelation',
  'cross_market',
  'day_of_week',
  'hour_of_day',
  'volatility_regime',
] as const;

/** Por qué el motor deja fuera un dataset (ADR-0023 §4). */
export const RESEARCH_DATASET_EXCLUSIONS = [
  'manifest_hash_mismatch',
  'object_hash_mismatch',
  'object_missing',
  'object_too_large',
  'record_invalid',
] as const;

/** Por qué el actualizador no instala una versión (ADR-0023 §9). */
export const RESEARCH_UPDATE_CODES = [
  'build_failed',
  'checks_not_passed',
  'github_unavailable',
  'not_first_parent_descendant',
  'not_merged_by_owner',
  'tests_failed',
] as const;

/**
 * La clase de cada código del actualizador: un rechazo es un commit que no admite, tras el que no
 * vuelve a actualizarse solo, y un fallo, una versión que no armó o una comprobación que no pudo
 * hacer (ADR-0023 §9).
 */
const UPDATE_KIND: Readonly<Record<(typeof RESEARCH_UPDATE_CODES)[number], 'failed' | 'rejected'>> =
  {
    build_failed: 'failed',
    checks_not_passed: 'rejected',
    github_unavailable: 'failed',
    not_first_parent_descendant: 'rejected',
    not_merged_by_owner: 'rejected',
    tests_failed: 'failed',
  };
/** El código que lleva cada resultado: ninguno, o uno de su clase. */
const UPDATE_RESULT = {
  failed: 'failed',
  installed: null,
  rejected: 'rejected',
  unchanged: null,
} as const;

/** Los errores del motor que cuenta su estado, por su código (ADR-0023 §10). */
export const RESEARCH_ENGINE_ERRORS = [
  'api_rejected',
  'api_unavailable',
  'checkpoint_failed',
  'dataset_excluded',
  'internal',
  'out_of_memory',
  'storage_rejected',
  'storage_unavailable',
] as const;

/**
 * Las unidades de systemd del VPS que lleva el diagnóstico, en orden (ADR-0023 §8; PR 5d2 de su
 * §14). La plantilla `buoh-motor-compilar@` no está: su fallo es el `tests_failed` del actualizador.
 */
export const RESEARCH_VPS_UNITS = [
  'buoh-backtest.path',
  'buoh-backtest.service',
  'buoh-motor-actualizar.service',
  'buoh-motor-actualizar.timer',
  'buoh-motor-probar.service',
  'buoh-motor.service',
] as const;
/** Los valores de systemd de cada unidad (`LoadState`, `ActiveState` y `Result`), y `other`. */
export const SYSTEMD_LOAD_STATES = [
  'bad-setting',
  'error',
  'loaded',
  'masked',
  'not-found',
  'other',
] as const;
export const SYSTEMD_ACTIVE_STATES = [
  'activating',
  'active',
  'deactivating',
  'failed',
  'inactive',
  'maintenance',
  'other',
  'refreshing',
  'reloading',
] as const;
export const SYSTEMD_RESULTS = [
  'core-dump',
  'exec-condition',
  'exit-code',
  'oom-kill',
  'other',
  'protocol',
  'resources',
  'signal',
  'start-limit-hit',
  'success',
  'timeout',
  'trigger-limit-hit',
  'unit-start-limit-hit',
  'watchdog',
] as const;
/** Lo que dan las sondas del diagnóstico (ADR-0023 §13): `denied` y `locked` son lo esperado. */
export const RESEARCH_CAPTURE_DELETE_PROBES = ['accepted', 'denied', 'failed'] as const;
export const RESEARCH_PERMANENT_REWRITE_PROBES = [
  'accepted',
  'failed',
  'locked',
  'no_object',
  'not_locked',
] as const;
/** Como mucho estas versiones en el diagnóstico: el actualizador guarda pocas (ADR-0023 §9). */
const DIAGNOSTIC_MAX_VERSIONS = 16;

/** Las filas de una parte de una lista, salvo la última, que tiene de 1 a esas (ADR-0023 §7). */
export const RESEARCH_PART_ROWS = 50_000;
/** Un estado, un informe o un manifiesto en JCS no pasa de 1 MiB (ADR-0023 §7). */
export const RESEARCH_DOCUMENT_MAX_BYTES = 1024 * 1024;
const MIB = 1024 * 1024;
const OPERATORS = ['crosses_above', 'crosses_below', 'gt', 'gte', 'lt', 'lte'] as const;
const INDICATOR_NAMES = [
  'atr',
  'bollinger_pct',
  'ema',
  'highest',
  'hour_utc',
  'lowest',
  'price',
  'return',
  'rsi',
  'sma',
  'volatility',
  'weekday_utc',
  'zscore',
] as const;
const BOLLINGER_K = ['1', '1.5', '2', '2.5', '3'] as const;
type IndicatorName = (typeof INDICATOR_NAMES)[number];

/** Los indicadores sin parámetro y el rango de `n` de los demás (ADR-0022 §3). */
const N_LIMITS: Readonly<Record<IndicatorName, readonly [number, number] | null>> = {
  atr: [2, 100],
  bollinger_pct: [2, 500],
  ema: [2, 500],
  highest: [2, 500],
  hour_utc: null,
  lowest: [2, 500],
  price: null,
  return: [1, 500],
  rsi: [2, 100],
  sma: [2, 500],
  volatility: [2, 500],
  weekday_utc: null,
  zscore: [2, 500],
};
/** Un nivel de precio no se compara con una constante (ADR-0022 §4). */
const PRICE_LEVELS: readonly IndicatorName[] = ['ema', 'highest', 'lowest', 'price', 'sma'];
/** El rango de los indicadores acotados, para sus constantes (ADR-0022 §4). */
const BOUNDED: Partial<Record<IndicatorName, readonly [number, number]>> = {
  hour_utc: [0, 23],
  rsi: [0, 100],
  weekday_utc: [0, 6],
};

const prefixedSha256Schema = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
/** Una secuencia de `dataset_log_ranges`, como en `BacktestSpec`. */
const sequenceSchema = z.string().regex(/^[A-Za-z0-9_]{1,64}$/u);
const semverSchema = z
  .string()
  .regex(/^(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})$/u);
/** Un decimal canónico de una constante, como en `StrategyDefinition`. */
const constantSchema = z
  .string()
  .max(40)
  .regex(/^(?:-?(?:[1-9][0-9]*(?:\.[0-9]*[1-9])?|0\.[0-9]*[1-9])|0)$/u);
/** Un importe de 0,01 a 999 999,99, como `Amount` en `StrategyDefinition`. */
const amountSchema = z
  .string()
  .regex(/^(?:[1-9][0-9]{0,5}(?:\.[0-9]?[1-9])?|0\.(?:0[1-9]|[1-9][1-9]?))$/u);
/** Una fracción de 0 a 1 con 6 decimales exactos, como `Fixed6` en el backtest. */
const unitFractionSchema = z.string().regex(/^(?:0\.[0-9]{6}|1\.000000)$/u);
/** Con signo, sin `-0.000000`, como `SignedFixed6` en el backtest. */
const signedFixed6Schema = z
  .string()
  .regex(
    /^(?:(?:0|[1-9][0-9]{0,14})\.[0-9]{6}|-[1-9][0-9]{0,14}\.[0-9]{6}|-0\.(?:[1-9][0-9]{5}|0[1-9][0-9]{4}|00[1-9][0-9]{3}|000[1-9][0-9]{2}|0000[1-9][0-9]|00000[1-9]))$/u,
  );
/** Un entero exacto en texto, sin ceros delante ni `-0`: las sumas pasan de 2^53. */
const bigIntegerSchema = z.string().regex(/^(?:0|-?[1-9][0-9]{0,39})$/u);
const nonNegativeBigIntegerSchema = z.string().regex(/^(?:0|[1-9][0-9]{0,39})$/u);
/** Una millonésima de la métrica, que cabe en un entero seguro. */
const microsSchema = z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
const countSchema = nonNegativeIntegerSchema;
const printableSchema = (maximum: number) =>
  z.string().regex(new RegExp(`^[\\x20-\\x7E]{1,${String(maximum)}}$`, 'u'));
const intervalSchema = z.strictObject({
  from_utc: utcTimestampMsSchema,
  to_utc: utcTimestampMsSchema,
});
const intRange = (minimum: number, maximum: number) =>
  z.strictObject({
    min: z.number().int().min(minimum).max(maximum),
    max: z.number().int().min(minimum).max(maximum),
  });

const searchIndicatorSchema = z.strictObject({
  indicator: z.enum(INDICATOR_NAMES),
  /** El rango de `n`, dentro del de la biblioteca; `null` en los que no lo tienen. */
  n: intRange(1, 500).nullable(),
  /** Las `k` de `bollinger_pct`, en orden; `null` en los demás. */
  k: z.array(z.enum(BOLLINGER_K)).min(1).max(5).nullable(),
});

const multiplierSearchSchema = z.strictObject({
  /** De los que acepta el mercado (`STRATEGY_MARKETS`), en orden. */
  multipliers: z.array(z.number().int().min(1).max(10_000)).min(1).max(5),
  stop_loss: z.strictObject({ min: amountSchema, max: amountSchema }).nullable(),
  take_profit: z.strictObject({ min: amountSchema, max: amountSchema }).nullable(),
  max_duration_ms: intRange(1000, 86_400_000),
  /** Si la búsqueda prueba condiciones de salida (`exit`). */
  exit_rules: z.boolean(),
});

const callputSearchSchema = z.strictObject({
  /** De las del mercado, en su orden. */
  durations: z
    .array(
      z.strictObject({
        duration: z.number().int().min(1).max(240),
        duration_unit: z.enum(['t', 's', 'm']),
      }),
    )
    .min(1)
    .max(7),
});

/** La parte de la gramática de ADR-0022 que recorre una búsqueda, con el rango de cada parámetro. */
const grammarSchema = z.strictObject({
  strategy_schema_version: z.literal(STRATEGY_SCHEMA_VERSION),
  indicator_library_version: z.literal(INDICATOR_LIBRARY_VERSION),
  /** En el orden de `StrategyDefinition`: `tick`, `5s`, `15s`, `1m`, `5m`, `15m` y `60m`. */
  timeframes: z.array(z.enum(STRATEGY_TIMEFRAMES)).min(1).max(7),
  /** Por su nombre, sin repetirlo. */
  indicators: z.array(searchIndicatorSchema).min(1).max(13),
  max_indicators: z.number().int().min(1).max(6),
  operators: z.array(z.enum(OPERATORS)).min(1).max(6),
  max_groups: z.number().int().min(1).max(2),
  max_conditions_per_group: z.number().int().min(1).max(3),
  /** El rango de las constantes con que se compara cada indicador, por su nombre. */
  constants: z
    .array(
      z.strictObject({
        indicator: z.enum(INDICATOR_NAMES),
        min: constantSchema,
        max: constantSchema,
      }),
    )
    .max(13),
  sides: z
    .array(z.enum(['down', 'up']))
    .min(1)
    .max(2),
  /** Si prueba las horas y los días de la entrada (`hours_utc` y `weekdays_utc`). */
  entry_hours: z.boolean(),
  entry_weekdays: z.boolean(),
  multiplier: multiplierSearchSchema.nullable(),
  callput: callputSearchSchema.nullable(),
  /** El tope de la caída máxima de cada candidata, como mucho el 50 % (`F2-RESEARCH-001`). */
  max_drawdown_percent: amountSchema,
  signal_expiry_ms: intRange(1000, 60_000),
  min_seconds_between_entries: intRange(0, 86_400),
  max_entries_per_day: intRange(1, 500),
  max_data_age_ms: intRange(1000, 60_000),
});

const seriesSpecSchema = z.strictObject({
  role: z.enum(RESEARCH_SERIES_ROLES),
  symbol: z.enum(STRATEGY_SYMBOLS),
  /** Las de `dataset_log_ranges` que usa, en orden y sin repetir. */
  sequences: z.array(sequenceSchema).min(1).max(8),
  /** Cuántas finalistas medirá en validación (ADR-0025 §3). */
  validation_finalists: z.number().int().min(1).max(1000),
});

/**
 * `ResearchSearchSpec` 1.0.0 (ADR-0023 §6; ADR-0025 §2 y §3): lo que puede probar una búsqueda, que
 * registra antes de mirar ningún resultado. Su identidad, `deriveResearchSearchId`, es la `search_id`
 * del origen de sus candidatas (`StrategyDefinition`): cambiar cualquier campo es otra búsqueda.
 */
export const researchSearchSpecStructuralSchema = z
  .strictObject({
    schema_version: z.literal(RESEARCH_SCHEMA_VERSION),
    market: z.strictObject({
      source: z.literal('deriv_options'),
      symbol: z.enum(STRATEGY_SYMBOLS),
      data: z.enum(['ticks', 'deriv_candles']),
      quality_profile_id: qualityProfileIdSchema,
      quality_profile_sha256: sha256HexSchema,
    }),
    grammar: grammarSchema,
    /** La serie entera: empieza en el arranque de los indicadores (ADR-0023 §3). */
    period: intervalSchema,
    windows: z.strictObject({ train: intervalSchema, validation: intervalSchema }),
    /** La del mercado y después sus controles, en el orden de `RESEARCH_SERIES_ROLES`. */
    series: z.array(seriesSpecSchema).min(2).max(3),
    primary_metric: z.enum(RESEARCH_PRIMARY_METRICS),
    methods: z.strictObject({
      random: z.strictObject({ candidates: z.number().int().min(1).max(100_000_000) }),
      evolutionary: z.strictObject({
        generations: z.number().int().min(0).max(100_000),
        population: z.number().int().min(2).max(100_000),
        tournament_size: z.number().int().min(2).max(64),
        crossover_rate: unitFractionSchema,
        mutation_rate: unitFractionSchema,
      }),
      optuna: z.strictObject({
        sampler: z.enum(['nsga2', 'tpe']),
        /** Con TPE, solo la métrica principal; con NSGA-II, también la caída máxima. */
        objectives: z
          .array(z.enum(['daily_sharpe', 'max_drawdown']))
          .min(1)
          .max(2),
        structures: z.number().int().min(0).max(1000),
        trials_per_structure: z.number().int().min(1).max(100_000),
        batch_size: z.number().int().min(1).max(1024),
      }),
    }),
    /** Un entero de 0 a 2^64 − 1, en texto: la del `Generator` PCG64 y la de Optuna. */
    seed: z.string().regex(/^(?:0|[1-9][0-9]{0,19})$/u),
    /** Los supuestos de ejecución y de costos (ADR-0022 §5; ADR-0024 §6). */
    execution: z.strictObject({
      latency_ms: z.number().int().min(0).max(5000),
      cost_scale: z.literal('1'),
      before_first_quote: z.literal('first_quote_backwards'),
    }),
    versions: z.strictObject({ engine: semverSchema, evaluator: semverSchema }),
  })
  .meta({ id: 'ResearchSearchSpec', title: 'ResearchSearchSpec' });

export type ResearchSearchSpec = z.infer<typeof researchSearchSpecStructuralSchema>;

type Issue = (message: string, path: (number | string)[]) => void;

/**
 * Las reglas entre campos solo se comprueban con la forma correcta: así un texto que no es un entero
 * nunca llega a `BigInt`, y un documento del VPS mal formado da sus errores de forma, no una
 * excepción.
 */
const WHEN_VALID = { when: (payload: z.core.ParsePayload) => payload.issues.length === 0 };

function issuer(context: z.core.$RefinementCtx): Issue {
  return (message, path) => {
    context.addIssue({ code: 'custom', message, path });
  };
}

/** Compara dos decimales canónicos de verdad, sin pasarlos a binario64. */
function compareDecimal(left: string, right: string): number {
  const scale = Math.max(left.split('.')[1]?.length ?? 0, right.split('.')[1]?.length ?? 0);
  const scaled = (value: string): bigint => {
    const negative = value.startsWith('-');
    const [integer = '0', fraction = ''] = (negative ? value.slice(1) : value).split('.');
    const magnitude = BigInt(`${integer}${fraction.padEnd(scale, '0')}`);
    return negative ? -magnitude : magnitude;
  };
  const difference = scaled(left) - scaled(right);
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

function checkRange(
  range: { min: number; max: number } | { min: string; max: string },
  path: (number | string)[],
  issue: Issue,
): void {
  const ordered =
    typeof range.min === 'number'
      ? range.min <= (range.max as number)
      : compareDecimal(range.min, range.max as string) <= 0;
  if (!ordered) {
    issue('min no puede pasar de max.', path);
  }
}

function checkInterval(
  interval: { from_utc: string; to_utc: string },
  path: (number | string)[],
  issue: Issue,
): void {
  if (!(interval.from_utc < interval.to_utc)) {
    issue('El intervalo [from_utc, to_utc) no puede estar vacío.', path);
  }
}

function checkGrammar(spec: ResearchSearchSpec, issue: Issue): void {
  const { grammar, market } = spec;
  const place = STRATEGY_MARKETS[market.symbol];
  const path = (...rest: (number | string)[]) => ['grammar', ...rest];

  const order = grammar.timeframes.map((timeframe) => STRATEGY_TIMEFRAMES.indexOf(timeframe));
  if (order.some((value, index) => index > 0 && value <= (order[index - 1] ?? -1))) {
    issue('timeframes va en el orden de StrategyDefinition, sin repetir.', path('timeframes'));
  }
  if (
    market.data === 'deriv_candles' &&
    grammar.timeframes.some((timeframe) => !STRATEGY_CANDLE_TIMEFRAMES.includes(timeframe))
  ) {
    issue('Con velas de Deriv, las temporalidades empiezan en 1 minuto.', path('timeframes'));
  }

  if (!isSortedUnique(grammar.indicators.map((item) => item.indicator))) {
    issue('indicators va por su nombre, sin repetirlo.', path('indicators'));
  }
  grammar.indicators.forEach((item, index) => {
    const limits = N_LIMITS[item.indicator];
    if ((limits === null) !== (item.n === null)) {
      issue('Solo los indicadores con n llevan su rango.', path('indicators', index, 'n'));
    } else if (limits !== null && item.n !== null) {
      checkRange(item.n, path('indicators', index, 'n'), issue);
      if (item.n.min < limits[0] || item.n.max > limits[1]) {
        issue('El rango de n cae fuera del de la biblioteca.', path('indicators', index, 'n'));
      }
    }
    if ((item.indicator === 'bollinger_pct') !== (item.k !== null)) {
      issue('Solo bollinger_pct lleva sus k.', path('indicators', index, 'k'));
    } else if (item.k !== null) {
      const ks = item.k.map((value) => BOLLINGER_K.indexOf(value));
      if (ks.some((value, position) => position > 0 && value <= (ks[position - 1] ?? -1))) {
        issue('k va en orden, sin repetir.', path('indicators', index, 'k'));
      }
    }
  });
  if (!isSortedUnique(grammar.operators)) {
    issue('operators va en orden, sin repetir.', path('operators'));
  }

  const searched = new Set(grammar.indicators.map((item) => item.indicator));
  if (!isSortedUnique(grammar.constants.map((item) => item.indicator))) {
    issue('constants va por su indicador, sin repetirlo.', path('constants'));
  }
  grammar.constants.forEach((item, index) => {
    checkRange(item, path('constants', index), issue);
    if (!searched.has(item.indicator)) {
      issue('Una constante es de un indicador de la búsqueda.', path('constants', index));
    }
    if (PRICE_LEVELS.includes(item.indicator)) {
      issue('Un nivel de precio no se compara con una constante.', path('constants', index));
    }
    const bounds = BOUNDED[item.indicator];
    if (
      bounds !== undefined &&
      (compareDecimal(item.min, String(bounds[0])) < 0 ||
        compareDecimal(item.max, String(bounds[1])) > 0)
    ) {
      issue('El rango de la constante cae fuera del del indicador.', path('constants', index));
    }
  });

  if (!isSortedUnique(grammar.sides)) {
    issue('sides va en orden, sin repetir.', path('sides'));
  }
  if (grammar.multiplier === null && grammar.callput === null) {
    issue('La búsqueda prueba multiplicadores, sube/baja o los dos.', path('multiplier'));
  }
  if (grammar.multiplier !== null) {
    const { multiplier } = grammar;
    const accepted = place.multipliers;
    const positions = multiplier.multipliers.map((value) => accepted.indexOf(value));
    if (
      positions.some(
        (value, index) => value < 0 || (index > 0 && value <= (positions[index - 1] ?? -1)),
      )
    ) {
      issue(
        'Los multiplicadores son los del mercado, en orden.',
        path('multiplier', 'multipliers'),
      );
    }
    checkRange(multiplier.max_duration_ms, path('multiplier', 'max_duration_ms'), issue);
    for (const name of ['stop_loss', 'take_profit'] as const) {
      const range = multiplier[name];
      if (range !== null) {
        checkRange(range, path('multiplier', name), issue);
      }
    }
    // El stop loss es menor que la apuesta de 10 USD (ADR-0022 §5).
    if (multiplier.stop_loss !== null && compareDecimal(multiplier.stop_loss.max, '10') >= 0) {
      issue('El stop loss es menor que la apuesta.', path('multiplier', 'stop_loss'));
    }
  }
  if (grammar.callput !== null) {
    const durations = place.durations.map(([duration, unit]) => `${String(duration)}${unit}`);
    const positions = grammar.callput.durations.map((item) =>
      durations.indexOf(`${String(item.duration)}${item.duration_unit}`),
    );
    if (
      positions.some(
        (value, index) => value < 0 || (index > 0 && value <= (positions[index - 1] ?? -1)),
      )
    ) {
      issue('Las duraciones son las del mercado, en su orden.', path('callput', 'durations'));
    }
  }
  if (compareDecimal(grammar.max_drawdown_percent, '50') > 0) {
    issue('La caída máxima es como mucho del 50 %.', path('max_drawdown_percent'));
  }
  for (const name of [
    'signal_expiry_ms',
    'min_seconds_between_entries',
    'max_entries_per_day',
    'max_data_age_ms',
  ] as const) {
    checkRange(grammar[name], path(name), issue);
  }
}

export const researchSearchSpecSchema = researchSearchSpecStructuralSchema.superRefine(
  (spec, context) => {
    const issue = issuer(context);
    const place = STRATEGY_MARKETS[spec.market.symbol];
    if (spec.market.data === 'ticks' ? !place.ticks : !place.candles) {
      issue('El mercado no tiene esos datos (ADR-0022 §2).', ['market', 'data']);
    }
    checkGrammar(spec, issue);

    // La serie, y dentro de ella las dos ventanas, en orden y sin solaparse (ADR-0023 §6).
    const { period, windows } = spec;
    checkInterval(period, ['period'], issue);
    checkInterval(windows.train, ['windows', 'train'], issue);
    checkInterval(windows.validation, ['windows', 'validation'], issue);
    if (
      windows.train.from_utc < period.from_utc ||
      windows.validation.from_utc < windows.train.to_utc ||
      windows.validation.to_utc > period.to_utc
    ) {
      issue('Las ventanas van en orden, sin solaparse y dentro de la serie.', ['windows']);
    }

    // La del mercado, la barajada y, en una búsqueda de ticks del oro, la de R_100 (ADR-0023 §6).
    const withR100 = spec.market.data === 'ticks' && spec.market.symbol === 'frxXAUUSD';
    const roles = spec.series.map((item) => item.role);
    const expected = withR100 ? ['market', 'shuffled', 'r_100'] : ['market', 'shuffled'];
    if (roles.join() !== expected.join()) {
      issue(`series lleva ${expected.join(', ')}, en ese orden.`, ['series']);
    }
    const [market, shuffled] = spec.series;
    spec.series.forEach((item, index) => {
      if (!isSortedUnique(item.sequences)) {
        issue('sequences va en orden, sin repetir.', ['series', index, 'sequences']);
      }
      const symbol = item.role === 'r_100' ? 'R_100' : spec.market.symbol;
      if (item.symbol !== symbol) {
        issue('El símbolo de la serie es el de su papel.', ['series', index, 'symbol']);
      }
    });
    if (
      market !== undefined &&
      shuffled !== undefined &&
      shuffled.sequences.join() !== market.sequences.join()
    ) {
      issue('La serie barajada usa las secuencias del mercado.', ['series', 1, 'sequences']);
    }

    const { optuna } = spec.methods;
    const objectives = optuna.objectives.join();
    if (
      optuna.sampler === 'tpe'
        ? objectives !== 'daily_sharpe'
        : objectives !== 'daily_sharpe,max_drawdown'
    ) {
      issue('TPE optimiza la métrica principal; NSGA-II, también la caída máxima.', [
        'methods',
        'optuna',
        'objectives',
      ]);
    }
    if (BigInt(spec.seed) >= 2n ** 64n) {
      issue('La semilla es un entero de 64 bits sin signo.', ['seed']);
    }
  },
  WHEN_VALID,
);

/** La identidad de una búsqueda: `sha256:` y el SHA-256 del JCS de su especificación. */
export function deriveResearchSearchId(spec: ResearchSearchSpec): `sha256:${string}` {
  return `sha256:${sha256Hex(canonicalJson(spec))}`;
}

/**
 * `ResearchDatasetSet` 1.0.0 (ADR-0023 §6; ADR-0024 §4): los datasets que registra la API para una
 * búsqueda, por secuencia, cada uno con sus datasets en su orden, con la forma de `series` en
 * `BacktestSpec`. Se guarda una vez, por su identidad (`deriveResearchDatasetSetId`).
 */
export const researchDatasetSetStructuralSchema = z
  .strictObject({
    schema_version: z.literal(RESEARCH_SCHEMA_VERSION),
    series: z
      .array(
        z.strictObject({
          sequence: sequenceSchema,
          dataset_ids: z.array(datasetIdSchema).min(1).max(10_000),
        }),
      )
      .min(1)
      .max(8),
  })
  .meta({ id: 'ResearchDatasetSet', title: 'ResearchDatasetSet' });

export const researchDatasetSetSchema = researchDatasetSetStructuralSchema.superRefine(
  (set, context) => {
    const issue = issuer(context);
    if (!isSortedUnique(set.series.map((item) => item.sequence))) {
      issue('series va en orden de sequence, sin repetirla.', ['series']);
    }
    const ids = set.series.flatMap((item) => item.dataset_ids);
    if (ids.length > 10_000) {
      issue('El conjunto tiene como mucho 10 000 datasets.', ['series']);
    }
    if (new Set(ids).size !== ids.length) {
      issue('Un dataset aparece una sola vez en el conjunto.', ['series']);
    }
  },
  WHEN_VALID,
);

export type ResearchDatasetSet = z.infer<typeof researchDatasetSetStructuralSchema>;

export function deriveResearchDatasetSetId(set: ResearchDatasetSet): `sha256:${string}` {
  return `sha256:${sha256Hex(canonicalJson(set))}`;
}

const measurementSchema = z.strictObject({ metric_micros: microsSchema, trade_count: countSchema });

/**
 * `ResearchCandidateRow` 1.0.0 (ADR-0023 §6): una línea de una parte de una lista, una candidata,
 * también descartada o repetida. No lleva `schema_version`: la de su manifiesto vale para todas.
 */
export const researchCandidateRowStructuralSchema = z
  .strictObject({
    candidate_number: nonNegativeIntegerSchema,
    stage: z.enum(RESEARCH_STAGES),
    /** Las elecciones de la gramática que la definen, en la codificación de la versión del motor. */
    genome: z.array(z.number().int().min(0).max(2_147_483_647)).min(1).max(256),
    /** La candidata anterior igual: una repetida no se vuelve a evaluar. */
    duplicate_of: nonNegativeIntegerSchema.nullable(),
    /** Su métrica principal en millonésimas y sus operaciones en entrenamiento. */
    train: measurementSchema.nullable(),
    /** Lo mismo en validación, solo si fue una finalista medida. */
    validation: measurementSchema.nullable(),
  })
  .meta({ id: 'ResearchCandidateRow', title: 'ResearchCandidateRow' });

export const researchCandidateRowSchema = researchCandidateRowStructuralSchema.superRefine(
  (row, context) => {
    const issue = issuer(context);
    if (row.duplicate_of !== null) {
      if (row.train !== null || row.validation !== null) {
        issue('Una candidata repetida no tiene mediciones.', ['duplicate_of']);
      }
      if (row.duplicate_of >= row.candidate_number) {
        issue('Una repetida lo es de una anterior.', ['duplicate_of']);
      }
    } else if (row.train === null) {
      issue('Una candidata evaluada tiene su medición en entrenamiento.', ['train']);
    }
  },
  WHEN_VALID,
);

export type ResearchCandidateRow = z.infer<typeof researchCandidateRowStructuralSchema>;

const listPartSchema = z.strictObject({
  part_index: z.number().int().min(0).max(4095),
  row_count: z.number().int().min(1).max(RESEARCH_PART_ROWS),
  /** El SHA-256 del objeto en gzip, que es su nombre (ADR-0023 §7). */
  object_sha256: sha256HexSchema,
  object_bytes: z
    .number()
    .int()
    .min(1)
    .max(16 * MIB),
  /** El SHA-256 de su NDJSON, una fila en JCS por línea. */
  logical_sha256: sha256HexSchema,
  logical_bytes: z
    .number()
    .int()
    .min(1)
    .max(64 * MIB),
});

/**
 * `ResearchCandidateList` 1.0.0 (ADR-0023 §6 y §7): el manifiesto de la lista de una serie, en JCS y
 * de 1 MiB como mucho, nombrado por su SHA-256, con sus partes.
 */
export const researchCandidateListStructuralSchema = z
  .strictObject({
    schema_version: z.literal(RESEARCH_SCHEMA_VERSION),
    search_id: prefixedSha256Schema,
    role: z.enum(RESEARCH_SERIES_ROLES),
    symbol: z.enum(STRATEGY_SYMBOLS),
    row_count: countSchema,
    parts: z.array(listPartSchema).max(4096),
  })
  .meta({ id: 'ResearchCandidateList', title: 'ResearchCandidateList' });

export const researchCandidateListSchema = researchCandidateListStructuralSchema.superRefine(
  (list, context) => {
    const issue = issuer(context);
    if (list.role === 'r_100' && list.symbol !== 'R_100') {
      issue('El control de R_100 es de R_100.', ['symbol']);
    }
    let rows = 0;
    list.parts.forEach((part, index) => {
      if (part.part_index !== index) {
        issue('Las partes van por su índice, desde 0.', ['parts', index]);
      }
      if (index < list.parts.length - 1 && part.row_count !== RESEARCH_PART_ROWS) {
        issue('Solo la última parte tiene menos de 50 000 filas.', ['parts', index]);
      }
      rows += part.row_count;
    });
    if (rows !== list.row_count) {
      issue('Las partes suman row_count.', ['row_count']);
    }
  },
  WHEN_VALID,
);

export type ResearchCandidateList = z.infer<typeof researchCandidateListStructuralSchema>;

/** El SHA-256 de un manifiesto, de su JCS, que es su nombre en `buoh-investigacion`. */
export function researchDocumentSha256(document: JsonValue): string {
  return sha256Hex(canonicalJson(document));
}

/** Los estadísticos suficientes de la métrica en una ventana (ADR-0025 §3), en millonésimas. */
/** Los estadísticos suficientes de una métrica (ADR-0025 §3), también en la familia. */
export const researchStatisticsSchema = z.strictObject({
  count: countSchema,
  sum_micros: bigIntegerSchema,
  sum_squares_micros: nonNegativeBigIntegerSchema,
});

const summarySeriesSchema = z.strictObject({
  role: z.enum(RESEARCH_SERIES_ROLES),
  symbol: z.enum(STRATEGY_SYMBOLS),
  /** Las candidatas evaluadas en entrenamiento, por etapa, sin las repetidas. */
  evaluated: z.strictObject({
    random: countSchema,
    evolutionary: countSchema,
    optuna: countSchema,
  }),
  duplicates: countSchema,
  /** Cuántas veces se miró la validación: cada finalista medida es una prueba. */
  validation_measurements: countSchema,
  /** Cuántas finalistas pasaron cada filtro, en orden; vacía si no se calcularon. */
  filters: z
    .array(z.strictObject({ filter: z.enum(RESEARCH_FILTERS), passed: countSchema }))
    .max(5),
  /** En un control, si aprobó alguna; `null` en la del mercado. */
  control: z.enum(['approved', 'not_approved', 'not_computed']).nullable(),
  list: z.strictObject({
    manifest_sha256: sha256HexSchema,
    row_count: countSchema,
    /** El prefijo de `buoh-investigacion` donde está (ADR-0023 §7). */
    location: z.enum(['permanente', 'temporal']),
  }),
  statistics: z.strictObject({
    train: researchStatisticsSchema,
    validation: researchStatisticsSchema,
  }),
});

const packagesSchema = z
  .array(
    z.strictObject({
      name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u),
      version: z.string().regex(/^[0-9A-Za-z.+!-]{1,64}$/u),
    }),
  )
  .min(1)
  .max(64);

/** Dónde y con qué corrió el motor: fuera de la comparación, como en `F2-BACKTEST-001`. */
export const researchEngineEnvironmentSchema = z.strictObject({
  python_version: z.string().regex(/^3\.[0-9]{1,3}\.[0-9]{1,3}$/u),
  engine_version: semverSchema,
  cpu_model: printableSchema(256),
  /** En orden de `name`. */
  packages: packagesSchema,
});

/**
 * `ResearchSearchSummary` 1.0.0 (ADR-0023 §6; ADR-0025 §3 y §4): lo que dejó una búsqueda, por
 * serie, con sus estadísticos suficientes, la PBO y sus finalistas. Su identidad es
 * `researchDocumentSha256`.
 */
export const researchSearchSummaryStructuralSchema = z
  .strictObject({
    schema_version: z.literal(RESEARCH_SCHEMA_VERSION),
    search_id: prefixedSha256Schema,
    /** `interrupted` solo al llegar al tope de 48 horas (ADR-0023 §6). */
    outcome: z.enum(['completed', 'interrupted']),
    started_at_utc: utcTimestampMsSchema,
    finished_at_utc: utcTimestampMsSchema,
    /** Las de su especificación, en su orden. */
    series: z.array(summarySeriesSchema).min(2).max(3),
    /** Las de la serie del mercado, por su número, con `deriveStrategyVersionId`. */
    finalists: z
      .array(
        z.strictObject({
          candidate_number: nonNegativeIntegerSchema,
          strategy_version_id: prefixedSha256Schema,
        }),
      )
      .max(1000),
    /** La probabilidad de sobreajuste de la búsqueda (ADR-0025 §4), o `null` si no se calculó. */
    pbo: unitFractionSchema.nullable(),
    environment: researchEngineEnvironmentSchema,
  })
  .meta({ id: 'ResearchSearchSummary', title: 'ResearchSearchSummary' });

export type ResearchSearchSummary = z.infer<typeof researchSearchSummaryStructuralSchema>;

const HOURS_48_MS = 48 * 3_600_000;

function checkStatistics(
  statistics: z.infer<typeof researchStatisticsSchema>,
  path: (number | string)[],
  issue: Issue,
): void {
  const sum = BigInt(statistics.sum_micros);
  const squares = BigInt(statistics.sum_squares_micros);
  if (
    statistics.count === 0
      ? sum !== 0n || squares !== 0n
      : BigInt(statistics.count) * squares < sum * sum
  ) {
    issue('Los estadísticos no pueden salir de esas mediciones.', path);
  }
}

export const researchSearchSummarySchema = researchSearchSummaryStructuralSchema.superRefine(
  (summary, context) => {
    const issue = issuer(context);
    if (summary.finished_at_utc < summary.started_at_utc) {
      issue('La búsqueda no termina antes de empezar.', ['finished_at_utc']);
    }
    const duration = Date.parse(summary.finished_at_utc) - Date.parse(summary.started_at_utc);
    if (duration > HOURS_48_MS) {
      issue('Una búsqueda dura como mucho 48 horas.', ['finished_at_utc']);
    }
    const roles = summary.series.map((item) => item.role);
    if (
      roles[0] !== 'market' ||
      roles[1] !== 'shuffled' ||
      (roles.length === 3 && roles[2] !== 'r_100')
    ) {
      issue('series lleva la del mercado y después sus controles, en orden.', ['series']);
    }
    const locations = new Set(summary.series.map((item) => item.list.location));
    if (locations.size > 1) {
      issue('Las listas de una búsqueda están todas en el mismo prefijo.', ['series']);
    }
    summary.series.forEach((item, index) => {
      const path = (...rest: (number | string)[]) => ['series', index, ...rest];
      const evaluated = item.evaluated.random + item.evaluated.evolutionary + item.evaluated.optuna;
      if (item.list.row_count !== evaluated + item.duplicates) {
        issue(
          'La lista tiene una fila por candidata, también las repetidas.',
          path('list', 'row_count'),
        );
      }
      if (item.statistics.train.count !== evaluated) {
        issue('En entrenamiento se mide cada candidata evaluada.', path('statistics', 'train'));
      }
      if (item.statistics.validation.count !== item.validation_measurements) {
        issue('En validación se mide cada finalista.', path('statistics', 'validation'));
      }
      if (item.validation_measurements > evaluated) {
        issue('Solo se mide en validación lo evaluado.', path('validation_measurements'));
      }
      checkStatistics(item.statistics.train, path('statistics', 'train'), issue);
      checkStatistics(item.statistics.validation, path('statistics', 'validation'), issue);
      if (!isSortedUnique(item.filters.map((filter) => filter.filter))) {
        issue('filters va en orden, sin repetir.', path('filters'));
      }
      if (item.filters.some((filter) => filter.passed > item.validation_measurements)) {
        issue('Un filtro no pasa más finalistas de las medidas.', path('filters'));
      }
      if ((item.role === 'market') !== (item.control === null)) {
        issue('Solo un control lleva su resultado.', path('control'));
      }
      if (item.control === 'approved' && item.validation_measurements === 0) {
        issue('Un control solo aprueba una finalista medida en validación.', path('control'));
      }
      const symbol = item.role === 'r_100' ? 'R_100' : summary.series[0]?.symbol;
      if (item.symbol !== symbol) {
        issue('El símbolo de la serie es el de su papel.', path('symbol'));
      }
    });
    const numbers = summary.finalists.map((item) => item.candidate_number);
    if (numbers.some((value, index) => index > 0 && value <= (numbers[index - 1] ?? -1))) {
      issue('finalists va por su número, sin repetirlo.', ['finalists']);
    }
    const market = summary.series[0];
    if (market !== undefined) {
      if (summary.finalists.length > market.validation_measurements) {
        issue('Una finalista es una candidata medida en validación.', ['finalists']);
      }
      if (numbers.some((value) => value >= market.list.row_count)) {
        issue('Una finalista es una candidata de la lista del mercado.', ['finalists']);
      }
    }
    if (!isSortedUnique(summary.environment.packages.map((item) => item.name))) {
      issue('packages va en orden de name, sin repetirlo.', ['environment', 'packages']);
    }
  },
  WHEN_VALID,
);

/**
 * Las reglas entre una especificación y su resumen (ADR-0023 §6): la misma búsqueda, las mismas
 * series en el mismo orden y la misma versión del motor. Medir en validación menos o más de lo
 * registrado no es un error: la familia cuenta el mayor de los dos (ADR-0025 §3). Devuelve los
 * mensajes de lo que no cumple, en orden.
 */
export function researchSummaryMismatches(
  spec: ResearchSearchSpec,
  summary: ResearchSearchSummary,
): string[] {
  const mismatches: string[] = [];
  if (summary.search_id !== deriveResearchSearchId(spec)) {
    mismatches.push('El resumen es de otra búsqueda.');
  }
  const expected = spec.series.map((item) => `${item.role}:${item.symbol}`).join();
  const actual = summary.series.map((item) => `${item.role}:${item.symbol}`).join();
  if (expected !== actual) {
    mismatches.push('El resumen no tiene las series de su especificación.');
  }
  if (summary.started_at_utc > summary.finished_at_utc) {
    mismatches.push('La búsqueda no termina antes de empezar.');
  }
  if (summary.environment.engine_version !== spec.versions.engine) {
    mismatches.push('El resumen es de otra versión del motor.');
  }
  return mismatches;
}

/** La última comprobación del actualizador (ADR-0023 §9), en el estado y en el diagnóstico. */
const researchUpdateSchema = z.strictObject({
  checked_at_utc: utcTimestampMsSchema,
  commit: z
    .string()
    .regex(/^[0-9a-f]{40}$/u)
    .nullable(),
  result: z.enum(['installed', 'unchanged', 'rejected', 'failed']),
  code: z.enum(RESEARCH_UPDATE_CODES).nullable(),
});

/**
 * Las reglas de una comprobación del actualizador: solo una versión instalada lleva su commit, y un
 * rechazo o un fallo, su código de su clase.
 */
function updateIssues(update: z.infer<typeof researchUpdateSchema>, issue: Issue): void {
  if ((update.result === 'installed') !== (update.commit !== null)) {
    issue('Solo una versión instalada lleva su commit.', ['last_update', 'commit']);
  }
  if (UPDATE_RESULT[update.result] !== (update.code === null ? null : UPDATE_KIND[update.code])) {
    issue('Un rechazo o un fallo del actualizador lleva su código, y nada más.', [
      'last_update',
      'code',
    ]);
  }
}

/**
 * `ResearchEngineStatus` 1.0.0 (ADR-0023 §10): el estado de cada hora, en `estado/`. Los errores van
 * por su código, nunca con un mensaje, una variable del entorno, una dirección ni una credencial.
 */
export const researchEngineStatusStructuralSchema = z
  .strictObject({
    schema_version: z.literal(RESEARCH_SCHEMA_VERSION),
    written_at_utc: utcTimestampMsSchema,
    engine_version: semverSchema,
    search: z
      .strictObject({
        search_id: prefixedSha256Schema,
        started_at_utc: utcTimestampMsSchema,
        stage: z.enum(['study', ...RESEARCH_STAGES, 'validation', 'summary']),
        role: z.enum(RESEARCH_SERIES_ROLES),
        candidates_evaluated: countSchema,
      })
      .nullable(),
    /** Las candidatas evaluadas en la última hora. */
    candidates_per_hour: countSchema,
    last_checkpoint_utc: utcTimestampMsSchema.nullable(),
    /** La última comprobación del actualizador (ADR-0023 §9). */
    last_update: researchUpdateSchema.nullable(),
    disk: z.strictObject({ used_bytes: countSchema, total_bytes: countSchema }),
    /** La memoria anónima del servicio y su tope (ADR-0023 §11). */
    memory: z.strictObject({ anon_bytes: countSchema, max_bytes: countSchema }),
    /** Los datasets que dejó fuera, con su código, como un hash que no coincide (ADR-0023 §4). */
    excluded_datasets: z
      .array(
        z.strictObject({ dataset_id: datasetIdSchema, code: z.enum(RESEARCH_DATASET_EXCLUSIONS) }),
      )
      .max(1000),
    /** Los errores desde el estado anterior, por su código, en orden. */
    errors: z
      .array(
        z.strictObject({
          code: z.enum(RESEARCH_ENGINE_ERRORS),
          count: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
          last_at_utc: utcTimestampMsSchema,
        }),
      )
      .max(100),
  })
  .meta({ id: 'ResearchEngineStatus', title: 'ResearchEngineStatus' });

export const researchEngineStatusSchema = researchEngineStatusStructuralSchema.superRefine(
  (status, context) => {
    const issue = issuer(context);
    if (status.disk.used_bytes > status.disk.total_bytes) {
      issue('El disco usado no pasa del total.', ['disk']);
    }
    if (status.last_update !== null) {
      updateIssues(status.last_update, issue);
    }
    if (!isSortedUnique(status.excluded_datasets.map((item) => item.dataset_id))) {
      issue('excluded_datasets va por dataset_id, sin repetirlo.', ['excluded_datasets']);
    }
    if (!isSortedUnique(status.errors.map((item) => item.code))) {
      issue('errors va por su código, sin repetirlo.', ['errors']);
    }
    for (const [name, value] of [
      ['search', status.search?.started_at_utc],
      ['last_checkpoint_utc', status.last_checkpoint_utc],
      ['last_update', status.last_update?.checked_at_utc],
    ] as const) {
      if (value !== undefined && value !== null && value > status.written_at_utc) {
        issue('El estado no cuenta nada posterior a su hora.', [name]);
      }
    }
    if (status.errors.some((item) => item.last_at_utc > status.written_at_utc)) {
      issue('El estado no cuenta nada posterior a su hora.', ['errors']);
    }
  },
  WHEN_VALID,
);

export type ResearchEngineStatus = z.infer<typeof researchEngineStatusStructuralSchema>;

/** La versión de `ResearchEngineStatus` de la nota de cada minuto (ADR-0027 §2). */
export const RESEARCH_NOTE_SCHEMA_VERSION = '2.0.0';

/**
 * Las fases de una búsqueda, en el orden del motor (ADR-0027 §1, punto 2): el registro, la lectura
 * de los datos y el estudio, de toda la búsqueda; las etapas y la validación, de cada serie, en el
 * orden de sus series; el resumen y la repetición de las finalistas (ADR-0024); y la confirmación en
 * ticks de una búsqueda del oro en velas (ADR-0033 §8), con su medición y su repetición en ticks, en
 * lugar de la repetición en velas, o después de ella en una búsqueda resumida antes del PR 4 de
 * ADR-0033 §9, que ya repitió en velas. La confirmación no cambia la versión de la nota: es un valor
 * más de esta lista cerrada, que solo escribe el motor desde ese PR, y un lector anterior rechazaría
 * la nota igual con otra versión (precisión del PR 3d1 de ADR-0033 §9).
 */
export const RESEARCH_PHASES = [
  'registration',
  'data',
  'study',
  ...RESEARCH_STAGES,
  'validation',
  'summary',
  'replay',
  'confirmation',
] as const;

const SERIES_PHASES: readonly string[] = [...RESEARCH_STAGES, 'validation'];

/** El estado de cada entrada de la agenda en la nota (ADR-0027 §1, punto 5). */
export const RESEARCH_AGENDA_STATES = ['running', 'next', 'waiting', 'done'] as const;

/**
 * Por qué espera una entrada de la agenda: su turno (`queued`), datos que todavía no la cubren
 * (`not_enough_data`), una búsqueda suya en curso con otro commit del motor
 * (`other_engine_commit`), el rechazo de la API a su registro, por su motivo
 * (`RESEARCH_SEARCH_REJECTIONS` de los mensajes de la API), o el último error que la paró, por su
 * código (`RESEARCH_ENGINE_ERRORS`).
 */
export const RESEARCH_AGENDA_REASONS = [
  'queued',
  'not_enough_data',
  'other_engine_commit',
  'datasets_not_covered',
  'sequence_mismatch',
  'sequence_unknown',
  'too_many_datasets',
  ...RESEARCH_ENGINE_ERRORS,
] as const;

const HOUR_MS = 3_600_000;
/** Las muestras de cada hora cubren las últimas 48 (ADR-0027 §2). */
const NOTE_SAMPLE_HOURS = 48;
/** El plazo más largo que puede anunciar el proceso principal: el tope de una búsqueda. */
const NOTE_MAX_NEXT_MS = 48 * HOUR_MS;
/** Las series de una búsqueda, en su orden (ADR-0023 §6). */
const NOTE_SERIES = ['market,shuffled', 'market,shuffled,r_100'];

const statusShape = researchEngineStatusStructuralSchema.shape;

/**
 * `ResearchEngineNote`, la versión 2.0.0 de `ResearchEngineStatus` (ADR-0027 §2): la nota que el
 * motor escribe cada minuto en `estado/notas/<hora UTC>/`. Es mayor porque sus errores son los de la
 * última hora, no los desde el estado anterior, y suma campos obligatorios: el último aviso del
 * proceso principal y el plazo del siguiente, las fases de la búsqueda con la hora en que empezó
 * cada una, el presupuesto y lo evaluado de cada serie, la agenda y las muestras de cada hora. El
 * estado de cada hora sigue en la 1.0.0. Deja de llevar `search.stage`, `search.role` y
 * `search.candidates_evaluated`, que pasan a `search.phases` y `search.series`. Como la 1.0.0, solo
 * lleva campos de listas cerradas, números, fechas UTC y hashes, salvo el nombre de cada entrada de
 * la agenda, con su patrón.
 */
export const researchEngineNoteStructuralSchema = z
  .strictObject({
    schema_version: z.literal(RESEARCH_NOTE_SCHEMA_VERSION),
    written_at_utc: statusShape.written_at_utc,
    engine_version: statusShape.engine_version,
    /**
     * El último aviso del proceso principal y la hora hasta la que puede tardar el siguiente: el
     * proceso que escribe las notas no esconde uno principal colgado (ADR-0027 §2 y §5).
     */
    main: z.strictObject({
      last_at_utc: utcTimestampMsSchema,
      next_by_utc: utcTimestampMsSchema,
    }),
    search: z
      .strictObject({
        search_id: prefixedSha256Schema,
        started_at_utc: utcTimestampMsSchema,
        /** Las fases empezadas, en el orden del motor; la última es la actual. */
        phases: z
          .array(
            z.strictObject({
              phase: z.enum(RESEARCH_PHASES),
              /** La serie de una etapa o de su validación; `null` en las fases de la búsqueda. */
              role: z.enum(RESEARCH_SERIES_ROLES).nullable(),
              started_at_utc: utcTimestampMsSchema,
            }),
          )
          .min(1)
          .max(3 + SERIES_PHASES.length * RESEARCH_SERIES_ROLES.length + 3),
        /** Cada serie en el orden de la especificación, con su presupuesto (ADR-0027 §4). */
        series: z
          .array(
            z.strictObject({
              role: z.enum(RESEARCH_SERIES_ROLES),
              budget: countSchema,
              candidates_evaluated: countSchema,
            }),
          )
          .min(2)
          .max(RESEARCH_SERIES_ROLES.length),
      })
      .nullable(),
    /**
     * Las candidatas por hora, de media en las 3 últimas horas, o desde que empezó la primera serie
     * de la búsqueda en curso si fue después; sin una serie empezada, las de la última hora (ADR-0027
     * §4, precisión del PR que avisa antes de una entrada que no cabe). Las de `hourly` siguen siendo
     * las de la hora anterior a cada muestra.
     */
    candidates_per_hour: statusShape.candidates_per_hour,
    last_checkpoint_utc: statusShape.last_checkpoint_utc,
    last_update: statusShape.last_update,
    disk: statusShape.disk,
    memory: statusShape.memory,
    excluded_datasets: statusShape.excluded_datasets,
    /** Las entradas de la agenda, en su orden (ADR-0027 §1, punto 5). */
    agenda: z
      .array(
        z.strictObject({
          name: z
            .string()
            .max(64)
            .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
          state: z.enum(RESEARCH_AGENDA_STATES),
          /** Solo una entrada que espera lleva su motivo. */
          reason: z.enum(RESEARCH_AGENDA_REASONS).nullable(),
          /** La búsqueda que compone, si los datos la cubren. */
          search_id: prefixedSha256Schema.nullable(),
        }),
      )
      .max(64),
    /**
     * Una muestra por hora de las últimas 48, en orden y con una hora entre dos seguidas como
     * mínimo: las candidatas evaluadas en la hora que
     * termina en `at_utc`, la memoria anónima y el disco usado (ADR-0027 §1, puntos 6 y 7).
     */
    hourly: z
      .array(
        z.strictObject({
          at_utc: utcTimestampMsSchema,
          candidates: countSchema,
          anon_bytes: countSchema,
          disk_used_bytes: countSchema,
        }),
      )
      .max(NOTE_SAMPLE_HOURS),
    /** Los errores de la última hora, por su código, en orden, con su cuenta y su última vez. */
    errors: statusShape.errors,
  })
  .meta({ id: 'ResearchEngineNote', title: 'ResearchEngineNote' });

export const researchEngineNoteSchema = researchEngineNoteStructuralSchema.superRefine(
  (note, context) => {
    const issue = issuer(context);
    const written = note.written_at_utc;
    const writtenMs = Date.parse(written);
    if (note.disk.used_bytes > note.disk.total_bytes) {
      issue('El disco usado no pasa del total.', ['disk']);
    }
    if (note.last_update !== null) {
      updateIssues(note.last_update, issue);
    }
    if (!isSortedUnique(note.excluded_datasets.map((item) => item.dataset_id))) {
      issue('excluded_datasets va por dataset_id, sin repetirlo.', ['excluded_datasets']);
    }
    if (!isSortedUnique(note.errors.map((item) => item.code))) {
      issue('errors va por su código, sin repetirlo.', ['errors']);
    }
    if (note.main.last_at_utc > written) {
      issue('La nota no cuenta nada posterior a su hora.', ['main', 'last_at_utc']);
    }
    const nextMs = Date.parse(note.main.next_by_utc) - Date.parse(note.main.last_at_utc);
    if (nextMs <= 0 || nextMs > NOTE_MAX_NEXT_MS) {
      issue('El siguiente aviso llega después del último, en 48 horas como mucho.', [
        'main',
        'next_by_utc',
      ]);
    }
    for (const [name, value] of [
      ['last_checkpoint_utc', note.last_checkpoint_utc],
      ['last_update', note.last_update?.checked_at_utc],
    ] as const) {
      if (value !== undefined && value !== null && value > written) {
        issue('La nota no cuenta nada posterior a su hora.', [name]);
      }
    }
    if (
      note.errors.some(
        (item) => item.last_at_utc > written || Date.parse(item.last_at_utc) <= writtenMs - HOUR_MS,
      )
    ) {
      issue('Los errores son los de la última hora.', ['errors']);
    }
    const hours = note.hourly.map((item) => item.at_utc);
    if (
      hours.some(
        (at, index) => index > 0 && Date.parse(at) - Date.parse(hours[index - 1] ?? '') < HOUR_MS,
      ) ||
      hours.some((at) => at > written || Date.parse(at) <= writtenMs - NOTE_SAMPLE_HOURS * HOUR_MS)
    ) {
      issue('Las muestras son de las últimas 48 horas, en orden y una por hora.', ['hourly']);
    }
    if (note.hourly.some((item) => item.disk_used_bytes > note.disk.total_bytes)) {
      issue('El disco usado no pasa del total.', ['hourly']);
    }
    const names = note.agenda.map((item) => item.name);
    if (new Set(names).size !== names.length) {
      issue('Cada entrada de la agenda va una vez.', ['agenda']);
    }
    for (const state of ['running', 'next'] as const) {
      if (note.agenda.filter((item) => item.state === state).length > 1) {
        issue(`Como mucho una entrada está en ${state}.`, ['agenda']);
      }
    }
    note.agenda.forEach((item, index) => {
      if (item.state === 'done' && item.search_id === null) {
        issue('Una entrada hecha es la de una búsqueda ya resumida.', [
          'agenda',
          index,
          'search_id',
        ]);
      }
      if ((item.state === 'waiting') !== (item.reason !== null)) {
        issue('Solo una entrada que espera lleva su motivo, y siempre.', [
          'agenda',
          index,
          'reason',
        ]);
      }
    });
    note.agenda.forEach((item, index) => {
      if (
        item.state === 'running' &&
        (item.search_id === null || item.search_id !== note.search?.search_id)
      ) {
        issue('La entrada que corre es la búsqueda en curso.', ['agenda', index, 'search_id']);
      }
    });
    if (note.search !== null) {
      searchIssues(note.search, written, issue);
    }
  },
  WHEN_VALID,
);

/**
 * Las reglas de la búsqueda de una nota: sus series, en el orden de una especificación, y sus fases
 * en el orden del motor, cada una de su serie y no antes de la anterior ni después de la nota. El
 * registro puede ser anterior a `started_at_utc`, que es la hora desde la que cuenta el tope.
 */
function searchIssues(
  search: NonNullable<z.infer<typeof researchEngineNoteStructuralSchema>['search']>,
  written: string,
  issue: Issue,
): void {
  const roles: readonly string[] = search.series.map((item) => item.role);
  if (!NOTE_SERIES.includes(roles.join())) {
    issue('Las series van como en una especificación: mercado, barajada y, si hay, R_100.', [
      'search',
      'series',
    ]);
  }
  if (search.started_at_utc > written) {
    issue('La nota no cuenta nada posterior a su hora.', ['search', 'started_at_utc']);
  }
  const rank = (phase: string, role: string | null): number | null => {
    const series = SERIES_PHASES.indexOf(phase);
    if (series < 0) {
      if (role !== null) {
        return null;
      }
      const index = RESEARCH_PHASES.indexOf(phase as (typeof RESEARCH_PHASES)[number]);
      return index < 3 ? index : 1000 + index;
    }
    const position = role === null ? -1 : roles.indexOf(role);
    return position < 0 ? null : 3 + position * SERIES_PHASES.length + series;
  };
  let previous = -1;
  let previousAt = '';
  const anchored = (item: { phase: string; started_at_utc: string }) =>
    item.phase === 'registration' || item.started_at_utc >= search.started_at_utc;
  search.phases.forEach((item, index) => {
    const current = rank(item.phase, item.role);
    if (current === null || current <= previous) {
      issue('Las fases van en el orden del motor, cada una de su serie.', [
        'search',
        'phases',
        index,
      ]);
    } else {
      previous = current;
    }
    if (item.started_at_utc < previousAt || item.started_at_utc > written || !anchored(item)) {
      issue(
        'Cada fase empieza a la hora de la anterior o después, no antes de la búsqueda salvo el registro, y no después de la nota.',
        ['search', 'phases', index, 'started_at_utc'],
      );
    } else {
      previousAt = item.started_at_utc;
    }
  });
}

export type ResearchEngineNote = z.infer<typeof researchEngineNoteStructuralSchema>;

const commitSchema = z.string().regex(/^[0-9a-f]{40}$/u);

/**
 * `ResearchEngineDiagnostic` 1.0.0 (ADR-0023 §8; PR 5d2 de su §14): el informe que deja en `estado/`
 * `buoh-motor-diagnostico` cuando lo arranca el propietario. Lleva las versiones, el estado de cada
 * unidad, el disco, la memoria, la última actualización y dos sondas de los tokens; sus errores son
 * el `result` de systemd de cada unidad y el código del actualizador. Solo valores de listas
 * cerradas, números, fechas UTC y commits: nunca un mensaje, una variable del entorno, una línea de
 * comandos, una dirección ni una credencial.
 */
export const researchEngineDiagnosticStructuralSchema = z
  .strictObject({
    schema_version: z.literal(RESEARCH_SCHEMA_VERSION),
    written_at_utc: utcTimestampMsSchema,
    /** La versión del motor que corre el diagnóstico, la actual del actualizador. */
    engine_version: semverSchema,
    versions: z.strictObject({
      /** La actual, la última de `installed`, o `null` sin ninguna. */
      current: commitSchema.nullable(),
      installed: z.array(commitSchema).max(DIAGNOSTIC_MAX_VERSIONS),
      /** Las que deja el motor en `versiones-en-uso.json`, en orden. */
      in_use: z.array(commitSchema).max(DIAGNOSTIC_MAX_VERSIONS),
    }),
    units: z
      .array(
        z.strictObject({
          unit: z.enum(RESEARCH_VPS_UNITS),
          load_state: z.enum(SYSTEMD_LOAD_STATES),
          active_state: z.enum(SYSTEMD_ACTIVE_STATES),
          result: z.enum(SYSTEMD_RESULTS),
          /** El último cambio de estado, o `null` si no cambió desde que arrancó el VPS. */
          since_utc: utcTimestampMsSchema.nullable(),
          /** Solo de un servicio: sus reinicios, su última salida y su memoria. */
          restarts: countSchema.nullable(),
          exit_status: z.number().int().min(0).max(255).nullable(),
          memory_bytes: countSchema.nullable(),
        }),
      )
      .length(RESEARCH_VPS_UNITS.length),
    /** El disco de la carpeta del motor. */
    disk: z.strictObject({ used_bytes: countSchema, total_bytes: countSchema }),
    /** La memoria del VPS, de `/proc/meminfo`. */
    memory: z.strictObject({ available_bytes: countSchema, total_bytes: countSchema }),
    last_update: researchUpdateSchema.nullable(),
    /**
     * Las sondas de ADR-0023 §13 desde el VPS: borrar con `motor-lectura` una clave que no existe en
     * `buoh-captura` (`denied`, su 403) y escribir con `motor-investigacion` y `If-None-Match: *`
     * sobre un objeto de `permanente/` (`locked`, el 409 de su regla de bloqueo).
     */
    probes: z.strictObject({
      capture_delete: z.enum(RESEARCH_CAPTURE_DELETE_PROBES),
      permanent_rewrite: z.enum(RESEARCH_PERMANENT_REWRITE_PROBES),
    }),
  })
  .meta({ id: 'ResearchEngineDiagnostic', title: 'ResearchEngineDiagnostic' });

export const researchEngineDiagnosticSchema = researchEngineDiagnosticStructuralSchema.superRefine(
  (diagnostic, context) => {
    const issue = issuer(context);
    const { current, installed, in_use: inUse } = diagnostic.versions;
    if (
      (current === null) !== (installed.length === 0) ||
      (current !== null && installed.at(-1) !== current)
    ) {
      issue('La versión actual es la última de las instaladas.', ['versions', 'current']);
    }
    if (new Set(installed).size !== installed.length) {
      issue('Cada versión instalada va una vez.', ['versions', 'installed']);
    }
    if (!isSortedUnique(inUse)) {
      issue('in_use va en orden, sin repetir.', ['versions', 'in_use']);
    }
    diagnostic.units.forEach((unit, index) => {
      if (unit.unit !== RESEARCH_VPS_UNITS[index]) {
        issue('Las unidades son las de RESEARCH_VPS_UNITS, en su orden.', ['units', index, 'unit']);
      }
      const service = unit.unit.endsWith('.service');
      for (const field of ['restarts', 'exit_status', 'memory_bytes'] as const) {
        if (!service && unit[field] !== null) {
          issue('Solo un servicio lleva sus reinicios, su salida y su memoria.', [
            'units',
            index,
            field,
          ]);
        }
      }
      if (service && (unit.restarts === null || unit.exit_status === null)) {
        issue('Un servicio lleva sus reinicios y su última salida.', ['units', index]);
      }
      if (unit.since_utc !== null && unit.since_utc > diagnostic.written_at_utc) {
        issue('El diagnóstico no cuenta nada posterior a su hora.', ['units', index, 'since_utc']);
      }
    });
    if (diagnostic.disk.used_bytes > diagnostic.disk.total_bytes) {
      issue('El disco usado no pasa del total.', ['disk']);
    }
    if (diagnostic.memory.available_bytes > diagnostic.memory.total_bytes) {
      issue('La memoria disponible no pasa del total.', ['memory']);
    }
    if (diagnostic.last_update !== null) {
      updateIssues(diagnostic.last_update, issue);
      if (diagnostic.last_update.checked_at_utc > diagnostic.written_at_utc) {
        issue('El diagnóstico no cuenta nada posterior a su hora.', ['last_update']);
      }
    }
  },
  WHEN_VALID,
);

export type ResearchEngineDiagnostic = z.infer<typeof researchEngineDiagnosticStructuralSchema>;

/**
 * La versión 1.1.0 del informe semanal (ADR-0023 §14, precisión del PR del informe semanal): las
 * congelaciones de la semana como propuestas, con su hora y si son de demostración, los hallazgos de
 * los mercados que no se capturan en vivo, los filtros de la serie del mercado de cada búsqueda, la
 * hora en que se detuvo la versión del motor por sus controles y la de cada diferencia de paridad.
 * Los informes 1.0.0 ya escritos se siguen leyendo.
 */
export const RESEARCH_REPORT_SCHEMA_VERSION = '1.1.0';
export const RESEARCH_REPORT_SCHEMA_VERSIONS = [
  RESEARCH_SCHEMA_VERSION,
  RESEARCH_REPORT_SCHEMA_VERSION,
] as const;

/** Una candidata del informe: una propuesta 1.0.0 o un hallazgo. */
const findingSchema = z.strictObject({
  search_id: prefixedSha256Schema,
  candidate_number: nonNegativeIntegerSchema,
  strategy_version_id: prefixedSha256Schema,
});

/**
 * Una propuesta 1.1.0: una congelación que registró la API, con la hora del motor en que la supo, y
 * si es de una candidata de demostración, «sin ventaja demostrada» (`F2-SEARCH-001`).
 */
const proposalSchema = z.strictObject({
  search_id: prefixedSha256Schema,
  candidate_number: nonNegativeIntegerSchema,
  strategy_version_id: prefixedSha256Schema,
  demonstration: z.boolean(),
  frozen_at_utc: utcTimestampMsSchema,
});

const reportSearchFields = {
  search_id: prefixedSha256Schema,
  engine_version: semverSchema,
  symbol: z.enum(STRATEGY_SYMBOLS),
  data: z.enum(['ticks', 'deriv_candles']),
  status: z.enum(['running', 'completed', 'interrupted']),
  /** El de su resumen, o `null` si sigue en curso. */
  summary_sha256: sha256HexSchema.nullable(),
  candidates_evaluated: countSchema,
  finalists: countSchema,
  controls: z
    .array(
      z.strictObject({
        role: z.enum(['shuffled', 'r_100']),
        result: z.enum(['approved', 'not_approved', 'not_computed']),
      }),
    )
    .max(2),
};

/**
 * Los filtros de la serie del mercado de una búsqueda (ADR-0025 §4), de su repetición, que el motor
 * calcula después del resumen: cuántas finalistas tienen sus filtros (`measured`) y cuántas de ellas
 * pasan cada uno, en el orden de `RESEARCH_FILTERS`. `null` si no se calcularon antes del fin de la
 * semana.
 */
const marketFiltersSchema = z.strictObject({
  measured: countSchema,
  filters: z
    .array(z.strictObject({ filter: z.enum(RESEARCH_FILTERS), passed: countSchema }))
    .length(RESEARCH_FILTERS.length),
});

const reportControlsFields = {
  engine_version: semverSchema,
  considered: z.number().int().min(0).max(20),
  approved: z.number().int().min(0).max(20),
  failing: z.boolean(),
};

const reportFields = {
  /** De un lunes a las 00:00 UTC al siguiente. */
  week: intervalSchema,
  engine_versions: z.array(semverSchema).min(1).max(16),
  candidates_evaluated: countSchema,
  /** Las búsquedas de la familia que la API marcó inconsistentes (ADR-0025 §3), en orden. */
  inconsistent_searches: z.array(prefixedSha256Schema).max(500),
  /** Los patrones del estudio, medidos en la ventana de entrenamiento; no son evidencia. */
  patterns: z
    .array(
      z.strictObject({
        pattern: z.enum(RESEARCH_PATTERNS),
        symbol: z.enum(STRATEGY_SYMBOLS),
        /** El otro mercado de `cross_market`; `null` en los demás. */
        other_symbol: z.enum(STRATEGY_SYMBOLS).nullable(),
        /** La hora, el día, el retardo o el régimen; `null` si el patrón no los tiene. */
        bucket: z.number().int().min(0).max(1000).nullable(),
        window: intervalSchema,
        value: signedFixed6Schema,
        sample: countSchema,
      }),
    )
    .max(2000),
  /** Los mercados y datos que estudió sin ninguna finalista. */
  not_found: z
    .array(
      z.strictObject({
        symbol: z.enum(STRATEGY_SYMBOLS),
        data: z.enum(['ticks', 'deriv_candles']),
      }),
    )
    .max(16),
};

/**
 * `ResearchWeeklyReport` (ADR-0023 §10): el informe de cada lunes a las 00:00 UTC, en `permanente/`,
 * de la semana que termina. Un resultado negativo se muestra entero. El motor escribe la 1.1.0 desde
 * el PR del informe semanal; la 1.0.0 dejaba vacías las propuestas y los hallazgos.
 */
export const researchWeeklyReportStructuralSchema = z
  .discriminatedUnion('schema_version', [
    z.strictObject({
      schema_version: z.literal(RESEARCH_SCHEMA_VERSION),
      ...reportFields,
      /** Las búsquedas que corrieron en la semana, por su identidad. */
      searches: z.array(z.strictObject(reportSearchFields)).max(500),
      /** Los últimos 20 controles de la versión en uso, o los que haya (ADR-0025 §4). */
      controls: z.strictObject(reportControlsFields),
      /**
       * Si una diferencia de paridad con `apps/backtest` detiene las congelaciones de la versión de
       * `controls` (ADR-0024 §9).
       */
      parity_mismatch_versions: z.array(semverSchema).max(16),
      /** Lo que propone para congelar, de los mercados que se capturan en vivo. */
      proposals: z.array(findingSchema).max(100),
      /** Lo que encontró en los mercados que no se capturan en vivo, que no se congela. */
      not_live_findings: z.array(findingSchema).max(100),
    }),
    z.strictObject({
      schema_version: z.literal(RESEARCH_REPORT_SCHEMA_VERSION),
      ...reportFields,
      /**
       * Las búsquedas que corrieron en la semana, con su repetición y sus congelaciones, por su
       * identidad, cada una con los filtros de su serie del mercado.
       */
      searches: z
        .array(
          z.strictObject({ ...reportSearchFields, market_filters: marketFiltersSchema.nullable() }),
        )
        .max(500),
      /**
       * Los últimos 20 controles de la versión en uso, o los que haya (ADR-0025 §4), y desde cuándo
       * esa versión no congela nada por sus controles, aunque sus aprobados ya hayan salido de los
       * 20, o `null` si nunca fallaron.
       */
      controls: z.strictObject({
        ...reportControlsFields,
        stopped_since_utc: utcTimestampMsSchema.nullable(),
      }),
      /**
       * Las versiones del motor con una diferencia de paridad con `apps/backtest` sabida antes del
       * fin de la semana, con la hora en que se supo: desde ella, no congelan nada (ADR-0024 §9).
       */
      parity_mismatches: z
        .array(z.strictObject({ engine_version: semverSchema, found_at_utc: utcTimestampMsSchema }))
        .max(16),
      /** Las congelaciones que registró la API en la semana, de los mercados que se capturan en vivo. */
      proposals: z.array(proposalSchema).max(100),
      /**
       * Las finalistas de los mercados que no se capturan en vivo que pasaron todos los filtros en la
       * semana, que no se congelan.
       */
      not_live_findings: z.array(findingSchema).max(100),
    }),
  ])
  .meta({ id: 'ResearchWeeklyReport', title: 'ResearchWeeklyReport' });

const WEEK_MS = 7 * 86_400_000;

type ReportShape = z.infer<typeof researchWeeklyReportStructuralSchema>;

export const researchWeeklyReportSchema = researchWeeklyReportStructuralSchema.superRefine(
  (report: ReportShape, context) => {
    const issue = issuer(context);
    const current = report.schema_version === RESEARCH_REPORT_SCHEMA_VERSION ? report : null;
    const from = new Date(report.week.from_utc);
    if (
      from.getUTCDay() !== 1 ||
      from.getUTCHours() +
        from.getUTCMinutes() +
        from.getUTCSeconds() +
        from.getUTCMilliseconds() !==
        0 ||
      Date.parse(report.week.to_utc) - from.valueOf() !== WEEK_MS
    ) {
      issue('La semana va de un lunes a las 00:00 UTC al siguiente.', ['week']);
    }
    if (!isSortedUnique(report.engine_versions)) {
      issue('engine_versions va en orden, sin repetir.', ['engine_versions']);
    }
    if (!isSortedUnique(report.searches.map((item) => item.search_id))) {
      issue('searches va por search_id, sin repetirla.', ['searches']);
    }
    const mismatchVersions =
      report.schema_version === RESEARCH_SCHEMA_VERSION
        ? report.parity_mismatch_versions
        : report.parity_mismatches.map((item) => item.engine_version);
    const versions = [
      ...report.searches.map((item) => item.engine_version),
      ...mismatchVersions,
      report.controls.engine_version,
    ];
    if (versions.some((version) => !report.engine_versions.includes(version))) {
      issue('Cada versión que nombra el informe es de engine_versions.', ['engine_versions']);
    }
    report.searches.forEach((item, index) => {
      if ((item.status === 'running') !== (item.summary_sha256 === null)) {
        issue('Solo una búsqueda terminada lleva su resumen.', [
          'searches',
          index,
          'summary_sha256',
        ]);
      }
      const expected =
        item.data === 'ticks' && item.symbol === 'frxXAUUSD' ? 'shuffled,r_100' : 'shuffled';
      if (item.controls.map((control) => control.role).join() !== expected) {
        issue('Los controles son los de su búsqueda, en orden.', ['searches', index, 'controls']);
      }
    });
    current?.searches.forEach((item, index) => {
      const filters = item.market_filters;
      if (filters === null) {
        return;
      }
      if (
        item.status === 'running' ||
        filters.filters.map((entry) => entry.filter).join() !== RESEARCH_FILTERS.join() ||
        filters.measured > item.finalists ||
        filters.filters.some((entry) => entry.passed > filters.measured)
      ) {
        issue(
          'Los filtros del mercado son de una búsqueda terminada, en orden, y no cuentan más finalistas de las que tiene.',
          ['searches', index, 'market_filters'],
        );
      }
    });
    const total = report.searches.reduce((sum, item) => sum + item.candidates_evaluated, 0);
    if (total !== report.candidates_evaluated) {
      issue('candidates_evaluated suma las de sus búsquedas.', ['candidates_evaluated']);
    }
    const { controls } = report;
    if (controls.approved > controls.considered || controls.failing !== controls.approved >= 4) {
      issue('Los controles fallan con 4 o más aprobados de los últimos 20 (ADR-0025 §4).', [
        'controls',
      ]);
    }
    if (
      current !== null &&
      current.controls.failing &&
      current.controls.stopped_since_utc === null
    ) {
      issue('Con los controles fallando, la versión está detenida.', [
        'controls',
        'stopped_since_utc',
      ]);
    }
    if (!isSortedUnique(mismatchVersions)) {
      issue(
        current === null
          ? 'parity_mismatch_versions va en orden, sin repetir.'
          : 'parity_mismatches va por versión, sin repetirla.',
        [current === null ? 'parity_mismatch_versions' : 'parity_mismatches'],
      );
    }
    // No se propone nada de una búsqueda inconsistente, de una versión con una diferencia de paridad
    // ni de una versión detenida por sus controles (ADR-0023 §6; ADR-0024 §9; ADR-0025 §3 y §4). En
    // la 1.1.0, la diferencia y la detención valen desde su hora: lo congelado antes se cuenta.
    const versionOf = new Map(report.searches.map((item) => [item.search_id, item.engine_version]));
    if (current === null) {
      report.proposals.forEach((item, index) => {
        const version = versionOf.get(item.search_id);
        if (
          report.inconsistent_searches.includes(item.search_id) ||
          (version !== undefined && mismatchVersions.includes(version)) ||
          (controls.failing && version === controls.engine_version)
        ) {
          issue('Esa búsqueda no puede proponer nada.', ['proposals', index]);
        }
      });
    } else {
      const found = new Map(
        current.parity_mismatches.map((item) => [item.engine_version, item.found_at_utc]),
      );
      const stopped = current.controls.stopped_since_utc;
      current.proposals.forEach((item, index) => {
        const version = versionOf.get(item.search_id);
        const mismatch = version === undefined ? undefined : found.get(version);
        if (
          current.inconsistent_searches.includes(item.search_id) ||
          (mismatch !== undefined && mismatch <= item.frozen_at_utc) ||
          (stopped !== null &&
            version === current.controls.engine_version &&
            stopped <= item.frozen_at_utc)
        ) {
          issue('Esa búsqueda no puede proponer nada.', ['proposals', index]);
        }
        if (
          item.frozen_at_utc < current.week.from_utc ||
          item.frozen_at_utc >= current.week.to_utc
        ) {
          issue('Una propuesta se congeló en la semana.', ['proposals', index, 'frozen_at_utc']);
        }
      });
    }
    if (!isSortedUnique(report.inconsistent_searches)) {
      issue('inconsistent_searches va en orden, sin repetir.', ['inconsistent_searches']);
    }
    report.patterns.forEach((item, index) => {
      if ((item.pattern === 'cross_market') !== (item.other_symbol !== null)) {
        issue('Solo cross_market lleva el otro mercado.', ['patterns', index, 'other_symbol']);
      }
      if (item.window.from_utc >= item.window.to_utc) {
        issue('El intervalo [from_utc, to_utc) no puede estar vacío.', [
          'patterns',
          index,
          'window',
        ]);
      }
    });
    // Solo se propone de un mercado que se captura en vivo, en ticks (ADR-0022 §2); de los demás,
    // se informa.
    const live = new Map(
      report.searches.map((item) => [
        item.search_id,
        item.data === 'ticks' && (item.symbol === 'R_100' || item.symbol === 'frxXAUUSD'),
      ]),
    );
    for (const [name, expected] of [
      ['proposals', true],
      ['not_live_findings', false],
    ] as const) {
      const keys = report[name].map(
        (item) => `${item.search_id}:${String(item.candidate_number).padStart(16, '0')}`,
      );
      if (!isSortedUnique(keys)) {
        issue(`${name} va por búsqueda y número, sin repetir.`, [name]);
      }
      report[name].forEach((item, index) => {
        if (live.get(item.search_id) !== expected) {
          issue(
            expected
              ? 'Una propuesta es de una búsqueda de la semana sobre ticks de R_100 o del oro.'
              : 'Un hallazgo es de una búsqueda de la semana sobre otro mercado o sobre velas.',
            [name, index],
          );
        }
      });
    }
    if (current !== null) {
      checkReportCandidates(current, issue);
    }
    const markets = report.not_found.map((item) => `${item.symbol}:${item.data}`);
    if (!isSortedUnique(markets)) {
      issue('not_found va por mercado y datos, sin repetir.', ['not_found']);
    }
  },
  WHEN_VALID,
);

/**
 * Las propuestas y los hallazgos de un informe 1.1.0 frente a los filtros de su búsqueda: cada uno
 * es de una búsqueda con sus filtros del mercado; una de demostración es la única propuesta de su
 * búsqueda; y las demás no son más que las finalistas que pasan el filtro más estricto, porque
 * pasan todos (ADR-0025 §4).
 */
function checkReportCandidates(
  report: Extract<ReportShape, { schema_version: typeof RESEARCH_REPORT_SCHEMA_VERSION }>,
  issue: Issue,
): void {
  const filtersOf = new Map(report.searches.map((item) => [item.search_id, item.market_filters]));
  const passing = new Map<string, number>();
  const demonstrations = new Set(
    report.proposals.filter((item) => item.demonstration).map((item) => item.search_id),
  );
  for (const name of ['proposals', 'not_live_findings'] as const) {
    report[name].forEach((item, index) => {
      if ((filtersOf.get(item.search_id) ?? null) === null) {
        issue('Una propuesta o un hallazgo es de una búsqueda con sus filtros del mercado.', [
          name,
          index,
        ]);
      }
      const demonstration = 'demonstration' in item && item.demonstration;
      if (!demonstration) {
        passing.set(item.search_id, (passing.get(item.search_id) ?? 0) + 1);
      }
    });
  }
  report.proposals.forEach((item, index) => {
    if (
      demonstrations.has(item.search_id) &&
      report.proposals.filter((other) => other.search_id === item.search_id).length > 1
    ) {
      issue('Una candidata de demostración es la única propuesta de su búsqueda.', [
        'proposals',
        index,
      ]);
    }
  });
  report.searches.forEach((item, index) => {
    const count = passing.get(item.search_id) ?? 0;
    const filters = item.market_filters;
    if (filters !== null && count > Math.min(...filters.filters.map((entry) => entry.passed))) {
      issue('No pasan todos los filtros más finalistas de las que pasan cada uno.', [
        'searches',
        index,
        'market_filters',
      ]);
    }
  });
}

export type ResearchWeeklyReport = z.infer<typeof researchWeeklyReportStructuralSchema>;
