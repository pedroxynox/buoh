import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { driftJobSchema, driftTestOf, type DriftStatistics } from '../src/research/drift.js';

// Los vectores de la deriva (ADR-0025 §9 y §14; PR 7b de ADR-0026 §13), que calculó un programa
// aparte, en Python: `test-vectors/evaluation-drift/v1`. Cada caso es el trabajo de una prueba diaria,
// y lo esperado, su muestra, sus horas, sus operaciones y cada prueba. Las colas y el p de la
// frecuencia los calculó con fracciones exactas, así que se comparan con una tolerancia relativa de
// 10⁻⁹, y su decisión, exacta; las permutaciones, con su propio xoshiro256**, exactas.

const root = new URL('../../../test-vectors/evaluation-drift/v1/', import.meta.url);
const read = (path: string): Buffer => readFileSync(new URL(path, root));

interface Manifest {
  readonly files: readonly {
    readonly path: string;
    readonly bytes: number;
    readonly sha256: string;
  }[];
}

interface Case {
  readonly name: string;
  readonly description: string;
  readonly job: unknown;
  readonly expected: {
    readonly sample_from_utc: string;
    readonly shadow: DriftStatistics['shadow'];
    readonly frequency: {
      readonly lower_tail: number;
      readonly upper_tail: number;
      readonly p_value: number;
      readonly drift: boolean;
    } | null;
    readonly result: DriftStatistics['result'];
    readonly drift: DriftStatistics['drift'];
  };
}

const manifest = JSON.parse(read('manifest.json').toString('utf8')) as Manifest;
const vectors = JSON.parse(read('drift.json').toString('utf8')) as {
  readonly cases: readonly Case[];
};

/** Igual con una tolerancia relativa de 10⁻⁹, o los dos 0. */
function close(actual: string, expected: number): void {
  const value = Number(actual);
  if (expected === 0) {
    expect(value).toBe(0);
    return;
  }
  expect(Math.abs(value - expected) / expected).toBeLessThan(1e-9);
}

describe('vectores evaluation-drift/v1 (ADR-0025 §9 y §14)', () => {
  it('cada archivo tiene el tamaño y el SHA-256 de su manifiesto', () => {
    for (const file of manifest.files) {
      const bytes = read(file.path);
      expect(bytes.byteLength).toBe(file.bytes);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(file.sha256);
    }
  });

  it('cubre la deriva por frecuencia y por resultado, con su base de tiempo', () => {
    const drifts = vectors.cases.map((item) => item.expected.drift);
    expect(drifts).toContain('frequency');
    expect(drifts).toContain('result');
    expect(drifts).toContain(null);
    expect(vectors.cases.some((item) => item.expected.frequency === null)).toBe(true);
    // Uno con más operaciones en shadow que en la referencia, y una fracción que no es 0 ni 1:
    // las permutaciones sortean las de la referencia y restan su suma del total.
    expect(
      vectors.cases.some((item) => {
        const job = driftJobSchema.parse(item.job);
        const result = item.expected.result;
        return (
          item.expected.shadow.trades > job.reference.trades &&
          result !== null &&
          result.at_or_below > 0 &&
          result.at_or_below < result.permutations
        );
      }),
    ).toBe(true);
  });

  it.each(vectors.cases.map((item) => [item.name, item] as const))('%s', (_name, item) => {
    const job = driftJobSchema.parse(item.job);
    const statistics = driftTestOf(job);
    const { expected } = item;
    expect(statistics.sample_from_utc).toBe(expected.sample_from_utc);
    expect(statistics.shadow).toEqual(expected.shadow);
    expect(statistics.result).toEqual(expected.result);
    expect(statistics.drift).toBe(expected.drift);
    if (expected.frequency === null) {
      expect(statistics.frequency).toBeNull();
    } else {
      expect(statistics.frequency?.drift).toBe(expected.frequency.drift);
      close(statistics.frequency?.lower_tail ?? 'NaN', expected.frequency.lower_tail);
      close(statistics.frequency?.upper_tail ?? 'NaN', expected.frequency.upper_tail);
      close(statistics.frequency?.p_value ?? 'NaN', expected.frequency.p_value);
    }
    expect(statistics.reference).toEqual({
      trades: job.reference.trades,
      decidable_ms: job.reference.decidable_ms,
    });
  });
});
