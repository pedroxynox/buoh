import {
  canonicalJson,
  deriveStrategyVersionId,
  RESEARCH_DOCUMENT_MAX_BYTES,
  researchConfirmationSpecSchema,
  sha256Hex,
  type JsonValue,
  type ResearchConfirmationSpec,
  type ResearchConfirmationSummary,
  type ResearchSearchSummary,
} from '@buoh/contracts';
import { ObjectReadError } from '@buoh/market-data-worker/lectura';
import { describe, expect, it } from 'vitest';

import { StorageUnavailableError } from '../src/errors.js';
import {
  checkConfirmationLists,
  checkConfirmationVersions,
  confirmationRejection,
  confirmationStatisticsOutcome,
  ResearchConfirmationRejectedError,
} from '../src/research/confirmations.js';
import type { ResearchObjects } from '../src/research/summaries.js';
import { confirmationFixture, confirmationObjects } from './confirmation-fixture.js';
import { useDeterminismGuards } from './support.js';

// Lo que la API comprueba de una confirmación en ticks y de su resumen (ADR-0033 §3 y §4; PR 3b1 de
// su §9), sin PostgreSQL: sus reglas con la búsqueda en velas y su resumen, la copia de las listas en
// permanente/ y la versión en ticks de cada finalista en permanente/estrategias/, con un
// almacenamiento en memoria. Contra PostgreSQL y el S3 local, en integration/research.test.ts.
useDeterminismGuards();

const encode = (text: string) => new TextEncoder().encode(text);

/** Un almacenamiento en memoria con los objetos de la confirmación, que anota cada lectura. */
function memoryObjects(fixture = confirmationFixture()) {
  const stored = confirmationObjects(fixture);
  const bytes = new Map([...stored.bytes].map(([key, text]) => [key, encode(text)]));
  const sizes = new Map(stored.sizes);
  const reads: string[] = [];
  const objects: ResearchObjects = {
    get: (key, maxBytes) => {
      reads.push(`get ${key} ${String(maxBytes)}`);
      const value = bytes.get(key);
      if (value === undefined) {
        return Promise.reject(new ObjectReadError('not_found', key));
      }
      return value.byteLength > maxBytes
        ? Promise.reject(new ObjectReadError('too_large', key))
        : Promise.resolve(value);
    },
    head: (key) => {
      reads.push(`head ${key}`);
      return Promise.resolve(sizes.get(key) ?? null);
    },
  };
  return { fixture, bytes, sizes, reads, objects };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => 'aceptado',
    (error: unknown) =>
      error instanceof ResearchConfirmationRejectedError ? error.reason : (error as Error).name,
  );
}

function spec(
  edit: (value: ResearchConfirmationSpec) => void,
  fixture = confirmationFixture(),
): ResearchConfirmationSpec {
  const value = structuredClone(fixture.spec);
  edit(value);
  return value;
}

function searchSummary(
  edit: (value: ResearchSearchSummary) => void,
  fixture = confirmationFixture(),
): ResearchSearchSummary {
  const value = structuredClone(fixture.searchSummary);
  edit(value);
  return value;
}

describe('las reglas de una confirmación con su búsqueda en velas (ADR-0033 §1 y §3)', () => {
  const fixture = confirmationFixture();
  const check = (
    value: ResearchConfirmationSpec = fixture.spec,
    summary: ResearchSearchSummary = fixture.searchSummary,
    search = fixture.search,
  ) => confirmationRejection(value, fixture.searchId, search, summary);

  it('el ejemplo se registra', () => {
    expect(check()).toBeNull();
  });

  it('una confirmación de otra búsqueda, con otro período o de otra versión del motor es confirmation_mismatch', () => {
    expect(
      check(
        spec((value) => {
          value.search_id = `sha256:${'0'.repeat(64)}`;
        }),
      ),
    ).toBe('confirmation_mismatch');
    expect(
      check(
        spec((value) => {
          value.execution.latency_ms = 0;
        }),
      ),
    ).toBe('confirmation_mismatch');
    const older = structuredClone(fixture.search);
    older.versions.engine = '1.0.0';
    expect(check(fixture.spec, fixture.searchSummary, older)).toBe('confirmation_mismatch');
  });

  it('una búsqueda con la PBO por encima de 0,5 o un control sin calcular es not_confirmable; sin PBO, no', () => {
    const at = (pbo: string | null) =>
      check(
        fixture.spec,
        searchSummary((value) => {
          value.pbo = pbo;
        }),
      );
    expect(at('0.500000')).toBeNull();
    expect(at('0.500001')).toBe('not_confirmable');
    expect(at('1.000000')).toBe('not_confirmable');
    // Como `_eligible` del motor: una búsqueda sin PBO calculada no se detiene por ella.
    expect(at(null)).toBeNull();
    expect(
      check(
        fixture.spec,
        searchSummary((value) => {
          const shuffled = value.series[1];
          if (shuffled !== undefined) shuffled.control = 'not_computed';
        }),
      ),
    ).toBe('not_confirmable');
    // Un control que aprueba no la detiene: la regla de los 4 de 20 la lleva el motor.
    expect(
      check(
        fixture.spec,
        searchSummary((value) => {
          const shuffled = value.series[1];
          if (shuffled !== undefined) shuffled.control = 'approved';
        }),
      ),
    ).toBeNull();
  });

  it('confirma todas las finalistas del resumen, en su orden, o es finalists_mismatch', () => {
    const numbers = (candidates: number[]) =>
      spec((value) => {
        value.candidate_numbers = candidates;
        value.validation_finalists = candidates.length;
      });
    expect(check(numbers([3, 17]))).toBe('finalists_mismatch');
    expect(check(numbers([3, 17, 42, 50]))).toBe('finalists_mismatch');
    expect(check(numbers([3, 18, 42]))).toBe('finalists_mismatch');
    expect(researchConfirmationSpecSchema.safeParse(numbers([17, 3, 42])).success).toBe(false);
  });

  it('las listas son las del resumen, por el SHA-256 de su manifiesto, o es list_mismatch', () => {
    expect(
      check(
        spec((value) => {
          const shuffled = value.lists.manifests[1];
          if (shuffled !== undefined) shuffled.manifest_sha256 = '0'.repeat(64);
        }),
      ),
    ).toBe('list_mismatch');
  });
});

describe('la copia de las listas en permanente/ (ADR-0033 §1)', () => {
  it('lee cada manifiesto de permanente/, con su techo de 1 MiB, y solo la cabecera de cada parte', async () => {
    const { fixture, objects, reads } = memoryObjects();
    await expect(checkConfirmationLists(fixture.searchSummary, objects)).resolves.toBeUndefined();
    expect(reads).toEqual(
      fixture.lists.flatMap((item) => [
        `get permanente/${item.sha256} ${String(RESEARCH_DOCUMENT_MAX_BYTES)}`,
        ...item.list.parts.map((part) => `head permanente/${part.object_sha256}`),
      ]),
    );
  });

  it('una lista que solo está en temporal/ es list_missing; con otros bytes, list_invalid; sin una parte, part_missing', async () => {
    const missing = memoryObjects();
    const market = missing.fixture.lists[0];
    missing.bytes.delete(`permanente/${market?.sha256 ?? ''}`);
    expect(
      await rejection(checkConfirmationLists(missing.fixture.searchSummary, missing.objects)),
    ).toBe('list_missing');

    const invalid = memoryObjects();
    const shuffled = invalid.fixture.lists[1];
    invalid.bytes.set(`permanente/${shuffled?.sha256 ?? ''}`, encode(`${shuffled?.text ?? ''} `));
    expect(
      await rejection(checkConfirmationLists(invalid.fixture.searchSummary, invalid.objects)),
    ).toBe('list_invalid');

    const part = memoryObjects();
    const first = part.fixture.lists[0]?.list.parts[1];
    part.sizes.delete(`permanente/${first?.object_sha256 ?? ''}`);
    expect(await rejection(checkConfirmationLists(part.fixture.searchSummary, part.objects))).toBe(
      'part_missing',
    );
  });

  it('una copia de otra búsqueda es list_mismatch, y R2 caído, StorageUnavailableError', async () => {
    const other = memoryObjects();
    const market = other.fixture.lists[0];
    const foreign = canonicalJson({
      ...(market?.list as unknown as Record<string, JsonValue>),
      search_id: `sha256:${'0'.repeat(64)}`,
    });
    const summary = searchSummary((value) => {
      const series = value.series[0];
      if (series !== undefined) series.list.manifest_sha256 = sha256Hex(foreign);
    }, other.fixture);
    other.bytes.set(`permanente/${sha256Hex(foreign)}`, encode(foreign));
    expect(await rejection(checkConfirmationLists(summary, other.objects))).toBe('list_mismatch');

    const down: ResearchObjects = {
      get: () => Promise.reject(new Error('caído')),
      head: () => Promise.reject(new Error('caído')),
    };
    const fixture = confirmationFixture();
    await expect(checkConfirmationLists(fixture.searchSummary, down)).rejects.toBeInstanceOf(
      StorageUnavailableError,
    );
  });
});

describe('la versión en ticks de cada finalista en permanente/estrategias/ (ADR-0033 §2 y §4)', () => {
  const versions = (
    summary: ResearchConfirmationSummary,
    stored: ReturnType<typeof memoryObjects>,
  ) =>
    checkConfirmationVersions(
      summary,
      stored.fixture.search,
      stored.fixture.searchSummary,
      stored.objects,
    );

  it('lee cada versión en ticks por su huella, en el orden del resumen, con su techo de 1 MiB', async () => {
    const stored = memoryObjects();
    await expect(versions(stored.fixture.summary, stored)).resolves.toBeUndefined();
    expect(stored.reads).toEqual(
      stored.fixture.summary.finalists.map(
        (item) =>
          `get permanente/estrategias/${item.strategy_version_id.slice(7)} ${String(RESEARCH_DOCUMENT_MAX_BYTES)}`,
      ),
    );
  });

  it('una versión que no está es definition_missing; con otros bytes, otro JCS o demasiado grande, definition_invalid', async () => {
    const stored = memoryObjects();
    const key = `permanente/estrategias/${stored.fixture.summary.finalists[1]?.strategy_version_id.slice(7) ?? ''}`;
    const text = new TextDecoder().decode(stored.bytes.get(key));
    stored.bytes.delete(key);
    expect(await rejection(versions(stored.fixture.summary, stored))).toBe('definition_missing');
    for (const bytes of [
      encode(`${text} `),
      encode(JSON.stringify(JSON.parse(text), null, 1)),
      new Uint8Array(RESEARCH_DOCUMENT_MAX_BYTES + 1),
    ]) {
      stored.bytes.set(key, bytes);
      expect(await rejection(versions(stored.fixture.summary, stored))).toBe('definition_invalid');
    }
    // La versión en ticks de otra finalista, en JCS, bajo el nombre de la suya: su SHA-256 no es
    // su nombre.
    const renamed = memoryObjects();
    const [own, next] = renamed.fixture.summary.finalists;
    const nextText = renamed.bytes.get(
      `permanente/estrategias/${next?.strategy_version_id.slice(7) ?? ''}`,
    );
    if (nextText !== undefined) {
      renamed.bytes.set(
        `permanente/estrategias/${own?.strategy_version_id.slice(7) ?? ''}`,
        nextText,
      );
    }
    expect(await rejection(versions(renamed.fixture.summary, renamed))).toBe('definition_invalid');
    // La suya, con su SHA-256 por nombre, pero sin escribirla en JCS.
    const pretty = memoryObjects();
    const spaced = JSON.stringify(pretty.fixture.ticks[0], null, 1);
    pretty.bytes.set(`permanente/estrategias/${sha256Hex(spaced)}`, encode(spaced));
    const prettySummary = structuredClone(pretty.fixture.summary);
    const prettyRow = prettySummary.finalists[0];
    if (prettyRow !== undefined) prettyRow.strategy_version_id = `sha256:${sha256Hex(spaced)}`;
    expect(await rejection(versions(prettySummary, pretty))).toBe('definition_invalid');
    // Con su nombre, pero no una StrategyDefinition: también definition_invalid.
    const other = memoryObjects();
    const foreign = canonicalJson({ hola: 'mundo' });
    const summary = structuredClone(other.fixture.summary);
    const row = summary.finalists[0];
    if (row !== undefined) row.strategy_version_id = `sha256:${sha256Hex(foreign)}`;
    other.bytes.set(`permanente/estrategias/${sha256Hex(foreign)}`, encode(foreign));
    expect(await rejection(versions(summary, other))).toBe('definition_invalid');
  });

  it('la definición en velas, o la versión en ticks de otra finalista, es version_mismatch', async () => {
    const stored = memoryObjects();
    const candle = stored.fixture.candles[0];
    const text = canonicalJson(candle as unknown as JsonValue);
    stored.bytes.set(`permanente/estrategias/${sha256Hex(text)}`, encode(text));
    const withCandle = structuredClone(stored.fixture.summary);
    const first = withCandle.finalists[0];
    if (first !== undefined && candle !== undefined) {
      first.strategy_version_id = deriveStrategyVersionId(candle);
    }
    expect(await rejection(versions(withCandle, stored))).toBe('version_mismatch');

    const swapped = structuredClone(stored.fixture.summary);
    const [a, b] = swapped.finalists;
    if (a !== undefined && b !== undefined) {
      [a.strategy_version_id, b.strategy_version_id] = [
        b.strategy_version_id,
        a.strategy_version_id,
      ];
    }
    expect(await rejection(versions(swapped, stored))).toBe('version_mismatch');
  });

  it('con el perfil de otra búsqueda en velas, ninguna versión en ticks es la de su finalista', async () => {
    const stored = memoryObjects();
    const search = structuredClone(stored.fixture.search);
    search.market.quality_profile_sha256 = '0'.repeat(64);
    await expect(
      rejection(
        checkConfirmationVersions(
          stored.fixture.summary,
          search,
          stored.fixture.searchSummary,
          stored.objects,
        ),
      ),
    ).resolves.toBe('version_mismatch');
  });
});

describe('los estadísticos del resumen (ADR-0033 §4)', () => {
  it('son consistent si son los de sus filas, e inconsistent si no, sin rechazar el resumen', () => {
    const { summary } = confirmationFixture();
    expect(confirmationStatisticsOutcome(summary)).toBe('consistent');
    const other = structuredClone(summary);
    other.statistics.validation.sum_micros = String(
      BigInt(other.statistics.validation.sum_micros) + 1n,
    );
    expect(confirmationStatisticsOutcome(other)).toBe('inconsistent');
    const count = structuredClone(summary);
    count.statistics.train.count -= 1;
    expect(confirmationStatisticsOutcome(count)).toBe('inconsistent');
  });
});
