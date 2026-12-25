import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  researchDatasetCoverageSchema,
  type ResearchDatasetCoverage,
  type ResearchSearchSpec,
} from '@buoh/contracts';
import { describe, expect, it } from 'vitest';

import {
  ResearchSearchRejectedError,
  researchDatasetCoverageOf,
  selectResearchDatasets,
  type ResearchStoredDataset,
} from '../src/research/datasets.js';
import { useDeterminismGuards } from './support.js';

// Los vectores de `test-vectors/research-coverage/v1` (precisión del PR de la agenda en ADR-0023
// §14): la cobertura que da `GET /api/v2/investigacion/datasets` de cada caso, y que la API acepta
// la serie que compone el motor con ella y rechaza las que componía antes. `research/python` los
// comprueba con `compose_spec`.
useDeterminismGuards();

const root = new URL('../../../test-vectors/research-coverage/v1/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, root));

interface VectorDataset {
  readonly name: string;
  readonly sequence: string;
  readonly log: number;
  readonly segments: readonly [number, number];
  readonly published_at_utc: string;
  readonly verified: boolean;
  readonly ticks: readonly [string, string] | null;
}

interface VectorPeriod {
  readonly period: { readonly from_utc: string; readonly to_utc: string };
  readonly sequences: readonly string[];
}

interface VectorCase {
  readonly name: string;
  readonly datasets: readonly VectorDataset[];
  readonly coverage: ResearchDatasetCoverage;
  readonly expected: VectorPeriod | null;
  readonly rejected: readonly (VectorPeriod & { readonly reason: string })[];
}

const vectors = JSON.parse(read('coverage.json').toString('utf8')) as {
  readonly cases: readonly VectorCase[];
};
const manifest = JSON.parse(read('manifest.json').toString('utf8')) as {
  readonly files: readonly {
    readonly path: string;
    readonly bytes: number;
    readonly sha256: string;
  }[];
};

/** La especificación de ejemplo de los contratos, de la que solo cuentan el período y las series. */
const EXAMPLE = (
  JSON.parse(
    readFileSync(
      new URL('../../../packages/contracts/test/fixtures/research-contracts.json', import.meta.url),
      'utf8',
    ),
  ) as { spec: ResearchSearchSpec }
).spec;

function stored(item: VectorDataset, index: number): ResearchStoredDataset {
  const id = `sha256:${(index + 1).toString(16).padStart(64, '0')}`;
  return {
    dataset_id: id,
    sequence: item.sequence,
    log: item.log,
    first_segment: item.segments[0],
    last_segment: item.segments[1],
    published_at_utc: item.published_at_utc,
    verified: item.verified,
    ticks: item.ticks === null ? null : { from_utc: item.ticks[0], to_utc: item.ticks[1] },
    candles: null,
    manifest: {
      dataset_id: id,
      sequence: item.sequence,
      log_number: item.log,
      first_segment: item.segments[0],
      last_segment: item.segments[1],
      manifest_key: `manifests/${id}/0190/${'a'.repeat(64)}.json`,
      manifest_document_sha256: 'b'.repeat(64),
      manifest_object_bytes_sha256: 'c'.repeat(64),
    },
  };
}

/** Una búsqueda de R_100 con su serie del mercado y la barajada, con el período y las secuencias. */
function specOf({ period, sequences }: VectorPeriod): ResearchSearchSpec {
  const example = structuredClone(EXAMPLE);
  return {
    ...example,
    period,
    series: example.series.slice(0, 2).map((series) => ({
      ...series,
      symbol: 'R_100',
      sequences: [...sequences],
    })),
  };
}

function rejection(call: () => unknown): string | null {
  try {
    call();
  } catch (error) {
    if (error instanceof ResearchSearchRejectedError) {
      return error.reason;
    }
    throw error;
  }
  return null;
}

describe('vectores research-coverage/v1 (precisión del PR de la agenda en ADR-0023 §14)', () => {
  it('cada archivo tiene el tamaño y el SHA-256 de su manifiesto', () => {
    expect(manifest.files.map((file) => file.path)).toEqual(['coverage.json']);
    for (const file of manifest.files) {
      const bytes = read(file.path);
      expect(bytes.byteLength).toBe(file.bytes);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(file.sha256);
    }
  });

  it.each(vectors.cases.map((vector) => [vector.name, vector] as const))('%s', (_name, vector) => {
    const datasets = vector.datasets.map(stored);
    const coverage = researchDatasetCoverageOf([...datasets].reverse());
    expect(coverage).toEqual(vector.coverage);
    expect(researchDatasetCoverageSchema.parse(coverage)).toEqual(coverage);
    const { expected } = vector;
    if (expected !== null) {
      expect(rejection(() => selectResearchDatasets(specOf(expected), datasets))).toBe(null);
    }
    for (const item of vector.rejected) {
      expect(rejection(() => selectResearchDatasets(specOf(item), datasets))).toBe(item.reason);
    }
  });
});
