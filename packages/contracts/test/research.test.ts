import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { Ajv2020 } from 'ajv/dist/2020.js';
import type { FormatsPlugin } from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';

import * as publicContracts from '../src/index.js';
import {
  deriveResearchDatasetSetId,
  deriveResearchSearchId,
  researchCandidateListSchema,
  researchCandidateRowSchema,
  researchDatasetSetSchema,
  researchDocumentSha256,
  RESEARCH_AGENDA_REASONS,
  RESEARCH_SEARCH_REJECTIONS,
  researchEngineDiagnosticSchema,
  researchEngineNoteSchema,
  researchEngineStatusSchema,
  researchSearchSpecSchema,
  researchSearchSummarySchema,
  researchSummaryMismatches,
  researchWeeklyReportSchema,
  type JsonValue,
  type ResearchSearchSpec,
  type ResearchSearchSummary,
} from '../src/index.js';
import { researchEngineNoteStructuralSchema } from '../src/research.js';
import { RESEARCH_ENGINE_ERRORS } from '../src/research.js';

// Los contratos del motor de investigación (ADR-0023 §5, §6 y §10; ADR-0025 §2 y §3; contratos de
// dominio, «Investigación»). Los ejemplos válidos están en un JSON aparte, y sus hashes se
// calcularon fuera de packages/contracts, con Python (`hashlib` y `json.dumps` con `sort_keys` y sin
// espacios, que da el JCS de estos valores, sin decimales binarios).
type Json = Record<string, unknown>;
const fixtures = JSON.parse(
  readFileSync(new URL('./fixtures/research-contracts.json', import.meta.url), 'utf8'),
) as {
  dataset_set: Json;
  dataset_set_id: string;
  diagnostic: Json;
  list: Json;
  list_sha256: string;
  note: Json;
  report: Json;
  report_1_1: Json;
  rows: Json[];
  search_id: string;
  spec: ResearchSearchSpec;
  status: Json;
  summary: ResearchSearchSummary;
  summary_sha256: string;
};

const require = createRequire(import.meta.url);
const addFormats = require('ajv-formats') as FormatsPlugin;
const ajv = new Ajv2020({ allErrors: true, strict: true });
addFormats(ajv);

function exportedValidator(name: string) {
  const url = import.meta.resolve(`@buoh/contracts/json-schema/${name}`);
  return ajv.compile(JSON.parse(readFileSync(fileURLToPath(url), 'utf8')) as object);
}

const clone = <T>(value: T): T => structuredClone(value);

/** Un valor que no puede ser `null` en los ejemplos. */
function defined<T>(value: T | null): T {
  if (value === null) {
    throw new TypeError('Falta el valor.');
  }
  return value;
}

/** El elemento `index` de `list`, que tiene que existir. */
function at<T>(list: readonly T[], index: number): T {
  const item = list[index];
  if (item === undefined) {
    throw new RangeError(`Falta el elemento ${String(index)}.`);
  }
  return item;
}

/** Los caminos de las incidencias con que `schema` rechaza `value`. */
function rejected(schema: z.ZodType, value: unknown): string[] {
  const result = schema.safeParse(value);
  expect(result.success).toBe(false);
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'));
}

/** La especificación de los ejemplos con un cambio hecho por `edit`. */
function spec(edit: (value: ResearchSearchSpec) => void): ResearchSearchSpec {
  const value = clone(fixtures.spec);
  edit(value);
  return value;
}

function summary(edit: (value: ResearchSearchSummary) => void): ResearchSearchSummary {
  const value = clone(fixtures.summary);
  edit(value);
  return value;
}

describe('los ejemplos válidos', () => {
  const cases: [string, z.ZodType, string, unknown][] = [
    ['spec', researchSearchSpecSchema, 'research-search-spec', fixtures.spec],
    ['dataset set', researchDatasetSetSchema, 'research-dataset-set', fixtures.dataset_set],
    ['row', researchCandidateRowSchema, 'research-candidate-row', fixtures.rows[0]],
    ['duplicate', researchCandidateRowSchema, 'research-candidate-row', fixtures.rows[1]],
    ['list', researchCandidateListSchema, 'research-candidate-list', fixtures.list],
    ['summary', researchSearchSummarySchema, 'research-search-summary', fixtures.summary],
    ['status', researchEngineStatusSchema, 'research-engine-status', fixtures.status],
    ['note', researchEngineNoteSchema, 'research-engine-note', fixtures.note],
    [
      'diagnostic',
      researchEngineDiagnosticSchema,
      'research-engine-diagnostic',
      fixtures.diagnostic,
    ],
    ['report', researchWeeklyReportSchema, 'research-weekly-report', fixtures.report],
    ['report 1.1.0', researchWeeklyReportSchema, 'research-weekly-report', fixtures.report_1_1],
  ];

  it.each(cases)(
    '%s pasa el runtime y su JSON Schema, y un campo de más no',
    (_, schema, file, value) => {
      expect(schema.parse(value)).toEqual(value);
      const validate = exportedValidator(file);
      expect(validate(value)).toBe(true);
      expect(validate({ ...(value as Json), extra: 1 })).toBe(false);
      expect(schema.safeParse({ ...(value as Json), extra: 1 }).success).toBe(false);
    },
  );

  it('dan las identidades calculadas fuera del paquete', () => {
    expect(deriveResearchSearchId(fixtures.spec)).toBe(fixtures.search_id);
    expect(deriveResearchDatasetSetId(researchDatasetSetSchema.parse(fixtures.dataset_set))).toBe(
      fixtures.dataset_set_id,
    );
    expect(researchDocumentSha256(fixtures.list as JsonValue)).toBe(fixtures.list_sha256);
    expect(researchDocumentSha256(fixtures.summary as unknown as JsonValue)).toBe(
      fixtures.summary_sha256,
    );
    // Cambiar cualquier campo es otra búsqueda (ADR-0023 §6).
    expect(deriveResearchSearchId(spec((value) => (value.seed = '1')))).not.toBe(
      fixtures.search_id,
    );
  });

  it('el resumen coincide con su especificación', () => {
    expect(researchSummaryMismatches(fixtures.spec, fixtures.summary)).toEqual([]);
  });

  it('no exponen los esquemas estructurales', () => {
    for (const name of [
      'researchSearchSpecStructuralSchema',
      'researchSearchSummaryStructuralSchema',
      'researchCandidateListStructuralSchema',
      'researchWeeklyReportStructuralSchema',
    ]) {
      expect(name in publicContracts, name).toBe(false);
    }
  });
});

describe('ResearchSearchSpec', () => {
  const check = (edit: (value: ResearchSearchSpec) => void) =>
    rejected(researchSearchSpecSchema, spec(edit));

  it('pide un mercado con esos datos y sus temporalidades (ADR-0022 §2)', () => {
    expect(check((value) => (value.market.symbol = 'frxEURUSD'))).toContain('market.data');
    expect(
      check((value) => {
        value.market.data = 'deriv_candles';
        value.series = value.series.slice(0, 2);
      }),
    ).toEqual(['grammar.timeframes']);
    expect(check((value) => (value.grammar.timeframes = ['1m', 'tick']))).toEqual([
      'grammar.timeframes',
    ]);
    expect(check((value) => (value.grammar.timeframes = ['1m', '1m']))).toEqual([
      'grammar.timeframes',
    ]);
  });

  it('recorre los indicadores de la biblioteca con sus rangos', () => {
    expect(check((value) => value.grammar.indicators.reverse())).toEqual(['grammar.indicators']);
    expect(check((value) => (at(value.grammar.indicators, 2).n = { min: 2, max: 3 }))).toEqual([
      'grammar.indicators.2.n',
    ]);
    expect(check((value) => (at(value.grammar.indicators, 3).n = null))).toEqual([
      'grammar.indicators.3.n',
    ]);
    expect(check((value) => (at(value.grammar.indicators, 3).n = { min: 2, max: 101 }))).toEqual([
      'grammar.indicators.3.n',
    ]);
    expect(check((value) => (at(value.grammar.indicators, 4).n = { min: 1, max: 20 }))).toEqual([
      'grammar.indicators.4.n',
    ]);
    expect(check((value) => (at(value.grammar.indicators, 4).n = { min: 30, max: 20 }))).toEqual([
      'grammar.indicators.4.n',
    ]);
    expect(check((value) => (at(value.grammar.indicators, 0).k = null))).toEqual([
      'grammar.indicators.0.k',
    ]);
    expect(check((value) => (at(value.grammar.indicators, 0).k = ['2', '1.5']))).toEqual([
      'grammar.indicators.0.k',
    ]);
    expect(check((value) => (at(value.grammar.indicators, 3).k = ['2']))).toEqual([
      'grammar.indicators.3.k',
    ]);
    expect(check((value) => (value.grammar.operators = ['lt', 'gt']))).toEqual([
      'grammar.operators',
    ]);
  });

  it('acota las constantes como la gramática (ADR-0022 §4)', () => {
    const constants = (items: ResearchSearchSpec['grammar']['constants']) =>
      check((value) => (value.grammar.constants = items));
    expect(constants([{ indicator: 'rsi', min: '10', max: '101' }])).toEqual([
      'grammar.constants.0',
    ]);
    expect(constants([{ indicator: 'hour_utc', min: '-1', max: '5' }])).toEqual([
      'grammar.constants.0',
    ]);
    expect(constants([{ indicator: 'sma', min: '1', max: '5' }])).toEqual(['grammar.constants.0']);
    expect(constants([{ indicator: 'zscore', min: '-2', max: '2' }])).toEqual([
      'grammar.constants.0',
    ]);
    expect(constants([{ indicator: 'rsi', min: '70', max: '30' }])).toEqual([
      'grammar.constants.0',
    ]);
    // Las comparaciones son exactas, en decimal: 0,30000000000000000001 pasa de 0,3.
    expect(
      constants([{ indicator: 'bollinger_pct', min: '0.30000000000000000001', max: '0.3' }]),
    ).toEqual(['grammar.constants.0']);
    expect(
      constants([
        { indicator: 'rsi', min: '10', max: '20' },
        { indicator: 'hour_utc', min: '1', max: '2' },
      ]),
    ).toEqual(['grammar.constants']);
  });

  it('prueba contratos que acepta el mercado, con el stop loss bajo la apuesta (ADR-0022 §5)', () => {
    expect(check((value) => (defined(value.grammar.multiplier).multipliers = [40]))).toEqual([
      'grammar.multiplier.multipliers',
    ]);
    expect(check((value) => (defined(value.grammar.multiplier).multipliers = [100, 50]))).toEqual([
      'grammar.multiplier.multipliers',
    ]);
    expect(
      check((value) => (defined(value.grammar.multiplier).stop_loss = { min: '1', max: '10' })),
    ).toEqual(['grammar.multiplier.stop_loss']);
    expect(
      check(
        (value) => (defined(value.grammar.multiplier).max_duration_ms = { min: 5000, max: 1000 }),
      ),
    ).toEqual(['grammar.multiplier.max_duration_ms']);
    expect(
      check(
        (value) =>
          (defined(value.grammar.callput).durations = [{ duration: 5, duration_unit: 't' }]),
      ),
    ).toEqual(['grammar.callput.durations']);
    expect(check((value) => defined(value.grammar.callput).durations.reverse())).toEqual([
      'grammar.callput.durations',
    ]);
    expect(
      check((value) => {
        value.grammar.multiplier = null;
        value.grammar.callput = null;
      }),
    ).toEqual(['grammar.multiplier']);
    expect(check((value) => (value.grammar.max_drawdown_percent = '50.01'))).toEqual([
      'grammar.max_drawdown_percent',
    ]);
    expect(check((value) => (value.grammar.signal_expiry_ms = { min: 5000, max: 1000 }))).toEqual([
      'grammar.signal_expiry_ms',
    ]);
    expect(check((value) => (value.grammar.sides = ['up', 'down']))).toEqual(['grammar.sides']);
  });

  it('pone las ventanas en orden, sin solaparse y dentro de la serie (ADR-0023 §6)', () => {
    expect(
      check((value) => (value.windows.validation.from_utc = '2026-08-02T23:59:59.999Z')),
    ).toEqual(['windows']);
    expect(check((value) => (value.windows.train.from_utc = '2025-11-30T23:59:59.999Z'))).toEqual([
      'windows',
    ]);
    expect(
      check((value) => (value.windows.validation.to_utc = '2026-11-23T00:00:00.001Z')),
    ).toEqual(['windows']);
    expect(check((value) => (value.windows.train.to_utc = value.windows.train.from_utc))).toContain(
      'windows.train',
    );
    // Las dos ventanas pueden tocarse, y la serie puede empezar antes, con el arranque.
    expect(researchSearchSpecSchema.safeParse(fixtures.spec).success).toBe(true);
  });

  it('lleva la serie del mercado y sus controles, por su papel (ADR-0023 §6)', () => {
    expect(check((value) => (value.series = value.series.slice(0, 2)))).toEqual(['series']);
    expect(check((value) => value.series.reverse())).toContain('series');
    expect(check((value) => (at(value.series, 2).symbol = 'frxXAUUSD'))).toEqual([
      'series.2.symbol',
    ]);
    expect(check((value) => (at(value.series, 1).symbol = 'R_100'))).toEqual(['series.1.symbol']);
    expect(check((value) => (at(value.series, 1).sequences = ['frxXAUUSD']))).toEqual([
      'series.1.sequences',
    ]);
    expect(check((value) => at(value.series, 0).sequences.reverse())).toEqual([
      'series.0.sequences',
      'series.1.sequences',
    ]);
    // Una búsqueda de R_100 no lleva el control de R_100.
    const r100 = spec((value) => {
      value.market.symbol = 'R_100';
      defined(value.grammar.multiplier).multipliers = [100];
      defined(value.grammar.callput).durations = [{ duration: 5, duration_unit: 'm' }];
      for (const item of value.series) {
        item.symbol = 'R_100';
      }
    });
    expect(rejected(researchSearchSpecSchema, r100)).toEqual(['series']);
    r100.series = r100.series.slice(0, 2);
    expect(researchSearchSpecSchema.safeParse(r100).success).toBe(true);
  });

  it('fija los métodos, la semilla y los supuestos', () => {
    expect(check((value) => (value.methods.optuna.sampler = 'tpe'))).toEqual([
      'methods.optuna.objectives',
    ]);
    const tpe = spec((value) => {
      value.methods.optuna.sampler = 'tpe';
      value.methods.optuna.objectives = ['daily_sharpe'];
    });
    expect(researchSearchSpecSchema.safeParse(tpe).success).toBe(true);
    expect(check((value) => (value.seed = '18446744073709551616'))).toEqual(['seed']);
    expect(check((value) => (value.seed = '01'))).toEqual(['seed']);
    expect(check((value) => (value.execution.cost_scale = '1.5' as '1'))).toEqual([
      'execution.cost_scale',
    ]);
    expect(check((value) => (value.methods.evolutionary.mutation_rate = '1.5'))).toEqual([
      'methods.evolutionary.mutation_rate',
    ]);
    expect(check((value) => (value.primary_metric = 'sharpe' as 'daily_sharpe'))).toEqual([
      'primary_metric',
    ]);
    expect(check((value) => (at(value.series, 0).validation_finalists = 0))).toEqual([
      'series.0.validation_finalists',
    ]);
  });
});

describe('ResearchDatasetSet', () => {
  it('va por secuencia, con cada dataset una sola vez', () => {
    const set = clone(fixtures.dataset_set) as { series: { dataset_ids: string[] }[] };
    set.series.reverse();
    expect(rejected(researchDatasetSetSchema, set)).toEqual(['series']);
    const repeated = clone(fixtures.dataset_set) as { series: { dataset_ids: string[] }[] };
    at(repeated.series, 1).dataset_ids = [at(at(repeated.series, 0).dataset_ids, 0)];
    expect(rejected(researchDatasetSetSchema, repeated)).toEqual(['series']);
  });
});

describe('ResearchCandidateRow y ResearchCandidateList', () => {
  const row = at(fixtures.rows, 0);
  const duplicate = at(fixtures.rows, 1);

  it('una candidata evaluada tiene su entrenamiento, y una repetida, ninguna medición', () => {
    expect(rejected(researchCandidateRowSchema, { ...row, train: null })).toEqual(['train']);
    expect(rejected(researchCandidateRowSchema, { ...duplicate, train: row['train'] })).toEqual([
      'duplicate_of',
    ]);
    expect(rejected(researchCandidateRowSchema, { ...duplicate, duplicate_of: 8 })).toEqual([
      'duplicate_of',
    ]);
    expect(
      rejected(researchCandidateRowSchema, {
        ...row,
        train: { metric_micros: 1.5, trade_count: 1 },
      }),
    ).toEqual(['train.metric_micros']);
    expect(rejected(researchCandidateRowSchema, { ...row, genome: [] })).toEqual(['genome']);
  });

  it('reparte las filas en partes llenas, desde 0, salvo la última', () => {
    const list = clone(fixtures.list) as { parts: Json[]; row_count: number };
    expect(rejected(researchCandidateListSchema, { ...list, row_count: 50_004 })).toEqual([
      'row_count',
    ]);
    const swapped = clone(list);
    swapped.parts.reverse();
    expect(rejected(researchCandidateListSchema, swapped)).toEqual([
      'parts.0',
      'parts.0',
      'parts.1',
    ]);
    expect(
      researchCandidateListSchema.safeParse({ ...list, row_count: 0, parts: [] }).success,
    ).toBe(true);
    const big = clone(list);
    at(big.parts, 1)['object_bytes'] = 16 * 1024 * 1024 + 1;
    expect(rejected(researchCandidateListSchema, big)).toEqual(['parts.1.object_bytes']);
  });
});

describe('ResearchSearchSummary', () => {
  const check = (edit: (value: ResearchSearchSummary) => void) =>
    rejected(researchSearchSummarySchema, summary(edit));

  it('cuenta una fila por candidata y una medición por cada una (ADR-0025 §3)', () => {
    expect(check((value) => (at(value.series, 0).duplicates = 2))).toEqual([
      'series.0.list.row_count',
    ]);
    expect(check((value) => (at(value.series, 0).statistics.train.count = 50_003))).toEqual([
      'series.0.statistics.train',
    ]);
    expect(check((value) => (at(value.series, 1).statistics.validation.count = 3))).toEqual([
      'series.1.statistics.validation',
    ]);
    expect(
      check((value) => {
        at(value.series, 0).evaluated = { random: 1, evolutionary: 0, optuna: 0 };
        at(value.series, 0).duplicates = 50_002;
        at(value.series, 0).statistics.train.count = 1;
      }),
    ).toContain('series.0.validation_measurements');
  });

  it('pide estadísticos que pueden salir de sus mediciones, en enteros exactos', () => {
    // n · Σx² ≥ (Σx)²: con 2 mediciones que suman 45 000, Σx² no baja de 1 012 500 000.
    expect(
      check(
        (value) => (at(value.series, 0).statistics.validation.sum_squares_micros = '1012499999'),
      ),
    ).toEqual(['series.0.statistics.validation']);
    expect(
      researchSearchSummarySchema.safeParse(
        summary(
          (value) => (at(value.series, 0).statistics.validation.sum_squares_micros = '1012500000'),
        ),
      ).success,
    ).toBe(true);
    expect(
      check((value) => {
        at(value.series, 0).validation_measurements = 0;
        at(value.series, 0).statistics.validation = {
          count: 0,
          sum_micros: '1',
          sum_squares_micros: '1',
        };
        at(value.series, 0).filters = [];
        value.finalists = [];
      }),
    ).toEqual(['series.0.statistics.validation']);
    expect(check((value) => (at(value.series, 0).statistics.train.sum_micros = '-0'))).toEqual([
      'series.0.statistics.train.sum_micros',
    ]);
    expect(
      check((value) => (at(value.series, 0).statistics.train.sum_squares_micros = '-1')),
    ).toEqual(['series.0.statistics.train.sum_squares_micros']);
  });

  it('un documento mal formado da sus errores de forma, nunca una excepción', () => {
    expect(check((value) => (at(value.series, 0).statistics.train.sum_micros = 'abc'))).toEqual([
      'series.0.statistics.train.sum_micros',
    ]);
    expect(
      rejected(
        researchSearchSpecSchema,
        spec((value) => (value.seed = 'abc')),
      ),
    ).toEqual(['seed']);
    expect(
      rejected(
        researchSearchSpecSchema,
        spec((value) => (at(value.grammar.constants, 0).min = 'x')),
      ),
    ).toEqual(['grammar.constants.0.min']);
  });

  it('nombra las series y sus controles en orden, y las listas en un mismo prefijo', () => {
    expect(check((value) => value.series.reverse())).toContain('series');
    expect(check((value) => (at(value.series, 0).control = 'approved'))).toEqual([
      'series.0.control',
    ]);
    expect(check((value) => (at(value.series, 1).control = null))).toEqual(['series.1.control']);
    expect(check((value) => (at(value.series, 2).list.location = 'temporal'))).toEqual(['series']);
    expect(check((value) => at(value.series, 0).filters.reverse())).toEqual(['series.0.filters']);
    expect(check((value) => (at(at(value.series, 0).filters, 0).passed = 3))).toEqual([
      'series.0.filters',
    ]);
  });

  it('limita las finalistas a las medidas del mercado y la duración a 48 horas', () => {
    expect(check((value) => (at(value.finalists, 0).candidate_number = 50_003))).toEqual([
      'finalists',
    ]);
    expect(
      check((value) =>
        value.finalists.push(
          { candidate_number: 8, strategy_version_id: `sha256:${'9'.repeat(64)}` },
          { candidate_number: 9, strategy_version_id: `sha256:${'9'.repeat(64)}` },
        ),
      ),
    ).toEqual(['finalists']);
    expect(
      check((value) => (value.finalists = [at(value.finalists, 0), at(value.finalists, 0)])),
    ).toEqual(['finalists']);
    expect(check((value) => (value.finished_at_utc = '2026-11-25T01:00:00.001Z'))).toEqual([
      'finished_at_utc',
    ]);
    expect(check((value) => (value.finished_at_utc = '2026-11-23T00:59:59.999Z'))).toEqual([
      'finished_at_utc',
    ]);
    expect(check((value) => (value.pbo = '1.000001'))).toEqual(['pbo']);
    expect(check((value) => value.environment.packages.reverse())).toEqual([
      'environment.packages',
    ]);
  });

  it('se compara con su especificación', () => {
    expect(
      researchSummaryMismatches(
        fixtures.spec,
        summary((value) => (value.search_id = `sha256:${'0'.repeat(64)}`)),
      ),
    ).toEqual(['El resumen es de otra búsqueda.']);
    // Medir más de lo registrado no es un error: la familia cuenta el mayor (ADR-0025 §3).
    const fewer = spec((value) => (at(value.series, 1).validation_finalists = 1));
    expect(
      researchSummaryMismatches(
        fewer,
        summary((value) => (value.search_id = deriveResearchSearchId(fewer))),
      ),
    ).toEqual([]);
    expect(
      researchSummaryMismatches(
        fixtures.spec,
        summary((value) => (value.series = value.series.slice(0, 2))),
      ),
    ).toEqual(['El resumen no tiene las series de su especificación.']);
    expect(
      researchSummaryMismatches(
        fixtures.spec,
        summary((value) => (value.environment.engine_version = '1.0.1')),
      ),
    ).toEqual(['El resumen es de otra versión del motor.']);
  });
});

describe('ResearchEngineStatus', () => {
  const status = (changes: Json) => ({ ...clone(fixtures.status), ...changes });

  it('no cuenta nada posterior a su hora, y cada actualización con lo que le toca', () => {
    expect(
      rejected(
        researchEngineStatusSchema,
        status({ last_checkpoint_utc: '2026-11-24T12:00:00.001Z' }),
      ),
    ).toEqual(['last_checkpoint_utc']);
    const update = (changes: Json) =>
      status({ last_update: { ...(fixtures.status['last_update'] as Json), ...changes } });
    expect(rejected(researchEngineStatusSchema, update({ result: 'installed' }))).toEqual([
      'last_update.commit',
    ]);
    expect(
      researchEngineStatusSchema.safeParse(update({ result: 'installed', commit: 'a'.repeat(40) }))
        .success,
    ).toBe(true);
    expect(rejected(researchEngineStatusSchema, update({ result: 'rejected' }))).toEqual([
      'last_update.code',
    ]);
    expect(rejected(researchEngineStatusSchema, update({ code: 'not_merged_by_owner' }))).toEqual([
      'last_update.code',
    ]);
    // Cada resultado, con un código de su clase (ADR-0023 §9).
    expect(
      researchEngineStatusSchema.safeParse(
        update({ result: 'rejected', code: 'not_merged_by_owner' }),
      ).success,
    ).toBe(true);
    expect(
      researchEngineStatusSchema.safeParse(update({ result: 'failed', code: 'tests_failed' }))
        .success,
    ).toBe(true);
    expect(
      rejected(
        researchEngineStatusSchema,
        update({ result: 'rejected', code: 'github_unavailable' }),
      ),
    ).toEqual(['last_update.code']);
    expect(
      rejected(
        researchEngineStatusSchema,
        update({ result: 'failed', code: 'not_merged_by_owner' }),
      ),
    ).toEqual(['last_update.code']);
    expect(
      rejected(researchEngineStatusSchema, update({ result: 'failed', code: 'disk_full' })),
    ).toEqual(['last_update.code']);
    expect(
      rejected(researchEngineStatusSchema, status({ disk: { used_bytes: 2, total_bytes: 1 } })),
    ).toEqual(['disk']);
  });

  it('da los errores por su código, nunca un mensaje', () => {
    const error = (code: string) =>
      status({ errors: [{ code, count: 1, last_at_utc: '2026-11-24T03:10:00.000Z' }] });
    expect(researchEngineStatusSchema.safeParse(error('api_unavailable')).success).toBe(true);
    for (const code of ['La API no responde', 'API_UNAVAILABLE', 'token=abc', '']) {
      expect(researchEngineStatusSchema.safeParse(error(code)).success, code).toBe(false);
    }
  });
});

describe('ResearchEngineNote', () => {
  // Las reglas de ADR-0027 §2 y §1 (puntos 2, 3, 5, 6 y 7), sobre el ejemplo, escrito desde la ADR:
  // una nota de las 12:00, con la búsqueda en la etapa de Optuna de su mercado.
  const note = (changes: Json) => ({ ...clone(fixtures.note), ...changes });
  const search = (changes: Json) =>
    note({ search: { ...(fixtures.note['search'] as Json), ...changes } });
  const phase = (name: string, role: string | null, at: string) => ({
    phase: name,
    role,
    started_at_utc: at,
  });
  const phases = defined((fixtures.note['search'] as { phases: Json[] } | null)?.phases ?? null);
  const agenda = (edit: (list: Json[]) => void) => {
    const list = clone(fixtures.note['agenda'] as Json[]);
    edit(list);
    return note({ agenda: list });
  };
  const sample = (at: string) => ({
    at_utc: at,
    candidates: 1,
    anon_bytes: 1,
    disk_used_bytes: 1,
  });

  it('cuenta los errores de la última hora, y solo esos', () => {
    const error = (at: string) =>
      note({ errors: [{ code: 'internal', count: 1, last_at_utc: at }] });
    expect(researchEngineNoteSchema.safeParse(error('2026-11-24T11:00:00.001Z')).success).toBe(
      true,
    );
    expect(rejected(researchEngineNoteSchema, error('2026-11-24T11:00:00.000Z'))).toEqual([
      'errors',
    ]);
    expect(rejected(researchEngineNoteSchema, error('2026-11-24T12:00:00.001Z'))).toEqual([
      'errors',
    ]);
    for (const code of ['La API no responde', 'token=abc']) {
      expect(
        researchEngineNoteSchema.safeParse(
          note({ errors: [{ code, count: 1, last_at_utc: '2026-11-24T11:30:00.000Z' }] }),
        ).success,
      ).toBe(false);
    }
  });

  it('lleva el último aviso del proceso principal y un plazo posterior para el siguiente', () => {
    const main = (last: string, next: string) =>
      note({ main: { last_at_utc: last, next_by_utc: next } });
    // Un plazo largo, anunciado antes de un tramo que no puede avisar cada minuto (ADR-0027 §2).
    expect(
      researchEngineNoteSchema.safeParse(
        main('2026-11-24T11:00:00.000Z', '2026-11-24T14:00:00.000Z'),
      ).success,
    ).toBe(true);
    expect(
      rejected(
        researchEngineNoteSchema,
        main('2026-11-24T11:00:00.000Z', '2026-11-24T11:00:00.000Z'),
      ),
    ).toEqual(['main.next_by_utc']);
    expect(
      rejected(
        researchEngineNoteSchema,
        main('2026-11-24T12:00:00.001Z', '2026-11-24T12:01:00.000Z'),
      ),
    ).toEqual(['main.last_at_utc']);
    // Como mucho el tope de una búsqueda, 48 horas, para que un plazo no esconda un cuelgue.
    expect(
      researchEngineNoteSchema.safeParse(
        main('2026-11-24T11:00:00.000Z', '2026-11-26T11:00:00.000Z'),
      ).success,
    ).toBe(true);
    expect(
      rejected(
        researchEngineNoteSchema,
        main('2026-11-24T11:00:00.000Z', '2026-11-26T11:00:00.001Z'),
      ),
    ).toEqual(['main.next_by_utc']);
  });

  it('cumple las reglas de la 1.0.0 en los campos que comparte', () => {
    expect(
      rejected(researchEngineNoteSchema, note({ disk: { used_bytes: 2, total_bytes: 1 } })),
    ).toEqual(['disk', 'hourly']);
    expect(
      rejected(
        researchEngineNoteSchema,
        note({
          last_update: { ...(fixtures.note['last_update'] as Json), result: 'installed' },
        }),
      ),
    ).toEqual(['last_update.commit']);
    expect(
      rejected(researchEngineNoteSchema, note({ last_checkpoint_utc: '2026-11-24T12:00:00.001Z' })),
    ).toEqual(['last_checkpoint_utc']);
    const errors = [
      { code: 'internal', count: 1, last_at_utc: '2026-11-24T11:30:00.000Z' },
      { code: 'api_unavailable', count: 1, last_at_utc: '2026-11-24T11:30:00.000Z' },
    ];
    expect(rejected(researchEngineNoteSchema, note({ errors }))).toEqual(['errors']);
    const excluded = fixtures.note['excluded_datasets'] as Json[];
    expect(
      rejected(researchEngineNoteSchema, note({ excluded_datasets: [...excluded, ...excluded] })),
    ).toEqual(['excluded_datasets']);
  });

  it('la confirmación en ticks va después del resumen, en lugar de la repetición o después de ella (ADR-0033 §8)', () => {
    const summarized = [
      ...phases,
      phase('validation', 'market', '2026-11-24T11:00:00.000Z'),
      phase('random', 'shuffled', '2026-11-24T11:10:00.000Z'),
      phase('validation', 'shuffled', '2026-11-24T11:20:00.000Z'),
      phase('summary', null, '2026-11-24T11:30:00.000Z'),
    ];
    const confirmation = phase('confirmation', null, '2026-11-24T11:50:00.000Z');
    const replay = phase('replay', null, '2026-11-24T11:40:00.000Z');
    // Una búsqueda del oro en velas desde el PR 4: la confirmación en lugar de la repetición.
    expect(
      researchEngineNoteSchema.safeParse(search({ phases: [...summarized, confirmation] })).success,
    ).toBe(true);
    // Una resumida antes del PR 4, que ya repitió en velas.
    expect(
      researchEngineNoteSchema.safeParse(search({ phases: [...summarized, replay, confirmation] }))
        .success,
    ).toBe(true);
    expect(
      rejected(
        researchEngineNoteSchema,
        search({
          phases: [
            ...summarized,
            { ...confirmation, started_at_utc: '2026-11-24T11:35:00.000Z' },
            replay,
          ],
        }),
      ),
    ).toEqual(['search.phases.11']);
    expect(
      rejected(
        researchEngineNoteSchema,
        search({ phases: [...summarized, { ...confirmation, role: 'market' }] }),
      ),
    ).toEqual(['search.phases.10']);
    // La lista más larga: las tres de la búsqueda, las cuatro de tres series, y las tres del final.
    const longest = [
      phase('registration', null, '2026-11-23T00:59:00.000Z'),
      ...['data', 'study'].map((name) => phase(name, null, '2026-11-23T01:00:00.000Z')),
      ...['market', 'shuffled', 'r_100'].flatMap((role) =>
        ['random', 'evolutionary', 'optuna', 'validation'].map((name) =>
          phase(name, role, '2026-11-23T02:00:00.000Z'),
        ),
      ),
      ...['summary', 'replay', 'confirmation'].map((name) =>
        phase(name, null, '2026-11-23T03:00:00.000Z'),
      ),
    ];
    const series = [
      ...(fixtures.note['search'] as { series: Json[] }).series,
      { role: 'r_100', budget: 1, candidates_evaluated: 0 },
    ];
    expect(longest).toHaveLength(18);
    expect(researchEngineNoteSchema.safeParse(search({ phases: longest, series })).success).toBe(
      true,
    );
    // El tope es también el del JSON Schema, sin las reglas de orden, que ya rechazan una fase repetida.
    const tooLong = search({ phases: [...longest, at(longest, 17)], series });
    expect(researchEngineNoteStructuralSchema.safeParse(tooLong).success).toBe(false);
    expect(
      researchEngineNoteStructuralSchema.safeParse(search({ phases: longest, series })).success,
    ).toBe(true);
  });

  it('da las fases en el orden del motor, cada una de su serie', () => {
    const market = phases.slice(0, 3);
    const full = [
      ...phases,
      phase('validation', 'market', '2026-11-24T11:00:00.000Z'),
      phase('random', 'shuffled', '2026-11-24T11:10:00.000Z'),
      phase('validation', 'shuffled', '2026-11-24T11:20:00.000Z'),
      phase('summary', null, '2026-11-24T11:30:00.000Z'),
      phase('replay', null, '2026-11-24T11:40:00.000Z'),
    ];
    expect(researchEngineNoteSchema.safeParse(search({ phases: full })).success).toBe(true);
    // Tras un reinicio, el motor puede empezar a contar las fases en la que sigue.
    expect(researchEngineNoteSchema.safeParse(search({ phases: phases.slice(4) })).success).toBe(
      true,
    );
    expect(
      rejected(
        researchEngineNoteSchema,
        search({ phases: [...market, at(phases, 4), at(phases, 3)] }),
      ),
    ).toEqual(['search.phases.4', 'search.phases.4.started_at_utc']);
    expect(
      rejected(
        researchEngineNoteSchema,
        search({ phases: [...market, phase('random', null, '2026-11-23T02:00:00.000Z')] }),
      ),
    ).toEqual(['search.phases.3']);
    expect(
      rejected(
        researchEngineNoteSchema,
        search({ phases: [...market, phase('random', 'r_100', '2026-11-23T02:00:00.000Z')] }),
      ),
    ).toEqual(['search.phases.3']);
    expect(
      rejected(
        researchEngineNoteSchema,
        search({ phases: [phase('study', 'market', '2026-11-23T02:00:00.000Z')] }),
      ),
    ).toEqual(['search.phases.0']);
    expect(
      rejected(
        researchEngineNoteSchema,
        search({ phases: [...phases, phase('optuna', 'market', '2026-11-24T11:00:00.000Z')] }),
      ),
    ).toEqual(['search.phases.6']);
    // La serie de control va después del mercado, también su azar después de la validación.
    expect(
      rejected(
        researchEngineNoteSchema,
        search({
          phases: [
            phase('random', 'shuffled', '2026-11-23T02:00:00.000Z'),
            phase('random', 'market', '2026-11-23T03:00:00.000Z'),
          ],
        }),
      ),
    ).toEqual(['search.phases.1']);
    // El registro va antes de la hora desde la que cuenta el tope (`service.py`).
    expect(
      researchEngineNoteSchema.safeParse(
        search({ phases: [phase('registration', null, '2026-11-23T00:59:59.999Z')] }),
      ).success,
    ).toBe(true);
    expect(
      rejected(
        researchEngineNoteSchema,
        search({
          phases: [
            phase('registration', null, '2026-11-23T01:00:00.000Z'),
            phase('data', null, '2026-11-23T00:59:59.999Z'),
          ],
        }),
      ),
    ).toEqual(['search.phases.1.started_at_utc']);
    expect(
      rejected(
        researchEngineNoteSchema,
        search({ phases: [phase('registration', null, '2026-11-24T12:00:00.001Z')] }),
      ),
    ).toEqual(['search.phases.0.started_at_utc']);
    // Solo el registro va antes de la búsqueda; las demás, a su hora o después.
    expect(
      researchEngineNoteSchema.safeParse(
        search({ phases: [phase('data', null, '2026-11-23T01:00:00.000Z')] }),
      ).success,
    ).toBe(true);
    expect(
      rejected(
        researchEngineNoteSchema,
        search({ phases: [phase('data', null, '2026-11-23T00:59:59.999Z')] }),
      ),
    ).toEqual(['search.phases.0.started_at_utc']);
    expect(
      rejected(
        researchEngineNoteSchema,
        search({ started_at_utc: '2026-11-24T12:00:00.001Z', phases: [] }),
      ),
    ).toEqual(['search.phases']);
    expect(
      rejected(
        researchEngineNoteSchema,
        search({
          started_at_utc: '2026-11-24T12:00:00.001Z',
          phases: [phase('registration', null, '2026-11-24T11:00:00.000Z')],
        }),
      ),
    ).toEqual(['search.started_at_utc']);
  });

  it('da las series como una especificación: mercado, barajada y, si hay, R_100', () => {
    const series = (roles: string[]) =>
      search({ series: roles.map((role) => ({ role, budget: 10, candidates_evaluated: 0 })) });
    expect(
      researchEngineNoteSchema.safeParse(series(['market', 'shuffled', 'r_100'])).success,
    ).toBe(true);
    expect(rejected(researchEngineNoteSchema, series(['shuffled', 'market']))).toEqual([
      'search.series',
    ]);
    for (const roles of [
      ['market', 'market'],
      ['market', 'r_100'],
      ['market', 'r_100', 'shuffled'],
    ]) {
      expect(rejected(researchEngineNoteSchema, series(roles)), roles.join()).toEqual([
        'search.series',
      ]);
    }
    expect(rejected(researchEngineNoteSchema, series(['market']))).toEqual(['search.series']);
  });

  it('da la agenda con una entrada corriendo y otra siguiente como mucho, y el motivo de las que esperan', () => {
    expect(
      researchEngineNoteSchema.safeParse(
        agenda((list) => {
          at(list, 1)['state'] = 'next';
          at(list, 1)['reason'] = null;
        }),
      ).success,
    ).toBe(true);
    expect(
      rejected(
        researchEngineNoteSchema,
        agenda((list) => (at(list, 1)['reason'] = null)),
      ),
    ).toEqual(['agenda.1.reason']);
    expect(
      rejected(
        researchEngineNoteSchema,
        agenda((list) => (at(list, 0)['reason'] = 'queued')),
      ),
    ).toEqual(['agenda.0.reason']);
    expect(
      rejected(
        researchEngineNoteSchema,
        agenda((list) => {
          at(list, 2)['state'] = 'running';
          at(list, 2)['search_id'] = at(list, 0)['search_id'];
        }),
      ),
    ).toEqual(['agenda']);
    expect(
      rejected(
        researchEngineNoteSchema,
        agenda((list) => {
          for (const index of [1, 2]) {
            at(list, index)['state'] = 'next';
            at(list, index)['reason'] = null;
          }
        }),
      ),
    ).toEqual(['agenda']);
    // La entrada que corre es la búsqueda en curso.
    expect(
      rejected(
        researchEngineNoteSchema,
        agenda((list) => (at(list, 0)['search_id'] = null)),
      ),
    ).toEqual(['agenda.0.search_id']);
    expect(
      rejected(
        researchEngineNoteSchema,
        agenda((list) => (at(list, 2)['search_id'] = null)),
      ),
    ).toEqual(['agenda.2.search_id']);
    expect(rejected(researchEngineNoteSchema, note({ search: null }))).toEqual([
      'agenda.0.search_id',
    ]);
    expect(
      rejected(
        researchEngineNoteSchema,
        note({
          search: null,
          agenda: [{ name: 'r-100-movil', state: 'running', reason: null, search_id: null }],
        }),
      ),
    ).toEqual(['agenda.0.search_id']);
    expect(
      rejected(
        researchEngineNoteSchema,
        agenda((list) => (at(list, 2)['name'] = at(list, 0)['name'])),
      ),
    ).toEqual(['agenda']);
    expect(
      rejected(
        researchEngineNoteSchema,
        agenda((list) => (at(list, 1)['reason'] = 'La API dice no')),
      ),
    ).toEqual(['agenda.1.reason']);
  });

  it('acepta como motivo cada rechazo de la API a un registro y cada error del motor', () => {
    for (const reason of [...RESEARCH_SEARCH_REJECTIONS, ...RESEARCH_ENGINE_ERRORS]) {
      expect(RESEARCH_AGENDA_REASONS).toContain(reason);
    }
  });

  it('da las muestras de cada hora de las últimas 48, en orden', () => {
    const hourly = (list: Json[]) => note({ hourly: list });
    expect(
      researchEngineNoteSchema.safeParse(
        hourly([sample('2026-11-22T12:00:00.001Z'), sample('2026-11-24T12:00:00.000Z')]),
      ).success,
    ).toBe(true);
    expect(
      rejected(researchEngineNoteSchema, hourly([sample('2026-11-22T12:00:00.000Z')])),
    ).toEqual(['hourly']);
    expect(
      rejected(researchEngineNoteSchema, hourly([sample('2026-11-24T12:00:00.001Z')])),
    ).toEqual(['hourly']);
    expect(
      rejected(
        researchEngineNoteSchema,
        hourly([sample('2026-11-24T11:00:00.000Z'), sample('2026-11-24T11:00:00.000Z')]),
      ),
    ).toEqual(['hourly']);
    expect(
      rejected(
        researchEngineNoteSchema,
        hourly([sample('2026-11-24T10:00:00.001Z'), sample('2026-11-24T11:00:00.000Z')]),
      ),
    ).toEqual(['hourly']);
    expect(
      rejected(
        researchEngineNoteSchema,
        hourly([{ ...sample('2026-11-24T11:00:00.000Z'), disk_used_bytes: 75000000001 }]),
      ),
    ).toEqual(['hourly']);
    expect(
      rejected(
        researchEngineNoteSchema,
        hourly(
          Array.from({ length: 49 }, (_, minute) =>
            sample(
              new Date(Date.parse('2026-11-24T11:12:00.000Z') + minute * 60_000).toISOString(),
            ),
          ),
        ),
      ),
    ).toEqual(['hourly']);
  });
});

describe('ResearchEngineDiagnostic', () => {
  const diagnostic = (changes: Json) => ({ ...clone(fixtures.diagnostic), ...changes });
  const units = (edit: (list: Json[]) => void) => {
    const list = clone(fixtures.diagnostic['units'] as Json[]);
    edit(list);
    return diagnostic({ units: list });
  };
  const versions = (changes: Json) =>
    diagnostic({ versions: { ...(fixtures.diagnostic['versions'] as Json), ...changes } });
  const a = 'a'.repeat(40);
  const b = 'b'.repeat(40);

  it('la versión actual es la última de las instaladas, sin repetir, y sin ninguna, null', () => {
    expect(rejected(researchEngineDiagnosticSchema, versions({ current: a }))).toEqual([
      'versions.current',
    ]);
    expect(rejected(researchEngineDiagnosticSchema, versions({ current: null }))).toEqual([
      'versions.current',
    ]);
    expect(rejected(researchEngineDiagnosticSchema, versions({ installed: [] }))).toEqual([
      'versions.current',
    ]);
    expect(
      researchEngineDiagnosticSchema.safeParse(versions({ current: null, installed: [] })).success,
    ).toBe(true);
    expect(rejected(researchEngineDiagnosticSchema, versions({ installed: [b, a, b] }))).toEqual([
      'versions.installed',
    ]);
    expect(rejected(researchEngineDiagnosticSchema, versions({ in_use: [b, a] }))).toEqual([
      'versions.in_use',
    ]);
    expect(rejected(researchEngineDiagnosticSchema, versions({ in_use: [a, a] }))).toEqual([
      'versions.in_use',
    ]);
  });

  it('lleva cada unidad de RESEARCH_VPS_UNITS, en su orden, y solo un servicio su salida', () => {
    expect(
      rejected(
        researchEngineDiagnosticSchema,
        units((list) => {
          const [first, second] = list.splice(0, 2);
          list.unshift(defined(second ?? null), defined(first ?? null));
        }),
      ),
    ).toEqual(['units.0.unit', 'units.1.unit']);
    expect(
      rejected(
        researchEngineDiagnosticSchema,
        units((list) => list.pop()),
      ),
    ).toEqual(['units']);
    expect(
      rejected(
        researchEngineDiagnosticSchema,
        units((list) => (at(list, 0)['restarts'] = 0)),
      ),
    ).toEqual(['units.0.restarts']);
    expect(
      rejected(
        researchEngineDiagnosticSchema,
        units((list) => (at(list, 3)['memory_bytes'] = 1)),
      ),
    ).toEqual(['units.3.memory_bytes']);
    expect(
      rejected(
        researchEngineDiagnosticSchema,
        units((list) => (at(list, 5)['exit_status'] = null)),
      ),
    ).toEqual(['units.5']);
    expect(
      researchEngineDiagnosticSchema.safeParse(
        units((list) => (at(list, 5)['memory_bytes'] = null)),
      ).success,
    ).toBe(true);
    expect(
      rejected(
        researchEngineDiagnosticSchema,
        units((list) => (at(list, 5)['exit_status'] = 256)),
      ),
    ).toEqual(['units.5.exit_status']);
  });

  it('solo admite los valores de systemd de sus listas, nunca un mensaje', () => {
    for (const [field, value] of [
      ['active_state', 'running'],
      ['result', 'Main process exited, code=exited'],
      ['load_state', ''],
      ['unit', 'ssh.service'],
    ] as const) {
      expect(
        rejected(
          researchEngineDiagnosticSchema,
          units((list) => (at(list, 5)[field] = value)),
        ),
        field,
      ).toEqual([`units.5.${field}`]);
    }
  });

  it('da cada sonda de ADR-0023 §13 con un código de su lista', () => {
    const probes = (changes: Json) =>
      diagnostic({ probes: { ...(fixtures.diagnostic['probes'] as Json), ...changes } });
    expect(
      researchEngineDiagnosticSchema.safeParse(
        probes({ capture_delete: 'accepted', permanent_rewrite: 'no_object' }),
      ).success,
    ).toBe(true);
    expect(rejected(researchEngineDiagnosticSchema, probes({ capture_delete: '403' }))).toEqual([
      'probes.capture_delete',
    ]);
    expect(
      rejected(researchEngineDiagnosticSchema, probes({ permanent_rewrite: 'denied' })),
    ).toEqual(['probes.permanent_rewrite']);
    expect(rejected(researchEngineDiagnosticSchema, diagnostic({ probes: undefined }))).toEqual([
      'probes',
    ]);
  });

  it('no cuenta nada posterior a su hora, y cada actualización con lo que le toca', () => {
    expect(
      rejected(
        researchEngineDiagnosticSchema,
        units((list) => (at(list, 2)['since_utc'] = '2026-11-24T12:00:00.001Z')),
      ),
    ).toEqual(['units.2.since_utc']);
    const update = (changes: Json) =>
      diagnostic({ last_update: { ...(fixtures.diagnostic['last_update'] as Json), ...changes } });
    expect(
      rejected(
        researchEngineDiagnosticSchema,
        update({ checked_at_utc: '2026-11-24T12:00:00.001Z' }),
      ),
    ).toEqual(['last_update']);
    expect(
      rejected(researchEngineDiagnosticSchema, update({ code: 'not_merged_by_owner' })),
    ).toEqual(['last_update.code']);
    expect(rejected(researchEngineDiagnosticSchema, update({ commit: a }))).toEqual([
      'last_update.commit',
    ]);
    expect(
      rejected(
        researchEngineDiagnosticSchema,
        diagnostic({ disk: { used_bytes: 2, total_bytes: 1 } }),
      ),
    ).toEqual(['disk']);
    expect(
      rejected(
        researchEngineDiagnosticSchema,
        diagnostic({ memory: { available_bytes: 2, total_bytes: 1 } }),
      ),
    ).toEqual(['memory']);
  });
});

describe('ResearchWeeklyReport', () => {
  const report = (changes: Json) => ({ ...clone(fixtures.report), ...changes });

  it('va de un lunes a las 00:00 UTC al siguiente', () => {
    for (const week of [
      { from_utc: '2026-11-17T00:00:00.000Z', to_utc: '2026-11-24T00:00:00.000Z' },
      { from_utc: '2026-11-16T00:00:00.001Z', to_utc: '2026-11-23T00:00:00.001Z' },
      { from_utc: '2026-11-16T00:00:00.000Z', to_utc: '2026-11-30T00:00:00.000Z' },
    ]) {
      expect(rejected(researchWeeklyReportSchema, report({ week })), week.from_utc).toEqual([
        'week',
      ]);
    }
  });

  it('solo propone de R_100 o del oro en ticks, y de los demás informa', () => {
    const proposals = fixtures.report['proposals'] as Json[];
    expect(rejected(researchWeeklyReportSchema, report({ not_live_findings: proposals }))).toEqual([
      'not_live_findings.0',
    ]);
    const other = { ...at(proposals, 0), search_id: `sha256:${'9'.repeat(64)}` };
    expect(rejected(researchWeeklyReportSchema, report({ proposals: [other] }))).toEqual([
      'proposals.0',
    ]);
    expect(
      researchWeeklyReportSchema.safeParse(report({ proposals: [], not_live_findings: [other] }))
        .success,
    ).toBe(true);
  });

  it('cuenta los controles con la regla de 4 de 20 (ADR-0025 §4)', () => {
    // Sin propuestas, que no puede haber con los controles fallando.
    const controls = (approved: number, failing: boolean) =>
      report({
        controls: { engine_version: '1.0.0', considered: 20, approved, failing },
        proposals: [],
      });
    expect(researchWeeklyReportSchema.safeParse(controls(3, false)).success).toBe(true);
    expect(researchWeeklyReportSchema.safeParse(controls(4, true)).success).toBe(true);
    expect(rejected(researchWeeklyReportSchema, controls(4, false))).toEqual(['controls']);
    expect(rejected(researchWeeklyReportSchema, controls(3, true))).toEqual(['controls']);
  });

  it('suma las candidatas de sus búsquedas y da cada una con sus controles', () => {
    expect(rejected(researchWeeklyReportSchema, report({ candidates_evaluated: 1 }))).toEqual([
      'candidates_evaluated',
    ]);
    const searches = clone(fixtures.report['searches'] as Json[]);
    at(searches, 1)['summary_sha256'] = 'a'.repeat(64);
    expect(rejected(researchWeeklyReportSchema, report({ searches }))).toEqual([
      'searches.1.summary_sha256',
    ]);
    const controls = clone(fixtures.report['searches'] as Json[]);
    at(controls, 0)['controls'] = [{ role: 'shuffled', result: 'approved' }];
    expect(rejected(researchWeeklyReportSchema, report({ searches: controls }))).toEqual([
      'searches.0.controls',
    ]);
    const patterns = clone(fixtures.report['patterns'] as Json[]);
    at(patterns, 1)['other_symbol'] = 'R_100';
    expect(rejected(researchWeeklyReportSchema, report({ patterns }))).toEqual([
      'patterns.1.other_symbol',
    ]);
  });
});

describe('ResearchWeeklyReport 1.1.0', () => {
  const report = (edit: (value: Json) => void = () => undefined) => {
    const value = clone<Json>(fixtures.report_1_1);
    edit(value);
    return value;
  };
  const list = (value: Json, name: string) => value[name] as Json[];
  const stopped =
    (since: string | null, approved = 0) =>
    (value: Json) => {
      value['controls'] = {
        engine_version: '1.0.0',
        considered: 20,
        approved,
        failing: approved >= 4,
        stopped_since_utc: since,
      };
    };

  it('una versión detenida por sus controles lo sigue diciendo con sus aprobados fuera de los 20', () => {
    expect(rejected(researchWeeklyReportSchema, report(stopped(null, 4)))).toEqual([
      'controls.stopped_since_utc',
    ]);
    // Detenida antes de la congelación, no la pudo pedir; después, sí.
    expect(
      rejected(researchWeeklyReportSchema, report(stopped('2026-11-25T10:00:00.000Z'))),
    ).toEqual(['proposals.0']);
    expect(
      researchWeeklyReportSchema.safeParse(report(stopped('2026-11-25T10:00:00.001Z', 4))).success,
    ).toBe(true);
  });

  it('una diferencia de paridad detiene las congelaciones desde que se supo', () => {
    const mismatch = (found: string, version = '1.0.0') =>
      report((value) => {
        value['engine_versions'] = ['0.9.0', '1.0.0'];
        value['parity_mismatches'] = [{ engine_version: version, found_at_utc: found }];
      });
    for (const found of ['2026-11-24T00:00:00.000Z', '2026-11-25T10:00:00.000Z']) {
      expect(rejected(researchWeeklyReportSchema, mismatch(found))).toEqual(['proposals.0']);
    }
    expect(researchWeeklyReportSchema.safeParse(mismatch('2026-11-25T10:00:00.001Z')).success).toBe(
      true,
    );
    expect(
      researchWeeklyReportSchema.safeParse(mismatch('2026-11-24T00:00:00.000Z', '0.9.0')).success,
    ).toBe(true);
    expect(
      rejected(
        researchWeeklyReportSchema,
        report((value) => {
          value['engine_versions'] = ['0.9.0', '1.0.0'];
          value['parity_mismatches'] = [
            { engine_version: '1.0.0', found_at_utc: '2026-11-29T00:00:00.000Z' },
            { engine_version: '0.9.0', found_at_utc: '2026-11-29T00:00:00.000Z' },
          ];
        }),
      ),
    ).toEqual(['parity_mismatches']);
  });

  it('cada propuesta se congeló en la semana, de una búsqueda con sus filtros', () => {
    for (const frozen of ['2026-11-22T23:59:59.999Z', '2026-11-30T00:00:00.000Z']) {
      expect(
        rejected(
          researchWeeklyReportSchema,
          report((value) => (at(list(value, 'proposals'), 0)['frozen_at_utc'] = frozen)),
        ),
      ).toEqual(['proposals.0.frozen_at_utc']);
    }
    expect(
      rejected(
        researchWeeklyReportSchema,
        report((value) => (at(list(value, 'searches'), 0)['market_filters'] = null)),
      ),
    ).toEqual(['proposals.0']);
    expect(
      rejected(
        researchWeeklyReportSchema,
        report((value) => (at(list(value, 'searches'), 2)['market_filters'] = null)),
      ),
    ).toEqual(['not_live_findings.0']);
  });

  it('los filtros del mercado son de una búsqueda terminada y no cuentan de más', () => {
    const filters = (edit: (search: Json) => void, index = 0) =>
      rejected(
        researchWeeklyReportSchema,
        report((value) => {
          edit(at(list(value, 'searches'), index));
        }),
      );
    expect(
      filters(
        (search) =>
          (search['market_filters'] = clone(
            at(fixtures.report_1_1['searches'] as Json[], 0)['market_filters'] as Json,
          )),
        1,
      ),
    ).toEqual(['searches.1.market_filters']);
    expect(filters((search) => ((search['market_filters'] as Json)['measured'] = 2))).toEqual([
      'searches.0.market_filters',
    ]);
    expect(
      filters((search) => {
        const found = search['market_filters'] as { filters: Json[] };
        found.filters.reverse();
      }),
    ).toEqual(['searches.0.market_filters']);
    expect(
      filters((search) => {
        const found = search['market_filters'] as { measured: number; filters: Json[] };
        at(found.filters, 4)['passed'] = 2;
      }),
    ).toEqual(['searches.0.market_filters']);
  });

  it('no propone ni encuentra más de las que pasan el filtro más estricto', () => {
    const second = { search_id: `sha256:${'a'.repeat(64)}`, candidate_number: 4 };
    expect(
      rejected(
        researchWeeklyReportSchema,
        report((value) => {
          list(value, 'not_live_findings').push({
            ...second,
            strategy_version_id: `sha256:${'6'.repeat(64)}`,
          });
        }),
      ),
    ).toEqual(['searches.2.market_filters']);
  });

  it('una candidata de demostración es la única propuesta de su búsqueda', () => {
    const demonstration = (others: boolean) =>
      report((value) => {
        const proposals = list(value, 'proposals');
        at(proposals, 0)['demonstration'] = true;
        if (others) {
          proposals.push({
            ...at(proposals, 0),
            candidate_number: 8,
            demonstration: false,
            strategy_version_id: `sha256:${'5'.repeat(64)}`,
          });
        }
      });
    expect(researchWeeklyReportSchema.safeParse(demonstration(false)).success).toBe(true);
    expect(rejected(researchWeeklyReportSchema, demonstration(true))).toEqual([
      'proposals.0',
      'proposals.1',
    ]);
  });

  it('cada versión lleva sus campos', () => {
    const search = { ...at(fixtures.report_1_1['searches'] as Json[], 0) };
    delete search['market_filters'];
    expect(
      researchWeeklyReportSchema.safeParse(
        report((value) => {
          list(value, 'searches')[0] = search;
        }),
      ).success,
    ).toBe(false);
    expect(
      researchWeeklyReportSchema.safeParse({ ...clone(fixtures.report), schema_version: '1.1.0' })
        .success,
    ).toBe(false);
    expect(
      researchWeeklyReportSchema.safeParse({
        ...clone(fixtures.report_1_1),
        schema_version: '1.0.0',
      }).success,
    ).toBe(false);
  });
});

describe('los códigos y los papeles, de listas cerradas', () => {
  it('el estado solo admite los códigos de sus listas', () => {
    const status = clone(fixtures.status);
    const withError = (code: string) => ({
      ...status,
      errors: [{ code, count: 1, last_at_utc: '2026-11-24T03:10:00.000Z' }],
    });
    expect(rejected(researchEngineStatusSchema, withError('disk_full'))).toEqual(['errors.0.code']);
    expect(
      rejected(researchEngineStatusSchema, {
        ...status,
        excluded_datasets: [{ dataset_id: `sha256:${'1'.repeat(64)}`, code: 'something_else' }],
      }),
    ).toEqual(['excluded_datasets.0.code']);
  });

  it('cada serie y cada lista llevan el símbolo de su papel, y un control aprueba lo medido', () => {
    expect(
      rejected(
        researchSearchSummarySchema,
        summary((value) => (at(value.series, 1).symbol = 'R_100')),
      ),
    ).toEqual(['series.1.symbol']);
    expect(
      rejected(
        researchSearchSummarySchema,
        summary((value) => (at(value.series, 2).symbol = 'frxXAUUSD')),
      ),
    ).toEqual(['series.2.symbol']);
    expect(
      rejected(
        researchSearchSummarySchema,
        summary((value) => {
          const control = at(value.series, 1);
          control.control = 'approved';
          control.validation_measurements = 0;
          control.statistics.validation = { count: 0, sum_micros: '0', sum_squares_micros: '0' };
        }),
      ),
    ).toEqual(['series.1.control']);
    expect(rejected(researchCandidateListSchema, { ...fixtures.list, role: 'r_100' })).toEqual([
      'symbol',
    ]);
  });

  it('el informe no propone nada con los controles fallando o una diferencia de paridad', () => {
    const report = clone(fixtures.report);
    expect(
      rejected(researchWeeklyReportSchema, { ...report, parity_mismatch_versions: ['1.0.0'] }),
    ).toEqual(['proposals.0']);
    expect(
      rejected(researchWeeklyReportSchema, {
        ...report,
        controls: { engine_version: '1.0.0', considered: 20, approved: 4, failing: true },
      }),
    ).toEqual(['proposals.0']);
    expect(
      rejected(researchWeeklyReportSchema, {
        ...report,
        inconsistent_searches: [fixtures.search_id],
      }),
    ).toEqual(['proposals.0']);
    expect(
      researchWeeklyReportSchema.safeParse({
        ...report,
        parity_mismatch_versions: ['1.0.0'],
        proposals: [],
      }).success,
    ).toBe(true);
    // Una diferencia de paridad de otra versión no detiene las de esta.
    expect(
      researchWeeklyReportSchema.safeParse({
        ...report,
        engine_versions: ['0.9.0', '1.0.0'],
        parity_mismatch_versions: ['0.9.0'],
      }).success,
    ).toBe(true);
    expect(
      rejected(researchWeeklyReportSchema, { ...report, parity_mismatch_versions: ['2.0.0'] }),
    ).toEqual(['engine_versions']);
    const ids = [`sha256:${'2'.repeat(64)}`, `sha256:${'1'.repeat(64)}`];
    expect(rejected(researchWeeklyReportSchema, { ...report, inconsistent_searches: ids })).toEqual(
      ['inconsistent_searches'],
    );
  });
});
