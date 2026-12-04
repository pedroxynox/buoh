import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { Ajv2020 } from 'ajv/dist/2020.js';
import type { FormatsPlugin } from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';

import * as publicContracts from '../src/index.js';
import {
  canonicalJson,
  RESEARCH_VIEW_JOB_MAX_DATASETS,
  researchViewJobResultSchema,
  researchViewJobSchema,
  sha256Hex,
  type JsonValue,
  type ResearchViewJob,
  type ResearchViewJobResult,
} from '../src/index.js';

// El encargo de la vista (ADR-0024 §9; precisión del PR 5a de ADR-0023 §14; contratos de dominio,
// «El encargo de la vista»). Los ejemplos están en un JSON aparte, y el SHA-256 del encargo se
// calculó fuera de packages/contracts, con Python (`hashlib` y `json.dumps` con `sort_keys` y sin
// espacios, que da el JCS de estos valores).
const fixtures = JSON.parse(
  readFileSync(new URL('./fixtures/research-view-contracts.json', import.meta.url), 'utf8'),
) as {
  job: ResearchViewJob;
  job_sha256: string;
  result: ResearchViewJobResult;
  failed: ResearchViewJobResult;
};

const require = createRequire(import.meta.url);
const addFormats = require('ajv-formats') as FormatsPlugin;
const ajv = new Ajv2020({ allErrors: true, strict: true });
addFormats(ajv);

function exportedValidator(name: string) {
  const url = import.meta.resolve(`@buoh/contracts/json-schema/${name}`);
  return ajv.compile(JSON.parse(readFileSync(fileURLToPath(url), 'utf8')) as object);
}

function rejected(schema: z.ZodType, value: unknown): string[] {
  const result = schema.safeParse(value);
  expect(result.success).toBe(false);
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'));
}

function job(edit: (value: ResearchViewJob) => void): ResearchViewJob {
  const value = structuredClone(fixtures.job);
  edit(value);
  return value;
}

function result(edit: (value: ResearchViewJobResult) => void): ResearchViewJobResult {
  const value = structuredClone(fixtures.result);
  edit(value);
  return value;
}

function first<T>(list: readonly T[]): T {
  const [item] = list;
  if (item === undefined) {
    throw new RangeError('Falta el elemento.');
  }
  return item;
}

describe('los ejemplos válidos', () => {
  const cases: [string, z.ZodType, string, unknown][] = [
    ['job', researchViewJobSchema, 'research-view-job', fixtures.job],
    ['result', researchViewJobResultSchema, 'research-view-job-result', fixtures.result],
    ['failed', researchViewJobResultSchema, 'research-view-job-result', fixtures.failed],
  ];

  it.each(cases)(
    '%s pasa el runtime y su JSON Schema, y un campo de más no',
    (_, schema, file, value) => {
      expect(schema.parse(value)).toEqual(value);
      const validate = exportedValidator(file);
      expect(validate(value)).toBe(true);
      expect(validate({ ...(value as object), extra: 1 })).toBe(false);
      expect(schema.safeParse({ ...(value as object), extra: 1 }).success).toBe(false);
    },
  );

  it('el resultado nombra el encargo por el SHA-256 de su JCS, calculado fuera del paquete', () => {
    expect(sha256Hex(canonicalJson(fixtures.job as unknown as JsonValue))).toBe(
      fixtures.job_sha256,
    );
    expect(fixtures.result.job_sha256).toBe(fixtures.job_sha256);
  });

  it('no exponen los esquemas estructurales', () => {
    expect('researchViewJobStructuralSchema' in publicContracts).toBe(false);
    expect('researchViewJobResultStructuralSchema' in publicContracts).toBe(false);
  });
});

describe('el encargo', () => {
  it('pide al menos un dataset o el final de un log ya empezado', () => {
    const ending = job((value) => {
      value.datasets = [];
    });
    expect(researchViewJobSchema.safeParse(ending).success).toBe(true);
    expect(
      rejected(
        researchViewJobSchema,
        job((value) => {
          value.datasets = [];
          value.next_log_first = null;
        }),
      ),
    ).toEqual(['datasets']);
    expect(
      rejected(
        researchViewJobSchema,
        job((value) => {
          value.datasets = [];
          value.resume = null;
        }),
      ),
    ).toEqual(['datasets']);
  });

  it('sus datasets siguen al de resume, o al segmento 0, en un solo log', () => {
    expect(
      rejected(
        researchViewJobSchema,
        job((value) => (first(value.datasets).first_segment = 5)),
      ),
    ).toEqual(['datasets.0']);
    expect(
      rejected(
        researchViewJobSchema,
        job((value) => (value.resume = null)),
      ),
    ).toEqual(['datasets.0']);
    expect(
      researchViewJobSchema.safeParse(
        job((value) => {
          value.resume = null;
          first(value.datasets).first_segment = 0;
        }),
      ).success,
    ).toBe(true);
    expect(
      rejected(
        researchViewJobSchema,
        job((value) => {
          const [, second] = value.datasets;
          if (second !== undefined) {
            second.first_segment = 7;
            second.last_segment = 7;
          }
        }),
      ),
    ).toEqual(['datasets.1']);
    expect(
      rejected(
        researchViewJobSchema,
        job((value) => (first(value.datasets).log_number = 4)),
      ),
    ).toEqual(['datasets.0']);
    expect(
      rejected(
        researchViewJobSchema,
        job((value) => (first(value.datasets).sequence = 'frxXAUUSD')),
      ),
    ).toEqual(['datasets.0']);
    expect(
      rejected(
        researchViewJobSchema,
        job((value) => (first(value.datasets).last_segment = 3)),
      ),
    ).toEqual(['datasets.0', 'datasets.1']);
  });

  it('el log siguiente es de su secuencia y empieza en su segmento 0', () => {
    for (const edit of [
      (value: ResearchViewJob) => {
        if (value.next_log_first !== null) value.next_log_first.log_number = 3;
      },
      (value: ResearchViewJob) => {
        if (value.next_log_first !== null) value.next_log_first.first_segment = 1;
      },
      (value: ResearchViewJob) => {
        if (value.next_log_first !== null) value.next_log_first.sequence = 'frxXAUUSD';
      },
    ]) {
      expect(rejected(researchViewJobSchema, job(edit))).toEqual(['next_log_first']);
    }
  });

  it(`lleva como mucho ${String(RESEARCH_VIEW_JOB_MAX_DATASETS)} datasets y la versión es un commit`, () => {
    expect(
      rejected(
        researchViewJobSchema,
        job((value) => {
          value.datasets = Array.from({ length: RESEARCH_VIEW_JOB_MAX_DATASETS + 1 }, () =>
            first(value.datasets),
          );
        }),
      ),
    ).toEqual(['datasets']);
    expect(
      rejected(
        researchViewJobSchema,
        job((value) => (value.version = '1.0.0')),
      ),
    ).toEqual(['version']);
  });
});

describe('el resultado', () => {
  it('solo uno fallido lleva su código, y no da partes', () => {
    expect(
      rejected(
        researchViewJobResultSchema,
        result((value) => (value.error_code = 'internal')),
      ),
    ).toEqual(['error_code']);
    expect(
      rejected(
        researchViewJobResultSchema,
        result((value) => {
          value.status = 'failed';
          value.error_code = 'timeout';
        }),
      ),
    ).toEqual(['datasets']);
    expect(rejected(researchViewJobResultSchema, { ...fixtures.failed, error_code: null })).toEqual(
      ['error_code'],
    );
    expect(
      rejected(researchViewJobResultSchema, { ...fixtures.failed, error_code: 'unknown' }),
    ).toEqual(['error_code']);
  });

  it('las partes van en orden, desde 0', () => {
    expect(
      rejected(
        researchViewJobResultSchema,
        result((value) => {
          const [part] = value.end_parts ?? [];
          if (part !== undefined) part.part_index = 1;
        }),
      ),
    ).toEqual(['end_parts.0']);
    expect(
      rejected(
        researchViewJobResultSchema,
        result((value) => {
          first(value.datasets).parts.reverse();
        }),
      ),
    ).toEqual(['datasets.0.0', 'datasets.0.1']);
  });
});
