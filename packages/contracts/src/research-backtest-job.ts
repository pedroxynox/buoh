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
import { sha256HexSchema } from './scalars.js';
import {
  deriveStrategyVersionId,
  strategyDefinitionSchema,
  strategyDefinitionStructuralSchema,
} from './strategy-definition.js';

export const RESEARCH_BACKTEST_JOB_SCHEMA_VERSION = '1.0.0';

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

/**
 * `ResearchBacktestJob` 1.0.0: la serie, con el manifiesto de cada dataset, por secuencia en orden
 * de su nombre y cada una con sus datasets en su orden, y cada backtest, con su `BacktestSpec` sin
 * la serie y la versión de la estrategia que nombra.
 */
export const researchBacktestJobStructuralSchema = z
  .strictObject({
    schema_version: z.literal(RESEARCH_BACKTEST_JOB_SCHEMA_VERSION),
    version: installedVersionSchema,
    datasets: z.array(researchDatasetManifestSchema).min(1).max(RESEARCH_BACKTEST_JOB_MAX_DATASETS),
    backtests: z
      .array(
        z.strictObject({ spec: jobSpecSchema, definition: strategyDefinitionStructuralSchema }),
      )
      .min(1)
      .max(RESEARCH_BACKTEST_JOB_MAX_BACKTESTS),
  })
  .meta({ id: 'ResearchBacktestJob', title: 'ResearchBacktestJob' });

type JobShape = z.infer<typeof researchBacktestJobStructuralSchema>;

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

export const researchBacktestJobSchema = researchBacktestJobStructuralSchema.superRefine(
  (job, context) => {
    const issue = (message: string, path: (string | number)[]) => {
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
    job.backtests.forEach(({ definition, spec }, index) => {
      const full = backtestSpecSchema.safeParse({ ...spec, series });
      if (!full.success) {
        for (const item of full.error.issues) {
          const path = item.path[0] === 'series' ? ['datasets'] : ['backtests', index, 'spec'];
          issue(item.message, path);
        }
        return;
      }
      if (!strategyDefinitionSchema.safeParse(definition).success) {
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
  },
  { when: (payload) => payload.issues.length === 0 },
);

/**
 * `ResearchBacktestJobResult` 1.0.0: el resultado de un encargo, por el SHA-256 de su JCS. Si
 * terminó, da de cada backtest, en el orden del encargo, su identidad y el SHA-256 y el tamaño del
 * JCS de su `BacktestResult`, `completed` o `failed` con su código. Si el encargo falló entero, solo
 * su código.
 */
export const researchBacktestJobResultStructuralSchema = z
  .strictObject({
    schema_version: z.literal(RESEARCH_BACKTEST_JOB_SCHEMA_VERSION),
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
  })
  .meta({ id: 'ResearchBacktestJobResult', title: 'ResearchBacktestJobResult' });

export const researchBacktestJobResultSchema =
  researchBacktestJobResultStructuralSchema.superRefine(
    (result, context) => {
      const issue = (message: string, path: (string | number)[]) => {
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
    },
    { when: (payload) => payload.issues.length === 0 },
  );

export type ResearchBacktestJob = z.infer<typeof researchBacktestJobSchema>;
export type ResearchBacktestJobResult = z.infer<typeof researchBacktestJobResultSchema>;
export type ResearchBacktestJobError = (typeof RESEARCH_BACKTEST_JOB_ERRORS)[number];
