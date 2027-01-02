import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  deriveResearchFreezeId,
  deriveStrategyPreRegistrationId,
  researchCandidateFreezeSchema,
  researchConfirmationFamilySchema,
  researchFamilyStatsSchema,
  type ResearchBacktestVariant,
  type ResearchConfirmationFamily,
  type ResearchFamilyStats,
  type ResearchFreezeRejection,
  type ResearchSearchSpec,
  type StrategyDefinition,
  type StrategyPreRegistration,
} from '@buoh/contracts';
import { describe, expect, it } from 'vitest';

import {
  composePreRegistration,
  deflationFamily,
  freezeRejection,
  type FreezeContext,
} from '../src/research/freezes.js';
import { useDeterminismGuards } from './support.js';

// Vectores de la congelación (ADR-0025 §5, §7 y §14; PR 4b de su §15): cada caso da la congelación
// que envía el motor y lo que la API lee al registrarla, y espera su rechazo o su registro previo,
// con su identidad. Los rechazos se escribieron a mano desde la ADR, y los casos `orden-…`, que
// fallan dos comprobaciones seguidas de las que pueden fallar juntas, fijan su orden; los registros previos y las huellas los calculó un
// programa aparte, en Python (`test-vectors/evaluation-freeze/v1/README.md`), no este paquete. Desde
// el PR 3c1 de ADR-0033 §9, `confirmed.json` trae las de una finalista confirmada en ticks (§6), con
// los estadísticos con los que se deflacta su Sharpe (§5).
useDeterminismGuards();

const root = new URL('../../../test-vectors/evaluation-freeze/v1/', import.meta.url);
const read = (name: string): Buffer => readFileSync(new URL(name, root));

interface VectorContext {
  now_utc: string;
  search: {
    windows: ResearchSearchSpec['windows'];
    latency_ms: number;
    dataset_set_id: string;
    /** Solo en `confirmed.json`: el perfil de la búsqueda en velas. */
    profile?: { quality_profile_id: string; quality_profile_sha256: string };
  };
  /** Solo en `confirmed.json`. */
  confirmation?: {
    confirmation_id: string;
    dataset_set_id: string;
    outcome: 'completed' | 'interrupted' | null;
  };
  summary: {
    finalists: { candidate_number: number; strategy_version_id: string }[];
    pbo: string | null;
    controls: { role: string; result: string }[];
  } | null;
  backtests: {
    backtest_id: string;
    search_id: string;
    confirmation_id?: string | null;
    strategy_version_id: string;
    window: 'train' | 'validation';
    variant: ResearchBacktestVariant | null;
    status: 'completed' | 'failed';
    parity: 'match' | 'mismatch' | 'not_compared';
  }[];
  validation: { window_from_utc: string; window_to_utc: string; trade_count: number } | null;
  family: ResearchFamilyStats | ResearchConfirmationFamily;
  frozen: {
    rules_id: string;
    symbol: string;
    demonstration: boolean;
    out_of_sample_to_utc: string;
    retired: boolean;
    shadow_retired: boolean;
  }[];
}

interface VectorCase {
  name: string;
  description: string;
  freeze: Record<string, unknown> & { definition: string };
  freeze_id: string;
  context: VectorContext;
  expected: {
    rejection: ResearchFreezeRejection | null;
    pre_registration?: StrategyPreRegistration;
    pre_registration_id?: string;
    /** Solo en `confirmed.json`: `N` y los estadísticos con los que se deflacta cada ventana. */
    deflation?: Record<'train' | 'validation', { n: number; statistics: unknown }>;
  };
}

const manifest = JSON.parse(read('manifest.json').toString('utf8')) as {
  files: { path: string; bytes: number; sha256: string }[];
};
interface VectorFile {
  definitions: Record<string, StrategyDefinition>;
  cases: VectorCase[];
}
const vectors = JSON.parse(read('freeze.json').toString('utf8')) as VectorFile;
const confirmed = JSON.parse(read('confirmed.json').toString('utf8')) as VectorFile;
/** El perfil de una búsqueda que no se confirma: sus comprobaciones no lo usan. */
const NO_PROFILE = {
  quality_profile_id: 'sin-confirmacion',
  quality_profile_sha256: '0'.repeat(64),
};
const EVALUATION = '01934f3a-7b2c-7d4e-8f60-000000000001';

function contextOf(vector: VectorContext): FreezeContext {
  return {
    nowMs: Date.parse(vector.now_utc),
    search: {
      windows: vector.search.windows,
      latencyMs: vector.search.latency_ms,
      datasetSetId: vector.search.dataset_set_id,
      profile: vector.search.profile ?? NO_PROFILE,
    },
    summary: vector.summary,
    backtests: vector.backtests.map((row) => ({
      backtestId: row.backtest_id,
      searchId: row.search_id,
      confirmationId: row.confirmation_id ?? null,
      strategyVersionId: row.strategy_version_id,
      window: row.window,
      variant: row.variant,
      status: row.status,
      parity: row.parity,
    })),
    validation:
      vector.validation === null
        ? null
        : {
            windowFromUtc: vector.validation.window_from_utc,
            windowToUtc: vector.validation.window_to_utc,
            tradeCount: vector.validation.trade_count,
          },
    confirmation:
      vector.confirmation === undefined
        ? null
        : {
            confirmationId: vector.confirmation.confirmation_id,
            datasetSetId: vector.confirmation.dataset_set_id,
            outcome: vector.confirmation.outcome,
          },
    family:
      'confirmation_id' in vector.family
        ? researchConfirmationFamilySchema.parse(vector.family)
        : researchFamilyStatsSchema.parse(vector.family),
    frozen: vector.frozen.map((item) => ({
      rulesId: item.rules_id,
      symbol: item.symbol,
      demonstration: item.demonstration,
      outOfSampleToUtc: item.out_of_sample_to_utc,
      retired: item.retired,
      shadowRetired: item.shadow_retired,
      // Los vectores son del PR 4b, cuando ninguna evaluación terminaba: ninguna vuelve a admitir
      // sus reglas. La excepción la prueban test/reviews.test.ts e integration/reviews.test.ts.
      refreezable: false,
    })),
  };
}

describe('vectores evaluation-freeze/v1 (ADR-0025 §14)', () => {
  it('cada archivo tiene el tamaño y el SHA-256 de su manifiesto', () => {
    for (const file of manifest.files) {
      const bytes = read(file.path);
      expect(bytes.byteLength).toBe(file.bytes);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(file.sha256);
    }
  });

  it('cubren cada motivo de rechazo y las ventanas de 14, de D y de 56 días', () => {
    const rejections = new Set(vectors.cases.map((vector) => vector.expected.rejection));
    expect([...rejections].filter((item) => item !== null).sort()).toEqual([
      'already_frozen',
      'backtest_invalid',
      'demonstration_pending',
      'family_blocked',
      'family_pending',
      'not_a_finalist',
      'search_not_summarized',
      'summary_mismatch',
      'too_many_open',
      'window_overlap',
    ]);
    const days = new Set(
      vectors.cases.flatMap((vector) =>
        vector.expected.pre_registration === undefined
          ? []
          : [vector.expected.pre_registration.windows.out_of_sample.days],
      ),
    );
    expect([...days].sort((a, b) => a - b)).toEqual([14, 37, 42, 55, 56]);
  });

  it.each(vectors.cases.map((vector) => [vector.name, vector] as const))('%s', (_name, vector) => {
    checkCase(vectors, vector);
  });
});

function checkCase(file: VectorFile, vector: VectorCase): void {
  const definition = file.definitions[vector.freeze.definition];
  const freeze = researchCandidateFreezeSchema.parse({ ...vector.freeze, definition });
  expect(deriveResearchFreezeId(freeze)).toBe(vector.freeze_id);
  const context = contextOf(vector.context);
  expect(freezeRejection(freeze, context)).toBe(vector.expected.rejection);
  if (vector.expected.rejection !== null) {
    return;
  }
  const record = composePreRegistration(freeze, context, {
    evaluationId: EVALUATION,
    freezeId: vector.freeze_id,
  });
  expect(record).toEqual(vector.expected.pre_registration);
  expect(deriveStrategyPreRegistrationId(record)).toBe(vector.expected.pre_registration_id);
  const deflation = vector.expected.deflation;
  if (deflation !== undefined) {
    expect(deflationFamily(record, 'validation')).toEqual(deflation.validation);
    expect(deflationFamily(record, 'train')).toEqual(deflation.train);
  } else {
    expect(deflationFamily(record, 'validation')).toEqual({
      n: record.family.validation.n,
      statistics: record.family.validation.statistics,
    });
  }
}

describe('vectores de la congelación confirmada en ticks (ADR-0033 §5 y §6; PR 3c1 de su §9)', () => {
  it('cubren los motivos de la confirmación y cada comprobación que cambia', () => {
    const rejections = new Set(confirmed.cases.map((vector) => vector.expected.rejection));
    expect([...rejections].filter((item) => item !== null).sort()).toEqual([
      'backtest_invalid',
      'confirmation_interrupted',
      'confirmation_not_summarized',
      'family_blocked',
      'family_pending',
      'not_a_finalist',
      'search_not_summarized',
      'summary_mismatch',
      'window_overlap',
    ]);
    // V_val sale de la familia en velas y V_train de la de ticks, no de la unión.
    const first = confirmed.cases.find((vector) => vector.name === 'confirmada-d-27');
    const pre = first?.expected.pre_registration;
    expect(first?.expected.deflation?.validation.statistics).toEqual(
      pre?.confirmation?.candles.validation.statistics,
    );
    expect(first?.expected.deflation?.train.statistics).toEqual(
      pre?.confirmation?.ticks.train.statistics,
    );
  });

  it.each(confirmed.cases.map((vector) => [vector.name, vector] as const))(
    '%s',
    (_name, vector) => {
      checkCase(confirmed, vector);
    },
  );

  it('el contexto tiene que ser el de la confirmación que cita, o ninguna', () => {
    const [vector] = confirmed.cases;
    const plain = vectors.cases[0];
    if (vector === undefined || plain === undefined) {
      throw new TypeError('Faltan los vectores.');
    }
    const freeze = researchCandidateFreezeSchema.parse({
      ...vector.freeze,
      definition: confirmed.definitions[vector.freeze.definition],
    });
    const context = contextOf(vector.context);
    expect(() => freezeRejection(freeze, { ...context, confirmation: null })).toThrow(TypeError);
    expect(() =>
      freezeRejection(freeze, {
        ...context,
        confirmation: {
          confirmationId: `sha256:${'e'.repeat(64)}`,
          datasetSetId: 'x',
          outcome: null,
        },
      }),
    ).toThrow(TypeError);
    const plainFreeze = researchCandidateFreezeSchema.parse({
      ...plain.freeze,
      definition: vectors.definitions[plain.freeze.definition],
    });
    const plainContext = contextOf(plain.context);
    expect(() =>
      freezeRejection(plainFreeze, { ...plainContext, confirmation: context.confirmation }),
    ).toThrow(TypeError);
    expect(() => freezeRejection(plainFreeze, { ...plainContext, family: context.family })).toThrow(
      TypeError,
    );
  });
});

describe('la excepción de already_frozen (ADR-0025 §5; PR 5a de su §15)', () => {
  const vector = vectors.cases.find((item) => item.name === 'las-mismas-reglas-otra-vez');
  if (vector === undefined) {
    throw new TypeError('Falta el caso de las mismas reglas.');
  }
  const freeze = researchCandidateFreezeSchema.parse({
    ...vector.freeze,
    definition: vectors.definitions[vector.freeze.definition],
  });
  const context = contextOf(vector.context);
  // La versión anterior, retirada en su revisión técnica: con un código de REFREEZE_CODES vuelve a
  // admitir sus reglas, y con otro, no.
  const retired = (refreezable: boolean) => ({
    ...context,
    frozen: context.frozen.map((item) => ({ ...item, retired: true, refreezable })),
  });

  it('una revisión técnica que falló con un código de REFREEZE_CODES vuelve a admitir las reglas', () => {
    expect(freezeRejection(freeze, retired(false))).toBe('already_frozen');
    expect(freezeRejection(freeze, retired(true))).toBeNull();
  });

  it('basta otra congelación de las mismas reglas que no las vuelve a admitir para rechazarlas', () => {
    const [first] = retired(true).frozen;
    if (first === undefined) {
      throw new TypeError('Falta la congelación anterior.');
    }
    expect(
      freezeRejection(freeze, {
        ...context,
        frozen: [first, { ...first, retired: false, refreezable: false }],
      }),
    ).toBe('already_frozen');
  });
});
