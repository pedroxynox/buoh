/**
 * La confirmación en ticks de una búsqueda del oro en velas de Deriv (ADR-0033 §1 a §4; contratos de
 * dominio, «Las búsquedas en velas confirmadas en ticks»), desde el PR 3a de su §9: la versión en
 * ticks de una finalista (`deriveTickVersion`, §2) y su inversa (`deriveCandleVersion`), las
 * secuencias de su serie de ticks (`tickSequences`), lo que el motor registra antes de medir
 * (`ResearchConfirmationSpec` 1.0.0, §3) y su resumen (`ResearchConfirmationSummary` 1.0.0, §4).
 * Las rutas que los usan llegan con el PR 3b. Los dos documentos los escribe el VPS, así que son
 * dato no confiable (ADR-0023 §5): solo códigos de listas cerradas, números, fechas UTC y hashes,
 * salvo las versiones, los nombres de los paquetes y la CPU del entorno, con su patrón.
 */
import { z } from 'zod';

import { canonicalJson, sha256Hex, type JsonValue } from './identity.js';
import {
  researchEngineEnvironmentSchema,
  researchStatisticsSchema,
  type ResearchSearchSpec,
} from './research.js';
import {
  isSortedUnique,
  nonNegativeIntegerSchema,
  sha256HexSchema,
  utcTimestampMsSchema,
} from './scalars.js';
import {
  qualityProfileIdSchema,
  strategyDefinitionSchema,
  type StrategyDefinition,
} from './strategy-definition.js';

export const RESEARCH_CONFIRMATION_SCHEMA_VERSION = '1.0.0';

/**
 * El perfil de la secuencia en vivo de cada mercado que se confirma en ticks: el que declaran las
 * búsquedas del oro en ticks de la agenda (`research/python/agenda.json`), como `TICK_PROFILES` en
 * `research/python/buoh_research/tick_version.py`. Solo el oro: los otros seis mercados no tienen
 * ticks, y R_100 no tiene velas de Deriv (ADR-0033 §1).
 */
export const TICK_VERSION_PROFILES: Readonly<
  Record<
    'frxXAUUSD',
    { readonly quality_profile_id: string; readonly quality_profile_sha256: string }
  >
> = {
  frxXAUUSD: {
    quality_profile_id: 'deriv_options-publication-v1-frxXAUUSD',
    quality_profile_sha256: 'd55f170d962775132e3f4f66ec242fc4767f4c5ea1f450cde96ec9916f5e9a9d',
  },
};

/** Las secuencias de las velas de Deriv y su historia, que la serie de ticks no lleva. */
const CANDLE_SEQUENCES: ReadonlySet<string> = new Set(['lotes_historia_velas', 'lotes_velas']);
/** Las de los ticks en vivo del oro y su historia, que las sustituyen. */
const TICK_SEQUENCES: Readonly<Record<string, readonly string[]>> = {
  frxXAUUSD: ['frxXAUUSD', 'lotes_historia_frxxauusd'],
};

/** La definición no tiene versión en ticks, o la versión en ticks no tiene versión en velas. */
export class TickVersionError extends Error {
  override readonly name = 'TickVersionError';
}

function parseDefinition(input: unknown): StrategyDefinition {
  const parsed = strategyDefinitionSchema.safeParse(input);
  if (!parsed.success) {
    throw new TickVersionError('La definición no es una StrategyDefinition válida.');
  }
  return structuredClone(parsed.data);
}

function profileOf(symbol: string): (typeof TICK_VERSION_PROFILES)['frxXAUUSD'] | undefined {
  return symbol === 'frxXAUUSD' ? TICK_VERSION_PROFILES.frxXAUUSD : undefined;
}

/**
 * La versión en ticks de una finalista (ADR-0033 §2): la misma definición con dos cambios en
 * `market`, `data` de `deriv_candles` a `ticks` y el perfil de calidad de la secuencia en vivo de su
 * mercado (`TICK_VERSION_PROFILES`). Todo lo demás queda igual, también `origin`. Una definición que
 * no cumple su esquema y sus reglas, o que no es del oro sobre `deriv_candles`, es
 * `TickVersionError`. No cambia la que recibe. La fijan los vectores de
 * `test-vectors/research-tick-version/v1`, como la conversión de `research/python`.
 */
export function deriveTickVersion(input: unknown): StrategyDefinition {
  const definition = parseDefinition(input);
  const profile = profileOf(definition.market.symbol);
  if (definition.market.data !== 'deriv_candles' || profile === undefined) {
    throw new TickVersionError('La definición no es del oro sobre velas de Deriv.');
  }
  const version: StrategyDefinition = {
    ...definition,
    market: { ...definition.market, data: 'ticks', ...profile },
  };
  // La conversión da una definición válida: un error aquí es un fallo de este paquete.
  if (!strategyDefinitionSchema.safeParse(version).success) {
    throw new Error('La versión en ticks no es una StrategyDefinition válida.');
  }
  return version;
}

/**
 * La inversa de `deriveTickVersion` (ADR-0033 §6): la definición en velas de Deriv de la que sale
 * una versión en ticks, con el perfil de calidad de la búsqueda en velas (`market` de su
 * `ResearchSearchSpec`). Así la API comprueba que una versión en ticks es la de una finalista: su
 * inversa da la huella de esa finalista. Una definición que no es la versión en ticks de una del oro
 * (otro mercado, otros datos u otro perfil) es `TickVersionError`.
 */
export function deriveCandleVersion(
  input: unknown,
  candleProfile: {
    readonly quality_profile_id: string;
    readonly quality_profile_sha256: string;
  },
): StrategyDefinition {
  const version = parseDefinition(input);
  const profile = profileOf(version.market.symbol);
  if (
    version.market.data !== 'ticks' ||
    version.market.quality_profile_id !== profile?.quality_profile_id ||
    version.market.quality_profile_sha256 !== profile.quality_profile_sha256
  ) {
    throw new TickVersionError('La definición no es la versión en ticks de una del oro.');
  }
  const definition: StrategyDefinition = {
    ...version,
    market: {
      ...version.market,
      data: 'deriv_candles',
      quality_profile_id: candleProfile.quality_profile_id,
      quality_profile_sha256: candleProfile.quality_profile_sha256,
    },
  };
  if (!strategyDefinitionSchema.safeParse(definition).success) {
    throw new TickVersionError('La versión en velas no es una StrategyDefinition válida.');
  }
  return definition;
}

/**
 * Las secuencias de la serie de ticks de `symbol` que corresponde a una serie en velas con
 * `sequences` (ADR-0033 §2): sin las de las velas de Deriv, con las de los ticks, en orden y sin
 * repetir, como `tick_sequences` de `research/python`. Una serie sin las velas de Deriv, o que ya
 * lleva los ticks, es `TickVersionError`.
 */
export function tickSequences(symbol: string, sequences: readonly string[]): string[] {
  const ticks = TICK_SEQUENCES[symbol];
  if (ticks === undefined || !sequences.some((name) => CANDLE_SEQUENCES.has(name))) {
    throw new TickVersionError('La serie no es de las velas de Deriv del oro.');
  }
  if (ticks.some((name) => sequences.includes(name))) {
    throw new TickVersionError('La serie mezcla las velas de Deriv con los ticks.');
  }
  return [...new Set([...sequences.filter((name) => !CANDLE_SEQUENCES.has(name)), ...ticks])].sort(
    (left, right) => (left < right ? -1 : left > right ? 1 : 0),
  );
}

const prefixedSha256Schema = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const sequenceSchema = z.string().regex(/^[A-Za-z0-9_]{1,64}$/u);
const semverSchema = z
  .string()
  .regex(/^(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})$/u);
const intervalSchema = z.strictObject({
  from_utc: utcTimestampMsSchema,
  to_utc: utcTimestampMsSchema,
});
const microsSchema = z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);

/** Las finalistas de una búsqueda, como mucho (`finalists` de `ResearchSearchSummary`). */
const FINALISTS_MAX = 1000;
/** El tope de la medición en ticks (ADR-0033 §4). */
const CONFIRMATION_MAX_MS = 12 * 3_600_000;

type Issue = (message: string, path: (number | string)[]) => void;

/** Las reglas entre campos, solo con la forma correcta, como en los contratos del motor. */
const WHEN_VALID = { when: (payload: z.core.ParsePayload) => payload.issues.length === 0 };

function issuer(context: z.core.$RefinementCtx): Issue {
  return (message, path) => {
    context.addIssue({ code: 'custom', message, path });
  };
}

function strictlyIncreasing(values: readonly number[]): boolean {
  return values.every((value, index) => index === 0 || value > (values[index - 1] ?? value));
}

/**
 * `ResearchConfirmationSpec` 1.0.0, el cuerpo de `POST /api/v1/investigacion/confirmaciones`
 * (ADR-0033 §3): lo que el motor registra antes de medir en ticks las finalistas de una búsqueda del
 * oro en velas. La búsqueda en velas; los números de todas las finalistas de su serie del mercado,
 * en su orden; el mercado de la versión en ticks y su serie, con el mismo período, las mismas
 * ventanas y los mismos supuestos de ejecución que la búsqueda; `validation_finalists`, cuántas
 * medirá en validación, una prueba cada una; la copia de las listas de la búsqueda en `permanente/`,
 * con el SHA-256 de cada manifiesto; y la versión del motor y su commit. Su identidad es
 * `deriveResearchConfirmationId`.
 */
export const researchConfirmationSpecStructuralSchema = z
  .strictObject({
    schema_version: z.literal(RESEARCH_CONFIRMATION_SCHEMA_VERSION),
    search_id: prefixedSha256Schema,
    /** Las finalistas del resumen de la búsqueda, por su número, todas y en orden. */
    candidate_numbers: z.array(nonNegativeIntegerSchema).min(1).max(FINALISTS_MAX),
    /** El de la versión en ticks (ADR-0033 §2): los ticks del oro con su perfil en vivo. */
    market: z.strictObject({
      source: z.literal('deriv_options'),
      symbol: z.literal('frxXAUUSD'),
      data: z.literal('ticks'),
      quality_profile_id: qualityProfileIdSchema,
      quality_profile_sha256: sha256HexSchema,
    }),
    /** Los de la búsqueda en velas. */
    period: intervalSchema,
    windows: z.strictObject({ train: intervalSchema, validation: intervalSchema }),
    /** La serie de ticks del oro: las secuencias de `tickSequences`, en orden. */
    series: z.strictObject({
      symbol: z.literal('frxXAUUSD'),
      sequences: z.array(sequenceSchema).min(1).max(8),
    }),
    /** Cuántas finalistas medirá en validación (ADR-0025 §3): todas. */
    validation_finalists: z.number().int().min(1).max(FINALISTS_MAX),
    /** La copia de las listas de la búsqueda (ADR-0033 §1), de su mercado y de su barajada. */
    lists: z.strictObject({
      location: z.literal('permanente'),
      manifests: z
        .array(
          z.strictObject({
            role: z.enum(['market', 'shuffled']),
            manifest_sha256: sha256HexSchema,
          }),
        )
        .length(2),
    }),
    /** Los de la búsqueda en velas (ADR-0022 §5; ADR-0024 §6). */
    execution: z.strictObject({
      latency_ms: z.number().int().min(0).max(5000),
      cost_scale: z.literal('1'),
      before_first_quote: z.literal('first_quote_backwards'),
    }),
    /** Los del motor que confirma, que pueden ser más nuevos que los de la búsqueda. */
    versions: z.strictObject({ engine: semverSchema, evaluator: semverSchema }),
    engine_commit: z.string().regex(/^[0-9a-f]{40}$/u),
  })
  .meta({ id: 'ResearchConfirmationSpec', title: 'ResearchConfirmationSpec' });

export type ResearchConfirmationSpec = z.infer<typeof researchConfirmationSpecStructuralSchema>;

export const researchConfirmationSpecSchema = researchConfirmationSpecStructuralSchema.superRefine(
  (spec, context) => {
    const issue = issuer(context);
    if (!strictlyIncreasing(spec.candidate_numbers)) {
      issue('candidate_numbers va por su número, sin repetirlo.', ['candidate_numbers']);
    }
    if (spec.validation_finalists !== spec.candidate_numbers.length) {
      issue('La confirmación mide en validación todas sus finalistas.', ['validation_finalists']);
    }
    const profile = TICK_VERSION_PROFILES.frxXAUUSD;
    if (
      spec.market.quality_profile_id !== profile.quality_profile_id ||
      spec.market.quality_profile_sha256 !== profile.quality_profile_sha256
    ) {
      issue('El perfil es el de la secuencia en vivo del oro.', ['market']);
    }
    const { period, windows } = spec;
    for (const [name, interval] of [
      ['period', period],
      ['train', windows.train],
      ['validation', windows.validation],
    ] as const) {
      if (!(interval.from_utc < interval.to_utc)) {
        issue(
          'El intervalo [from_utc, to_utc) no puede estar vacío.',
          name === 'period' ? ['period'] : ['windows', name],
        );
      }
    }
    if (
      windows.train.from_utc < period.from_utc ||
      windows.validation.from_utc < windows.train.to_utc ||
      windows.validation.to_utc > period.to_utc
    ) {
      issue('Las ventanas van en orden, sin solaparse y dentro de la serie.', ['windows']);
    }
    if (!isSortedUnique(spec.series.sequences)) {
      issue('sequences va en orden, sin repetir.', ['series', 'sequences']);
    }
    const roles = spec.lists.manifests.map((item) => item.role).join();
    if (roles !== 'market,shuffled') {
      issue('manifests lleva la lista del mercado y después la barajada.', ['lists', 'manifests']);
    }
  },
  WHEN_VALID,
);

/** La identidad de una confirmación: `sha256:` y el SHA-256 del JCS de su especificación. */
export function deriveResearchConfirmationId(spec: ResearchConfirmationSpec): `sha256:${string}` {
  return `sha256:${sha256Hex(canonicalJson(spec))}`;
}

/** La primera versión del motor cuyas búsquedas en velas se confirman (ADR-0033 §1). */
const CONFIRMATION_MIN_ENGINE = '1.1.0';

/** Si la versión semántica `version` es `minimum` o posterior. */
function atLeast(version: string, minimum: string): boolean {
  const parts = (value: string) => value.split('.').map(Number);
  const [left, right] = [parts(version), parts(minimum)];
  for (let index = 0; index < 3; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) {
      return difference > 0;
    }
  }
  return true;
}

/**
 * Las reglas entre una confirmación y la especificación de su búsqueda en velas (ADR-0033 §1 y §3):
 * la misma búsqueda, del oro sobre `deriv_candles` y de la versión 1.1.0 del motor o posterior; el
 * mismo período, las mismas ventanas y los mismos supuestos de ejecución; y la serie de ticks de su
 * serie del mercado (`tickSequences`). Devuelve los mensajes de lo que no cumple, en orden. Lo que
 * depende del resumen de la búsqueda (sus finalistas, sus listas, la PBO y los controles) lo
 * comprueba la API con él.
 */
export function researchConfirmationMismatches(
  search: ResearchSearchSpec,
  searchId: string,
  spec: ResearchConfirmationSpec,
): string[] {
  const mismatches: string[] = [];
  if (spec.search_id !== searchId) {
    mismatches.push('La confirmación es de otra búsqueda.');
  }
  if (search.market.symbol !== 'frxXAUUSD' || search.market.data !== 'deriv_candles') {
    mismatches.push('Solo se confirma una búsqueda del oro en velas de Deriv.');
  }
  if (!atLeast(search.versions.engine, CONFIRMATION_MIN_ENGINE)) {
    mismatches.push('Solo se confirma una búsqueda de la versión 1.1.0 del motor o posterior.');
  }
  const same = (left: unknown, right: unknown) =>
    canonicalJson(left as JsonValue) === canonicalJson(right as JsonValue);
  if (!same(search.period, spec.period) || !same(search.windows, spec.windows)) {
    mismatches.push('La confirmación no tiene el período y las ventanas de su búsqueda.');
  }
  if (!same(search.execution, spec.execution)) {
    mismatches.push('La confirmación no tiene los supuestos de ejecución de su búsqueda.');
  }
  const market = search.series.find((item) => item.role === 'market');
  let expected: string[] | undefined;
  try {
    expected = market && tickSequences(market.symbol, market.sequences);
  } catch (error) {
    if (!(error instanceof TickVersionError)) {
      throw error;
    }
  }
  if (expected?.join() !== spec.series.sequences.join()) {
    mismatches.push('La serie no es la de ticks de la serie del mercado de su búsqueda.');
  }
  return mismatches;
}

const trainMeasurementSchema = z.strictObject({
  metric_micros: microsSchema,
  trade_count: nonNegativeIntegerSchema,
  /** La huella de sus decisiones en entrenamiento (ADR-0023 §6, «Las copias»). */
  decisions_fingerprint: sha256HexSchema,
});
const validationMeasurementSchema = z.strictObject({
  metric_micros: microsSchema,
  trade_count: nonNegativeIntegerSchema,
});

/**
 * `ResearchConfirmationSummary` 1.0.0, el cuerpo de
 * `POST /api/v1/investigacion/confirmaciones/{id}/resumen` (ADR-0033 §4): lo que midió la
 * confirmación. De cada finalista, en el orden de su especificación, la huella de su versión en
 * ticks (`deriveStrategyVersionId` de `deriveTickVersion`) y su métrica principal, en millonésimas,
 * y sus operaciones en entrenamiento, con la huella de sus decisiones, y en validación, o `null`
 * donde no llegó a medirla; los estadísticos suficientes de cada ventana (ADR-0025 §3); su hora de
 * empezar y de terminar, 12 horas como mucho, y `interrupted` al llegar a ese tope; y el entorno.
 * Las filas van en el propio resumen: la API recalcula los estadísticos desde ellas
 * (`researchConfirmationStatistics`), y unos que no coinciden dejan la confirmación inconsistente,
 * no rechazan el resumen. Su identidad es `researchDocumentSha256`.
 */
export const researchConfirmationSummaryStructuralSchema = z
  .strictObject({
    schema_version: z.literal(RESEARCH_CONFIRMATION_SCHEMA_VERSION),
    confirmation_id: prefixedSha256Schema,
    outcome: z.enum(['completed', 'interrupted']),
    started_at_utc: utcTimestampMsSchema,
    finished_at_utc: utcTimestampMsSchema,
    finalists: z
      .array(
        z.strictObject({
          candidate_number: nonNegativeIntegerSchema,
          strategy_version_id: prefixedSha256Schema,
          train: trainMeasurementSchema.nullable(),
          validation: validationMeasurementSchema.nullable(),
        }),
      )
      .min(1)
      .max(FINALISTS_MAX),
    statistics: z.strictObject({
      train: researchStatisticsSchema,
      validation: researchStatisticsSchema,
    }),
    environment: researchEngineEnvironmentSchema,
  })
  .meta({ id: 'ResearchConfirmationSummary', title: 'ResearchConfirmationSummary' });

export type ResearchConfirmationSummary = z.infer<
  typeof researchConfirmationSummaryStructuralSchema
>;

function statisticsAreValid(statistics: z.infer<typeof researchStatisticsSchema>): boolean {
  const sum = BigInt(statistics.sum_micros);
  const squares = BigInt(statistics.sum_squares_micros);
  return statistics.count === 0
    ? sum === 0n && squares === 0n
    : BigInt(statistics.count) * squares >= sum * sum;
}

export const researchConfirmationSummarySchema =
  researchConfirmationSummaryStructuralSchema.superRefine((summary, context) => {
    const issue = issuer(context);
    if (summary.finished_at_utc < summary.started_at_utc) {
      issue('La confirmación no termina antes de empezar.', ['finished_at_utc']);
    }
    const duration = Date.parse(summary.finished_at_utc) - Date.parse(summary.started_at_utc);
    if (duration > CONFIRMATION_MAX_MS) {
      issue('Una confirmación dura como mucho 12 horas.', ['finished_at_utc']);
    }
    if (!strictlyIncreasing(summary.finalists.map((item) => item.candidate_number))) {
      issue('finalists va por su número, sin repetirlo.', ['finalists']);
    }
    summary.finalists.forEach((item, index) => {
      if (item.validation !== null && item.train === null) {
        issue('Una finalista medida en validación lo está en entrenamiento.', [
          'finalists',
          index,
          'train',
        ]);
      }
      if (summary.outcome === 'completed' && (item.train === null || item.validation === null)) {
        issue('Una confirmación completa mide cada finalista en las dos ventanas.', [
          'finalists',
          index,
        ]);
      }
    });
    for (const window of ['train', 'validation'] as const) {
      if (!statisticsAreValid(summary.statistics[window])) {
        issue('Los estadísticos no pueden salir de esas mediciones.', ['statistics', window]);
      }
    }
    if (!isSortedUnique(summary.environment.packages.map((item) => item.name))) {
      issue('packages va en orden de name, sin repetirlo.', ['environment', 'packages']);
    }
  }, WHEN_VALID);

/**
 * Los estadísticos suficientes de las filas de un resumen (ADR-0025 §3), con aritmética entera
 * exacta: de cada ventana, cuántas finalistas se midieron, la suma de su métrica y la de sus
 * cuadrados, en millonésimas.
 */
export function researchConfirmationStatistics(
  summary: Pick<ResearchConfirmationSummary, 'finalists'>,
): ResearchConfirmationSummary['statistics'] {
  const total = (window: 'train' | 'validation') => {
    let count = 0;
    let sum = 0n;
    let squares = 0n;
    for (const item of summary.finalists) {
      const measurement = item[window];
      if (measurement !== null) {
        const value = BigInt(measurement.metric_micros);
        count += 1;
        sum += value;
        squares += value * value;
      }
    }
    return { count, sum_micros: sum.toString(), sum_squares_micros: squares.toString() };
  };
  return { train: total('train'), validation: total('validation') };
}

/**
 * Las reglas entre una confirmación y su resumen (ADR-0033 §4): la misma confirmación, sus mismas
 * finalistas en su orden y la misma versión del motor. Devuelve los mensajes de lo que no cumple, en
 * orden. Que cada huella sea la de la versión en ticks de su finalista lo comprueba la API con las
 * definiciones.
 */
export function researchConfirmationSummaryMismatches(
  spec: ResearchConfirmationSpec,
  summary: ResearchConfirmationSummary,
): string[] {
  const mismatches: string[] = [];
  if (summary.confirmation_id !== deriveResearchConfirmationId(spec)) {
    mismatches.push('El resumen es de otra confirmación.');
  }
  const numbers = summary.finalists.map((item) => item.candidate_number).join();
  if (numbers !== spec.candidate_numbers.join()) {
    mismatches.push('El resumen no tiene las finalistas de su confirmación, en su orden.');
  }
  if (summary.environment.engine_version !== spec.versions.engine) {
    mismatches.push('El resumen es de otra versión del motor.');
  }
  return mismatches;
}
