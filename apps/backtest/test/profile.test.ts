import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { checkProfile } from '../src/execute.js';
import type { SeriesPrelude } from '../src/inputs.js';
import type { Series } from '../src/series.js';
import { definitionWith } from './support/scenario.js';

// El perfil de los datos de una serie en vivo (ADR-0024 §4 y ADR-0031 §6): el declarado o uno de
// publicación equivalente, el v1 y el v2 del mismo símbolo, con los perfiles de los vectores del
// anfitrión, que comparte el motor de investigación.

interface Profile {
  readonly id: string;
  readonly sha256: string;
}

const groups = (
  JSON.parse(
    readFileSync(
      resolve(import.meta.dirname, '../../../test-vectors/strategy-host/v1/profiles.json'),
      'utf8',
    ),
  ) as { groups: Profile[][] }
).groups;
const [r100v1, r100v2] = groups[0] ?? [];
const [goldV1, goldV2] = groups[1] ?? [];
if (r100v1 === undefined || r100v2 === undefined || goldV1 === undefined || goldV2 === undefined) {
  throw new TypeError('Faltan los perfiles de los vectores.');
}

/** Una secuencia en vivo de R_100 con un log por perfil, y su preludio con el resumen de cada uno. */
function liveSeries(profiles: readonly Profile[]): { series: Series; prelude: SeriesPrelude } {
  const datasets = profiles.map((_profile, index) => ({ dataset_id: `sha256:${String(index)}` }));
  const series = {
    sequences: [
      {
        data: 'ticks',
        logs: datasets.map((dataset, index) => ({ datasets: [dataset], log_number: index + 1 })),
        sequence: 'R_100',
        symbol: 'R_100',
      },
    ],
  } as unknown as Series;
  const prelude = {
    summaries: new Map(
      profiles.map((profile, index) => [
        `sha256:${String(index)}`,
        { profile, symbols: ['R_100'] },
      ]),
    ),
  } as unknown as SeriesPrelude;
  return { prelude, series };
}

const declaring = (profile: Profile) =>
  definitionWith({ quality_profile_id: profile.id, quality_profile_sha256: profile.sha256 });

describe('el perfil de la serie (ADR-0031 §6)', () => {
  it('acepta logs con el v1 y el v2 del símbolo, declarado cualquiera de los dos', () => {
    for (const declared of [r100v1, r100v2]) {
      const { prelude, series } = liveSeries([r100v1, r100v2, r100v1]);
      expect(checkProfile(declaring(declared), series, prelude)).toEqual({ history: null });
    }
  });

  it('rechaza un log con otro perfil, también el de publicación de otro símbolo', () => {
    for (const other of [goldV2, { id: r100v2.id, sha256: 'ef'.repeat(32) }]) {
      const { prelude, series } = liveSeries([r100v1, other]);
      expect(checkProfile(declaring(r100v1), series, prelude)).toEqual({
        code: 'profile_not_supported',
      });
    }
    // Un perfil declarado fuera de la tabla solo acepta el suyo.
    const { prelude, series } = liveSeries([r100v2]);
    expect(checkProfile(definitionWith(), series, prelude)).toEqual({
      code: 'profile_not_supported',
    });
    expect(goldV1.id).toBe('deriv_options-publication-v1-frxXAUUSD');
  });
});
