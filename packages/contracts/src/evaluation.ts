/**
 * Los contratos de la evaluación de F2.8 (ADR-0025 §3, §5, §7 y §11; contratos de dominio,
 * «Evaluación»), todos en su versión 1.0.0: los estadísticos de la familia de una búsqueda
 * (`ResearchFamilyStats`), que da la API al motor; la congelación de una candidata
 * (`ResearchCandidateFreeze`), que envía el motor; el registro previo (`StrategyPreRegistration`) y
 * el informe de evidencia (`EvidenceReport`), que compone la API; y los mensajes de sus rutas y de
 * la aprobación. Lo que escribe el VPS es dato no confiable (ADR-0023 §5): solo códigos de listas
 * cerradas, números, fechas UTC y hashes.
 */
import { z } from 'zod';

import {
  BACKTEST_ASSUMPTIONS,
  BACKTEST_ERROR_CODES,
  BACKTEST_VERSIONS,
  backtestMetricsSchema,
} from './backtest.js';
import { canonicalJson, sha256Hex, type JsonValue } from './identity.js';
import { RESEARCH_PATTERNS, RESEARCH_SERIES_ROLES, researchStatisticsSchema } from './research.js';
import {
  isSortedUnique,
  nonNegativeIntegerSchema,
  sha256HexSchema,
  utcTimestampMsSchema,
  uuidV7Schema,
} from './scalars.js';
import {
  deriveStrategyVersionId,
  STRATEGY_SYMBOLS,
  strategyDefinitionSchema,
  type StrategyDefinition,
} from './strategy-definition.js';

export const EVALUATION_SCHEMA_VERSION = '1.0.0';

/** Los mercados capturados en vivo, los únicos cuyas candidatas se congelan (ADR-0023 §6). */
export const EVALUATION_LIVE_SYMBOLS = ['R_100', 'frxXAUUSD'] as const;

/** El mecanismo del registro previo (ADR-0025 §5): un patrón del estudio, o ninguno. */
export const EVALUATION_MECHANISMS = [...RESEARCH_PATTERNS, 'not_identified'] as const;

/** Lo mínimo de la ventana fuera de muestra y de la prueba por apuestas (ADR-0025 §7). */
export const OUT_OF_SAMPLE_MIN_DAYS = 14;
export const OUT_OF_SAMPLE_MAX_DAYS = 56;
export const OUT_OF_SAMPLE_TARGET_TRADES = 60;
export const PROMOTION_MIN_TRADES = 30;
export const BETTING_WEALTH_THRESHOLD = '200';
/** Las versiones de un símbolo con la ventana abierta a la vez (ADR-0025 §5, `too_many_open`). */
export const OPEN_VERSIONS_PER_SYMBOL_MAX = 10;
/** Las vecinas de una finalista (ADR-0025 §4). */
export const FREEZE_NEIGHBORS_MAX = 24;
/** Un control falla con 4 aprobados de los últimos 20 (ADR-0025 §4). */
export const CONTROLS_WINDOW = 20;
export const CONTROLS_FAILING_APPROVED = 4;
/** Las búsquedas de una familia que caben en la respuesta de la API. */
export const FAMILY_SEARCHES_MAX = 1000;
/**
 * Las versiones congeladas del mismo símbolo en un informe (ADR-0025 §11): con hasta unos 220 bytes
 * cada una, 2000 caben en su MiB; con las 20 congelaciones por semana de ADR-0023 §5, unas 100 semanas.
 */
export const EVIDENCE_FROZEN_VERSIONS_MAX = 2000;

const DAY_MS = 86_400_000;

const prefixedSha256Schema = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const countSchema = nonNegativeIntegerSchema;
const centsSchema = z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
/** Una fracción de 0 a 1 con 6 decimales exactos, como la PBO del resumen. */
const unitFractionSchema = z.string().regex(/^(?:0\.[0-9]{6}|1\.000000)$/u);
/** No negativa, con 6 decimales exactos, como `Fixed6` en el backtest. */
const fixed6Schema = z.string().regex(/^(?:0|[1-9][0-9]{0,14})\.[0-9]{6}$/u);
/** La riqueza de la prueba por apuestas, que puede crecer mucho: hasta el mayor binario64. */
const wealthSchema = z.string().regex(/^(?:0|[1-9][0-9]{0,308})\.[0-9]{6}$/u);
/** Con signo, sin `-0.000000`, como `SignedFixed6` en el backtest. */
const signedFixed6Schema = z
  .string()
  .regex(
    /^(?:(?:0|[1-9][0-9]{0,14})\.[0-9]{6}|-[1-9][0-9]{0,14}\.[0-9]{6}|-0\.(?:[1-9][0-9]{5}|0[1-9][0-9]{4}|00[1-9][0-9]{3}|000[1-9][0-9]{2}|0000[1-9][0-9]|00000[1-9]))$/u,
  );
/** Un importe de 0,01 a 999 999,99, como `Amount` en `StrategyDefinition`. */
const amountSchema = z
  .string()
  .regex(/^(?:[1-9][0-9]{0,5}(?:\.[0-9]?[1-9])?|0\.(?:0[1-9]|[1-9][1-9]?))$/u);
const intervalSchema = z.strictObject({
  from_utc: utcTimestampMsSchema,
  to_utc: utcTimestampMsSchema,
});
const controlRoleSchema = z.enum(['shuffled', 'r_100']);
const controlResultSchema = z.enum(['approved', 'not_approved', 'not_computed']);
/** Los últimos controles de la versión del motor, como en el informe semanal (ADR-0025 §4). */
const recentControlsSchema = z.strictObject({
  considered: z.number().int().min(0).max(CONTROLS_WINDOW),
  approved: z.number().int().min(0).max(CONTROLS_WINDOW),
});

type Issue = (message: string, path: (number | string)[]) => void;

/** Las reglas entre campos, solo con la forma correcta, como en los contratos del motor. */
const WHEN_VALID = { when: (payload: z.core.ParsePayload) => payload.issues.length === 0 };

function issuer(context: z.core.$RefinementCtx): Issue {
  return (message, path) => {
    context.addIssue({ code: 'custom', message, path });
  };
}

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

function checkInterval(
  interval: z.infer<typeof intervalSchema>,
  path: (number | string)[],
  issue: Issue,
): void {
  if (interval.from_utc >= interval.to_utc) {
    issue('Una ventana termina después de empezar.', path);
  }
}

/** `sha256:` y el SHA-256 del JCS de un documento ya validado, que es JSON. */
const sha256Id = (document: object): `sha256:${string}` =>
  `sha256:${sha256Hex(canonicalJson(document as JsonValue))}`;

/** Los campos de identidad de una definición, fuera de la huella de sus reglas (ADR-0025 §5). */
const IDENTITY_FIELDS = [
  'strategy_id',
  'semantic_version',
  'responsible',
  'origin',
  'description',
] as const;

/**
 * La huella de las reglas de una definición (ADR-0025 §5): `sha256:` y el SHA-256 del JCS de la
 * definición sin `strategy_id`, `semantic_version`, `responsible`, `origin` ni `description`. Las
 * mismas reglas desde otra búsqueda dan la misma huella.
 */
export function deriveStrategyRulesId(definition: StrategyDefinition): `sha256:${string}` {
  const rules: Record<string, unknown> = { ...definition };
  for (const field of IDENTITY_FIELDS) {
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- campos fijos de la lista.
    delete rules[field];
  }
  return sha256Id(rules);
}

/**
 * `D`, los días naturales de la ventana fuera de muestra (ADR-0025 §7): los que tardaría en hacer 60
 * operaciones al ritmo de la validación, hacia arriba, entre 14 y 56. Sin operaciones, 56.
 */
export function outOfSampleDays(
  validationTrades: number,
  validation: { readonly from_utc: string; readonly to_utc: string },
): number {
  if (validationTrades <= 0) {
    return OUT_OF_SAMPLE_MAX_DAYS;
  }
  const ms = BigInt(Date.parse(validation.to_utc) - Date.parse(validation.from_utc));
  const numerator = BigInt(OUT_OF_SAMPLE_TARGET_TRADES) * ms;
  const denominator = BigInt(validationTrades) * BigInt(DAY_MS);
  const days = Number((numerator + denominator - 1n) / denominator);
  return Math.min(OUT_OF_SAMPLE_MAX_DAYS, Math.max(OUT_OF_SAMPLE_MIN_DAYS, days));
}

// --- ResearchFamilyStats (ADR-0025 §3) ---

/**
 * En qué punto está cada búsqueda de una familia (ADR-0025 §3): `running`, sin resumen;
 * `pending`, con su resumen y sus estadísticos en la cola; `consistent`, recalculados desde sus
 * listas e iguales a los del resumen; `asserted`, los del resumen, porque sus listas vencieron antes
 * de que la API los recalculara; `inconsistent`, distintos; y `failed`, con el cálculo fallido.
 */
export const FAMILY_SEARCH_STATES = [
  'asserted',
  'consistent',
  'failed',
  'inconsistent',
  'pending',
  'running',
] as const;

const familyStatisticsSchema = z.strictObject({
  train: researchStatisticsSchema,
  validation: researchStatisticsSchema,
});

const familySearchSchema = z.strictObject({
  /**
   * La búsqueda o, en la serie del mercado de la familia de ticks del oro, desde el PR 3b2 de
   * ADR-0033 §9, una confirmación, por su identidad (ADR-0033 §5).
   */
  search_id: prefixedSha256Schema,
  state: z.enum(FAMILY_SEARCH_STATES),
  /** Las que registró en su especificación para esta serie. */
  validation_finalists: z.number().int().min(1).max(1000),
  /** Solo con `consistent` o `asserted`. */
  statistics: familyStatisticsSchema.nullable(),
});

const familyCountSchema = z.strictObject({
  /** `N_val` o `N_train`. */
  n: countSchema,
  statistics: researchStatisticsSchema,
});

const familySeriesSchema = z.strictObject({
  role: z.enum(RESEARCH_SERIES_ROLES),
  symbol: z.enum(STRATEGY_SYMBOLS),
  /** Las de la familia de esta serie, por `search_id`, con la consultada. */
  searches: z.array(familySearchSchema).min(1).max(FAMILY_SEARCHES_MAX),
  validation: familyCountSchema,
  train: familyCountSchema,
});

const STATISTICS_STATES: ReadonlySet<string> = new Set(['asserted', 'consistent']);

type FamilyPart = Pick<z.infer<typeof familySeriesSchema>, 'searches' | 'train' | 'validation'>;

/**
 * Comprueba las búsquedas de una serie de una familia y lo que suman (ADR-0025 §3), con los mensajes
 * en `path`, y dice si alguna espera sus estadísticos (`pending`) o es inconsistente o falló
 * (`blocked`).
 */
function checkFamilyPart(
  part: FamilyPart,
  issue: Issue,
  path: (...rest: (number | string)[]) => (number | string)[],
): { readonly pending: boolean; readonly blocked: boolean } {
  let pending = false;
  let blocked = false;
  let nVal = 0;
  let nTrain = 0;
  const sums = { train: [0n, 0n], validation: [0n, 0n] };
  part.searches.forEach((search, searchIndex) => {
    const statistics = search.statistics;
    if (STATISTICS_STATES.has(search.state) !== (statistics !== null)) {
      issue(
        'Solo una búsqueda consistent o asserted lleva sus estadísticos.',
        path('searches', searchIndex, 'statistics'),
      );
    }
    pending ||= search.state === 'pending';
    blocked ||= search.state === 'inconsistent' || search.state === 'failed';
    if (statistics === null) {
      nVal += search.validation_finalists;
      return;
    }
    checkStatistics(statistics.train, path('searches', searchIndex, 'statistics', 'train'), issue);
    checkStatistics(
      statistics.validation,
      path('searches', searchIndex, 'statistics', 'validation'),
      issue,
    );
    nVal += Math.max(search.validation_finalists, statistics.validation.count);
    nTrain += statistics.train.count;
    for (const window of ['train', 'validation'] as const) {
      sums[window][0] = (sums[window][0] ?? 0n) + BigInt(statistics[window].sum_micros);
      sums[window][1] = (sums[window][1] ?? 0n) + BigInt(statistics[window].sum_squares_micros);
    }
  });
  const measured = part.searches.reduce(
    (total, search) => total + (search.statistics?.validation.count ?? 0),
    0,
  );
  if (part.validation.n !== nVal || part.validation.statistics.count !== measured) {
    issue('N_val es la suma de su familia.', path('validation'));
  }
  if (part.train.n !== nTrain || part.train.statistics.count !== nTrain) {
    issue('N_train es la suma de su familia.', path('train'));
  }
  for (const window of ['train', 'validation'] as const) {
    const total = part[window].statistics;
    if (
      BigInt(total.sum_micros) !== sums[window][0] ||
      BigInt(total.sum_squares_micros) !== sums[window][1]
    ) {
      issue('Las sumas son las de su familia.', path(window, 'statistics'));
    }
  }
  return { pending, blocked };
}

/**
 * `ResearchFamilyStats` 1.0.0, la respuesta de `GET /api/v1/investigacion/familias/{busqueda}`
 * (ADR-0025 §3): por cada serie de la búsqueda, en su orden, las búsquedas de su familia y lo que
 * suman. Desde el PR 3b2 de ADR-0033 §9, la serie del mercado de una búsqueda del oro en ticks lleva
 * también las confirmaciones con la validación solapada, por su identidad en `search_id`. `N_val`
 * suma, de cada una, el mayor de sus `validation_finalists` y de lo medido;
 * `validation.statistics`, los de las que los tienen, y `V_val` sale de ellos. `pending` es que
 * alguna espera sus estadísticos (`family_pending`), y `blocked`, que alguna es inconsistente o
 * falló, y entonces no se congela nada de la familia.
 */
export const researchFamilyStatsStructuralSchema = z
  .strictObject({
    schema_version: z.literal(EVALUATION_SCHEMA_VERSION),
    search_id: prefixedSha256Schema,
    data: z.enum(['ticks', 'deriv_candles']),
    series: z.array(familySeriesSchema).min(2).max(3),
    pending: z.boolean(),
    blocked: z.boolean(),
  })
  .meta({ id: 'ResearchFamilyStats', title: 'ResearchFamilyStats' });

export type ResearchFamilyStats = z.infer<typeof researchFamilyStatsStructuralSchema>;

export const researchFamilyStatsSchema = researchFamilyStatsStructuralSchema.superRefine(
  (value, context) => {
    const issue = issuer(context);
    const roles = value.series.map((item) => item.role);
    if (
      roles[0] !== 'market' ||
      roles[1] !== 'shuffled' ||
      (roles.length === 3 && roles[2] !== 'r_100')
    ) {
      issue('series lleva la del mercado y después sus controles, en orden.', ['series']);
    }
    let pending = false;
    let blocked = false;
    value.series.forEach((series, index) => {
      const path = (...rest: (number | string)[]) => ['series', index, ...rest];
      const symbol = series.role === 'r_100' ? 'R_100' : value.series[0]?.symbol;
      if (series.symbol !== symbol) {
        issue('El símbolo de la serie es el de su papel.', path('symbol'));
      }
      if (series.role === 'r_100' && value.series[0]?.symbol !== 'frxXAUUSD') {
        issue('El control de R_100 solo va en una búsqueda del oro.', path('role'));
      }
      const ids = series.searches.map((item) => item.search_id);
      if (!isSortedUnique(ids)) {
        issue('searches va por search_id, sin repetirlo.', path('searches'));
      }
      if (!ids.includes(value.search_id)) {
        issue('La familia incluye la búsqueda consultada.', path('searches'));
      }
      const states = checkFamilyPart(series, issue, path);
      pending ||= states.pending;
      blocked ||= states.blocked;
    });
    if (value.pending !== pending) {
      issue('pending es que alguna búsqueda espera sus estadísticos.', ['pending']);
    }
    if (value.blocked !== blocked) {
      issue('blocked es que alguna búsqueda es inconsistente o falló.', ['blocked']);
    }
  },
  WHEN_VALID,
);

/** Los parámetros de ruta de `GET /api/v1/investigacion/familias/{busqueda}`. */
export const researchFamilyParamsSchema = z.strictObject({ busqueda: prefixedSha256Schema });

const familyPartSchema = z.strictObject({
  /** Las de la familia, por `search_id`, que es la identidad de la búsqueda o de la confirmación. */
  searches: z.array(familySearchSchema).min(1).max(FAMILY_SEARCHES_MAX),
  validation: familyCountSchema,
  train: familyCountSchema,
});

/**
 * `ResearchConfirmationFamily` 1.0.0, la respuesta de `GET /api/v1/investigacion/familias/{id}` con
 * la identidad de una confirmación (ADR-0033 §5; PR 3b2 de su §9): la familia de la serie del
 * mercado de su búsqueda en velas (`candles`, sobre `deriv_candles`), la de la confirmación en la
 * familia de ticks del oro (`ticks`, con las búsquedas del oro en ticks y las confirmaciones con la
 * validación solapada, también la consultada) y su unión (`union`), que suma las dos: son de clases
 * de datos distintas, así que ninguna búsqueda cuenta dos veces. `V_val` es la mayor de las
 * varianzas de `union`, `candles` y `ticks`, que salen de sus sumas con la biblioteca de ADR-0025
 * §8. `pending` y `blocked` son los de las dos familias.
 */
export const researchConfirmationFamilyStructuralSchema = z
  .strictObject({
    schema_version: z.literal(EVALUATION_SCHEMA_VERSION),
    confirmation_id: prefixedSha256Schema,
    search_id: prefixedSha256Schema,
    symbol: z.literal('frxXAUUSD'),
    candles: familyPartSchema,
    ticks: familyPartSchema,
    union: z.strictObject({ validation: familyCountSchema, train: familyCountSchema }),
    pending: z.boolean(),
    blocked: z.boolean(),
  })
  .meta({ id: 'ResearchConfirmationFamily', title: 'ResearchConfirmationFamily' });

export type ResearchConfirmationFamily = z.infer<typeof researchConfirmationFamilyStructuralSchema>;

export const researchConfirmationFamilySchema =
  researchConfirmationFamilyStructuralSchema.superRefine((value, context) => {
    const issue = issuer(context);
    let pending = false;
    let blocked = false;
    const ids = { candles: value.search_id, ticks: value.confirmation_id } as const;
    for (const name of ['candles', 'ticks'] as const) {
      const part = value[name];
      const path = (...rest: (number | string)[]) => [name, ...rest];
      const own = part.searches.map((item) => item.search_id);
      if (!isSortedUnique(own)) {
        issue('searches va por search_id, sin repetirlo.', path('searches'));
      }
      if (!own.includes(ids[name])) {
        issue('La familia incluye la búsqueda o la confirmación consultada.', path('searches'));
      }
      // La búsqueda en velas tiene su resumen, y la confirmación no espera en la cola ni tiene los
      // estadísticos de su resumen sin recalcular ni un cálculo que falle.
      const index = part.searches.findIndex((item) => item.search_id === ids[name]);
      const state = part.searches[index]?.state;
      if (
        state !== undefined &&
        (name === 'candles'
          ? state === 'running'
          : state !== 'running' && state !== 'consistent' && state !== 'inconsistent')
      ) {
        issue('La búsqueda o la confirmación consultada no puede estar en ese estado.', [
          name,
          'searches',
          index,
          'state',
        ]);
      }
      const states = checkFamilyPart(part, issue, path);
      pending ||= states.pending;
      blocked ||= states.blocked;
    }
    const ticks = new Set(value.ticks.searches.map((item) => item.search_id));
    if (value.candles.searches.some((item) => ticks.has(item.search_id))) {
      issue('Ninguna búsqueda está en las dos familias.', ['ticks', 'searches']);
    }
    for (const window of ['train', 'validation'] as const) {
      const union = value.union[window];
      const candles = value.candles[window];
      const ticksPart = value.ticks[window];
      if (
        union.n !== candles.n + ticksPart.n ||
        union.statistics.count !== candles.statistics.count + ticksPart.statistics.count ||
        BigInt(union.statistics.sum_micros) !==
          BigInt(candles.statistics.sum_micros) + BigInt(ticksPart.statistics.sum_micros) ||
        BigInt(union.statistics.sum_squares_micros) !==
          BigInt(candles.statistics.sum_squares_micros) +
            BigInt(ticksPart.statistics.sum_squares_micros)
      ) {
        issue('La unión suma las dos familias.', ['union', window]);
      }
    }
    if (value.pending !== pending) {
      issue('pending es que alguna búsqueda espera sus estadísticos.', ['pending']);
    }
    if (value.blocked !== blocked) {
      issue('blocked es que alguna búsqueda es inconsistente o falló.', ['blocked']);
    }
  }, WHEN_VALID);

/**
 * La identidad de los estadísticos de una búsqueda que calcula la API, la de su objeto en la
 * auditoría (`research_family_computed`): `sha256:` y el SHA-256 del JCS de la búsqueda y, por
 * serie, su papel, su símbolo y sus estadísticos.
 */
export function deriveResearchSearchStatisticsId(statistics: {
  readonly search_id: string;
  readonly series: readonly {
    readonly role: string;
    readonly symbol: string;
    readonly train: z.infer<typeof researchStatisticsSchema>;
    readonly validation: z.infer<typeof researchStatisticsSchema>;
  }[];
}): `sha256:${string}` {
  return sha256Id(statistics);
}

// --- ResearchCandidateFreeze (ADR-0025 §5) ---

const freezeBacktestsSchema = z.strictObject({
  train: prefixedSha256Schema,
  validation: prefixedSha256Schema,
  'cost_scale_1.5': prefixedSha256Schema,
  cost_scale_2: prefixedSha256Schema,
  latency_0: prefixedSha256Schema,
  latency_2000: prefixedSha256Schema,
});

/**
 * La métrica principal en millonésimas y las operaciones de una finalista en la validación de su
 * búsqueda en velas, como en `ResearchCandidateRow` (ADR-0033 §6): la afirma el VPS, y el informe la
 * muestra como contexto, que no es evidencia.
 */
const candleValidationSchema = z.strictObject({
  metric_micros: z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER),
  trade_count: countSchema,
});

const freezeNeighborSchema = z.strictObject({
  strategy_version_id: prefixedSha256Schema,
  validation_net_result_cents: centsSchema,
});

/**
 * `ResearchCandidateFreeze` 1.0.0, el cuerpo de `POST /api/v1/investigacion/congelaciones` (ADR-0025
 * §5; ADR-0023 §6): la búsqueda y el número de la candidata; su definición, que la API guarda en
 * JCS, y su huella; la huella de sus reglas; las repeticiones registradas que cita, por la identidad
 * de su `BacktestSpec`; el resultado neto en validación de cada vecina, por su huella, en su orden;
 * la PBO, los controles de su búsqueda y los últimos de la versión del motor; su mecanismo; y si es
 * de demostración. Las vecinas, la PBO, los controles y el mecanismo los afirma el VPS (§4).
 *
 * Desde el PR 3c1 de ADR-0033 §9, la de una finalista de una búsqueda del oro en velas cita su
 * confirmación en ticks (`confirmation_id`), y su definición es la versión en ticks de la finalista
 * (ADR-0033 §2 y §6). Sin el campo, la congelación y su identidad no cambian.
 */
export const researchCandidateFreezeStructuralSchema = z
  .strictObject({
    schema_version: z.literal(EVALUATION_SCHEMA_VERSION),
    /** La búsqueda de la candidata; en una confirmada, la búsqueda en velas. */
    search_id: prefixedSha256Schema,
    /** La confirmación en ticks de esa búsqueda en velas (ADR-0033 §6), solo en una confirmada. */
    confirmation_id: prefixedSha256Schema.exactOptional(),
    candidate_number: nonNegativeIntegerSchema,
    definition: strategyDefinitionSchema,
    /** `deriveStrategyVersionId` de la definición. */
    strategy_version_id: prefixedSha256Schema,
    /** `deriveStrategyRulesId` de la definición. */
    rules_id: prefixedSha256Schema,
    backtests: freezeBacktestsSchema,
    neighbors: z.array(freezeNeighborSchema).max(FREEZE_NEIGHBORS_MAX),
    pbo: unitFractionSchema.nullable(),
    controls: z
      .array(z.strictObject({ role: controlRoleSchema, result: controlResultSchema }))
      .min(1)
      .max(2),
    recent_controls: recentControlsSchema,
    mechanism: z.enum(EVALUATION_MECHANISMS),
    demonstration: z.boolean(),
    /**
     * Solo en una confirmada, desde el PR 3c2 de ADR-0033 §9: su medición en la validación de su
     * búsqueda en velas, que afirma el VPS y el informe muestra como contexto (§6).
     */
    candle_validation: candleValidationSchema.exactOptional(),
  })
  .meta({ id: 'ResearchCandidateFreeze', title: 'ResearchCandidateFreeze' });

export type ResearchCandidateFreeze = z.infer<typeof researchCandidateFreezeStructuralSchema>;

const LIVE_SYMBOLS: ReadonlySet<string> = new Set(EVALUATION_LIVE_SYMBOLS);

/**
 * Las reglas de la congelación: la definición es la de su candidata, `disabled` y sin promoción, de
 * `ticks` de un mercado en vivo, con sus huellas, y del oro si cita una confirmación; las
 * repeticiones, distintas salvo la variante de la latencia de la búsqueda, que es la de validación
 * (precisión del PR 5a de ADR-0024 §12); las vecinas, sin repetir; los controles, en orden, con
 * R_100 solo en una del oro que no cita una confirmación, porque una búsqueda en velas no tiene ese
 * control (ADR-0033 §5); y lo que afirma el VPS no
 * impide congelarla: la PBO sin pasar de 0,5, menos de 4 controles aprobados de los últimos 20 y,
 * salvo en una de demostración, alguna vecina, con al menos 2 de cada 3 con resultado positivo.
 */
export const researchCandidateFreezeSchema = researchCandidateFreezeStructuralSchema.superRefine(
  (value, context) => {
    const issue = issuer(context);
    const definition = value.definition;
    if (
      definition.origin.search_id !== value.search_id ||
      definition.origin.candidate_number !== value.candidate_number
    ) {
      issue('La definición es la de la candidata de la búsqueda.', ['definition', 'origin']);
    }
    if (definition.execution_mode !== 'disabled' || definition.promoted_from !== null) {
      issue('Una candidata se congela en disabled, sin promoción.', ['definition']);
    }
    if (definition.semantic_version !== '1.0.0') {
      issue('Una candidata congelada empieza en su versión 1.0.0 (ADR-0023 §6).', [
        'definition',
        'semantic_version',
      ]);
    }
    if (definition.market.data !== 'ticks' || !LIVE_SYMBOLS.has(definition.market.symbol)) {
      issue('Solo se congelan estrategias sobre ticks de un mercado en vivo.', [
        'definition',
        'market',
      ]);
    }
    if (deriveStrategyVersionId(definition) !== value.strategy_version_id) {
      issue('strategy_version_id es la huella de la definición.', ['strategy_version_id']);
    }
    if (deriveStrategyRulesId(definition) !== value.rules_id) {
      issue('rules_id es la huella de las reglas.', ['rules_id']);
    }
    const backtests = value.backtests;
    const distinct = [
      backtests.train,
      backtests.validation,
      backtests['cost_scale_1.5'],
      backtests.cost_scale_2,
    ];
    for (const latency of [backtests.latency_0, backtests.latency_2000]) {
      if (latency !== backtests.validation) {
        distinct.push(latency);
      }
    }
    if (
      backtests.latency_0 === backtests.latency_2000 ||
      new Set(distinct).size !== distinct.length
    ) {
      issue('Cada repetición es otra, salvo la variante de la latencia de la búsqueda.', [
        'backtests',
      ]);
    }
    const neighbors = value.neighbors.map((item) => item.strategy_version_id);
    if (
      new Set(neighbors).size !== neighbors.length ||
      neighbors.includes(value.strategy_version_id)
    ) {
      issue('Cada vecina es otra definición, sin repetirla.', ['neighbors']);
    }
    const gold = definition.market.symbol === 'frxXAUUSD';
    const confirmed = value.confirmation_id !== undefined;
    if (confirmed && !gold) {
      issue('Solo se confirman en ticks las búsquedas del oro en velas (ADR-0033 §1).', [
        'confirmation_id',
      ]);
    }
    if (confirmed !== (value.candle_validation !== undefined)) {
      issue('Solo una confirmada lleva su validación en velas, y la lleva siempre.', [
        'candle_validation',
      ]);
    }
    const roles = value.controls.map((item) => item.role);
    if (roles[0] !== 'shuffled' || roles.length !== (gold && !confirmed ? 2 : 1)) {
      issue('controls lleva la barajada y, en una del oro sin confirmación, R_100.', ['controls']);
    }
    if (value.recent_controls.approved > value.recent_controls.considered) {
      issue('No aprueban más controles de los considerados.', ['recent_controls']);
    }
    if (value.recent_controls.approved >= CONTROLS_FAILING_APPROVED) {
      issue('Con los controles fallando, el motor no congela nada.', ['recent_controls']);
    }
    if (value.pbo !== null && value.pbo > '0.500000') {
      issue('Con la PBO por encima de 0,5, la búsqueda no congela nada.', ['pbo']);
    }
    if (!value.demonstration) {
      const positive = value.neighbors.filter((item) => item.validation_net_result_cents > 0);
      if (value.neighbors.length === 0 || 3 * positive.length < 2 * value.neighbors.length) {
        issue('Al menos 2 de cada 3 vecinas, y alguna, con resultado positivo.', ['neighbors']);
      }
    }
  },
  WHEN_VALID,
);

/** La identidad de una congelación, la de su objeto en la auditoría: el SHA-256 de su JCS. */
export function deriveResearchFreezeId(freeze: ResearchCandidateFreeze): `sha256:${string}` {
  return sha256Id(freeze);
}

/**
 * Por qué la API rechaza una congelación (ADR-0025 §4, §5 y §7; ADR-0023 §6; ADR-0033 §6). Con los
 * cuatro primeros de ADR-0025 §12 deja una entrada `research_freeze_rejected`:
 * - `already_frozen`: la huella de sus reglas ya se congeló, salvo tras una evaluación «no validada»
 *   sin ningún resultado fuera de muestra, por un código de error;
 * - `demonstration_pending`: ya hay otra de demostración esperando su prueba, en `reviewed` o en
 *   `shadow`;
 * - `family_pending`: una búsqueda de la familia tiene su resumen y sus estadísticos en la cola;
 * - `too_many_open`: el símbolo ya tiene 10 versiones con la ventana fuera de muestra abierta;
 * - `backtest_invalid`: una repetición que cita no está registrada para su candidata, en su ventana
 *   o su variante, `completed`, con la paridad en `match` en entrenamiento y validación y
 *   `not_compared` en las variantes; en una confirmada, también si no es de su confirmación;
 * - `confirmation_interrupted`: la confirmación que cita llegó a su tope de 12 horas, y no se
 *   congela nada de ella (ADR-0033 §4; desde el PR 3c1 de su §9);
 * - `confirmation_not_summarized`: la confirmación que cita no tiene su resumen (ADR-0033 §6);
 * - `family_blocked`: una búsqueda de la familia es inconsistente o su cálculo falló (§3); en una
 *   confirmada, de cualquiera de sus dos familias, también una confirmación;
 * - `not_a_finalist`: la candidata no es una finalista del resumen, con esa huella; en una
 *   confirmada, su definición no es la versión en ticks de la finalista de ese número, porque su
 *   inversa (`deriveCandleVersion`), con el perfil de la búsqueda en velas, no da su huella;
 * - `search_not_summarized`: la búsqueda no tiene su resumen;
 * - `summary_mismatch`: la PBO o los controles no son los del resumen de su búsqueda;
 * - `window_overlap`: la ventana fuera de muestra se solaparía con una ventana de la búsqueda.
 */
export const RESEARCH_FREEZE_REJECTIONS = [
  'already_frozen',
  'backtest_invalid',
  'confirmation_interrupted',
  'confirmation_not_summarized',
  'demonstration_pending',
  'family_blocked',
  'family_pending',
  'not_a_finalist',
  'search_not_summarized',
  'summary_mismatch',
  'too_many_open',
  'window_overlap',
] as const;

export const researchFreezeRejectionSchema = z.enum(RESEARCH_FREEZE_REJECTIONS);

const outOfSampleWindowSchema = z.strictObject({
  from_utc: utcTimestampMsSchema,
  to_utc: utcTimestampMsSchema,
  /** `D`, de 14 a 56 días naturales (ADR-0025 §7). */
  days: z.number().int().min(OUT_OF_SAMPLE_MIN_DAYS).max(OUT_OF_SAMPLE_MAX_DAYS),
});

function checkOutOfSample(
  window: z.infer<typeof outOfSampleWindowSchema>,
  path: (number | string)[],
  issue: Issue,
): void {
  if (Date.parse(window.to_utc) - Date.parse(window.from_utc) !== window.days * DAY_MS) {
    issue('La ventana fuera de muestra dura sus D días.', path);
  }
}

/**
 * La respuesta de `POST /api/v1/investigacion/congelaciones`: la congelación registrada, por su
 * identidad, con la versión `draft`, su evaluación, su registro previo, la hora de la congelación y
 * su ventana fuera de muestra. 201 la primera vez; 200, con lo mismo, si ya estaba registrada.
 */
export const researchCandidateFreezeRegistrationSchema = z
  .strictObject({
    search_id: prefixedSha256Schema,
    candidate_number: nonNegativeIntegerSchema,
    freeze_id: prefixedSha256Schema,
    version_id: prefixedSha256Schema,
    evaluation_id: uuidV7Schema,
    pre_registration_id: prefixedSha256Schema,
    frozen_at_utc: utcTimestampMsSchema,
    out_of_sample: outOfSampleWindowSchema,
    demonstration: z.boolean(),
  })
  .superRefine((value, context) => {
    const issue = issuer(context);
    if (value.out_of_sample.from_utc !== value.frozen_at_utc) {
      issue('La ventana fuera de muestra empieza al congelar.', ['out_of_sample']);
    }
    checkOutOfSample(value.out_of_sample, ['out_of_sample'], issue);
  }, WHEN_VALID)
  .meta({
    id: 'ResearchCandidateFreezeRegistration',
    title: 'ResearchCandidateFreezeRegistration',
  });

// --- StrategyPreRegistration (ADR-0025 §5) ---

/**
 * `StrategyPreRegistration` 1.0.0 (ADR-0025 §5; protocolo de validación §1): lo que la API fija al
 * congelar una candidata, antes de ver ningún dato de su ventana fuera de muestra. Se guarda
 * append-only, con su identidad (`deriveStrategyPreRegistrationId`), y no cambia después. Las
 * reglas y los rangos son los de la versión y de la especificación de su búsqueda, por su huella.
 */
export const strategyPreRegistrationStructuralSchema = z
  .strictObject({
    schema_version: z.literal(EVALUATION_SCHEMA_VERSION),
    /** La evaluación, que cita la versión de `shadow` en `promoted_from` (ADR-0022 §10). */
    evaluation_id: uuidV7Schema,
    /** La hora de la congelación, que abre la ventana fuera de muestra (ADR-0025 §7). */
    registered_at_utc: utcTimestampMsSchema,
    strategy: z.strictObject({
      strategy_id: z.string().regex(/^[a-z0-9][a-z0-9_-]{2,63}$/u),
      semantic_version: z
        .string()
        .regex(/^(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})$/u),
      version_id: prefixedSha256Schema,
      rules_id: prefixedSha256Schema,
      responsible: uuidV7Schema,
    }),
    origin: z.strictObject({
      search_id: prefixedSha256Schema,
      candidate_number: nonNegativeIntegerSchema,
      freeze_id: prefixedSha256Schema,
    }),
    /** «Con estas reglas y estos costos, el resultado por operación fuera de muestra es positivo». */
    hypothesis: z.literal('positive_out_of_sample_result_per_trade'),
    /** Lo afirma el VPS, y el informe lo muestra tal cual. */
    mechanism: z.enum(EVALUATION_MECHANISMS),
    universe: z.strictObject({
      source: z.literal('deriv_options'),
      symbol: z.enum(EVALUATION_LIVE_SYMBOLS),
      data: z.literal('ticks'),
    }),
    /** El conjunto de datasets de la búsqueda, con los `dataset_id` de la serie. */
    dataset_set_id: prefixedSha256Schema,
    windows: z.strictObject({
      train: intervalSchema,
      validation: intervalSchema,
      out_of_sample: outOfSampleWindowSchema,
      /** El arranque de los indicadores de la prueba, al menos 7 días antes de la ventana. */
      out_of_sample_indicators_from_utc: utcTimestampMsSchema,
    }),
    /** Las operaciones de la validación, de las que sale `D`. */
    validation_trades: countSchema,
    /** Los supuestos de su `BacktestSpec` (ADR-0024 §6): los de la búsqueda, con sus versiones. */
    execution: z.strictObject({
      latency_ms: z.number().int().min(0).max(5000),
      cost_scale: z.literal('1'),
    }),
    backtest_versions: z.strictObject({
      backtest: z.literal(BACKTEST_VERSIONS.backtest),
      data_view: z.literal(BACKTEST_VERSIONS.data_view),
      strategy_evaluator: z.literal(BACKTEST_VERSIONS.strategy_evaluator),
      strategy_host: z.literal(BACKTEST_VERSIONS.strategy_host),
    }),
    metrics: z.strictObject({
      primary: z.literal('daily_sharpe'),
      /** Las del backtest (ADR-0024 §10) y la caída máxima (ADR-0025 §2). */
      auxiliary: z.literal('backtest_metrics'),
    }),
    /** «No operar» y el costo de operar sin ventaja (ADR-0025 §11). */
    baseline: z.literal('no_trading_and_no_edge'),
    /**
     * Los estadísticos de la familia de la serie del mercado, fijados al congelar (§3); en una
     * confirmada, los de la unión de sus dos familias (ADR-0033 §5).
     */
    family: z.strictObject({
      validation: familyCountSchema,
      train: familyCountSchema,
      /** `asserted` si alguna búsqueda usa los del resumen, afirmados por el VPS. */
      source: z.enum(['recomputed', 'asserted']),
    }),
    /**
     * Solo en una confirmada (ADR-0033 §5 y §6; PR 3c1 de su §9): su confirmación y cada una de sus
     * dos familias, la de la serie del mercado de la búsqueda en velas (`candles`) y la de ticks del
     * oro de la confirmación (`ticks`), que `family` suma. `V_val` y `V_train` son la mayor de las
     * varianzas de la unión y de cada familia sola.
     */
    confirmation: z
      .strictObject({
        confirmation_id: prefixedSha256Schema,
        candles: z.strictObject({ validation: familyCountSchema, train: familyCountSchema }),
        ticks: z.strictObject({ validation: familyCountSchema, train: familyCountSchema }),
      })
      .exactOptional(),
    /** El criterio de promoción (§7); `null` en una de demostración, que no tiene. */
    promotion: z
      .strictObject({
        min_trades: z.literal(PROMOTION_MIN_TRADES),
        wealth_threshold: z.literal(BETTING_WEALTH_THRESHOLD),
        net_result: z.literal('positive'),
        max_drawdown_percent: amountSchema,
      })
      .nullable(),
    /** El de pausa es la deriva y la caída máxima; el de retiro lo decide el propietario (§9). */
    pause: z.literal('drift_or_max_drawdown'),
    retirement: z.literal('owner_decision'),
    demonstration: z.boolean(),
  })
  .meta({ id: 'StrategyPreRegistration', title: 'StrategyPreRegistration' });

export type StrategyPreRegistration = z.infer<typeof strategyPreRegistrationStructuralSchema>;

const SEVEN_DAYS_MS = 7 * DAY_MS;

function checkPreRegistration(value: StrategyPreRegistration, issue: Issue): void {
  const windows = value.windows;
  checkInterval(windows.train, ['windows', 'train'], issue);
  checkInterval(windows.validation, ['windows', 'validation'], issue);
  if (windows.train.to_utc > windows.validation.from_utc) {
    issue('El entrenamiento va antes de la validación, sin solaparse.', ['windows']);
  }
  if (windows.validation.to_utc > windows.out_of_sample.from_utc) {
    issue('La ventana fuera de muestra no se solapa con la búsqueda.', [
      'windows',
      'out_of_sample',
    ]);
  }
  if (windows.out_of_sample.from_utc !== value.registered_at_utc) {
    issue('La ventana fuera de muestra empieza al congelar.', ['windows', 'out_of_sample']);
  }
  checkOutOfSample(windows.out_of_sample, ['windows', 'out_of_sample'], issue);
  if (windows.out_of_sample.days !== outOfSampleDays(value.validation_trades, windows.validation)) {
    issue('D sale de las operaciones de la validación.', ['windows', 'out_of_sample', 'days']);
  }
  if (
    Date.parse(windows.out_of_sample_indicators_from_utc) >
    Date.parse(windows.out_of_sample.from_utc) - SEVEN_DAYS_MS
  ) {
    issue('Los indicadores arrancan al menos 7 días antes.', [
      'windows',
      'out_of_sample_indicators_from_utc',
    ]);
  }
  for (const window of ['train', 'validation'] as const) {
    const count = value.family[window];
    checkStatistics(count.statistics, ['family', window, 'statistics'], issue);
    if (count.statistics.count > count.n) {
      issue('La familia no mide más de lo que cuenta.', ['family', window]);
    }
  }
  const confirmation = value.confirmation;
  if (confirmation !== undefined) {
    if (value.universe.symbol !== 'frxXAUUSD') {
      issue('Solo se confirman en ticks las búsquedas del oro en velas.', ['confirmation']);
    }
    for (const window of ['train', 'validation'] as const) {
      const union = value.family[window];
      const parts = [confirmation.candles[window], confirmation.ticks[window]] as const;
      for (const [index, part] of parts.entries()) {
        const name = index === 0 ? 'candles' : 'ticks';
        checkStatistics(part.statistics, ['confirmation', name, window, 'statistics'], issue);
        if (part.statistics.count > part.n) {
          issue('La familia no mide más de lo que cuenta.', ['confirmation', name, window]);
        }
      }
      const [candles, ticks] = parts;
      if (
        union.n !== candles.n + ticks.n ||
        union.statistics.count !== candles.statistics.count + ticks.statistics.count ||
        BigInt(union.statistics.sum_micros) !==
          BigInt(candles.statistics.sum_micros) + BigInt(ticks.statistics.sum_micros) ||
        BigInt(union.statistics.sum_squares_micros) !==
          BigInt(candles.statistics.sum_squares_micros) +
            BigInt(ticks.statistics.sum_squares_micros)
      ) {
        issue('La familia es la unión de las dos.', ['family', window]);
      }
    }
  }
  if (value.demonstration !== (value.promotion === null)) {
    issue('Solo una de demostración va sin criterio de promoción.', ['promotion']);
  }
}

export const strategyPreRegistrationSchema = strategyPreRegistrationStructuralSchema.superRefine(
  (value, context) => {
    checkPreRegistration(value, issuer(context));
  },
  WHEN_VALID,
);

/** La identidad del registro previo, la de su objeto en la auditoría: el SHA-256 de su JCS. */
export function deriveStrategyPreRegistrationId(
  preRegistration: StrategyPreRegistration,
): `sha256:${string}` {
  return sha256Id(preRegistration);
}

// --- EvidenceReport (ADR-0025 §7 y §11) ---

/**
 * Por qué falla el cálculo de los estadísticos de una búsqueda (ADR-0025 §3 y §7, «Si falla»):
 * un corte repetido, la memoria, el tiempo o una parte de una lista que no es la de su manifiesto.
 */
export const RESEARCH_FAMILY_FAILURES = [
  'interrupted',
  'out_of_memory',
  'part_integrity_failed',
  'timeout',
] as const;

/** Lo que no cumple la revisión técnica, además de los fallos de la réplica (ADR-0025 §6). */
const REVIEW_MISMATCHES = [
  'definition_mismatch',
  'filters_mismatch',
  'hash_mismatch',
  'parity_not_matched',
  'pre_registration_incomplete',
] as const;

/**
 * Por qué falla la revisión técnica (ADR-0025 §6): un código de error de la réplica (los de
 * ADR-0024 §7, `interrupted` tras sus reintentos y `data_unavailable`), o lo que no se cumple: la
 * definición no es la de la congelación (`definition_mismatch`), el registro previo no está
 * completo (`pre_registration_incomplete`), un hash lógico de la réplica no es el de la repetición
 * (`hash_mismatch`), la paridad con Python no fue `match` (`parity_not_matched`) o un filtro no da
 * lo mismo con la réplica (`filters_mismatch`).
 */
export const REVIEW_FAILURE_CODES = [
  ...BACKTEST_ERROR_CODES,
  'data_unavailable',
  ...REVIEW_MISMATCHES,
] as const;

/**
 * Por qué una versión queda «no validada» (ADR-0025 §6, §7 y §11): la causa de su revisión técnica
 * fallida (`REVIEW_FAILURE_CODES`), un código de error de su prueba fuera de muestra (los de
 * ADR-0024 §7, `interrupted` tras sus reintentos y `data_unavailable`), una prueba por apuestas
 * inválida (`betting_invalid`), menos de 30 operaciones fuera de muestra (`insufficient_sample`) o
 * sin línea base (`baseline_unavailable`).
 */
export const NOT_VALIDATED_CODES = [
  ...REVIEW_FAILURE_CODES,
  'baseline_unavailable',
  'betting_invalid',
  'insufficient_sample',
] as const;

/** Los de `NOT_VALIDATED_CODES` con los que la versión no tiene ningún resultado fuera de muestra. */
export const NO_RESULT_CODES: readonly string[] = REVIEW_FAILURE_CODES;

/**
 * Los códigos de error que vuelven a admitir unas reglas ya congeladas (ADR-0025 §5): los de la
 * réplica o de la prueba fuera de muestra, de ADR-0024 §7, también `interrupted`, y
 * `data_unavailable`. Una revisión técnica que no se cumple (`hash_mismatch`, `filters_mismatch` y
 * los demás de su lista) no las vuelve a admitir, ni una versión con un resultado fuera de muestra.
 */
export const REFREEZE_CODES: readonly string[] = [...BACKTEST_ERROR_CODES, 'data_unavailable'];

/**
 * Cómo terminó una evaluación, con los motivos de `oos_test_completed` (ADR-0025 §12): `passed`,
 * con su criterio de promoción; `failed`, sin él;
 * `not_validated`, con su código; o `demonstration`, una de demostración con su prueba, que no
 * demuestra nada.
 */
export const EVALUATION_OUTCOMES = ['demonstration', 'failed', 'not_validated', 'passed'] as const;

/**
 * Las limitaciones que el informe dice (ADR-0025 §4 y §11), cada una con su condición: la línea
 * base, que es una aproximación; una de demostración, sin ventaja demostrada; sin vecinas; los
 * estadísticos de la familia afirmados por el VPS; y, siempre, lo que afirma el VPS. Desde el PR
 * 3c2 de ADR-0033 §9, en una versión que sale de una búsqueda en velas confirmada en ticks (§5 y
 * §6): que sale de ahí, con las dos familias y su validación en velas, que no es evidencia
 * (`confirmed_in_ticks`), y que su búsqueda solo tiene el control de la serie barajada
 * (`shuffled_control_only`).
 */
export const EVIDENCE_LIMITATIONS = [
  'baseline_approximate',
  'confirmed_in_ticks',
  'demonstration_no_edge',
  'no_neighbors',
  'shuffled_control_only',
  'statistics_asserted',
  'vps_asserted',
] as const;

/**
 * El Sharpe diario de una ventana, con sus momentos (ADR-0025 §2 y §8). Desde el PR 7c de ADR-0026
 * §13 lo lleva también lo que liquidó una versión en `shadow` (`StrategyShadowReport`).
 */
export const dailySharpeSchema = z.strictObject({
  /** `T`, los `r_d`. */
  days: countSchema,
  /** `null` si no está definido. */
  sharpe: signedFixed6Schema.nullable(),
  skewness: signedFixed6Schema.nullable(),
  kurtosis: fixed6Schema.nullable(),
});

const deflatedSchema = z.strictObject({
  /** `N_val` o `N_train`, y su `V`. */
  n: countSchema,
  variance: fixed6Schema,
  /** `SR₀`, el máximo esperado por azar. */
  expected_max: fixed6Schema,
  /** `null` si el radicando no es positivo. */
  value: unitFractionSchema.nullable(),
});

const windowEvidenceSchema = z.strictObject({
  backtest_id: prefixedSha256Schema,
  result_logical_sha256: sha256HexSchema,
  metrics: backtestMetricsSchema,
  daily_sharpe: dailySharpeSchema,
});

const frozenVersionSchema = z.strictObject({
  version_id: prefixedSha256Schema,
  frozen_at_utc: utcTimestampMsSchema,
  same_family: z.boolean(),
  /** `null` si todavía espera su prueba. */
  outcome: z.enum(EVALUATION_OUTCOMES).nullable(),
  code: z.enum(NOT_VALIDATED_CODES).nullable(),
});

/**
 * `EvidenceReport` 1.0.0 (ADR-0025 §11): lo que compone la API después de la prueba fuera de
 * muestra, en JCS y de 1 MiB como mucho. Trae las métricas de las tres ventanas, el Sharpe diario
 * con su Sharpe deflactado, la prueba por apuestas, el contexto, la línea base, las variantes, las
 * vecinas, las subventanas, lo que afirma el VPS, la familia, todas las versiones congeladas del
 * mismo símbolo, el registro previo y las limitaciones.
 */
export const evidenceReportStructuralSchema = z
  .strictObject({
    schema_version: z.literal(EVALUATION_SCHEMA_VERSION),
    evaluation_id: uuidV7Schema,
    version_id: prefixedSha256Schema,
    composed_at_utc: utcTimestampMsSchema,
    outcome: z.enum(EVALUATION_OUTCOMES),
    /** Solo con `not_validated`. */
    code: z.enum(NOT_VALIDATED_CODES).nullable(),
    train: windowEvidenceSchema,
    validation: windowEvidenceSchema,
    /** `null` sin resultado fuera de muestra. */
    out_of_sample: windowEvidenceSchema.nullable(),
    deflated_sharpe: z.strictObject({ train: deflatedSchema, validation: deflatedSchema }),
    /** La prueba por apuestas (§7); `null` sin resultado fuera de muestra. */
    betting: z
      .strictObject({
        trades: countSchema,
        wealth: wealthSchema,
        threshold: z.literal(BETTING_WEALTH_THRESHOLD),
        /** Una operación que pierde más que su apuesta, o que empieza antes de liquidarse otra. */
        invalid: z.enum(['loss_beyond_stake', 'overlapping_trades']).nullable(),
      })
      .nullable(),
    /** Lo que no decide (§7): el Sharpe probabilístico y la comparación con la validación. */
    context: z
      .strictObject({
        probabilistic_sharpe: unitFractionSchema.nullable(),
        validation_comparison: unitFractionSchema,
      })
      .nullable(),
    /** «No operar» da 0; el costo de operar sin ventaja, de las mismas operaciones (§11). */
    baseline: z
      .strictObject({
        no_edge_cents: centsSchema,
        tie_fraction: unitFractionSchema.nullable(),
      })
      .nullable(),
    variants: z
      .array(
        z.strictObject({
          variant: z.enum(['cost_scale_1.5', 'cost_scale_2', 'latency_0', 'latency_2000']),
          backtest_id: prefixedSha256Schema,
          net_result_cents: centsSchema,
        }),
      )
      .length(4),
    subwindows: z
      .array(z.strictObject({ ...intervalSchema.shape, net_result_cents: centsSchema }))
      .length(3),
    /** Lo que afirma el VPS (§4): solo puede impedir una congelación. */
    vps_asserted: z.strictObject({
      neighbors: z.array(freezeNeighborSchema).max(FREEZE_NEIGHBORS_MAX),
      pbo: unitFractionSchema.nullable(),
      controls: z
        .array(z.strictObject({ role: controlRoleSchema, result: controlResultSchema }))
        .min(1)
        .max(2),
      recent_controls: recentControlsSchema,
      mechanism: z.enum(EVALUATION_MECHANISMS),
    }),
    /** De la más vieja a la más nueva, con esta; cada una con su resultado o su espera. */
    frozen_versions: z.array(frozenVersionSchema).min(1).max(EVIDENCE_FROZEN_VERSIONS_MAX),
    pre_registration: strategyPreRegistrationSchema,
    /**
     * Solo en una versión que sale de una búsqueda en velas confirmada en ticks (ADR-0033 §6; PR 3c2
     * de su §9): la confirmación, la búsqueda en velas y la validación en velas de la finalista, que
     * afirma el VPS. Es contexto, no evidencia: la evidencia es la de ticks.
     */
    confirmation: z
      .strictObject({
        confirmation_id: prefixedSha256Schema,
        search_id: prefixedSha256Schema,
        candle_validation: candleValidationSchema,
      })
      .exactOptional(),
    assumptions: z
      .array(
        z.strictObject({
          assumption: z.enum(BACKTEST_ASSUMPTIONS),
          decisions: countSchema,
        }),
      )
      .max(BACKTEST_ASSUMPTIONS.length),
    limitations: z.array(z.enum(EVIDENCE_LIMITATIONS)).max(EVIDENCE_LIMITATIONS.length),
  })
  .meta({ id: 'EvidenceReport', title: 'EvidenceReport' });

export type EvidenceReport = z.infer<typeof evidenceReportStructuralSchema>;

const VARIANT_ORDER = ['cost_scale_1.5', 'cost_scale_2', 'latency_0', 'latency_2000'];

/**
 * Las reglas del informe: el registro previo es el de su evaluación y su versión, con sus ventanas;
 * el resultado de la ventana fuera de muestra existe salvo con un código sin resultado, y la prueba
 * por apuestas, el contexto y la línea base, solo con él; el Sharpe deflactado, con la familia del
 * registro previo; el código y el resultado, los que dicen la prueba, la muestra, la línea base y
 * el criterio de promoción; las variantes, en orden; las subventanas, tres tramos seguidos con sus
 * días; las versiones congeladas, en su orden, con esta; los supuestos, en orden y sin repetir; y
 * las limitaciones, las de su condición.
 */
export const evidenceReportSchema = evidenceReportStructuralSchema.superRefine((value, context) => {
  const issue = issuer(context);
  const pre = value.pre_registration;
  if (pre.evaluation_id !== value.evaluation_id || pre.strategy.version_id !== value.version_id) {
    issue('El registro previo es el de su evaluación.', ['pre_registration']);
  }
  if (value.composed_at_utc < pre.windows.out_of_sample.to_utc && value.out_of_sample !== null) {
    issue('El informe con resultado sale al cerrar la ventana.', ['composed_at_utc']);
  }
  if ((value.outcome === 'not_validated') !== (value.code !== null)) {
    issue('Solo una versión no validada lleva su código.', ['code']);
  }
  const noResult = value.code !== null && NO_RESULT_CODES.includes(value.code);
  if (noResult !== (value.out_of_sample === null)) {
    issue('Solo un código de error deja la versión sin resultado fuera de muestra.', [
      'out_of_sample',
    ]);
  }
  if ((value.out_of_sample === null) !== (value.betting === null)) {
    issue('La prueba por apuestas va con el resultado fuera de muestra.', ['betting']);
  }
  if ((value.out_of_sample === null) !== (value.context === null)) {
    issue('El contexto va con el resultado fuera de muestra.', ['context']);
  }
  if (value.out_of_sample === null && value.baseline !== null) {
    issue('La línea base sale de las operaciones fuera de muestra.', ['baseline']);
  }
  for (const window of ['train', 'validation'] as const) {
    if (value.deflated_sharpe[window].n !== pre.family[window].n) {
      issue('El Sharpe deflactado usa la familia fijada al congelar.', ['deflated_sharpe', window]);
    }
  }
  if (
    value.outcome !== 'not_validated' &&
    pre.demonstration !== (value.outcome === 'demonstration')
  ) {
    issue('Solo una de demostración termina como demostración, salvo no validada.', ['outcome']);
  }
  const trades = value.out_of_sample?.metrics.trade_count ?? 0;
  if (value.betting !== null && value.betting.trades !== trades) {
    issue('La prueba usa cada operación fuera de muestra.', ['betting', 'trades']);
  }
  if (value.out_of_sample !== null && value.betting !== null && pre.demonstration) {
    // Sin criterio de ventaja (§7), pero sin línea base sigue sin validar (§11).
    if ((value.code ?? null) !== (value.baseline === null ? 'baseline_unavailable' : null)) {
      issue('Una de demostración con su resultado y su línea base termina como demostración.', [
        'code',
      ]);
    }
  } else if (value.out_of_sample !== null && value.betting !== null) {
    const invalid = value.betting.invalid !== null;
    const sample = trades >= PROMOTION_MIN_TRADES;
    const expected = invalid
      ? 'betting_invalid'
      : !sample
        ? 'insufficient_sample'
        : value.baseline === null
          ? 'baseline_unavailable'
          : null;
    if ((value.code ?? null) !== expected) {
      issue('El código es el de la muestra o de la prueba.', ['code']);
    }
    if (expected === null) {
      const passed =
        Number(value.betting.wealth) >= Number(BETTING_WEALTH_THRESHOLD) &&
        value.out_of_sample.metrics.net_result_cents > 0 &&
        Number(value.out_of_sample.metrics.max_drawdown.percent) <
          Number(pre.promotion?.max_drawdown_percent ?? '0');
      if (value.outcome !== (passed ? 'passed' : 'failed')) {
        issue('El resultado es el del criterio de promoción.', ['outcome']);
      }
    }
  }
  if (value.variants.map((item) => item.variant).join() !== VARIANT_ORDER.join()) {
    issue('variants va en su orden.', ['variants']);
  }
  value.subwindows.forEach((item, index) => {
    checkInterval(item, ['subwindows', index], issue);
  });
  const sub = value.subwindows;
  if (
    sub[0]?.from_utc !== pre.windows.validation.from_utc ||
    sub[2]?.to_utc !== pre.windows.validation.to_utc ||
    sub[0].to_utc !== sub[1]?.from_utc ||
    sub[1].to_utc !== sub[2].from_utc
  ) {
    issue('Las subventanas parten la validación en tres tramos seguidos.', ['subwindows']);
  } else {
    const third =
      Math.floor(
        (Date.parse(pre.windows.validation.to_utc) - Date.parse(pre.windows.validation.from_utc)) /
          (3 * DAY_MS),
      ) * DAY_MS;
    if (
      Date.parse(sub[0].to_utc) - Date.parse(sub[0].from_utc) !== third ||
      Date.parse(sub[1].to_utc) - Date.parse(sub[1].from_utc) !== third
    ) {
      issue('Los dos primeros tramos tienen los mismos días, y el último, los que sobran.', [
        'subwindows',
      ]);
    }
  }
  const frozen = value.frozen_versions;
  if (
    frozen.some(
      (item, index) => index > 0 && item.frozen_at_utc < (frozen[index - 1]?.frozen_at_utc ?? ''),
    )
  ) {
    issue('frozen_versions va de la más vieja a la más nueva.', ['frozen_versions']);
  }
  const self = frozen.filter((item) => item.version_id === value.version_id);
  if (self.length !== 1 || self[0]?.outcome !== value.outcome || self[0].code !== value.code) {
    issue('frozen_versions incluye esta versión una vez, con su resultado.', ['frozen_versions']);
  }
  if (new Set(frozen.map((item) => item.version_id)).size !== frozen.length) {
    issue('Cada versión congelada sale una vez.', ['frozen_versions']);
  }
  frozen.forEach((item, index) => {
    if ((item.outcome === 'not_validated') !== (item.code !== null)) {
      issue('Solo una versión no validada lleva su código.', ['frozen_versions', index, 'code']);
    }
  });
  if (!isSortedUnique(value.assumptions.map((item) => item.assumption))) {
    issue('assumptions va en orden, sin repetir.', ['assumptions']);
  }
  const confirmed = pre.confirmation !== undefined;
  if (
    confirmed
      ? value.confirmation?.confirmation_id !== pre.confirmation?.confirmation_id ||
        value.confirmation?.search_id !== pre.origin.search_id
      : value.confirmation !== undefined
  ) {
    issue('La confirmación es la del registro previo, con su búsqueda en velas.', ['confirmation']);
  }
  const limitations = [
    ...(value.baseline === null ? [] : ['baseline_approximate']),
    ...(confirmed ? ['confirmed_in_ticks'] : []),
    ...(pre.demonstration ? ['demonstration_no_edge'] : []),
    ...(value.vps_asserted.neighbors.length === 0 ? ['no_neighbors'] : []),
    ...(confirmed ? ['shuffled_control_only'] : []),
    ...(pre.family.source === 'asserted' ? ['statistics_asserted'] : []),
    'vps_asserted',
  ];
  if (value.limitations.join() !== limitations.join()) {
    issue('limitations son las que corresponden al informe, en orden.', ['limitations']);
  }
}, WHEN_VALID);

/** La identidad de un informe, la de su objeto en la auditoría: el SHA-256 de su JCS. */
export function deriveEvidenceReportId(report: EvidenceReport): `sha256:${string}` {
  return sha256Id(report);
}

// --- La aprobación (ADR-0025 §11; ADR-0022 §10) ---

/** El texto del propietario (ADR-0019 §5): Unicode sin controles ni marcas de dirección. */
const OWNER_TEXT_PATTERN =
  // eslint-disable-next-line no-control-regex -- el patrón existe para rechazar esos caracteres.
  /^[^\u0000-\u0009\u000B-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uD800-\uDFFF]*$/u;

/** El texto del propietario en una aprobación o un rechazo, y en su entrada de auditoría. */
export const ownerTextSchema = z.string().min(1).max(1000).regex(OWNER_TEXT_PATTERN);

/**
 * El cuerpo de `POST /api/v1/estrategias/{id}/decision` (ADR-0025 §11): aprobar o rechazar una
 * versión con su informe, desde la sección Laboratorio, tras su confirmación explícita. Rechazar
 * lleva su motivo; aprobar, el texto del propietario si lo escribe.
 */
export const strategyDecisionRequestSchema = z
  .strictObject({
    decision: z.enum(['approve', 'reject']),
    text: ownerTextSchema.nullable(),
  })
  .superRefine((value, context) => {
    if (value.decision === 'reject' && value.text === null) {
      context.addIssue({ code: 'custom', message: 'Rechazar lleva su motivo.', path: ['text'] });
    }
  });

/**
 * La respuesta de esa ruta: la versión, la decisión, la versión de `shadow` que crea la aprobación
 * (`null` al rechazar), su hora y su entrada de auditoría.
 */
export const strategyDecisionSchema = z
  .strictObject({
    version_id: prefixedSha256Schema,
    decision: z.enum(['approve', 'reject']),
    shadow_version_id: prefixedSha256Schema.nullable(),
    decided_at_utc: utcTimestampMsSchema,
    audit_event_id: uuidV7Schema,
  })
  .superRefine((value, context) => {
    if ((value.decision === 'approve') !== (value.shadow_version_id !== null)) {
      context.addIssue({
        code: 'custom',
        message: 'Solo aprobar crea la versión de shadow.',
        path: ['shadow_version_id'],
      });
    }
  });

/**
 * Por qué la API no aplica la decisión (ADR-0025 §11): `already_decided`, la versión ya se aprobó o
 * se rechazó; `evidence_pending`, todavía no tiene su informe; `not_promotable`, aprobar una que no
 * superó su criterio de promoción ni es de demostración; y `shadow_limit`, ya hay 10 versiones en
 * `shadow`.
 */
export const STRATEGY_DECISION_REJECTIONS = [
  'already_decided',
  'evidence_pending',
  'not_promotable',
  'shadow_limit',
] as const;

export const strategyDecisionRejectionSchema = z.enum(STRATEGY_DECISION_REJECTIONS);

/** Cuántas versiones de `shadow` sin retirar puede tener una cuenta: la API no promueve otra (ADR-0026 §1). */
export const SHADOW_VERSIONS_MAX = 10;

/**
 * La respuesta de `GET /api/v1/estrategias/{id}/informe` (ADR-0025 §11; PR 7 de su §15): el
 * informe de evidencia de una versión de la cuenta de la sesión, con su identidad y la hora en que
 * terminó su prueba fuera de muestra, o `null` si todavía no lo tiene; y la decisión del
 * propietario, o `null` si todavía no la tomó. Solo hay decisión con un informe, de esta versión y
 * no antes que él.
 */
export const strategyEvidenceSchema = z
  .strictObject({
    version_id: prefixedSha256Schema,
    evidence: z
      .strictObject({
        report_id: prefixedSha256Schema,
        completed_at_utc: utcTimestampMsSchema,
        report: evidenceReportSchema,
      })
      .nullable(),
    decision: strategyDecisionSchema.nullable(),
  })
  .superRefine((value, context) => {
    const issue = issuer(context);
    const { evidence, decision } = value;
    if (evidence !== null) {
      if (evidence.report.version_id !== value.version_id) {
        issue('El informe es el de la versión.', ['evidence', 'report', 'version_id']);
      }
      if (deriveEvidenceReportId(evidence.report) !== evidence.report_id) {
        issue('report_id es la identidad del informe.', ['evidence', 'report_id']);
      }
    }
    if (decision !== null) {
      if (evidence === null) {
        issue('Solo se decide sobre una versión con su informe.', ['decision']);
      } else if (decision.decided_at_utc < evidence.completed_at_utc) {
        issue('La decisión no va antes que el informe.', ['decision', 'decided_at_utc']);
      }
      if (decision.version_id !== value.version_id) {
        issue('La decisión es la de la versión.', ['decision', 'version_id']);
      }
    }
  }, WHEN_VALID)
  .meta({ id: 'StrategyEvidence', title: 'StrategyEvidence' });

export type ResearchFreezeRejection = z.infer<typeof researchFreezeRejectionSchema>;
export type ResearchCandidateFreezeRegistration = z.infer<
  typeof researchCandidateFreezeRegistrationSchema
>;
export type StrategyDecisionRequest = z.infer<typeof strategyDecisionRequestSchema>;
export type StrategyDecision = z.infer<typeof strategyDecisionSchema>;
export type StrategyDecisionRejection = z.infer<typeof strategyDecisionRejectionSchema>;
export type StrategyEvidence = z.infer<typeof strategyEvidenceSchema>;
export type EvaluationOutcome = (typeof EVALUATION_OUTCOMES)[number];
export type NotValidatedCode = (typeof NOT_VALIDATED_CODES)[number];
