/**
 * El encargo de la repetición (ADR-0024 §9, «Encargos» y «Fallos»; precisión del PR 5b de su §12;
 * contratos de dominio, «El encargo de la repetición»): lo que deja el motor de investigación en el
 * VPS para que `buoh-backtest` repita con `packages/strategy-sdk`, desde la caché del motor, de 1 a
 * 50 backtests de la misma serie (`ResearchBacktestJob`), y lo que deja `buoh-backtest` al terminar
 * (`ResearchBacktestJobResult`). Pasan entre dos unidades con usuarios distintos, así que cada lado
 * valida lo que lee.
 *
 * La serie va una sola vez, con el manifiesto de cada dataset, y no en cada `BacktestSpec`: tiene
 * hasta 10 000 datasets, y 50 copias no cabrían en el encargo. El `BacktestSpec` de cada backtest es
 * el suyo con la serie del encargo (`researchBacktestJobSpecs`).
 *
 * La versión 1.1.0 (precisión del PR 6a de ADR-0025 §15 en ADR-0024 §12) suma los filtros de ADR-0025
 * §4 que dependen de la candidata: el encargo dice qué backtests son la validación de cada finalista,
 * sus dos variantes que deciden y sus vecinas, con `N_val` y los estadísticos de su familia, y el
 * resultado da lo que calcula `buoh-backtest` con `@buoh/backtest/estadistica`. La 1.0.0 sigue
 * valiendo, sin filtros, y su resultado es el de siempre.
 */
import { z } from 'zod';

import { researchDatasetManifestSchema } from './api.js';
import {
  BACKTEST_RESULT_MAX_BYTES,
  backtestSpecSchema,
  backtestSpecStructuralSchema,
  deriveBacktestId,
  type BacktestSpec,
} from './backtest.js';
import { canonicalJson } from './identity.js';
import { RESEARCH_FILTERS, researchStatisticsSchema } from './research.js';
import { nonNegativeIntegerSchema, sha256HexSchema, utcTimestampMsSchema } from './scalars.js';
import {
  deriveStrategyVersionId,
  strategyDefinitionSchema,
  strategyDefinitionStructuralSchema,
} from './strategy-definition.js';

export const RESEARCH_BACKTEST_JOB_SCHEMA_VERSION = '1.0.0';
/** La versión con los filtros de ADR-0025 §4. */
export const RESEARCH_BACKTEST_JOB_FILTERS_SCHEMA_VERSION = '1.1.0';
export const RESEARCH_BACKTEST_JOB_SCHEMA_VERSIONS = [
  RESEARCH_BACKTEST_JOB_SCHEMA_VERSION,
  RESEARCH_BACKTEST_JOB_FILTERS_SCHEMA_VERSION,
] as const;

/** Las vecinas de una finalista, como mucho (ADR-0025 §4). */
export const RESEARCH_BACKTEST_JOB_MAX_NEIGHBORS = 24;

/** Los backtests de un encargo, como mucho (ADR-0024 §9). */
export const RESEARCH_BACKTEST_JOB_MAX_BACKTESTS = 50;

/** Los datasets de la serie, como mucho: los de un `BacktestSpec`. */
export const RESEARCH_BACKTEST_JOB_MAX_DATASETS = 10_000;

const MIB = 1024 * 1024;

/**
 * Un encargo, en JCS, no pasa de 16 MiB: el manifiesto de un dataset, con la clave de producción,
 * ocupa unos 600 bytes, así que 10 000 son unos 6 MB. Su resultado, de 1 MiB.
 */
export const RESEARCH_BACKTEST_JOB_DOCUMENT_MAX_BYTES = 16 * MIB;
export const RESEARCH_BACKTEST_JOB_RESULT_MAX_BYTES = MIB;

/**
 * Por qué falla un encargo entero: uno que no es válido (`job_invalid`), uno de otra versión del
 * motor (`version_unsupported`), otro error de `apps/backtest` (`internal`), y lo que dice systemd
 * cuando la unidad termina sin dejar el resultado (ADR-0024 §9, «Fallos»). Un fallo de los datos o
 * de un backtest no hace fallar el encargo: queda en el `BacktestResult` de cada uno, con su código.
 */
export const RESEARCH_BACKTEST_JOB_ERRORS = [
  'internal',
  'interrupted',
  'job_invalid',
  'out_of_memory',
  'timeout',
  'version_unsupported',
] as const;

/** La versión del motor de la búsqueda: el commit de `main` de esa versión instalada (ADR-0023 §9). */
const installedVersionSchema = z.string().regex(/^[0-9a-f]{40}$/u);

/** `deriveBacktestId`: `sha256:` y el SHA-256 del JCS de su `BacktestSpec`. */
const backtestIdSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/u);

/** El `BacktestSpec` de un backtest del encargo, sin la serie, que es la del encargo. */
const jobSpecSchema = backtestSpecStructuralSchema.omit({ series: true });

/** Un número de backtest del encargo, desde 0. */
const indexSchema = z
  .number()
  .int()
  .min(0)
  .max(RESEARCH_BACKTEST_JOB_MAX_BACKTESTS - 1);

/**
 * Los filtros de un encargo 1.1.0 (ADR-0025 §4): la familia de la serie del mercado, con `N_val` y
 * los estadísticos de sus mediciones en validación, como los da `ResearchFamilyStats`, y de cada
 * finalista, por su número de backtest, su validación, las dos variantes que deciden (`cost_scale`
 * de 1,5 y la latencia de 2000 ms) y sus vecinas, en su orden.
 */
const jobFiltersSchema = z.strictObject({
  family: z.strictObject({
    n: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    statistics: researchStatisticsSchema,
  }),
  candidates: z
    .array(
      z.strictObject({
        validation: indexSchema,
        'cost_scale_1.5': indexSchema,
        latency_2000: indexSchema,
        neighbors: z.array(indexSchema).max(RESEARCH_BACKTEST_JOB_MAX_NEIGHBORS),
      }),
    )
    .min(1)
    .max(RESEARCH_BACKTEST_JOB_MAX_BACKTESTS),
});

const jobFields = {
  version: installedVersionSchema,
  datasets: z.array(researchDatasetManifestSchema).min(1).max(RESEARCH_BACKTEST_JOB_MAX_DATASETS),
  backtests: z
    .array(z.strictObject({ spec: jobSpecSchema, definition: strategyDefinitionStructuralSchema }))
    .min(1)
    .max(RESEARCH_BACKTEST_JOB_MAX_BACKTESTS),
};

/**
 * `ResearchBacktestJob`: la serie, con el manifiesto de cada dataset, por secuencia en orden de su
 * nombre y cada una con sus datasets en su orden, y cada backtest, con su `BacktestSpec` sin la
 * serie y la versión de la estrategia que nombra. La 1.1.0 lleva además sus filtros, o `null`.
 */
export const researchBacktestJobStructuralSchema = z
  .discriminatedUnion('schema_version', [
    z.strictObject({
      schema_version: z.literal(RESEARCH_BACKTEST_JOB_SCHEMA_VERSION),
      ...jobFields,
    }),
    z.strictObject({
      schema_version: z.literal(RESEARCH_BACKTEST_JOB_FILTERS_SCHEMA_VERSION),
      ...jobFields,
      filters: jobFiltersSchema.nullable(),
    }),
  ])
  .meta({ id: 'ResearchBacktestJob', title: 'ResearchBacktestJob' });

type JobShape = z.infer<typeof researchBacktestJobStructuralSchema>;
type JobSpec = JobShape['backtests'][number]['spec'];
type Issue = (message: string, path: (string | number)[]) => void;

/** La serie de un `BacktestSpec` con los datasets del encargo: cada secuencia, en su orden. */
export function researchBacktestJobSeries(job: Pick<JobShape, 'datasets'>): BacktestSpec['series'] {
  const series: { sequence: string; dataset_ids: string[] }[] = [];
  for (const dataset of job.datasets) {
    const last = series.at(-1);
    if (last?.sequence === dataset.sequence) {
      last.dataset_ids.push(dataset.dataset_id);
    } else {
      series.push({ dataset_ids: [dataset.dataset_id], sequence: dataset.sequence });
    }
  }
  return series;
}

/** El `BacktestSpec` entero de cada backtest del encargo, en su orden. */
export function researchBacktestJobSpecs(job: JobShape): BacktestSpec[] {
  const series = researchBacktestJobSeries(job);
  return job.backtests.map(({ spec }) => ({ ...spec, series }));
}

/** Si `spec` es `base` con esos campos cambiados, y nada más. */
function sameSpecBut(spec: JobSpec, base: JobSpec, changes: Partial<JobSpec>): boolean {
  return canonicalJson(spec) === canonicalJson({ ...base, ...changes });
}

/**
 * Las reglas de los filtros: cada número es un backtest del encargo; cada finalista tiene su propia
 * validación, con `cost_scale` de 1; su variante de costos es esa validación con `cost_scale` de 1,5,
 * y su variante de latencia, con 2000 ms, o la validación misma si ya tiene 2000 ms (precisión del
 * PR 5a de ADR-0024 §12); cada vecina es la validación con otra estrategia; y la familia cuenta al
 * menos las mediciones de sus estadísticos, que pueden salir de ellas.
 */
function checkFilters(
  filters: z.infer<typeof jobFiltersSchema>,
  backtests: JobShape['backtests'],
  issue: Issue,
): void {
  const { n, statistics } = filters.family;
  const sum = BigInt(statistics.sum_micros);
  const squares = BigInt(statistics.sum_squares_micros);
  if (
    n < statistics.count ||
    (statistics.count === 0
      ? sum !== 0n || squares !== 0n
      : statistics.count === 1
        ? squares !== sum * sum
        : BigInt(statistics.count) * squares < sum * sum)
  ) {
    issue('La familia no puede salir de esas mediciones.', ['filters', 'family']);
  }
  const validations = new Set<number>();
  filters.candidates.forEach((candidate, index) => {
    const path = (...rest: (string | number)[]) => ['filters', 'candidates', index, ...rest];
    const spec = (at: number) => backtests[at]?.spec;
    const validation = spec(candidate.validation);
    if (validation === undefined) {
      issue('La validación es un backtest del encargo.', path('validation'));
      return;
    }
    if (validations.has(candidate.validation)) {
      issue('Cada finalista tiene su propia validación.', path('validation'));
    }
    validations.add(candidate.validation);
    if (validation.execution.cost_scale !== '1') {
      issue('La validación va con cost_scale de 1.', path('validation'));
    }
    const costs = spec(candidate['cost_scale_1.5']);
    if (
      costs === undefined ||
      !sameSpecBut(costs, validation, {
        execution: { ...validation.execution, cost_scale: '1.5' },
      })
    ) {
      issue(
        'La variante de costos es la validación con cost_scale de 1,5.',
        path('cost_scale_1.5'),
      );
    }
    const latency = spec(candidate.latency_2000);
    const latencyOk =
      validation.execution.latency_ms === 2000
        ? candidate.latency_2000 === candidate.validation
        : latency !== undefined &&
          sameSpecBut(latency, validation, { execution: { cost_scale: '1', latency_ms: 2000 } });
    if (!latencyOk) {
      issue('La variante de latencia es la validación con 2000 ms.', path('latency_2000'));
    }
    // Van en el orden de los campos de la definición (ADR-0025 §4), no en el de sus números.
    if (new Set(candidate.neighbors).size !== candidate.neighbors.length) {
      issue('Cada vecina va una vez.', path('neighbors'));
    }
    candidate.neighbors.forEach((at, position) => {
      const neighbor = spec(at);
      if (
        neighbor === undefined ||
        neighbor.strategy_version_id === validation.strategy_version_id ||
        !sameSpecBut(neighbor, validation, { strategy_version_id: neighbor.strategy_version_id })
      ) {
        issue('Una vecina es la validación con otra estrategia.', path('neighbors', position));
      }
    });
  });
}

export const researchBacktestJobSchema = researchBacktestJobStructuralSchema.superRefine(
  (job, context) => {
    const issue: Issue = (message, path) => {
      context.addIssue({ code: 'custom', message, path });
    };
    // Cada secuencia, seguida y una sola vez: así la serie de cada `BacktestSpec` sale del encargo,
    // y su orden de nombres y sus datasets sin repetir los comprueba `backtestSpecSchema`.
    const seen = new Set<string>();
    job.datasets.forEach((dataset, index) => {
      const previous = job.datasets[index - 1];
      if (previous?.sequence !== dataset.sequence) {
        if (seen.has(dataset.sequence)) {
          issue('Los datasets de cada secuencia van seguidos.', ['datasets', index]);
        }
        seen.add(dataset.sequence);
      }
    });
    const series = researchBacktestJobSeries(job);
    const ids = new Set<string>();
    const broken = new Set<number>();
    job.backtests.forEach(({ definition, spec }, index) => {
      const full = backtestSpecSchema.safeParse({ ...spec, series });
      if (!full.success) {
        broken.add(index);
        for (const item of full.error.issues) {
          const path = item.path[0] === 'series' ? ['datasets'] : ['backtests', index, 'spec'];
          issue(item.message, path);
        }
        return;
      }
      if (!strategyDefinitionSchema.safeParse(definition).success) {
        broken.add(index);
        issue('La estrategia no es una StrategyDefinition válida.', [
          'backtests',
          index,
          'definition',
        ]);
        return;
      }
      if (deriveStrategyVersionId(definition) !== spec.strategy_version_id) {
        issue('La estrategia es la versión que nombra su BacktestSpec.', [
          'backtests',
          index,
          'definition',
        ]);
      }
      const id = deriveBacktestId(full.data);
      if (ids.has(id)) {
        issue('Cada backtest aparece una sola vez.', ['backtests', index]);
      }
      ids.add(id);
    });
    // Los filtros comparan los `BacktestSpec`, así que solo con todos válidos.
    if (broken.size === 0 && 'filters' in job && job.filters !== null) {
      checkFilters(job.filters, job.backtests, issue);
    }
  },
  { when: (payload) => payload.issues.length === 0 },
);

/** Una millonésima con signo, como `SignedFixed6` en el backtest, sin `-0.000000`. */
const signedFixed6Schema = z
  .string()
  .regex(
    /^(?:(?:0|[1-9][0-9]{0,14})\.[0-9]{6}|-[1-9][0-9]{0,14}\.[0-9]{6}|-0\.(?:[1-9][0-9]{5}|0[1-9][0-9]{4}|00[1-9][0-9]{3}|000[1-9][0-9]{2}|0000[1-9][0-9]|00000[1-9]))$/u,
  );
/** No negativa, como `Fixed6` en el backtest. */
const fixed6Schema = z.string().regex(/^(?:0|[1-9][0-9]{0,14})\.[0-9]{6}$/u);
/** Una fracción de 0 a 1, como el Sharpe deflactado del informe. */
const unitFractionSchema = z.string().regex(/^(?:0\.[0-9]{6}|1\.000000)$/u);
const centsSchema = z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);

/** Los umbrales de ADR-0025 §4. */
export const RESEARCH_FILTER_THRESHOLDS = {
  /** Días UTC con horario y operaciones en validación, como mínimo. */
  min_days: 30,
  min_trades: 30,
  /** El Sharpe deflactado de la validación, con 6 decimales, como mínimo. */
  deflated_sharpe: '0.950000',
  /** De los tres tramos de la validación, los que tienen que ganar. */
  subwindows: 2,
} as const;

/**
 * Lo que calcula `buoh-backtest` de cada finalista (ADR-0025 §4), en el orden del encargo: su
 * validación, por su identidad; los filtros que no pasa, en orden (`RESEARCH_FILTERS`); la muestra y
 * el Sharpe diario de la validación, con sus momentos, o `null` si su backtest falló; el Sharpe
 * deflactado con `N_val` y `V_val`, `null` si no están definidos; el resultado neto de las dos
 * variantes, `null` si su backtest falló; los tres tramos de la validación, `null` si dura menos de
 * 3 días o su backtest falló; y cada vecina, por su huella, con su resultado neto, `null` si su
 * backtest falló.
 */
const candidateFiltersSchema = z.strictObject({
  backtest_id: backtestIdSchema,
  failed: z.array(z.enum(RESEARCH_FILTERS)).max(RESEARCH_FILTERS.length),
  sample: z
    .strictObject({ schedule_days: nonNegativeIntegerSchema, trades: nonNegativeIntegerSchema })
    .nullable(),
  daily_sharpe: z
    .strictObject({
      days: nonNegativeIntegerSchema,
      sharpe: signedFixed6Schema.nullable(),
      skewness: signedFixed6Schema.nullable(),
      kurtosis: fixed6Schema.nullable(),
    })
    .nullable(),
  deflated_sharpe: z.strictObject({
    n: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    variance: fixed6Schema.nullable(),
    expected_max: fixed6Schema.nullable(),
    value: unitFractionSchema.nullable(),
  }),
  variants: z.strictObject({
    'cost_scale_1.5': centsSchema.nullable(),
    latency_2000: centsSchema.nullable(),
  }),
  subwindows: z
    .array(
      z.strictObject({
        from_utc: utcTimestampMsSchema,
        to_utc: utcTimestampMsSchema,
        net_result_cents: centsSchema,
      }),
    )
    .length(3)
    .nullable(),
  neighbors: z
    .array(
      z.strictObject({
        strategy_version_id: backtestIdSchema,
        validation_net_result_cents: centsSchema.nullable(),
      }),
    )
    .max(RESEARCH_BACKTEST_JOB_MAX_NEIGHBORS),
});

const resultFields = {
  job_sha256: sha256HexSchema,
  status: z.enum(['completed', 'failed']),
  error_code: z.enum(RESEARCH_BACKTEST_JOB_ERRORS).nullable(),
  backtests: z
    .array(
      z.strictObject({
        backtest_id: backtestIdSchema,
        result_sha256: sha256HexSchema,
        result_bytes: z.number().int().min(1).max(BACKTEST_RESULT_MAX_BYTES),
      }),
    )
    .max(RESEARCH_BACKTEST_JOB_MAX_BACKTESTS),
};

/**
 * `ResearchBacktestJobResult`: el resultado de un encargo, por el SHA-256 de su JCS, en la versión
 * del encargo. Si terminó, da de cada backtest, en el orden del encargo, su identidad y el SHA-256 y
 * el tamaño del JCS de su `BacktestResult`, `completed` o `failed` con su código. Si el encargo
 * falló entero, solo su código. La 1.1.0 da también lo que calculó de cada finalista de sus
 * filtros, o `null` si el encargo no los pidió o falló.
 */
export const researchBacktestJobResultStructuralSchema = z
  .discriminatedUnion('schema_version', [
    z.strictObject({
      schema_version: z.literal(RESEARCH_BACKTEST_JOB_SCHEMA_VERSION),
      ...resultFields,
    }),
    z.strictObject({
      schema_version: z.literal(RESEARCH_BACKTEST_JOB_FILTERS_SCHEMA_VERSION),
      ...resultFields,
      filters: z
        .array(candidateFiltersSchema)
        .min(1)
        .max(RESEARCH_BACKTEST_JOB_MAX_BACKTESTS)
        .nullable(),
    }),
  ])
  .meta({ id: 'ResearchBacktestJobResult', title: 'ResearchBacktestJobResult' });

const DAY_MS = 86_400_000;

/**
 * Los filtros que no pasa una finalista, por lo que da (ADR-0025 §4): la muestra, con 30 días con
 * horario y 30 operaciones; el Sharpe deflactado, de 0,950000 o más; las dos variantes, con
 * resultado positivo; dos de los tres tramos, con resultado positivo; y alguna vecina, con al menos
 * 2 de cada 3 positivas.
 */
export function researchFailedFilters(
  candidate: z.infer<typeof candidateFiltersSchema>,
): (typeof RESEARCH_FILTERS)[number][] {
  const failed: (typeof RESEARCH_FILTERS)[number][] = [];
  const { variants } = candidate;
  if (
    variants['cost_scale_1.5'] === null ||
    variants['cost_scale_1.5'] <= 0 ||
    variants.latency_2000 === null ||
    variants.latency_2000 <= 0
  ) {
    failed.push('costs_and_latency');
  }
  const deflated = candidate.deflated_sharpe.value;
  if (deflated === null || deflated < RESEARCH_FILTER_THRESHOLDS.deflated_sharpe) {
    failed.push('deflated_sharpe');
  }
  const sample = candidate.sample;
  if (
    sample === null ||
    sample.schedule_days < RESEARCH_FILTER_THRESHOLDS.min_days ||
    sample.trades < RESEARCH_FILTER_THRESHOLDS.min_trades
  ) {
    failed.push('min_sample');
  }
  const neighbors = candidate.neighbors;
  const positive = neighbors.filter((item) => (item.validation_net_result_cents ?? 0) > 0).length;
  if (neighbors.length === 0 || 3 * positive < 2 * neighbors.length) {
    failed.push('neighbors');
  }
  const winning = (candidate.subwindows ?? []).filter((item) => item.net_result_cents > 0).length;
  if (winning < RESEARCH_FILTER_THRESHOLDS.subwindows) {
    failed.push('subwindows');
  }
  return failed;
}

export const researchBacktestJobResultSchema =
  researchBacktestJobResultStructuralSchema.superRefine(
    (result, context) => {
      const issue: Issue = (message, path) => {
        context.addIssue({ code: 'custom', message, path });
      };
      if ((result.status === 'failed') !== (result.error_code !== null)) {
        issue('Solo un encargo fallido lleva su código.', ['error_code']);
      }
      if ((result.status === 'failed') !== (result.backtests.length === 0)) {
        issue('Un encargo terminado da cada backtest, y uno fallido ninguno.', ['backtests']);
      }
      const ids = new Set<string>();
      result.backtests.forEach((item, index) => {
        if (ids.has(item.backtest_id)) {
          issue('Cada backtest aparece una sola vez.', ['backtests', index]);
        }
        ids.add(item.backtest_id);
      });
      if (!('filters' in result) || result.filters === null) {
        return;
      }
      if (result.status === 'failed') {
        issue('Un encargo fallido no da filtros.', ['filters']);
      }
      const validations = new Set<string>();
      result.filters.forEach((candidate, index) => {
        const path = (...rest: (string | number)[]) => ['filters', index, ...rest];
        if (!ids.has(candidate.backtest_id) || validations.has(candidate.backtest_id)) {
          issue('Cada finalista es un backtest del encargo, una vez.', path('backtest_id'));
        }
        validations.add(candidate.backtest_id);
        if (candidate.failed.join() !== researchFailedFilters(candidate).join()) {
          issue('failed son los filtros que no pasa, en orden.', path('failed'));
        }
        const completed = candidate.sample !== null;
        if (
          (candidate.daily_sharpe !== null) !== completed ||
          (!completed &&
            (candidate.subwindows !== null || candidate.deflated_sharpe.value !== null))
        ) {
          issue('Sin la validación no hay muestra, Sharpe ni tramos.', path('sample'));
        }
        const sharpe = candidate.daily_sharpe;
        if (
          sharpe !== null &&
          ((sharpe.sharpe === null) !== (sharpe.skewness === null) ||
            (sharpe.sharpe === null) !== (sharpe.kurtosis === null) ||
            (sharpe.sharpe === null && candidate.deflated_sharpe.value !== null))
        ) {
          issue(
            'Los momentos van con el Sharpe, y sin él no hay deflactado.',
            path('daily_sharpe'),
          );
        }
        const deflated = candidate.deflated_sharpe;
        if (
          (deflated.n === 1
            ? deflated.expected_max !== '0.000000' || deflated.variance !== null
            : (deflated.variance === null) !== (deflated.expected_max === null)) ||
          (deflated.expected_max === null && deflated.value !== null)
        ) {
          issue(
            'Con N_val = 1, SR₀ = 0 sin V_val; con más, SR₀ sale de V_val, y sin SR₀ no hay deflactado.',
            path('deflated_sharpe'),
          );
        }
        if (
          candidate.sample !== null &&
          candidate.daily_sharpe !== null &&
          candidate.daily_sharpe.days < candidate.sample.schedule_days
        ) {
          issue('Los días del Sharpe incluyen los días con horario.', path('daily_sharpe'));
        }
        const windows = candidate.subwindows;
        if (windows !== null) {
          const bounds = windows.map((item) => [
            Date.parse(item.from_utc),
            Date.parse(item.to_utc),
          ]);
          const [first, second, third] = bounds as [number, number][];
          const length = (first?.[1] ?? 0) - (first?.[0] ?? 0);
          if (
            first === undefined ||
            second === undefined ||
            third === undefined ||
            length <= 0 ||
            length % DAY_MS !== 0 ||
            second[1] - second[0] !== length ||
            first[1] !== second[0] ||
            second[1] !== third[0] ||
            third[1] - third[0] < length ||
            third[1] - third[0] - length >= 3 * DAY_MS
          ) {
            issue(
              'Tres tramos seguidos con los mismos días, el último con los que sobran.',
              path('subwindows'),
            );
          }
        }
        const huellas = candidate.neighbors.map((item) => item.strategy_version_id);
        if (new Set(huellas).size !== huellas.length) {
          issue('Cada vecina va una vez.', path('neighbors'));
        }
      });
    },
    { when: (payload) => payload.issues.length === 0 },
  );

export type ResearchBacktestJob = z.infer<typeof researchBacktestJobSchema>;
export type ResearchBacktestJobResult = z.infer<typeof researchBacktestJobResultSchema>;
export type ResearchBacktestJobError = (typeof RESEARCH_BACKTEST_JOB_ERRORS)[number];
export type ResearchBacktestJobFilters = z.infer<typeof jobFiltersSchema>;
export type ResearchCandidateFilters = z.infer<typeof candidateFiltersSchema>;
