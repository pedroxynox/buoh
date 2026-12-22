import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

import {
  canonicalJson,
  researchCandidateListSchema,
  sha256Hex,
  type ResearchCandidateList,
  type ResearchCandidateRow,
} from '@buoh/contracts';
import { ObjectReadError } from '@buoh/market-data-worker/lectura';
import { describe, expect, it, vi } from 'vitest';

import {
  computeSearchStatistics,
  sameStatistics,
  statisticsJobOf,
  summaryStatistics,
  type StatisticsJob,
} from '../src/research/statistics.js';
import type { ResearchObjects } from '../src/research/summaries.js';
import { useDeterminismGuards } from './support.js';

// Los estadísticos suficientes de una búsqueda recalculados desde sus listas (ADR-0025 §3 y §14),
// con un almacenamiento en memoria: las mismas millonésimas que Python sobre las listas que escribe
// research/python, las sumas exactas con varias partes, y cada parte que no es la de su manifiesto.
// Contra el S3 local y el proceso hijo, en integration/family.test.ts.
useDeterminismGuards();

const SEARCH_ID = `sha256:${'4'.repeat(64)}`;

interface PythonSeries {
  readonly role: 'market' | 'shuffled' | 'r_100';
  readonly symbol: 'R_100' | 'frxXAUUSD';
  readonly manifest_sha256: string;
  readonly manifest: ResearchCandidateList;
  readonly parts: readonly string[];
  readonly statistics: Record<'train' | 'validation', Stats>;
}
interface Stats {
  readonly count: number;
  readonly sum_micros: string;
  readonly sum_squares_micros: string;
}

/** Las listas que escribe `research/python` con sus estadísticos (`fixtures/listas-python.py`). */
const PYTHON = JSON.parse(
  readFileSync(new URL('./fixtures/listas-python.json', import.meta.url), 'utf8'),
) as { readonly search_id: string; readonly series: readonly PythonSeries[] };

function memoryObjects() {
  const bytes = new Map<string, Uint8Array>();
  const reads: string[] = [];
  const objects: ResearchObjects = {
    get: (key, maxBytes) => {
      reads.push(key);
      const value = bytes.get(key);
      if (value === undefined) {
        return Promise.reject(new ObjectReadError('not_found', key));
      }
      return value.byteLength > maxBytes
        ? Promise.reject(new ObjectReadError('too_large', key))
        : Promise.resolve(value);
    },
    head: () => Promise.reject(new Error('El cálculo no lee cabeceras.')),
  };
  return { bytes, reads, objects };
}

const encode = (text: string) => new TextEncoder().encode(text);

/** Una fila evaluada, con su métrica en entrenamiento y, si se da, en validación. */
function row(number: number, train: number, validation: number | null = null) {
  return {
    candidate_number: number,
    stage: 'random' as const,
    genome: [number % 7, 3],
    duplicate_of: null,
    train: { metric_micros: train, trade_count: 40 },
    validation: validation === null ? null : { metric_micros: validation, trade_count: 31 },
  } satisfies ResearchCandidateRow;
}

/** Una repetida, sin mediciones. */
const duplicate = (number: number) =>
  ({
    candidate_number: number,
    stage: 'evolutionary' as const,
    genome: [1, 2],
    duplicate_of: 0,
    train: null,
    validation: null,
  }) satisfies ResearchCandidateRow;

interface WrittenPart {
  readonly logical: Uint8Array;
  readonly object: Uint8Array;
}

/**
 * Escribe la lista de una serie como el motor: partes de NDJSON en JCS, de 50 000 filas salvo la
 * última, en gzip, y su manifiesto en JCS, cada una por su SHA-256. Con `lines`, otras líneas en una
 * parte; con `part`, otros bytes guardados con el nombre de la parte, como si alguien la
 * reescribiera; y con `manifest`, otro manifiesto.
 */
function writeList(
  store: Map<string, Uint8Array>,
  input: {
    readonly role: 'market' | 'shuffled' | 'r_100';
    readonly symbol: 'R_100' | 'frxXAUUSD';
    readonly rows: readonly ResearchCandidateRow[];
    readonly location?: 'permanente' | 'temporal';
    readonly lines?: (rows: readonly ResearchCandidateRow[], index: number) => string;
    readonly part?: (part: WrittenPart, index: number) => WrittenPart;
    readonly manifest?: (list: ResearchCandidateList) => ResearchCandidateList;
  },
): StatisticsJob['series'][number] & { readonly partKeys: readonly string[] } {
  const location = input.location ?? 'temporal';
  const parts: ResearchCandidateList['parts'] = [];
  const partKeys: string[] = [];
  for (let start = 0, index = 0; start < input.rows.length; start += 50_000, index += 1) {
    const rows = input.rows.slice(start, start + 50_000);
    const text =
      input.lines?.(rows, index) ?? rows.map((item) => `${canonicalJson(item)}\n`).join('');
    const logical = encode(text);
    const written = { logical, object: new Uint8Array(gzipSync(logical)) };
    const key = `${location}/${sha256Hex(written.object)}`;
    store.set(key, (input.part?.(written, index) ?? written).object);
    partKeys.push(key);
    parts.push({
      part_index: index,
      row_count: rows.length,
      object_sha256: sha256Hex(written.object),
      object_bytes: written.object.byteLength,
      logical_sha256: createHash('sha256').update(written.logical).digest('hex'),
      logical_bytes: written.logical.byteLength,
    });
  }
  const list = researchCandidateListSchema.parse({
    schema_version: '1.0.0',
    search_id: SEARCH_ID,
    role: input.role,
    symbol: input.symbol,
    row_count: input.rows.length,
    parts,
  });
  const text = canonicalJson(input.manifest?.(list) ?? list);
  store.set(`${location}/${sha256Hex(text)}`, encode(text));
  return {
    role: input.role,
    symbol: input.symbol,
    location,
    manifest_sha256: sha256Hex(text),
    row_count: input.rows.length,
    partKeys,
  };
}

/** El trabajo de unas series escritas, sin sus claves. */
const jobOf = (
  series: readonly (StatisticsJob['series'][number] & { readonly partKeys: readonly string[] })[],
): StatisticsJob => ({
  search_id: SEARCH_ID,
  series: series.map((item) => ({
    role: item.role,
    symbol: item.symbol,
    location: item.location,
    manifest_sha256: item.manifest_sha256,
    row_count: item.row_count,
  })),
});

function firstPart(list: ResearchCandidateList): ResearchCandidateList['parts'][number] {
  const part = list.parts[0];
  if (part === undefined) {
    throw new TypeError('La lista no tiene partes.');
  }
  return part;
}

/** Los estadísticos esperados, sumados aquí con `bigint`, sin el código de la API. */
function expected(values: readonly number[]) {
  let sum = 0n;
  let squares = 0n;
  for (const value of values) {
    sum += BigInt(value);
    squares += BigInt(value) * BigInt(value);
  }
  return {
    count: values.length,
    sum_micros: sum.toString(),
    sum_squares_micros: squares.toString(),
  };
}

describe('los estadísticos de Python y de TypeScript (ADR-0025 §14)', () => {
  it('las listas que escribe research/python dan, en millonésimas, sus mismos estadísticos', async () => {
    const { bytes, objects } = memoryObjects();
    const series = PYTHON.series.map((item) => {
      const manifest = canonicalJson(item.manifest);
      expect(sha256Hex(manifest)).toBe(item.manifest_sha256);
      bytes.set(`temporal/${item.manifest_sha256}`, encode(manifest));
      item.parts.forEach((part, index) => {
        const data = new Uint8Array(Buffer.from(part, 'base64'));
        expect(sha256Hex(data)).toBe(item.manifest.parts[index]?.object_sha256);
        bytes.set(`temporal/${sha256Hex(data)}`, data);
      });
      return {
        role: item.role,
        symbol: item.symbol,
        location: 'temporal' as const,
        manifest_sha256: item.manifest_sha256,
        row_count: item.manifest.row_count,
      };
    });
    const outcome = await computeSearchStatistics({ search_id: PYTHON.search_id, series }, objects);
    expect(outcome).toEqual({
      kind: 'computed',
      series: PYTHON.series.map((item) => ({
        role: item.role,
        symbol: item.symbol,
        train: item.statistics.train,
        validation: item.statistics.validation,
      })),
    });
    // Las métricas llegan a ±(2^53 − 1): sus cuadrados no caben exactos en un binario64.
    const squares = BigInt(PYTHON.series[0]?.statistics.train.sum_squares_micros ?? '0');
    expect(squares > BigInt(Number.MAX_SAFE_INTEGER) ** 2n).toBe(true);
  });
});

describe('computeSearchStatistics', () => {
  const MAX = Number.MAX_SAFE_INTEGER;

  // 50 003 filas, cada una validada y comprobada como su JCS: dentro de verify:pr pasó de los 5 s.
  it(
    'suma cada ventana de cada serie, con varias partes, sin las repetidas',
    { timeout: 30_000 },
    async () => {
      const { bytes, objects, reads } = memoryObjects();
      const rows: ResearchCandidateRow[] = [];
      const train: number[] = [];
      const validation: number[] = [];
      for (let number = 0; number < 50_003; number += 1) {
        if (number % 1000 === 7) {
          rows.push(duplicate(number));
          continue;
        }
        const value = number < 3 ? ([MAX, -MAX, 0][number] ?? 0) : (number * 7919) % 2_000_001;
        const measured = number % 4999 === 0 ? -value : null;
        rows.push(row(number, value, measured));
        train.push(value);
        if (measured !== null) {
          validation.push(measured);
        }
      }
      const market = writeList(bytes, { role: 'market', symbol: 'R_100', rows });
      const shuffled = writeList(bytes, {
        role: 'shuffled',
        symbol: 'R_100',
        rows: [row(0, 5, 2), row(1, -3)],
      });
      const outcome = await computeSearchStatistics(jobOf([market, shuffled]), objects);
      expect(outcome).toEqual({
        kind: 'computed',
        series: [
          {
            role: 'market',
            symbol: 'R_100',
            train: expected(train),
            validation: expected(validation),
          },
          {
            role: 'shuffled',
            symbol: 'R_100',
            train: expected([5, -3]),
            validation: expected([2]),
          },
        ],
      });
      // El manifiesto y sus dos partes, y después la otra serie: de una en una.
      expect(reads).toHaveLength(5);
      expect(reads[0]).toBe(`temporal/${market.manifest_sha256}`);
    },
  );

  it('una serie sin filas medidas en validación da ceros', async () => {
    const { bytes, objects } = memoryObjects();
    const series = [
      writeList(bytes, { role: 'market', symbol: 'R_100', rows: [row(0, 1)] }),
      writeList(bytes, { role: 'shuffled', symbol: 'R_100', rows: [duplicate(1)] }),
    ];
    expect(await computeSearchStatistics(jobOf(series), objects)).toEqual({
      kind: 'computed',
      series: [
        { role: 'market', symbol: 'R_100', train: expected([1]), validation: expected([]) },
        { role: 'shuffled', symbol: 'R_100', train: expected([]), validation: expected([]) },
      ],
    });
  });

  /** Una búsqueda de dos series, con la segunda escrita con `change`. */
  async function outcomeWith(
    change: Partial<Parameters<typeof writeList>[1]>,
    after?: (
      store: Map<string, Uint8Array>,
      series: ReturnType<typeof writeList>[],
    ) => ReturnType<typeof writeList>[] | undefined,
  ) {
    const { bytes, objects } = memoryObjects();
    const series = [
      writeList(bytes, { role: 'market', symbol: 'R_100', rows: [row(0, 1, 1)] }),
      writeList(bytes, {
        role: 'shuffled',
        symbol: 'R_100',
        rows: [row(0, 2), row(1, 3)],
        ...change,
      }),
    ];
    return computeSearchStatistics(jobOf(after?.(bytes, series) ?? series), objects);
  }

  it('sin un manifiesto o sin una parte, porque las listas vencieron, da lists_missing', async () => {
    expect(
      await outcomeWith({}, (store, series) => {
        store.delete(`temporal/${series[1]?.manifest_sha256 ?? ''}`);
        return undefined;
      }),
    ).toEqual({ kind: 'lists_missing' });
    expect(
      await outcomeWith({}, (store, series) => {
        for (const key of series[1]?.partKeys ?? []) {
          store.delete(key);
        }
        return undefined;
      }),
    ).toEqual({ kind: 'lists_missing' });
  });

  it('en permanente/, que no se borra, un manifiesto o una parte que falta da part_integrity_failed', async () => {
    expect(
      await outcomeWith({ location: 'permanente' }, (store, series) => {
        store.delete(`permanente/${series[1]?.manifest_sha256 ?? ''}`);
        return undefined;
      }),
    ).toEqual({ kind: 'part_integrity_failed' });
    expect(
      await outcomeWith({ location: 'permanente' }, (store, series) => {
        for (const key of series[1]?.partKeys ?? []) {
          store.delete(key);
        }
        return undefined;
      }),
    ).toEqual({ kind: 'part_integrity_failed' });
  });

  it('una línea de más de 64 KiB no llega a JSON.parse (ADR-0023 §7); una que no es el JCS de su fila no vale', async () => {
    // La misma fila, con espacios dentro de su JSON: no es su JCS.
    const padded = (bytes: number) => {
      const text = canonicalJson(row(1, 3));
      return `${text.slice(0, -1)}${' '.repeat(bytes - text.length)}}`;
    };
    const lines = (bytes: number) => () => `${canonicalJson(row(0, 2))}\n${padded(bytes)}\n`;
    const parse = vi.spyOn(JSON, 'parse');
    expect(await outcomeWith({ lines: lines(64 * 1024) })).toEqual({
      kind: 'part_integrity_failed',
    });
    expect(parse.mock.calls.some(([text]) => text.length === 64 * 1024)).toBe(true);
    parse.mockClear();
    expect(await outcomeWith({ lines: lines(64 * 1024 + 1) })).toEqual({
      kind: 'part_integrity_failed',
    });
    expect(parse.mock.calls.some(([text]) => text.length > 64 * 1024)).toBe(false);
    parse.mockRestore();
  });

  it('una parte o un manifiesto que no son los de su nombre o de su manifiesto dan part_integrity_failed', async () => {
    const integrity = { kind: 'part_integrity_failed' };
    const gz = (text: string) => new Uint8Array(gzipSync(encode(text)));
    const cases: Partial<Parameters<typeof writeList>[1]>[] = [
      // Otros bytes con el nombre de la parte.
      { part: (part) => ({ ...part, object: gz(`${canonicalJson(row(0, 9))}\n`) }) },
      // Del mismo tamaño, pero otros bytes.
      {
        part: (part) => ({ ...part, object: part.object.map((byte, i) => (i === 20 ? 0 : byte)) }),
      },
      // El mismo NDJSON en otro gzip del mismo tamaño: otra cabecera (su byte del sistema).
      { part: (part) => ({ ...part, object: part.object.map((byte, i) => (i === 9 ? 0 : byte)) }) },
      // Más grande que su manifiesto.
      { part: (part) => ({ ...part, object: new Uint8Array([...part.object, 0]) }) },
      // Su manifiesto dice otras filas, otro tamaño o otro hash de su NDJSON.
      {
        manifest: (list) => ({
          ...list,
          row_count: 3,
          parts: [{ ...firstPart(list), row_count: 3 }],
        }),
      },
      { manifest: (list) => ({ ...list, parts: [{ ...firstPart(list), logical_bytes: 10 }] }) },
      {
        manifest: (list) => ({
          ...list,
          parts: [{ ...firstPart(list), logical_sha256: '0'.repeat(64) }],
        }),
      },
      // El manifiesto es de otra búsqueda, de otra serie o de otro símbolo.
      { manifest: (list) => ({ ...list, search_id: `sha256:${'5'.repeat(64)}` }) },
      { manifest: (list) => ({ ...list, role: 'market' }) },
      { manifest: (list) => ({ ...list, symbol: 'frxXAUUSD' }) },
      // Menos filas que su manifiesto, con su NDJSON: el manifiesto dice 2.
      { lines: () => `${canonicalJson(row(0, 2))}\n` },
      // Sus dos filas y el principio de otra, sin su salto de línea.
      {
        lines: () =>
          `${canonicalJson(row(0, 2))}\n${canonicalJson(row(1, 3))}\n{"candidate_number"`,
      },
      // Una fila con un campo de más.
      {
        lines: () => `${canonicalJson(row(0, 2))}\n${canonicalJson({ ...row(1, 3), extra: 1 })}\n`,
      },
      // Una línea que no es una fila válida, una sin su salto de línea y una vacía.
      { lines: () => `${canonicalJson(row(0, 2))}\n{"no":"es una fila"}\n` },
      { lines: () => `${canonicalJson(row(0, 2))}\n${canonicalJson(row(1, 3))}` },
      { lines: () => `${canonicalJson(row(0, 2))}\n\n` },
      {
        lines: () =>
          `${canonicalJson(row(0, 2))}\n${canonicalJson({ ...row(1, 3), train: null })}\n`,
      },
      { lines: () => `${canonicalJson(row(0, 2))}\nno es json\n` },
    ];
    for (const [index, change] of cases.entries()) {
      expect(await outcomeWith(change), String(index)).toEqual(integrity);
    }
    // Un gzip roto o cortado.
    expect(
      await outcomeWith({
        part: (part) => ({ ...part, object: part.object.subarray(0, part.object.byteLength - 4) }),
      }),
    ).toEqual(integrity);
    // Un manifiesto que no es su JCS ni JSON, o que no cumple su contrato.
    for (const text of ['{ "otro": 1 }', 'no es json', '{"schema_version":"1.0.0"}']) {
      expect(
        await outcomeWith({}, (store, series) => {
          const bytes = encode(text);
          store.set(`temporal/${sha256Hex(bytes)}`, bytes);
          const second = series[1];
          return second === undefined
            ? undefined
            : [series[0] ?? second, { ...second, manifest_sha256: sha256Hex(bytes) }];
        }),
        text,
      ).toEqual(integrity);
    }
  });

  it('un gzip que descomprime más que su manifiesto se corta sin leerlo entero', async () => {
    // 64 MiB de ceros caben en unos 64 KiB de gzip, con su nombre y su tamaño en el manifiesto.
    const bomb = new Uint8Array(gzipSync(Buffer.alloc(64 * 1024 * 1024)));
    expect(
      await outcomeWith(
        {
          part: () => ({ logical: new Uint8Array(), object: bomb }),
          manifest: (list) => ({
            ...list,
            parts: list.parts.map((part) => ({
              ...part,
              object_sha256: sha256Hex(bomb),
              object_bytes: bomb.byteLength,
            })),
          }),
        },
        (store) => {
          store.set(`temporal/${sha256Hex(bomb)}`, bomb);
          return undefined;
        },
      ),
    ).toEqual({ kind: 'part_integrity_failed' });
  });

  it('un fallo de R2 se propaga, sin resultado', async () => {
    const failing: ResearchObjects = {
      get: () => Promise.reject(Object.assign(new Error('secreto'), { name: 'TimeoutError' })),
      head: () => Promise.resolve(null),
    };
    const { bytes } = memoryObjects();
    const series = [
      writeList(bytes, { role: 'market', symbol: 'R_100', rows: [row(0, 1)] }),
      writeList(bytes, { role: 'shuffled', symbol: 'R_100', rows: [row(0, 1)] }),
    ];
    await expect(computeSearchStatistics(jobOf(series), failing)).rejects.toThrow('secreto');
  });
});

describe('statisticsJobOf, summaryStatistics y sameStatistics', () => {
  const FIXTURE = JSON.parse(
    readFileSync(
      new URL('../../../packages/contracts/test/fixtures/research-contracts.json', import.meta.url),
      'utf8',
    ),
  ) as { summary: Parameters<typeof statisticsJobOf>[0] };

  it('el trabajo lee la lista de cada serie del resumen, y lo afirmado son sus estadísticos', () => {
    const summary = FIXTURE.summary;
    expect(statisticsJobOf(summary)).toEqual({
      search_id: summary.search_id,
      series: summary.series.map((item) => ({
        role: item.role,
        symbol: item.symbol,
        location: item.list.location,
        manifest_sha256: item.list.manifest_sha256,
        row_count: item.list.row_count,
      })),
    });
    const claimed = summaryStatistics(summary);
    expect(claimed.series.map((item) => item.train)).toEqual(
      summary.series.map((item) => item.statistics.train),
    );
    expect(sameStatistics(claimed, structuredClone(claimed))).toBe(true);
    const other = structuredClone(claimed);
    const first = other.series[0];
    if (first === undefined) {
      throw new TypeError('Sin series.');
    }
    other.series[0] = { ...first, validation: { ...first.validation, sum_micros: '45001' } };
    expect(sameStatistics(claimed, other)).toBe(false);
  });
});
