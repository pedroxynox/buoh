import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { canonicalJson, sha256Hex } from '@buoh/contracts';
import { createPipelineProfile, RULE_SETS, type PipelineProfile } from '@buoh/domain';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';

import {
  createDerivMeasurementProfile,
  createDerivPublicationProfile,
  DERIV_CONNECTOR_VERSION,
  derivPublicationQualityProfile,
} from '../src/deriv/profile.js';
import {
  createDerivLogProfile,
  derivLogProfileRow,
  derivLogProfileVersion,
  LogIntegrityError,
  LOG_PROFILE_SYMBOL,
  LogProfileUnknownError,
  readLogQualityProfile,
} from '../src/index.js';
import { syntheticSchemas } from './support/connection-harness.js';

// El perfil de cada log (ADR-0020 §4): la fila de `log_quality_profile` que da `buoh-operaciones`,
// y cómo la arma cada lector con el esquema de fuente que guardó la ingesta. Sin PostgreSQL: la
// lectura, con un pool falso. La de PostgreSQL está en integration/operations.test.ts.

const schemas = syntheticSchemas();
/** Lo que identifica un perfil: su perfil de calidad, sus versiones y su esquema de fuente. */
const identity = (profile: PipelineProfile) => ({
  connector_version: profile.connector_version,
  purpose: profile.purpose,
  quality_profile: profile.quality_profile,
  quality_profile_sha256: profile.quality_profile_sha256,
  source_schema_release: profile.source_schema_release,
  source_schema_sha256: profile.source_schema_sha256,
});
const source = {
  source_schema_bytes: schemas.schema('ticks', 'response').bytes,
  source_schema_release: schemas.release,
};

describe('los perfiles de publicación v1 y v2 (ADR-0031 §3 y §6)', () => {
  const groups = (
    JSON.parse(
      readFileSync(
        resolve(import.meta.dirname, '../../../test-vectors/strategy-host/v1/profiles.json'),
        'utf8',
      ),
    ) as { groups: { id: string; sha256: string }[][] }
  ).groups;

  it('son los de la tabla de perfiles equivalentes de los vectores del anfitrión', () => {
    expect(
      ['R_100', 'frxXAUUSD'].map((symbol) =>
        (['v1', 'v2'] as const).map((version) => {
          const document = derivPublicationQualityProfile(symbol, version);
          return { id: document.profile_id, sha256: sha256Hex(canonicalJson(document)) };
        }),
      ),
    ).toEqual(groups);
  });

  it('el v2 es el v1 con las reglas 5.0.0, y se arma como perfil de publicación', () => {
    for (const symbol of ['R_100', 'frxXAUUSD']) {
      const v1 = derivPublicationQualityProfile(symbol);
      const v2 = derivPublicationQualityProfile(symbol, 'v2');
      expect(v1).toEqual(derivPublicationQualityProfile(symbol, 'v1'));
      expect({ ...v2, profile_id: v1.profile_id, quality_rule_version: '3.0.0' }).toEqual(v1);
      expect(v2.quality_rule_version).toBe('5.0.0');
      const profile = createPipelineProfile({
        connector_version: DERIV_CONNECTOR_VERSION,
        quality_profile_bytes: Buffer.from(canonicalJson(v2)),
        ...source,
      });
      expect(profile.rules).toEqual(RULE_SETS['5.0.0']);
      expect(profile.purpose).toBe('publication');
    }
  });
});

describe('derivLogProfileRow (ADR-0020 §4)', () => {
  it('es el perfil de publicación de R_100, con el SHA-256 del JCS de su perfil de calidad', () => {
    expect(LOG_PROFILE_SYMBOL).toBe('R_100');
    const publication = createDerivPublicationProfile({ schemas, symbol: 'R_100' });
    expect(derivLogProfileRow('R_100')).toEqual({
      profile_id: 'deriv_options-publication-v1-R_100',
      quality_profile_sha256: publication.quality_profile_sha256,
    });
  });

  it('rechaza un símbolo sin umbrales medidos', () => {
    expect(() => derivLogProfileRow('R_50')).toThrow(/R_50 no tiene umbrales medidos/u);
  });

  it('el oro tiene la suya desde el PR 7 de ADR-0021 §9: su perfil de publicación', () => {
    const publication = createDerivPublicationProfile({ schemas, symbol: 'frxXAUUSD' });
    expect(derivLogProfileRow('frxXAUUSD')).toEqual({
      profile_id: 'deriv_options-publication-v1-frxXAUUSD',
      quality_profile_sha256: publication.quality_profile_sha256,
    });
  });
});

describe('createDerivLogProfile (ADR-0020 §4)', () => {
  it('sin fila, el perfil de medición, como un log de antes del PR 5', () => {
    const profile = createDerivLogProfile({ ...source, row: null, symbol: 'R_100' });
    expect(identity(profile)).toEqual(
      identity(createDerivMeasurementProfile({ schemas, symbol: 'R_100' })),
    );
  });

  it('con la fila del perfil de publicación, ese perfil, con el esquema de fuente guardado', () => {
    const profile = createDerivLogProfile({
      ...source,
      row: derivLogProfileRow('R_100'),
      symbol: 'R_100',
    });
    expect(identity(profile)).toEqual(
      identity(createDerivPublicationProfile({ schemas, symbol: 'R_100' })),
    );
    expect(profile.rules.quality_rule_version).toBe('3.0.0');
  });

  it.each(['R_100', 'frxXAUUSD'])(
    'con la fila de la v2 de %s, la v2, con las reglas 5.0.0 y el esquema de fuente guardado (ADR-0031 §3)',
    (symbol) => {
      const row = derivLogProfileRow(symbol, 'v2');
      expect(row).toEqual({
        profile_id: `deriv_options-publication-v2-${symbol}`,
        quality_profile_sha256: sha256Hex(
          canonicalJson(derivPublicationQualityProfile(symbol, 'v2')),
        ),
      });
      expect(derivLogProfileVersion(row, symbol)).toBe('v2');
      expect(derivLogProfileVersion(derivLogProfileRow(symbol), symbol)).toBe('v1');
      const profile = createDerivLogProfile({ ...source, row, symbol });
      expect(identity(profile)).toEqual(
        identity(createDerivPublicationProfile({ schemas, symbol, version: 'v2' })),
      );
      expect(profile.rules.quality_rule_version).toBe('5.0.0');
      expect(profile.rules.requested_close_pending).toBe(true);
    },
  );

  it('un log del oro: con su fila, su perfil de publicación; sin ella, el de medición, como los preparados antes del PR 7', () => {
    const gold = { ...source, symbol: 'frxXAUUSD' };
    expect(
      identity(createDerivLogProfile({ ...gold, row: derivLogProfileRow('frxXAUUSD') })),
    ).toEqual(identity(createDerivPublicationProfile({ schemas, symbol: 'frxXAUUSD' })));
    expect(identity(createDerivLogProfile({ ...gold, row: null }))).toEqual(
      identity(createDerivMeasurementProfile({ schemas, symbol: 'frxXAUUSD' })),
    );
  });

  it.each([
    [
      'un perfil que el código no conoce',
      { ...derivLogProfileRow('R_100'), profile_id: 'deriv_options-publication-v2-R_100' },
      'R_100',
    ],
    [
      'el id de la v1 con el SHA-256 de la v2',
      {
        ...derivLogProfileRow('R_100'),
        quality_profile_sha256: derivLogProfileRow('R_100', 'v2').quality_profile_sha256,
      },
      'R_100',
    ],
    ['la v2 del oro en un log de R_100', derivLogProfileRow('frxXAUUSD', 'v2'), 'R_100'],
    [
      'el perfil de medición, que nunca va en la fila',
      {
        profile_id: 'deriv_options-measurement-v2-R_100',
        quality_profile_sha256: createDerivMeasurementProfile({ schemas, symbol: 'R_100' })
          .quality_profile_sha256,
      },
      'R_100',
    ],
    [
      'el del perfil con otro SHA-256',
      { ...derivLogProfileRow('R_100'), quality_profile_sha256: 'a'.repeat(64) },
      'R_100',
    ],
    ['el perfil de otro símbolo', derivLogProfileRow('R_100'), 'R_50'],
    ['el perfil de R_100 en un log del oro', derivLogProfileRow('R_100'), 'frxXAUUSD'],
    ['el perfil del oro en un log de R_100', derivLogProfileRow('frxXAUUSD'), 'R_100'],
  ] as const)(
    '%s falla cerrado: LogProfileUnknownError, un LogIntegrityError',
    (_name, row, symbol) => {
      let thrown: unknown;
      try {
        createDerivLogProfile({ ...source, row, symbol });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(LogProfileUnknownError);
      expect(thrown).toBeInstanceOf(LogIntegrityError);
      expect((thrown as Error).name).toBe('LogProfileUnknownError');
    },
  );
});

describe('readLogQualityProfile', () => {
  const pool = (answer: () => Promise<{ rows: unknown[] }>) => {
    const queries: string[] = [];
    return {
      pool: {
        query: (text: string) => {
          queries.push(text);
          return answer();
        },
      } as unknown as Pick<Pool, 'query'>,
      queries,
    };
  };

  it('lee la fila del esquema pedido, o la del search_path sin él, y solo lee', async () => {
    const row = derivLogProfileRow('R_100');
    const withSchema = pool(() => Promise.resolve({ rows: [row] }));
    expect(await readLogQualityProfile(withSchema.pool, 'buoh_log_000005')).toEqual(row);
    expect(withSchema.queries).toEqual([
      'SELECT profile_id, quality_profile_sha256 FROM "buoh_log_000005".log_quality_profile',
    ]);
    const plain = pool(() => Promise.resolve({ rows: [row] }));
    expect(await readLogQualityProfile(plain.pool)).toEqual(row);
    expect(plain.queries).toEqual([
      'SELECT profile_id, quality_profile_sha256 FROM log_quality_profile',
    ]);
  });

  it('sin fila, null', async () => {
    expect(await readLogQualityProfile(pool(() => Promise.resolve({ rows: [] })).pool)).toBeNull();
  });

  it('sin la tabla (42P01), como un log al que todavía no se le aplicó la 0007, null: no puede tener fila', async () => {
    const missing = Object.assign(new Error('relation does not exist'), { code: '42P01' });
    expect(await readLogQualityProfile(pool(() => Promise.reject(missing)).pool)).toBeNull();
  });

  it('cualquier otro error rechaza con él', async () => {
    const denied = Object.assign(new Error('permission denied'), { code: '42501' });
    await expect(readLogQualityProfile(pool(() => Promise.reject(denied)).pool)).rejects.toBe(
      denied,
    );
  });

  it('una fila con otra forma falla cerrado con LogProfileUnknownError', async () => {
    for (const rows of [
      [{ profile_id: 'x', quality_profile_sha256: 'no-hex' }],
      [{ profile_id: '', quality_profile_sha256: 'a'.repeat(64) }],
      [derivLogProfileRow('R_100'), derivLogProfileRow('R_100')],
    ]) {
      await expect(
        readLogQualityProfile(pool(() => Promise.resolve({ rows })).pool),
      ).rejects.toBeInstanceOf(LogProfileUnknownError);
    }
  });

  it('rechaza un esquema con un nombre que no es de minúsculas, cifras y _', async () => {
    const { pool: fake, queries } = pool(() => Promise.resolve({ rows: [] }));
    await expect(readLogQualityProfile(fake, 'Log; DROP')).rejects.toThrow(TypeError);
    expect(queries).toEqual([]);
  });
});
