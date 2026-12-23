import {
  backtestSpecSchema,
  canonicalJson,
  deriveBacktestId,
  RESEARCH_DOCUMENT_MAX_BYTES,
  type BacktestSpec,
} from '@buoh/contracts';

import { readDocument, ResearchBacktestRejectedError } from './backtests.js';
import type { ResearchStoredDataset } from './datasets.js';
import type { ReplicaJob } from './replica.js';
import { replicaBacktestIds, type ReviewReady } from './review.js';
import type { ResearchObjects } from './summaries.js';

/**
 * Lo que el padre lee para lanzar la réplica de una versión congelada (ADR-0025 §6; ADR-0024 §9):
 * el `BacktestSpec` de cada repetición que cita la congelación, de `permanente/` de
 * `buoh-investigacion`, con el token `api-investigacion`, y los datasets de su serie, de
 * `buoh_datasets`, con `buoh_api_lectura`. El hijo recibe el trabajo hecho y solo el token `api`.
 */

export interface ReplicaSources {
  /** `buoh-investigacion`, de solo lectura. */
  readonly objects: ResearchObjects;
  /** Los publicados de esos `dataset_id` que puede usar el motor (`readResearchDatasets`). */
  readonly datasets: (datasetIds: readonly string[]) => Promise<readonly ResearchStoredDataset[]>;
}

/**
 * El trabajo del hijo, con la identidad de cada backtest en su orden; o el código con el que falla la
 * réplica sin correrla: un `BacktestSpec` que no está en `permanente/` como dice su nombre, o que no
 * es de la versión (`part_integrity_failed`), o un dataset de su serie que ya no está publicado
 * (`data_unavailable`). R2 sin responder sale como `StorageUnavailableError`, y se repite.
 */
export type ReplicaPreparation =
  | { readonly kind: 'job'; readonly job: ReplicaJob; readonly order: readonly string[] }
  | { readonly kind: 'failed'; readonly code: 'data_unavailable' | 'part_integrity_failed' };

/**
 * Prepara la réplica: lee los `BacktestSpec` (cinco o seis, ADR-0024 §12, precisión del PR 5a) y
 * los agrupa por su serie, en el orden de sus claves, con los datasets de cada serie en su orden. La
 * validación pide el resultado de cada operación (PR 5b de ADR-0025).
 */
export async function prepareReplica(
  ready: ReviewReady,
  sources: ReplicaSources,
): Promise<ReplicaPreparation> {
  const specs: BacktestSpec[] = [];
  for (const id of replicaBacktestIds(ready.freeze)) {
    let spec: BacktestSpec;
    try {
      spec = await readDocument(
        sources.objects,
        id.slice('sha256:'.length),
        RESEARCH_DOCUMENT_MAX_BYTES,
        backtestSpecSchema,
        'spec_missing',
        'spec_invalid',
      );
    } catch (error) {
      if (error instanceof ResearchBacktestRejectedError) {
        return { kind: 'failed', code: 'part_integrity_failed' };
      }
      throw error;
    }
    if (spec.strategy_version_id !== ready.versionId) {
      return { kind: 'failed', code: 'part_integrity_failed' };
    }
    specs.push(spec);
  }
  const wanted = [
    ...new Set(specs.flatMap((spec) => spec.series.flatMap((item) => item.dataset_ids))),
  ];
  const published = new Map(
    (await sources.datasets(wanted)).map((item) => [item.dataset_id, item]),
  );
  const groups = new Map<
    string,
    { datasets: ReplicaJob['groups'][number]['datasets']; specs: BacktestSpec[] }
  >();
  for (const spec of specs) {
    const key = canonicalJson(spec.series);
    let group = groups.get(key);
    if (group === undefined) {
      const datasets: ReplicaJob['groups'][number]['datasets'] = [];
      for (const sequence of spec.series) {
        for (const datasetId of sequence.dataset_ids) {
          const dataset = published.get(datasetId);
          if (dataset?.sequence !== sequence.sequence) {
            return { kind: 'failed', code: 'data_unavailable' };
          }
          datasets.push({
            dataset_id: dataset.dataset_id,
            sequence: dataset.sequence,
            log_number: dataset.log,
            first_segment: dataset.first_segment,
            last_segment: dataset.last_segment,
            verified: dataset.verified,
            manifest: {
              manifest_key: dataset.manifest.manifest_key,
              manifest_document_sha256: dataset.manifest.manifest_document_sha256,
              manifest_object_bytes_sha256: dataset.manifest.manifest_object_bytes_sha256,
            },
          });
        }
      }
      group = { datasets, specs: [] };
      groups.set(key, group);
    }
    group.specs.push(spec);
  }
  const job: ReplicaJob = {
    groups: [...groups.values()].map((group) => ({
      datasets: group.datasets,
      // Solo la validación devuelve sus operaciones: las remuestrea la prueba fuera de muestra.
      backtests: group.specs.map((spec) => ({
        spec,
        definition: ready.definition,
        trades: deriveBacktestId(spec) === ready.freeze.backtests.validation,
      })),
    })),
  };
  return {
    kind: 'job',
    job,
    order: [...groups.values()].flatMap((group) =>
      group.specs.map((spec) => deriveBacktestId(spec)),
    ),
  };
}
