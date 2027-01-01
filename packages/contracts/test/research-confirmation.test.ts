import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { Ajv2020 } from 'ajv/dist/2020.js';
import type { FormatsPlugin } from 'ajv-formats';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';

import * as publicContracts from '../src/index.js';
import {
  deriveCandleVersion,
  deriveResearchConfirmationId,
  deriveStrategyVersionId,
  deriveTickVersion,
  researchConfirmationMismatches,
  researchConfirmationSpecSchema,
  researchConfirmationStatistics,
  researchConfirmationSummaryMismatches,
  researchConfirmationSummarySchema,
  researchDocumentSha256,
  researchSearchSpecSchema,
  TickVersionError,
  tickSequences,
  type JsonValue,
  type ResearchConfirmationSpec,
  type ResearchConfirmationSummary,
  type ResearchSearchSpec,
  type StrategyDefinition,
} from '../src/index.js';

// La confirmación en ticks de ADR-0033 §1 a §4 (PR 3a de su §9). La conversión se comprueba con los
// vectores compartidos con `research/python` (`test-vectors/research-tick-version/v1`), y las
// identidades y los estadísticos de los ejemplos se calcularon fuera de packages/contracts, con
// Python (`hashlib` y `json.dumps` con `sort_keys` y sin espacios, que da el JCS de estos valores,
// sin decimales binarios).
const vectors = new URL('../../../test-vectors/research-tick-version/v1/', import.meta.url);
const readVector = (name: string): Buffer => readFileSync(new URL(name, vectors));

interface ManifestFile {
  bytes: number;
  path: string;
  sha256: string;
}

interface TickVersionCase {
  definition: StrategyDefinition;
  definition_version_id: string;
  expected: StrategyDefinition;
  expected_version_id: string;
  name: string;
}

const manifest = JSON.parse(readVector('manifest.json').toString('utf8')) as {
  files: ManifestFile[];
  vector_id: string;
};
const document = JSON.parse(readVector('versions.json').toString('utf8')) as {
  cases: TickVersionCase[];
  rejected: { definition: unknown; name: string }[];
};

type Json = Record<string, unknown>;
const fixtures = JSON.parse(
  readFileSync(new URL('./fixtures/research-confirmation-contracts.json', import.meta.url), 'utf8'),
) as {
  confirmation_id: string;
  spec: ResearchConfirmationSpec;
  summary: ResearchConfirmationSummary;
  summary_sha256: string;
};
const searchFixtures = JSON.parse(
  readFileSync(new URL('./fixtures/research-contracts.json', import.meta.url), 'utf8'),
) as { spec: ResearchSearchSpec };

const require = createRequire(import.meta.url);
const addFormats = require('ajv-formats') as FormatsPlugin;
const ajv = new Ajv2020({ allErrors: true, strict: true });
addFormats(ajv);

function exportedValidator(name: string) {
  const url = import.meta.resolve(`@buoh/contracts/json-schema/${name}`);
  return ajv.compile(JSON.parse(readFileSync(fileURLToPath(url), 'utf8')) as object);
}

const clone = <T>(value: T): T => structuredClone(value);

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

function spec(edit: (value: ResearchConfirmationSpec) => void): ResearchConfirmationSpec {
  const value = clone(fixtures.spec);
  edit(value);
  return value;
}

function summary(edit: (value: ResearchConfirmationSummary) => void): ResearchConfirmationSummary {
  const value = clone(fixtures.summary);
  edit(value);
  return value;
}

/** La búsqueda del oro en velas de la que sale la confirmación de los ejemplos. */
function candleSearch(): ResearchSearchSpec {
  const value = clone(searchFixtures.spec);
  const sequences = [
    'lotes_cotizaciones',
    'lotes_historia_horarios',
    'lotes_historia_velas',
    'lotes_horarios',
    'lotes_velas',
  ];
  value.market = {
    source: 'deriv_options',
    symbol: 'frxXAUUSD',
    data: 'deriv_candles',
    quality_profile_id: 'deriv_options-lotes-v1-velas',
    quality_profile_sha256: 'cfd28f452e86d54ec22e908a761ff6e53163bdbf1bcd14332941ce326dc3bbec',
  };
  value.grammar.timeframes = ['1m', '5m'];
  value.period = clone(fixtures.spec.period);
  value.windows = clone(fixtures.spec.windows);
  value.series = [
    { role: 'market', symbol: 'frxXAUUSD', sequences, validation_finalists: 3 },
    { role: 'shuffled', symbol: 'frxXAUUSD', sequences, validation_finalists: 3 },
  ];
  value.versions = { engine: '1.1.0', evaluator: '1.0.0' };
  return value;
}

describe('la versión en ticks, con los vectores compartidos', () => {
  // Sin red, reloj real ni azar, como los demás vectores (F1-VECTOR-001): las guardas se ponen
  // después de leer los vectores.
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2099-12-31T23:59:59.999Z'), toFake: ['Date'] });
    vi.spyOn(Math, 'random').mockImplementation(() => {
      throw new Error('Math.random no está permitido en la conversión.');
    });
    vi.stubGlobal('fetch', () => {
      throw new Error('La red no está permitida en la conversión.');
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('los vectores son los de su manifiesto', () => {
    expect(manifest.vector_id).toBe('research-tick-version-v1');
    expect(manifest.files.map((file) => file.path)).toEqual(['versions.json']);
    for (const file of manifest.files) {
      const bytes = readVector(file.path);
      expect(bytes.length).toBe(file.bytes);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(file.sha256);
    }
  });

  it('cubren cada temporalidad y cada tipo de contrato de las búsquedas del oro en velas', () => {
    const seen = new Set(
      document.cases.map(
        (item) => `${item.definition.market.timeframe}:${item.definition.contract.contract_type}`,
      ),
    );
    const expected = ['1m', '5m', '15m'].flatMap((timeframe) =>
      ['MULTUP', 'MULTDOWN', 'CALL', 'PUT'].map((kind) => `${timeframe}:${kind}`),
    );
    expect([...seen].sort()).toEqual(expected.sort());
  });

  it.each(document.cases.map((item) => [item.name, item] as const))(
    '%s: da la versión en ticks con su huella, y su inversa da la definición',
    (_, item) => {
      const before = clone(item.definition);
      expect(deriveStrategyVersionId(item.definition)).toBe(item.definition_version_id);
      const version = deriveTickVersion(item.definition);
      expect(version).toEqual(item.expected);
      expect(deriveStrategyVersionId(version)).toBe(item.expected_version_id);
      expect(version.origin).toEqual(item.definition.origin);
      // No cambia la definición que recibe.
      expect(item.definition).toEqual(before);
      const candles = deriveCandleVersion(version, item.definition.market);
      expect(candles).toEqual(item.definition);
      expect(deriveStrategyVersionId(candles)).toBe(item.definition_version_id);
    },
  );

  it.each(document.rejected.map((item) => [item.name, item] as const))(
    '%s: no tiene versión en ticks',
    (_, item) => {
      expect(() => deriveTickVersion(item.definition)).toThrow(TickVersionError);
    },
  );

  it('la inversa rechaza lo que no es la versión en ticks de una del oro', () => {
    const item = at(document.cases, 0);
    const profile = item.definition.market;
    // Una definición en velas, también con el perfil en vivo, que es una definición válida.
    expect(() => deriveCandleVersion(item.definition, profile)).toThrow(TickVersionError);
    const candlesWithLiveProfile = clone(item.expected);
    candlesWithLiveProfile.market.data = 'deriv_candles';
    expect(() => deriveTickVersion(candlesWithLiveProfile)).not.toThrow();
    expect(() => deriveCandleVersion(candlesWithLiveProfile, profile)).toThrow(TickVersionError);
    // Una en ticks con otro perfil que el de la secuencia en vivo, por su nombre o por su huella.
    const otherId = clone(item.expected);
    otherId.market.quality_profile_id = 'deriv_options-publication-v2-frxXAUUSD';
    expect(() => deriveCandleVersion(otherId, profile)).toThrow(TickVersionError);
    const otherSha = clone(item.expected);
    otherSha.market.quality_profile_sha256 = '7'.repeat(64);
    expect(() => deriveCandleVersion(otherSha, profile)).toThrow(TickVersionError);
    // Una que no es una StrategyDefinition, y una cuya versión en velas no lo sería: `5s` no es una
    // temporalidad de las velas de Deriv.
    expect(() => deriveCandleVersion({ ...item.expected, extra: 1 }, profile)).toThrow(
      TickVersionError,
    );
    const fiveSeconds = clone(item.expected);
    fiveSeconds.market.timeframe = '5s';
    expect(() => deriveCandleVersion(fiveSeconds, profile)).toThrow(TickVersionError);
  });

  it('las secuencias de ticks cambian solo las velas, como en research/python', () => {
    expect(
      tickSequences('frxXAUUSD', [
        'lotes_cotizaciones',
        'lotes_historia_horarios',
        'lotes_historia_horarios_b',
        'lotes_historia_velas',
        'lotes_horarios',
        'lotes_velas',
      ]),
    ).toEqual([
      'frxXAUUSD',
      'lotes_cotizaciones',
      'lotes_historia_frxxauusd',
      'lotes_historia_horarios',
      'lotes_historia_horarios_b',
      'lotes_horarios',
    ]);
    expect(() => tickSequences('frxEURUSD', ['lotes_velas'])).toThrow(TickVersionError);
    expect(() => tickSequences('frxXAUUSD', ['lotes_cotizaciones'])).toThrow(TickVersionError);
    expect(() => tickSequences('frxXAUUSD', ['frxXAUUSD', 'lotes_velas'])).toThrow(
      TickVersionError,
    );
  });
});

describe('los ejemplos válidos', () => {
  const cases: [string, z.ZodType, string, unknown][] = [
    ['spec', researchConfirmationSpecSchema, 'research-confirmation-spec', fixtures.spec],
    [
      'summary',
      researchConfirmationSummarySchema,
      'research-confirmation-summary',
      fixtures.summary,
    ],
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
    expect(deriveResearchConfirmationId(fixtures.spec)).toBe(fixtures.confirmation_id);
    expect(researchDocumentSha256(fixtures.summary as unknown as JsonValue)).toBe(
      fixtures.summary_sha256,
    );
  });

  it('la confirmación es de su búsqueda, y el resumen, de su confirmación', () => {
    const search = candleSearch();
    expect(researchSearchSpecSchema.safeParse(search).success).toBe(true);
    expect(researchConfirmationMismatches(search, fixtures.spec.search_id, fixtures.spec)).toEqual(
      [],
    );
    expect(researchConfirmationSummaryMismatches(fixtures.spec, fixtures.summary)).toEqual([]);
  });

  it('no exponen los esquemas estructurales', () => {
    for (const name of [
      'researchConfirmationSpecStructuralSchema',
      'researchConfirmationSummaryStructuralSchema',
      'researchEngineEnvironmentSchema',
    ]) {
      expect(name in publicContracts, name).toBe(false);
    }
  });
});

describe('ResearchConfirmationSpec', () => {
  const check = (edit: (value: ResearchConfirmationSpec) => void) =>
    rejected(researchConfirmationSpecSchema, spec(edit));

  it('lleva todas sus finalistas por su número, y las mide todas en validación', () => {
    expect(
      check((value) => {
        value.candidate_numbers = [17, 3, 42];
      }),
    ).toContain('candidate_numbers');
    expect(
      check((value) => {
        value.candidate_numbers = [3, 3, 42];
      }),
    ).toContain('candidate_numbers');
    expect(
      check((value) => {
        value.validation_finalists = 2;
      }),
    ).toEqual(['validation_finalists']);
    expect(
      check((value) => {
        value.candidate_numbers = [];
      }),
    ).toEqual(['candidate_numbers']);
  });

  it('mide en los ticks del oro, con el perfil de su secuencia en vivo', () => {
    expect(
      check((value) => {
        value.market.quality_profile_sha256 = '1'.repeat(64);
      }),
    ).toEqual(['market']);
    expect(
      check((value) => {
        value.market.quality_profile_id = 'deriv_options-publication-v2-frxXAUUSD';
      }),
    ).toEqual(['market']);
    expect(
      rejected(researchConfirmationSpecSchema, {
        ...fixtures.spec,
        market: { ...fixtures.spec.market, data: 'deriv_candles' },
      }),
    ).toEqual(['market.data']);
    expect(
      rejected(researchConfirmationSpecSchema, {
        ...fixtures.spec,
        market: { ...fixtures.spec.market, symbol: 'R_100' },
      }),
    ).toEqual(['market.symbol']);
  });

  it('sus ventanas van en orden, sin solaparse y dentro de la serie', () => {
    expect(
      check((value) => {
        value.windows.validation.from_utc = '2026-09-28T00:00:00.000Z';
      }),
    ).toEqual(['windows']);
    expect(
      check((value) => {
        value.period.to_utc = value.period.from_utc;
      }),
    ).toEqual(['period', 'windows']);
    expect(
      check((value) => {
        value.windows.train.from_utc = '2025-12-25T00:00:00.000Z';
      }),
    ).toEqual(['windows']);
    expect(
      check((value) => {
        value.windows.train.to_utc = value.windows.train.from_utc;
        value.windows.validation.from_utc = value.windows.train.from_utc;
      }),
    ).toEqual(['windows.train']);
    expect(
      check((value) => {
        value.windows.validation.from_utc = value.windows.validation.to_utc;
      }),
    ).toEqual(['windows.validation']);
  });

  it('su serie va en orden, y sus listas son la del mercado y la barajada, en permanente/', () => {
    expect(
      check((value) => {
        value.series.sequences.reverse();
      }),
    ).toEqual(['series.sequences']);
    expect(
      check((value) => {
        value.lists.manifests.reverse();
      }),
    ).toEqual(['lists.manifests']);
    expect(
      rejected(researchConfirmationSpecSchema, {
        ...fixtures.spec,
        lists: { ...fixtures.spec.lists, location: 'temporal' },
      }),
    ).toEqual(['lists.location']);
    expect(
      check((value) => {
        value.lists.manifests.pop();
      }),
    ).toEqual(['lists.manifests']);
  });

  it('lleva el commit del motor que confirma', () => {
    expect(
      check((value) => {
        value.engine_commit = '8936670';
      }),
    ).toEqual(['engine_commit']);
  });
});

describe('researchConfirmationMismatches', () => {
  const mismatches = (
    editSearch: (value: ResearchSearchSpec) => void,
    editSpec: (value: ResearchConfirmationSpec) => void = () => undefined,
  ) => {
    const search = candleSearch();
    editSearch(search);
    return researchConfirmationMismatches(search, fixtures.spec.search_id, spec(editSpec));
  };

  it('es de su búsqueda, del oro en velas de Deriv', () => {
    expect(
      mismatches(
        () => undefined,
        (value) => {
          value.search_id = `sha256:${'c5'.repeat(32)}`;
        },
      ),
    ).toEqual(['La confirmación es de otra búsqueda.']);
    expect(
      mismatches((value) => {
        value.market.data = 'ticks';
      }),
    ).toContain('Solo se confirma una búsqueda del oro en velas de Deriv.');
    expect(
      mismatches((value) => {
        value.market.symbol = 'frxEURUSD';
      }),
    ).toContain('Solo se confirma una búsqueda del oro en velas de Deriv.');
  });

  it('es de una búsqueda de la versión 1.1.0 del motor o posterior (ADR-0033 §1)', () => {
    const expected = ['Solo se confirma una búsqueda de la versión 1.1.0 del motor o posterior.'];
    for (const engine of ['1.0.0', '1.0.9', '0.9.9']) {
      expect(
        mismatches((value) => {
          value.versions.engine = engine;
        }),
      ).toEqual(expected);
    }
    for (const engine of ['1.1.0', '1.1.1', '1.2.0', '1.10.0', '2.0.0']) {
      expect(
        mismatches((value) => {
          value.versions.engine = engine;
        }),
      ).toEqual([]);
    }
  });

  it('tiene el período, las ventanas y los supuestos de ejecución de la búsqueda', () => {
    expect(
      mismatches((value) => {
        value.windows.train.to_utc = '2026-09-28T00:00:00.000Z';
      }),
    ).toEqual(['La confirmación no tiene el período y las ventanas de su búsqueda.']);
    expect(
      mismatches((value) => {
        value.period.from_utc = '2025-12-25T00:00:00.000Z';
      }),
    ).toEqual(['La confirmación no tiene el período y las ventanas de su búsqueda.']);
    expect(
      mismatches((value) => {
        value.execution.latency_ms = 500;
      }),
    ).toEqual(['La confirmación no tiene los supuestos de ejecución de su búsqueda.']);
  });

  it('su serie es la de ticks de la serie del mercado de la búsqueda', () => {
    const expected = ['La serie no es la de ticks de la serie del mercado de su búsqueda.'];
    expect(
      mismatches(
        () => undefined,
        (value) => {
          value.series.sequences = ['frxXAUUSD', 'lotes_cotizaciones', 'lotes_horarios'];
        },
      ),
    ).toEqual(expected);
    // Una serie del mercado sin las velas de Deriv no tiene serie de ticks.
    expect(
      mismatches((value) => {
        at(value.series, 0).sequences = ['lotes_cotizaciones', 'lotes_horarios'];
      }),
    ).toEqual(expected);
  });
});

describe('ResearchConfirmationSummary', () => {
  const check = (edit: (value: ResearchConfirmationSummary) => void) =>
    rejected(researchConfirmationSummarySchema, summary(edit));

  it('dura como mucho 12 horas, y no termina antes de empezar', () => {
    expect(
      check((value) => {
        value.finished_at_utc = '2027-01-05T22:00:00.001Z';
      }),
    ).toEqual(['finished_at_utc']);
    expect(
      researchConfirmationSummarySchema.safeParse(
        summary((value) => {
          value.finished_at_utc = '2027-01-05T22:00:00.000Z';
        }),
      ).success,
    ).toBe(true);
    expect(
      check((value) => {
        value.finished_at_utc = '2027-01-05T09:59:59.999Z';
      }),
    ).toEqual(['finished_at_utc']);
  });

  it('una completa mide cada finalista en las dos ventanas; una interrumpida, lo que llegó', () => {
    const unmeasured = (value: ResearchConfirmationSummary) => {
      at(value.finalists, 2).validation = null;
      value.statistics.validation = researchConfirmationStatistics(value).validation;
    };
    expect(check(unmeasured)).toEqual(['finalists.2']);
    expect(
      researchConfirmationSummarySchema.safeParse(
        summary((value) => {
          unmeasured(value);
          value.outcome = 'interrupted';
        }),
      ).success,
    ).toBe(true);
    expect(
      check((value) => {
        value.outcome = 'interrupted';
        at(value.finalists, 2).train = null;
      }),
    ).toEqual(['finalists.2.train']);
  });

  it('sus finalistas van por su número, y sus estadísticos pueden salir de unas mediciones', () => {
    expect(
      check((value) => {
        value.finalists.reverse();
      }),
    ).toEqual(['finalists']);
    expect(
      check((value) => {
        value.statistics.train.sum_squares_micros = '0';
      }),
    ).toEqual(['statistics.train']);
    expect(
      check((value) => {
        value.statistics.validation = { count: 0, sum_micros: '1', sum_squares_micros: '1' };
      }),
    ).toEqual(['statistics.validation']);
    expect(
      check((value) => {
        value.statistics.validation = { count: 0, sum_micros: '0', sum_squares_micros: '1' };
      }),
    ).toEqual(['statistics.validation']);
    expect(
      check((value) => {
        value.environment.packages.reverse();
      }),
    ).toEqual(['environment.packages']);
    // Una sola finalista medida: n·Σx² = (Σx)², en el borde, es válido.
    const single = summary((value) => {
      value.outcome = 'interrupted';
      value.finalists = [
        at(value.finalists, 0),
        { ...at(value.finalists, 1), train: null, validation: null },
      ];
      value.statistics = researchConfirmationStatistics(value);
    });
    expect(single.statistics.train).toEqual({
      count: 1,
      sum_micros: '1250000',
      sum_squares_micros: '1562500000000',
    });
    expect(researchConfirmationSummarySchema.safeParse(single).success).toBe(true);
  });

  it('unos estadísticos que no son los de sus filas no lo rechazan: la API lo marca', () => {
    const value = summary((item) => {
      item.statistics.train.sum_micros = '4175000';
    });
    expect(researchConfirmationSummarySchema.safeParse(value).success).toBe(true);
    expect(researchConfirmationStatistics(value)).toEqual(fixtures.summary.statistics);
  });

  it('da los estadísticos exactos de sus filas, calculados fuera del paquete', () => {
    expect(researchConfirmationStatistics(fixtures.summary)).toEqual({
      train: { count: 3, sum_micros: '4175001', sum_squares_micros: '10568131000001' },
      validation: { count: 3, sum_micros: '570000', sum_squares_micros: '943700000000' },
    });
    // Los cuadrados pasan de 2^53 sin perder nada.
    const large = summary((value) => {
      at(value.finalists, 0).train = {
        metric_micros: Number.MAX_SAFE_INTEGER,
        trade_count: 1,
        decisions_fingerprint: 'e1'.repeat(32),
      };
      value.finalists = [at(value.finalists, 0)];
    });
    expect(researchConfirmationStatistics(large).train).toEqual({
      count: 1,
      sum_micros: '9007199254740991',
      sum_squares_micros: '81129638414606663681390495662081',
    });
  });
});

describe('researchConfirmationSummaryMismatches', () => {
  it('es de su confirmación, con sus finalistas en su orden y su versión del motor', () => {
    expect(
      researchConfirmationSummaryMismatches(
        fixtures.spec,
        summary((value) => {
          value.confirmation_id = `sha256:${'0'.repeat(64)}`;
        }),
      ),
    ).toEqual(['El resumen es de otra confirmación.']);
    expect(
      researchConfirmationSummaryMismatches(
        spec((value) => {
          value.candidate_numbers = [3, 17, 43];
        }),
        fixtures.summary,
      ),
    ).toEqual([
      'El resumen es de otra confirmación.',
      'El resumen no tiene las finalistas de su confirmación, en su orden.',
    ]);
    expect(
      researchConfirmationSummaryMismatches(
        fixtures.spec,
        summary((value) => {
          value.environment.engine_version = '1.2.0';
        }),
      ),
    ).toEqual(['El resumen es de otra versión del motor.']);
  });
});
