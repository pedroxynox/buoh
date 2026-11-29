import { readFileSync } from 'node:fs';

import {
  canonicalJson,
  RESEARCH_DOCUMENT_MAX_BYTES,
  researchSearchSummarySchema,
  sha256Hex,
  type ResearchCandidateList,
  type ResearchSearchSummary,
} from '@buoh/contracts';
import { ObjectReadError } from '@buoh/market-data-worker/lectura';
import { describe, expect, it } from 'vitest';

import { StorageUnavailableError } from '../src/errors.js';
import {
  checkSummaryLists,
  ResearchSummaryRejectedError,
  type ResearchObjects,
} from '../src/research/summaries.js';
import { useDeterminismGuards } from './support.js';

// Las listas de un resumen en buoh-investigacion (ADR-0023 §6 y §7) con un almacenamiento en
// memoria: el manifiesto de cada serie, en su prefijo, con su techo, su nombre y su contrato, y la
// cabecera de cada parte. Contra PostgreSQL y el S3 local, en integration/research.test.ts.
useDeterminismGuards();

const FIXTURE = JSON.parse(
  readFileSync(
    new URL('../../../packages/contracts/test/fixtures/research-contracts.json', import.meta.url),
    'utf8',
  ),
) as { summary: ResearchSearchSummary };

/** Un almacenamiento en memoria que anota cada lectura: bytes por clave y tamaños de las partes. */
function memoryObjects() {
  const bytes = new Map<string, Uint8Array>();
  const sizes = new Map<string, number>();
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
      return Promise.resolve(sizes.get(key) ?? bytes.get(key)?.byteLength ?? null);
    },
  };
  return { bytes, sizes, reads, objects };
}

const encode = (text: string) => new TextEncoder().encode(text);

/** Las partes de una lista de `rows` filas: de 50 000 salvo la última, con un hash por serie. */
function partsOf(role: string, rows: number): ResearchCandidateList['parts'] {
  const parts: ResearchCandidateList['parts'] = [];
  for (let index = 0; index * 50_000 < rows; index += 1) {
    parts.push({
      part_index: index,
      row_count: Math.min(50_000, rows - index * 50_000),
      object_sha256: sha256Hex(`parte ${role} ${String(index)}`),
      object_bytes: 1000 + index,
      logical_sha256: sha256Hex(`filas ${role} ${String(index)}`),
      logical_bytes: 5000 + index,
    });
  }
  return parts;
}

/**
 * El resumen del ejemplo con sus listas guardadas en `location`: cada manifiesto en JCS, nombrado por
 * su SHA-256, y sus partes con su tamaño. `edit` cambia el manifiesto de una serie antes de guardarlo.
 */
function storedSummary(
  location: 'permanente' | 'temporal' = 'temporal',
  edit: (list: ResearchCandidateList, index: number) => ResearchCandidateList = (list) => list,
) {
  const store = memoryObjects();
  const base = structuredClone(FIXTURE.summary);
  const series = base.series.map((item, index) => {
    const list = edit(
      {
        schema_version: '1.0.0',
        search_id: base.search_id,
        role: item.role,
        symbol: item.symbol,
        row_count: item.list.row_count,
        parts: partsOf(item.role, item.list.row_count),
      },
      index,
    );
    const text = canonicalJson(list);
    const sha256 = sha256Hex(text);
    store.bytes.set(`${location}/${sha256}`, encode(text));
    for (const part of list.parts) {
      store.sizes.set(`${location}/${part.object_sha256}`, part.object_bytes);
    }
    return { ...item, list: { ...item.list, manifest_sha256: sha256, location } };
  });
  const summary = researchSearchSummarySchema.parse({ ...base, series });
  return { ...store, summary };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => 'aceptado',
    (error: unknown) =>
      error instanceof ResearchSummaryRejectedError ? error.reason : (error as Error).name,
  );
}

describe('las listas de un resumen en buoh-investigacion (ADR-0023 §6)', () => {
  it('lee cada manifiesto con su techo de 1 MiB y solo la cabecera de cada parte, en su prefijo', async () => {
    for (const location of ['temporal', 'permanente'] as const) {
      const { objects, reads, summary } = storedSummary(location);
      await expect(checkSummaryLists(summary, objects)).resolves.toBeUndefined();
      const expected = summary.series.flatMap((item) => [
        `get ${location}/${item.list.manifest_sha256} ${String(RESEARCH_DOCUMENT_MAX_BYTES)}`,
        `head ${location}/${sha256Hex(`parte ${item.role} 0`)}`,
        `head ${location}/${sha256Hex(`parte ${item.role} 1`)}`,
      ]);
      expect(reads).toEqual(expected);
    }
  });

  it('un manifiesto que no está en su prefijo es list_missing; uno de más de 1 MiB, list_invalid', async () => {
    const stored = storedSummary('permanente');
    const moved = memoryObjects();
    for (const [key, value] of stored.bytes) {
      moved.bytes.set(key.replace(/^permanente\//u, 'temporal/'), value);
    }
    expect(await rejection(checkSummaryLists(stored.summary, moved.objects))).toBe('list_missing');

    const large = storedSummary();
    const key = `temporal/${large.summary.series[0]?.list.manifest_sha256 ?? ''}`;
    large.bytes.set(key, new Uint8Array(RESEARCH_DOCUMENT_MAX_BYTES + 1));
    expect(await rejection(checkSummaryLists(large.summary, large.objects))).toBe('list_invalid');
  });

  it('un manifiesto cuyo SHA-256 no es su nombre, que no es JCS, UTF-8 o un ResearchCandidateList, es list_invalid', async () => {
    const key = (stored: ReturnType<typeof storedSummary>) =>
      `temporal/${stored.summary.series[1]?.list.manifest_sha256 ?? ''}`;
    // Otro manifiesto válido de la misma serie, en JCS, bajo el nombre del suyo.
    const other = storedSummary();
    const own = JSON.parse(
      new TextDecoder().decode(other.bytes.get(key(other))),
    ) as ResearchCandidateList;
    const parts = own.parts.map((part) => ({ ...part, logical_bytes: part.logical_bytes + 1 }));
    other.bytes.set(key(other), encode(canonicalJson({ ...own, parts })));
    expect(await rejection(checkSummaryLists(other.summary, other.objects))).toBe('list_invalid');

    // Bytes que no son el JCS de su contenido, con su propio SHA-256 como nombre.
    const named = (bytes: Uint8Array) => {
      const stored = storedSummary();
      const sha256 = sha256Hex(bytes);
      stored.bytes.set(`temporal/${sha256}`, bytes);
      const summary = structuredClone(stored.summary);
      const series = summary.series[1];
      if (series !== undefined) {
        series.list.manifest_sha256 = sha256;
      }
      return { ...stored, summary };
    };
    const list = JSON.parse(
      new TextDecoder().decode(
        other.bytes.get(`temporal/${other.summary.series[0]?.list.manifest_sha256 ?? ''}`),
      ),
    ) as ResearchCandidateList;
    const shuffled = { ...list, role: 'shuffled' as const, parts: partsOf('shuffled', 50_003) };
    for (const bytes of [
      encode(JSON.stringify(shuffled, null, 2)),
      encode(canonicalJson({ ...shuffled, row_count: 50_004 })),
      encode(canonicalJson({ ...shuffled, schema_version: '2.0.0' })),
      new Uint8Array([0x7b, 0xff, 0x7d]),
      encode('no es JSON'),
      // Un BOM delante del JCS: el nombre ya no es el SHA-256 del JCS de su contenido.
      new Uint8Array([0xef, 0xbb, 0xbf, ...encode(canonicalJson(shuffled))]),
    ]) {
      const stored = named(bytes);
      expect(await rejection(checkSummaryLists(stored.summary, stored.objects))).toBe(
        'list_invalid',
      );
    }
    // El mismo contenido en JCS sí vale: la escritura es lo único que cambia.
    const good = named(encode(canonicalJson(shuffled)));
    expect(await rejection(checkSummaryLists(good.summary, good.objects))).toBe('aceptado');
  });

  it('un manifiesto de otra búsqueda, de otra serie o con otras filas es list_mismatch', async () => {
    for (const edit of [
      (list: ResearchCandidateList) => ({ ...list, search_id: `sha256:${'0'.repeat(64)}` }),
      (list: ResearchCandidateList, index: number) =>
        index === 1 ? { ...list, role: 'market' as const } : list,
      (list: ResearchCandidateList, index: number) =>
        index === 0 ? { ...list, symbol: 'R_100' as const, role: 'r_100' as const } : list,
      // Solo el símbolo: la barajada de R_100 es un ResearchCandidateList válido.
      (list: ResearchCandidateList, index: number) =>
        index === 1 ? { ...list, symbol: 'R_100' as const } : list,
      (list: ResearchCandidateList, index: number) =>
        index === 2 ? { ...list, row_count: 50_002, parts: partsOf(list.role, 50_002) } : list,
    ]) {
      const stored = storedSummary('temporal', edit);
      expect(await rejection(checkSummaryLists(stored.summary, stored.objects))).toBe(
        'list_mismatch',
      );
    }
  });

  it('una parte que no está en su prefijo, o con otro tamaño, es part_missing', async () => {
    const missing = storedSummary();
    missing.sizes.delete(`temporal/${sha256Hex('parte r_100 1')}`);
    expect(await rejection(checkSummaryLists(missing.summary, missing.objects))).toBe(
      'part_missing',
    );
    const resized = storedSummary();
    resized.sizes.set(`temporal/${sha256Hex('parte shuffled 0')}`, 999);
    expect(await rejection(checkSummaryLists(resized.summary, resized.objects))).toBe(
      'part_missing',
    );
  });

  it('si R2 no responde a una lectura o a una cabecera, storage_unavailable con su motivo', async () => {
    const timeout = Object.assign(new Error('plazo sintético'), { name: 'TimeoutError' });
    const stored = storedSummary();
    const failing = (which: 'get' | 'head'): ResearchObjects => ({
      get: (key, maxBytes) =>
        which === 'get' ? Promise.reject(timeout) : stored.objects.get(key, maxBytes),
      head: (key) => (which === 'head' ? Promise.reject(timeout) : stored.objects.head(key)),
    });
    for (const which of ['get', 'head'] as const) {
      const error = await checkSummaryLists(stored.summary, failing(which)).catch(
        (value: unknown) => value,
      );
      expect(error).toBeInstanceOf(StorageUnavailableError);
      expect((error as StorageUnavailableError).reason).toBe('TimeoutError');
    }
  });
});
