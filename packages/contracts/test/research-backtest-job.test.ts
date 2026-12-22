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
  deriveStrategyVersionId,
  RESEARCH_BACKTEST_JOB_MAX_BACKTESTS,
  researchBacktestJobResultSchema,
  researchBacktestJobSchema,
  researchBacktestJobSeries,
  researchBacktestJobSpecs,
  sha256Hex,
  type JsonValue,
  researchFailedFilters,
  type ResearchBacktestJob,
  type ResearchBacktestJobResult,
  type ResearchCandidateFilters,
  type StrategyDefinition,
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

// La versión 1.1.0, con los filtros de ADR-0025 §4 (precisión del PR 6a de ADR-0025 §15).

type FiltersJob = Extract<ResearchBacktestJob, { schema_version: '1.1.0' }>;
type FiltersResult = Extract<ResearchBacktestJobResult, { schema_version: '1.1.0' }>;

/**
 * El encargo de los ejemplos con su variante de latencia y una vecina con otro `n`, y los filtros
 * de su finalista: la validación es el 1, la de costos el 2, la de latencia el 3 y la vecina el 4.
 */
function filtersJob(edit: (value: FiltersJob) => void = () => undefined): FiltersJob {
  const base = structuredClone(fixtures.job);
  const validation = at(base.backtests, 1);
  const neighbor: StrategyDefinition = structuredClone(validation.definition);
  neighbor.indicators = [{ indicator: 'return', n: 2 }];
  const value: FiltersJob = {
    ...base,
    backtests: [
      ...base.backtests,
      {
        definition: validation.definition,
        spec: { ...validation.spec, execution: { cost_scale: '1', latency_ms: 2000 } },
      },
      {
        definition: neighbor,
        spec: { ...validation.spec, strategy_version_id: deriveStrategyVersionId(neighbor) },
      },
    ],
    filters: {
      candidates: [{ 'cost_scale_1.5': 2, latency_2000: 3, neighbors: [4], validation: 1 }],
      family: {
        n: 120,
        statistics: { count: 100, sum_micros: '-2500000', sum_squares_micros: '900000000000' },
      },
    },
    schema_version: '1.1.0',
  };
  edit(value);
  return value;
}

const candidate: ResearchCandidateFilters = {
  backtest_id: at(fixtures.backtest_ids, 1),
  daily_sharpe: { days: 45, kurtosis: '3.210000', sharpe: '0.310000', skewness: '-0.120000' },
  deflated_sharpe: { expected_max: '0.250000', n: 120, value: '0.950000', variance: '0.009000' },
  failed: [],
  neighbors: [
    { strategy_version_id: `sha256:${'a'.repeat(64)}`, validation_net_result_cents: 12 },
    { strategy_version_id: `sha256:${'b'.repeat(64)}`, validation_net_result_cents: 3 },
    { strategy_version_id: `sha256:${'c'.repeat(64)}`, validation_net_result_cents: null },
  ],
  sample: { schedule_days: 30, trades: 30 },
  subwindows: [
    {
      from_utc: '2026-01-01T00:00:00.000Z',
      net_result_cents: 10,
      to_utc: '2026-01-16T00:00:00.000Z',
    },
    {
      from_utc: '2026-01-16T00:00:00.000Z',
      net_result_cents: -4,
      to_utc: '2026-01-31T00:00:00.000Z',
    },
    {
      from_utc: '2026-01-31T00:00:00.000Z',
      net_result_cents: 1,
      to_utc: '2026-02-17T00:00:00.000Z',
    },
  ],
  variants: { 'cost_scale_1.5': 1, latency_2000: 7 },
};

function filtersResult(
  edit: (value: ResearchCandidateFilters) => void = () => undefined,
): FiltersResult {
  const value = structuredClone(candidate);
  edit(value);
  return { ...structuredClone(fixtures.result), filters: [value], schema_version: '1.1.0' };
}

describe('el encargo y el resultado 1.1.0, con filtros', () => {
  it('pasan el runtime y su JSON Schema, y la 1.0.0 no lleva filtros', () => {
    const cases: [z.ZodType, string, unknown][] = [
      [researchBacktestJobSchema, 'research-backtest-job', filtersJob()],
      [
        researchBacktestJobSchema,
        'research-backtest-job',
        filtersJob((value) => (value.filters = null)),
      ],
      [researchBacktestJobResultSchema, 'research-backtest-job-result', filtersResult()],
      [
        researchBacktestJobResultSchema,
        'research-backtest-job-result',
        { ...fixtures.failed, filters: null, schema_version: '1.1.0' },
      ],
    ];
    for (const [schema, file, value] of cases) {
      expect(schema.parse(value)).toEqual(value);
      expect(exportedValidator(file)(value)).toBe(true);
    }
    const legacy = { ...filtersJob(), schema_version: '1.0.0' };
    expect(researchBacktestJobSchema.safeParse(legacy).success).toBe(false);
    expect(exportedValidator('research-backtest-job')(legacy)).toBe(false);
    const withoutFilters: Record<string, unknown> = { ...filtersJob() };
    delete withoutFilters['filters'];
    expect(rejected(researchBacktestJobSchema, withoutFilters)).toEqual(['filters']);
    // `version` sigue siendo la última clave, y `backtests`, la primera.
    const text = canonicalJson(filtersJob());
    expect(text.startsWith('{"backtests":')).toBe(true);
    expect(text.endsWith(`,"version":"${fixtures.job.version}"}`)).toBe(true);
  });

  it('cada número es un backtest del encargo, y cada finalista tiene su propia validación', () => {
    expect(
      rejected(
        researchBacktestJobSchema,
        filtersJob((value) => (at(value.filters?.candidates ?? [], 0).validation = 5)),
      ),
    ).toEqual(['filters.candidates.0.validation']);
    expect(
      rejected(
        researchBacktestJobSchema,
        filtersJob((value) => {
          const first = at(value.filters?.candidates ?? [], 0);
          value.filters?.candidates.push({ ...first, neighbors: [] });
        }),
      ),
    ).toEqual(['filters.candidates.1.validation']);
    // La validación de entrenamiento, con otra ventana, no tiene esas variantes ni esa vecina.
    expect(
      rejected(
        researchBacktestJobSchema,
        filtersJob((value) => (at(value.filters?.candidates ?? [], 0).validation = 0)),
      ),
    ).toEqual([
      'filters.candidates.0.cost_scale_1.5',
      'filters.candidates.0.latency_2000',
      'filters.candidates.0.neighbors.0',
    ]);
  });

  it('las variantes son la validación con cost_scale de 1,5 y con 2000 ms', () => {
    expect(
      rejected(
        researchBacktestJobSchema,
        filtersJob((value) => {
          const item = at(value.filters?.candidates ?? [], 0);
          item['cost_scale_1.5'] = 3;
          item.latency_2000 = 2;
        }),
      ),
    ).toEqual(['filters.candidates.0.cost_scale_1.5', 'filters.candidates.0.latency_2000']);
    // Una validación con cost_scale de 1,5 no es la validación.
    expect(
      rejected(
        researchBacktestJobSchema,
        filtersJob((value) => (at(value.filters?.candidates ?? [], 0).validation = 2)),
      ),
    ).toEqual(expect.arrayContaining(['filters.candidates.0.validation']));
  });

  it('con una búsqueda de 2000 ms, la variante de latencia es la validación misma', () => {
    const job2000 = (latency: number) =>
      filtersJob((value) => {
        for (const index of [1, 2, 4]) {
          at(value.backtests, index).spec.execution.latency_ms = 2000;
        }
        value.backtests.splice(3, 1);
        const item = at(value.filters?.candidates ?? [], 0);
        item.neighbors = [3];
        item.latency_2000 = latency;
      });
    expect(researchBacktestJobSchema.safeParse(job2000(1)).success).toBe(true);
    expect(rejected(researchBacktestJobSchema, job2000(2))).toEqual([
      'filters.candidates.0.latency_2000',
    ]);
  });

  it('cada vecina es la validación con otra estrategia, una vez', () => {
    expect(
      rejected(
        researchBacktestJobSchema,
        filtersJob((value) => (at(value.filters?.candidates ?? [], 0).neighbors = [4, 4])),
      ),
    ).toEqual(['filters.candidates.0.neighbors']);
    for (const neighbors of [[2], [1]]) {
      expect(
        rejected(
          researchBacktestJobSchema,
          filtersJob((value) => (at(value.filters?.candidates ?? [], 0).neighbors = neighbors)),
        ),
      ).toEqual(['filters.candidates.0.neighbors.0']);
    }
    expect(
      rejected(
        researchBacktestJobSchema,
        filtersJob(
          (value) => (at(value.backtests, 4).spec.window_to_utc = '2026-01-01T17:00:00.000Z'),
        ),
      ),
    ).toEqual(['filters.candidates.0.neighbors.0']);
  });

  it('la familia cuenta al menos sus mediciones, que pueden dar sus sumas', () => {
    expect(
      rejected(
        researchBacktestJobSchema,
        filtersJob((value) => {
          if (value.filters !== null) value.filters.family.n = 99;
        }),
      ),
    ).toEqual(['filters.family']);
    expect(
      rejected(
        researchBacktestJobSchema,
        filtersJob((value) => {
          if (value.filters !== null) value.filters.family.statistics.sum_squares_micros = '1';
        }),
      ),
    ).toEqual(['filters.family']);
    // Con una medición, la suma de cuadrados es el cuadrado de la suma.
    const single = (squares: string) =>
      filtersJob((value) => {
        if (value.filters !== null) {
          value.filters.family.statistics = {
            count: 1,
            sum_micros: '-3',
            sum_squares_micros: squares,
          };
        }
      });
    expect(researchBacktestJobSchema.safeParse(single('9')).success).toBe(true);
    expect(rejected(researchBacktestJobSchema, single('10'))).toEqual(['filters.family']);
  });

  it('el resultado dice los filtros que no pasa, en orden, con sus umbrales', () => {
    expect(researchFailedFilters(candidate)).toEqual([]);
    const failing = filtersResult((value) => {
      value.deflated_sharpe.value = '0.949999';
      value.sample = { schedule_days: 29, trades: 30 };
      value.variants.latency_2000 = 0;
      at(value.neighbors, 1).validation_net_result_cents = 0;
      at(value.subwindows ?? [], 2).net_result_cents = 0;
    });
    const filters = at(failing.filters ?? [], 0);
    expect(researchFailedFilters(filters)).toEqual([
      'costs_and_latency',
      'deflated_sharpe',
      'min_sample',
      'neighbors',
      'subwindows',
    ]);
    expect(rejected(researchBacktestJobResultSchema, failing)).toEqual(['filters.0.failed']);
    filters.failed = researchFailedFilters(filters);
    expect(researchBacktestJobResultSchema.safeParse(failing).success).toBe(true);
    expect(
      researchFailedFilters({
        ...candidate,
        neighbors: [],
        sample: { schedule_days: 30, trades: 29 },
      }),
    ).toEqual(['min_sample', 'neighbors']);
  });

  it('sin la validación no hay muestra, Sharpe, deflactado ni tramos', () => {
    const missing = (edit: (value: ResearchCandidateFilters) => void) =>
      filtersResult((value) => {
        value.sample = null;
        value.daily_sharpe = null;
        value.subwindows = null;
        value.deflated_sharpe.value = null;
        edit(value);
        value.failed = researchFailedFilters(value);
      });
    expect(researchBacktestJobResultSchema.safeParse(missing(() => undefined)).success).toBe(true);
    expect(
      rejected(
        researchBacktestJobResultSchema,
        missing((value) => (value.deflated_sharpe.value = '0.990000')),
      ),
    ).toEqual(['filters.0.sample']);
    expect(
      rejected(
        researchBacktestJobResultSchema,
        filtersResult((value) => {
          if (value.daily_sharpe !== null) value.daily_sharpe.sharpe = null;
        }),
      ),
    ).toEqual(['filters.0.daily_sharpe']);
    // Con N_val = 1, SR₀ = 0 y V_val no hace falta; con más, SR₀ y V_val van juntos.
    const deflated = (edit: (value: ResearchCandidateFilters['deflated_sharpe']) => void) =>
      filtersResult((value) => {
        edit(value.deflated_sharpe);
      });
    expect(
      researchBacktestJobResultSchema.safeParse(
        deflated((value) => {
          value.n = 1;
          value.variance = null;
          value.expected_max = '0.000000';
        }),
      ).success,
    ).toBe(true);
    for (const edit of [
      (value: ResearchCandidateFilters['deflated_sharpe']) => (value.n = 1),
      (value: ResearchCandidateFilters['deflated_sharpe']) => (value.variance = null),
      (value: ResearchCandidateFilters['deflated_sharpe']) => (value.expected_max = null),
    ]) {
      expect(rejected(researchBacktestJobResultSchema, deflated(edit))).toEqual([
        'filters.0.deflated_sharpe',
      ]);
    }
    expect(
      rejected(
        researchBacktestJobResultSchema,
        filtersResult((value) => {
          if (value.daily_sharpe !== null) value.daily_sharpe.days = 29;
        }),
      ),
    ).toEqual(['filters.0.daily_sharpe']);
  });

  it('los tramos van seguidos, los dos primeros con los mismos días', () => {
    expect(
      rejected(
        researchBacktestJobResultSchema,
        filtersResult((value) => {
          at(value.subwindows ?? [], 1).to_utc = '2026-01-30T00:00:00.000Z';
        }),
      ),
    ).toEqual(['filters.0.subwindows']);
    // El último, con los días que sobran: de 0 a 2 más que los otros.
    const last = (to: string) =>
      filtersResult((value) => {
        at(value.subwindows ?? [], 2).to_utc = to;
      });
    expect(
      researchBacktestJobResultSchema.safeParse(last('2026-02-15T00:00:00.000Z')).success,
    ).toBe(true);
    for (const to of ['2026-02-14T00:00:00.000Z', '2026-02-18T00:00:00.000Z']) {
      expect(rejected(researchBacktestJobResultSchema, last(to))).toEqual(['filters.0.subwindows']);
    }
  });

  it('cada finalista es un backtest del resultado, una vez, y un encargo fallido no da filtros', () => {
    expect(
      rejected(
        researchBacktestJobResultSchema,
        filtersResult((value) => (value.backtest_id = `sha256:${'0'.repeat(64)}`)),
      ),
    ).toEqual(['filters.0.backtest_id']);
    expect(
      rejected(
        researchBacktestJobResultSchema,
        filtersResult((value) => (value.neighbors[1] = at(value.neighbors, 0))),
      ),
    ).toEqual(['filters.0.neighbors']);
    expect(
      rejected(researchBacktestJobResultSchema, {
        ...fixtures.failed,
        filters: [candidate],
        schema_version: '1.1.0',
      }),
    ).toEqual(expect.arrayContaining(['filters']));
  });
});
