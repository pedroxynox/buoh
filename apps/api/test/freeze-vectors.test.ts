import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  deriveResearchFreezeId,
  deriveStrategyPreRegistrationId,
  researchCandidateFreezeSchema,
  researchFamilyStatsSchema,
  type ResearchBacktestVariant,
  type ResearchFamilyStats,
  type ResearchFreezeRejection,
  type ResearchSearchSpec,
  type StrategyDefinition,
  type StrategyPreRegistration,
} from '@buoh/contracts';
import { describe, expect, it } from 'vitest';

import {
  composePreRegistration,
  freezeRejection,
  type FreezeContext,
} from '../src/research/freezes.js';
import { useDeterminismGuards } from './support.js';

// Vectores de la congelación (ADR-0025 §5, §7 y §14; PR 4b de su §15): cada caso da la congelación
// que envía el motor y lo que la API lee al registrarla, y espera su rechazo o su registro previo,
// con su identidad. Los rechazos se escribieron a mano desde la ADR, y los casos `orden-…`, que
// fallan dos comprobaciones seguidas de las que pueden fallar juntas, fijan su orden; los registros previos y las huellas los calculó un
// programa aparte, en Python (`test-vectors/evaluation-freeze/v1/README.md`), no este paquete.
useDeterminismGuards();

const root = new URL('../../../test-vectors/evaluation-freeze/v1/', import.meta.url);
const read = (name: string): Buffer => readFileSync(new URL(name, root));

interface VectorContext {
  now_utc: string;
  search: {
    windows: ResearchSearchSpec['windows'];
    latency_ms: number;
    dataset_set_id: string;
  };
  summary: {
    finalists: { candidate_number: number; strategy_version_id: string }[];
    pbo: string | null;
    controls: { role: string; result: string }[];
  } | null;
  backtests: {
    backtest_id: string;
    search_id: string;
    strategy_version_id: string;
    window: 'train' | 'validation';
    variant: ResearchBacktestVariant | null;
    status: 'completed' | 'failed';
    parity: 'match' | 'mismatch' | 'not_compared';
  }[];
  validation: { window_from_utc: string; window_to_utc: string; trade_count: number } | null;
  family: ResearchFamilyStats;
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
  };
}

const manifest = JSON.parse(read('manifest.json').toString('utf8')) as {
  files: { path: string; bytes: number; sha256: string }[];
};
const vectors = JSON.parse(read('freeze.json').toString('utf8')) as {
  definitions: Record<string, StrategyDefinition>;
  cases: VectorCase[];
};
const EVALUATION = '01934f3a-7b2c-7d4e-8f60-000000000001';

function contextOf(vector: VectorContext): FreezeContext {
  return {
    nowMs: Date.parse(vector.now_utc),
    search: {
      windows: vector.search.windows,
      latencyMs: vector.search.latency_ms,
      datasetSetId: vector.search.dataset_set_id,
    },
    summary: vector.summary,
    backtests: vector.backtests.map((row) => ({
      backtestId: row.backtest_id,
      searchId: row.search_id,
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
    family: researchFamilyStatsSchema.parse(vector.family),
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
    const definition = vectors.definitions[vector.freeze.definition];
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
