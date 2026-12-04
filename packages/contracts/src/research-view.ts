/**
 * El encargo de la vista (ADR-0024 §9, «Encargos» y «Las series del motor»; precisión del PR 5a de
 * ADR-0023 §14; contratos de dominio, «El encargo de la vista»): lo que deja el motor de
 * investigación en el VPS para que `buoh-backtest` escriba, desde la caché del motor, la vista de
 * unos datasets seguidos de un log de la captura (`ResearchViewJob`), y lo que deja `buoh-backtest`
 * al terminar (`ResearchViewJobResult`). Pasan entre dos unidades con usuarios distintos, así que
 * cada lado valida lo que lee: solo códigos de listas cerradas, números y hashes.
 */
import { z } from 'zod';

import { researchDatasetManifestSchema } from './api.js';
import { BACKTEST_PART_ROWS } from './backtest.js';
import { datasetIdSchema, sha256HexSchema } from './scalars.js';

export const RESEARCH_VIEW_JOB_SCHEMA_VERSION = '1.0.0';

/** Los datasets de un encargo, como mucho: el motor reparte un log largo en varios. */
export const RESEARCH_VIEW_JOB_MAX_DATASETS = 200;

/** Las partes de la vista de un dataset, o del final de un log, como mucho. */
export const RESEARCH_VIEW_JOB_MAX_PARTS = 1000;

/** Un encargo o su resultado, en JCS, no pasa de 1 MiB; un estado guardado, de 16 MiB. */
export const RESEARCH_VIEW_JOB_DOCUMENT_MAX_BYTES = 1024 * 1024;
export const RESEARCH_VIEW_STATE_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Por qué falla un encargo: los códigos de la vista y de su lectura por partes (ADR-0024 §7), un
 * encargo que no es válido o que pide un estado que no está en la caché (`job_invalid`), otro error
 * de `apps/backtest` (`internal`), y lo que dice systemd cuando la unidad termina sin dejar el
 * resultado (ADR-0024 §9, «Fallos»).
 */
export const RESEARCH_VIEW_JOB_ERRORS = [
  'internal',
  'interrupted',
  'job_invalid',
  'log_not_derivable',
  'out_of_memory',
  'part_integrity_failed',
  'part_too_large',
  'series_not_contiguous',
  'timeout',
  'version_unsupported',
] as const;

const MIB = 1024 * 1024;

/**
 * La versión del motor de la búsqueda que pide el encargo: el commit de `main` de esa versión
 * instalada, que puede no ser la más nueva si la búsqueda sigue de un punto de control (ADR-0023
 * §9; ADR-0024 §9, «Versión»).
 */
const installedVersionSchema = z.string().regex(/^[0-9a-f]{40}$/u);

/**
 * `ResearchViewJob` 1.0.0: la vista de unos datasets seguidos de un log de la captura, en el orden
 * del log. Sin `resume`, el primero empieza en el segmento 0; con él, sigue al dataset de `resume`,
 * con el estado guardado (`SavedLogView`) que dejó su vista en la caché, por su SHA-256. Con
 * `next_log_first`, el primer dataset del log siguiente, escribe también el final del log.
 */
export const researchViewJobStructuralSchema = z
  .strictObject({
    schema_version: z.literal(RESEARCH_VIEW_JOB_SCHEMA_VERSION),
    version: installedVersionSchema,
    resume: z
      .strictObject({ saved_sha256: sha256HexSchema, dataset: researchDatasetManifestSchema })
      .nullable(),
    datasets: z.array(researchDatasetManifestSchema).max(RESEARCH_VIEW_JOB_MAX_DATASETS),
    next_log_first: researchDatasetManifestSchema.nullable(),
  })
  .meta({ id: 'ResearchViewJob', title: 'ResearchViewJob' });

export const researchViewJobSchema = researchViewJobStructuralSchema.superRefine(
  (job, context) => {
    const issue = (message: string, path: (string | number)[]) => {
      context.addIssue({ code: 'custom', message, path });
    };
    const previous = job.resume?.dataset ?? null;
    const [first] = job.datasets;
    const log = previous ?? first ?? null;
    if (log === null || (first === undefined && job.next_log_first === null)) {
      issue('El encargo pide al menos un dataset o el final de un log ya empezado.', ['datasets']);
      return;
    }
    let next = previous === null ? 0 : previous.last_segment + 1;
    job.datasets.forEach((dataset, index) => {
      if (dataset.sequence !== log.sequence || dataset.log_number !== log.log_number) {
        issue('Los datasets son de un solo log.', ['datasets', index]);
      }
      if (dataset.first_segment !== next || dataset.last_segment < dataset.first_segment) {
        issue('Cada dataset sigue al anterior de su log, desde el segmento 0.', [
          'datasets',
          index,
        ]);
      }
      next = dataset.last_segment + 1;
    });
    const following = job.next_log_first;
    if (
      following !== null &&
      (following.sequence !== log.sequence ||
        following.log_number <= log.log_number ||
        following.first_segment !== 0 ||
        following.last_segment < following.first_segment)
    ) {
      issue('El log siguiente es de la misma secuencia y empieza en su segmento 0.', [
        'next_log_first',
      ]);
    }
  },
  { when: (payload) => payload.issues.length === 0 },
);

/** Una parte de la vista, como las del resultado del backtest, sin su clase. */
const viewPartSchema = z.strictObject({
  part_index: z
    .number()
    .int()
    .min(0)
    .max(RESEARCH_VIEW_JOB_MAX_PARTS - 1),
  row_count: z.number().int().min(1).max(BACKTEST_PART_ROWS),
  /** El SHA-256 del gzip, que es su nombre. */
  object_sha256: sha256HexSchema,
  object_bytes: z
    .number()
    .int()
    .min(1)
    .max(16 * MIB),
  /** El SHA-256 del NDJSON, una línea en JCS por `DataViewEvent`. */
  logical_sha256: sha256HexSchema,
  logical_bytes: z
    .number()
    .int()
    .min(1)
    .max(64 * MIB),
});

const viewPartsSchema = z.array(viewPartSchema).max(RESEARCH_VIEW_JOB_MAX_PARTS);

/**
 * `ResearchViewJobResult` 1.0.0: el resultado de un encargo, por el SHA-256 de su JCS. Si terminó,
 * da de cada dataset, en su orden, sus partes y el estado con el que sigue su log, por su SHA-256 y
 * sus bytes, y las partes del final del log si el encargo lo pedía. Si falló, solo su código.
 */
export const researchViewJobResultStructuralSchema = z
  .strictObject({
    schema_version: z.literal(RESEARCH_VIEW_JOB_SCHEMA_VERSION),
    job_sha256: sha256HexSchema,
    status: z.enum(['completed', 'failed']),
    error_code: z.enum(RESEARCH_VIEW_JOB_ERRORS).nullable(),
    datasets: z
      .array(
        z.strictObject({
          dataset_id: datasetIdSchema,
          parts: viewPartsSchema,
          saved_sha256: sha256HexSchema,
          saved_bytes: z.number().int().min(1).max(RESEARCH_VIEW_STATE_MAX_BYTES),
        }),
      )
      .max(RESEARCH_VIEW_JOB_MAX_DATASETS),
    end_parts: viewPartsSchema.nullable(),
  })
  .meta({ id: 'ResearchViewJobResult', title: 'ResearchViewJobResult' });

export const researchViewJobResultSchema = researchViewJobResultStructuralSchema.superRefine(
  (result, context) => {
    const issue = (message: string, path: (string | number)[]) => {
      context.addIssue({ code: 'custom', message, path });
    };
    if ((result.status === 'failed') !== (result.error_code !== null)) {
      issue('Solo un encargo fallido lleva su código.', ['error_code']);
    }
    if (result.status === 'failed' && (result.datasets.length > 0 || result.end_parts !== null)) {
      issue('Un encargo fallido no da partes.', ['datasets']);
    }
    const lists = [
      ...result.datasets.map((item, index) => ({ parts: item.parts, path: ['datasets', index] })),
      ...(result.end_parts === null ? [] : [{ parts: result.end_parts, path: ['end_parts'] }]),
    ];
    for (const { parts, path } of lists) {
      parts.forEach((part, index) => {
        if (part.part_index !== index) {
          issue('Las partes van en orden, desde 0.', [...path, index]);
        }
      });
    }
  },
  { when: (payload) => payload.issues.length === 0 },
);

export type ResearchViewJob = z.infer<typeof researchViewJobSchema>;
export type ResearchViewJobResult = z.infer<typeof researchViewJobResultSchema>;
export type ResearchViewJobError = (typeof RESEARCH_VIEW_JOB_ERRORS)[number];
