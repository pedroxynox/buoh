import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  canonicalJson,
  researchCandidateFreezeSchema,
  strategyPreRegistrationSchema,
  type BacktestResult,
  type EvidenceReport,
  type NotValidatedCode,
} from '@buoh/contracts';
import { describe, expect, it } from 'vitest';

import {
  composeEvidenceReport,
  dailySharpeOf,
  outOfSampleStatistics,
  type EvidenceInput,
  type FrozenVersionInput,
  type OutOfSampleStatistics,
} from '../src/research/evidence.js';
import type { OutOfSampleTrade } from '../src/research/result-parts.js';
import { useDeterminismGuards } from './support.js';

// Vectores de la prueba fuera de muestra y del informe (ADR-0025 §7, §11 y §14; PR 5b de su §15):
// cada caso da lo registrado de una versión revisada (su congelación y su registro previo, de los
// vectores de la congelación, y su réplica) y cómo terminó su prueba, con sus operaciones, y espera
// lo que calcula el hijo (la prueba por apuestas, el contexto y la línea base), cómo termina su
// evaluación y el informe entero, con su identidad. Los calculó un programa aparte, en Python
// (`test-vectors/evaluation-oos/v1/README.md`), no este paquete.
useDeterminismGuards();

const root = new URL('../../../test-vectors/evaluation-oos/v1/', import.meta.url);
const read = (name: string): Buffer => readFileSync(new URL(name, root));

type Metrics = NonNullable<BacktestResult['metrics']>;

interface VectorWindow {
  backtest_id: string;
  logical_sha256: string;
  metrics: Metrics;
  assumptions: { assumption: string; decisions: number }[];
  daily_cents: number[];
}

interface VectorCase {
  name: string;
  description: string;
  input: {
    composed_at_utc: string;
    freeze: unknown;
    pre_registration: unknown;
    train: VectorWindow;
    validation: VectorWindow;
    validation_trade_cents: number[];
    variants: EvidenceInput['variants'];
    subwindows: EvidenceInput['subwindows'];
    others: FrozenVersionInput[];
    out_of_sample:
      { code: NotValidatedCode } | { window: VectorWindow; trades: OutOfSampleTrade[] };
  };
  expected: {
    statistics?: OutOfSampleStatistics;
    outcome: string;
    code: string | null;
    report: EvidenceReport;
    report_id: string;
  };
}

const manifest = JSON.parse(read('manifest.json').toString('utf8')) as {
  files: { path: string; bytes: number; sha256: string }[];
};
const vectors = JSON.parse(read('oos.json').toString('utf8')) as { cases: VectorCase[] };

const windowOf = (window: VectorWindow) => ({
  backtestId: window.backtest_id,
  logicalSha256: window.logical_sha256,
  metrics: window.metrics,
  assumptions: window.assumptions,
  dailySharpe: dailySharpeOf(window.daily_cents),
  dailyCents: window.daily_cents,
});

describe('vectores evaluation-oos/v1 (ADR-0025 §14)', () => {
  it('el manifiesto fija los bytes de cada archivo', () => {
    for (const file of manifest.files) {
      const bytes = read(file.path);
      expect(bytes.byteLength).toBe(file.bytes);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(file.sha256);
    }
  });

  it('cubren lo que pide §14: perder fuera de muestra, la riqueza en 200 y justo debajo, menos de 30 operaciones y una de demostración', () => {
    const outcomes = Object.fromEntries(
      vectors.cases.map((item) => [item.name, [item.expected.outcome, item.expected.code]]),
    );
    expect(outcomes).toEqual({
      'gana-en-entrenamiento-y-pierde-fuera': ['failed', null],
      'riqueza-en-200': ['passed', null],
      'riqueza-justo-debajo-de-200': ['failed', null],
      'menos-de-30-operaciones': ['not_validated', 'insufficient_sample'],
      'operaciones-solapadas': ['not_validated', 'betting_invalid'],
      'caida-en-su-tope': ['failed', null],
      'sin-datos': ['not_validated', 'data_unavailable'],
      demostracion: ['demonstration', null],
      'sube-baja-con-empates': ['failed', null],
      'validacion-sin-operaciones': ['failed', null],
    });
  });

  it.each(vectors.cases.map((item) => [item.name, item] as const))('%s', (_name, vector) => {
    const freeze = researchCandidateFreezeSchema.parse(vector.input.freeze);
    const preRegistration = strategyPreRegistrationSchema.parse(vector.input.pre_registration);
    const oos = vector.input.out_of_sample;
    let outOfSample: EvidenceInput['outOfSample'];
    if ('code' in oos) {
      outOfSample = { code: oos.code };
      expect(vector.expected.statistics).toBeUndefined();
    } else {
      const statistics = outOfSampleStatistics({
        versionId: preRegistration.strategy.version_id,
        trades: oos.trades,
        dailyCents: oos.window.daily_cents,
        validationTradeCents: vector.input.validation_trade_cents,
      });
      expect(statistics).toEqual(vector.expected.statistics);
      outOfSample = {
        window: { ...windowOf(oos.window), dailySharpe: statistics.daily_sharpe },
        statistics,
      };
    }
    const { report, jcs, reportId } = composeEvidenceReport({
      composedAtUtc: vector.input.composed_at_utc,
      preRegistration,
      freeze,
      train: windowOf(vector.input.train),
      validation: windowOf(vector.input.validation),
      variants: vector.input.variants,
      subwindows: vector.input.subwindows,
      outOfSample,
      others: vector.input.others,
    });
    expect(report.outcome).toBe(vector.expected.outcome);
    expect(report.code).toBe(vector.expected.code);
    expect(report).toEqual(vector.expected.report);
    expect(jcs).toBe(canonicalJson(vector.expected.report));
    expect(reportId).toBe(vector.expected.report_id);
  });
});
