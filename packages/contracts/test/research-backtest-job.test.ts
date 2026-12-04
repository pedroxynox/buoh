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
  deriveBacktestId,
  RESEARCH_BACKTEST_JOB_MAX_BACKTESTS,
  researchBacktestJobResultSchema,
  researchBacktestJobSchema,
  researchBacktestJobSeries,
  researchBacktestJobSpecs,
  sha256Hex,
  type JsonValue,
  type ResearchBacktestJob,
  type ResearchBacktestJobResult,
} from '../src/index.js';

// El encargo de la repetición (ADR-0024 §9; precisión del PR 5b de su §12; contratos de dominio,
// «El encargo de la repetición»). Los ejemplos están en un JSON aparte, y el SHA-256 del encargo y
// la identidad de cada backtest, con la serie del encargo, se calcularon fuera de packages/contracts,
// con Python (`hashlib` y `json.dumps` con `sort_keys` y sin espacios, que da el JCS de estos
// valores).
const fixtures = JSON.parse(
  readFileSync(new URL('./fixtures/research-backtest-job-contracts.json', import.meta.url), 'utf8'),
) as {
  job: ResearchBacktestJob;
  job_sha256: string;
  backtest_ids: string[];
  result: ResearchBacktestJobResult;
  failed: ResearchBacktestJobResult;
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

function job(edit: (value: ResearchBacktestJob) => void): ResearchBacktestJob {
  const value = structuredClone(fixtures.job);
  edit(value);
  return value;
}

function at<T>(list: readonly T[], index: number): T {
  const item = list[index];
  if (item === undefined) {
    throw new RangeError('Falta el elemento.');
  }
  return item;
}

describe('los ejemplos válidos', () => {
  const cases: [string, z.ZodType, string, unknown][] = [
    ['job', researchBacktestJobSchema, 'research-backtest-job', fixtures.job],
    ['result', researchBacktestJobResultSchema, 'research-backtest-job-result', fixtures.result],
    ['failed', researchBacktestJobResultSchema, 'research-backtest-job-result', fixtures.failed],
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

  it('cada BacktestSpec es el suyo con la serie del encargo, con la identidad calculada fuera', () => {
    expect(researchBacktestJobSeries(fixtures.job)).toEqual([
      {
        dataset_ids: [
          at(fixtures.job.datasets, 0).dataset_id,
          at(fixtures.job.datasets, 1).dataset_id,
        ],
        sequence: 'R_100',
      },
      { dataset_ids: [at(fixtures.job.datasets, 2).dataset_id], sequence: 'lotes_cotizaciones' },
      { dataset_ids: [at(fixtures.job.datasets, 3).dataset_id], sequence: 'lotes_horarios' },
    ]);
    expect(researchBacktestJobSpecs(fixtures.job).map(deriveBacktestId)).toEqual(
      fixtures.backtest_ids,
    );
    expect(fixtures.result.backtests.map((item) => item.backtest_id)).toEqual(
      fixtures.backtest_ids,
    );
  });

  it('su última clave es version, que lee backtest.sh al final del JCS', () => {
    expect(canonicalJson(fixtures.job as unknown as JsonValue).slice(-54)).toBe(
      `,"version":"${fixtures.job.version}"}`,
    );
  });

  it('no exponen los esquemas estructurales', () => {
    expect('researchBacktestJobStructuralSchema' in publicContracts).toBe(false);
    expect('researchBacktestJobResultStructuralSchema' in publicContracts).toBe(false);
  });
});

describe('el encargo', () => {
  it('lleva al menos un dataset y de 1 a 50 backtests, y la versión es un commit', () => {
    expect(
      rejected(
        researchBacktestJobSchema,
        job((value) => (value.datasets = [])),
      ),
    ).toEqual(['datasets']);
    expect(
      rejected(
        researchBacktestJobSchema,
        job((value) => (value.backtests = [])),
      ),
    ).toEqual(['backtests']);
    expect(
      rejected(
        researchBacktestJobSchema,
        job((value) => {
          value.backtests = Array.from({ length: RESEARCH_BACKTEST_JOB_MAX_BACKTESTS + 1 }, () =>
            at(value.backtests, 0),
          );
        }),
      ),
    ).toEqual(['backtests']);
    expect(
      rejected(
        researchBacktestJobSchema,
        job((value) => (value.version = '1.0.0')),
      ),
    ).toEqual(['version']);
  });

  it('las secuencias van en orden de su nombre, cada una seguida, y un dataset una vez', () => {
    // Una secuencia partida en dos.
    expect(
      rejected(
        researchBacktestJobSchema,
        job((value) => {
          value.datasets = [
            at(value.datasets, 0),
            at(value.datasets, 2),
            at(value.datasets, 1),
            at(value.datasets, 3),
          ];
        }),
      ),
    ).toEqual(expect.arrayContaining(['datasets.2']));
    // Fuera del orden de los nombres.
    expect(
      rejected(
        researchBacktestJobSchema,
        job((value) => {
          value.datasets = [at(value.datasets, 3), ...value.datasets.slice(0, 3)];
        }),
      ),
    ).toEqual(['datasets', 'datasets', 'datasets']);
    expect(
      rejected(
        researchBacktestJobSchema,
        job((value) => (value.datasets[1] = at(value.datasets, 0))),
      ),
    ).toEqual(['datasets', 'datasets', 'datasets']);
  });

  it('la ventana de cada BacktestSpec no está vacía ni empieza antes de sus indicadores', () => {
    expect(
      rejected(
        researchBacktestJobSchema,
        job((value) => (at(value.backtests, 1).spec.window_to_utc = '2026-01-01T12:00:00.000Z')),
      ),
    ).toEqual(['backtests.1.spec']);
    expect(
      rejected(
        researchBacktestJobSchema,
        job(
          (value) => (at(value.backtests, 0).spec.indicators_from_utc = '2026-01-01T02:00:00.000Z'),
        ),
      ),
    ).toEqual(['backtests.0.spec']);
  });

  it('la estrategia es válida y es la versión que nombra su BacktestSpec', () => {
    expect(
      rejected(
        researchBacktestJobSchema,
        job(
          (value) => (at(value.backtests, 0).spec.strategy_version_id = `sha256:${'0'.repeat(64)}`),
        ),
      ),
    ).toEqual(['backtests.0.definition']);
    expect(
      rejected(
        researchBacktestJobSchema,
        job((value) => {
          const definition = at(value.backtests, 0).definition as { indicators: unknown[] };
          definition.indicators = [...definition.indicators, ...definition.indicators];
        }),
      ),
    ).toEqual(['backtests.0.definition']);
  });

  it('cada backtest aparece una sola vez', () => {
    expect(
      rejected(
        researchBacktestJobSchema,
        job((value) => (value.backtests[2] = at(value.backtests, 1))),
      ),
    ).toEqual(['backtests.2']);
  });

  it('un BacktestSpec con otra versión no es de este encargo', () => {
    expect(
      rejected(
        researchBacktestJobSchema,
        job((value) => {
          (at(value.backtests, 0).spec.versions as { backtest: string }).backtest =
            'backtest-2.0.0';
        }),
      ),
    ).toEqual(['backtests.0.spec.versions.backtest']);
  });
});

describe('el resultado', () => {
  it('solo uno fallido lleva su código, y no da backtests; uno terminado los da', () => {
    expect(
      rejected(researchBacktestJobResultSchema, { ...fixtures.result, error_code: 'internal' }),
    ).toEqual(['error_code']);
    expect(
      rejected(researchBacktestJobResultSchema, { ...fixtures.result, backtests: [] }),
    ).toEqual(['backtests']);
    expect(
      rejected(researchBacktestJobResultSchema, {
        ...fixtures.failed,
        backtests: fixtures.result.backtests,
      }),
    ).toEqual(['backtests']);
    expect(
      rejected(researchBacktestJobResultSchema, { ...fixtures.failed, error_code: null }),
    ).toEqual(['error_code']);
    expect(
      rejected(researchBacktestJobResultSchema, {
        ...fixtures.failed,
        error_code: 'part_too_large',
      }),
    ).toEqual(['error_code']);
  });

  it('cada backtest aparece una sola vez, con un resultado de 1 MiB como mucho', () => {
    expect(
      rejected(researchBacktestJobResultSchema, {
        ...fixtures.result,
        backtests: [at(fixtures.result.backtests, 0), at(fixtures.result.backtests, 0)],
      }),
    ).toEqual(['backtests.1']);
    expect(
      rejected(researchBacktestJobResultSchema, {
        ...fixtures.result,
        backtests: [{ ...at(fixtures.result.backtests, 0), result_bytes: 1024 * 1024 + 1 }],
      }),
    ).toEqual(['backtests.0.result_bytes']);
  });
});
