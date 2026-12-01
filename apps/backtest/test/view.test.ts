import { gunzipSync } from 'node:zlib';

import {
  BACKTEST_PART_ROWS,
  canonicalJson,
  dataViewEventSchema,
  sha256Hex,
  type DataViewEvent,
  type JsonValue,
  type SourceEvent,
} from '@buoh/contracts';
import { DataView } from '@buoh/domain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BacktestError,
  logStartInstant,
  writeDatasetView,
  writeLogEndView,
  writeViewParts,
  type BacktestErrorCode,
  type SavedLogView,
  type SeriesDataset,
  type ViewPart,
} from '../src/index.js';
import { A, at, B, liveProfile, Log, MemoryReader, publishLive } from './support/datasets.js';

// La vista de cada dataset para el motor (ADR-0024 §2 y §9): la vista de un log, derivada desde
// su segmento 0 a través de sus datasets, escrita dataset a dataset con el estado guardado entre
// uno y otro, es la misma que la de `DataView` con el log entero, y su final, con el instante del
// primer evento del log siguiente, también. Cada parte es NDJSON en gzip, una línea en JCS por
// `DataViewEvent`, con 50 000 filas salvo la última. Sin red, reloj ni azar (F1-VECTOR-001).

beforeEach(() => {
  vi.spyOn(Date, 'now').mockImplementation(() => {
    throw new Error('El reloj real no está permitido en el backtest.');
  });
  vi.spyOn(Math, 'random').mockImplementation(() => {
    throw new Error('Math.random no está permitido en el backtest.');
  });
  vi.stubGlobal('fetch', () => {
    throw new Error('La red no está permitida en el backtest.');
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const C = '019b76da-a800-7000-8000-00000000c000';

/**
 * Un log con un hueco que la historia no recupera, con ticks retenidos entre dos datasets, y una
 * continuidad pendiente al terminar: en cinco segmentos, publicados en tres datasets.
 */
function logSegments(): SourceEvent[][] {
  const log = new Log()
    .opened(A, null, at(0))
    .tick(A, 1)
    .tick(A, 2, '100.250')
    .tick(A, 3, '100.375')
    .closed(A, at(3, 500))
    .opened(B, A, at(4))
    .tick(B, 8, '100.500')
    .tick(B, 9, '100.625')
    .unavailable(B, 3, 8, at(10))
    .tick(B, 11, '100.750')
    .tick(B, 11, '100.750')
    .tick(B, 12, '100.875')
    .closed(B, at(12, 500))
    .opened(C, B, at(13))
    .tick(C, 20, '101.000')
    .tick(C, 21, '101.125');
  const { events } = log;
  return [
    events.slice(0, 3),
    events.slice(3, 7),
    events.slice(7, 9),
    events.slice(9, 13),
    events.slice(13),
  ];
}

function publishLog(
  reader: MemoryReader,
  segments: SourceEvent[][],
): [SeriesDataset, SeriesDataset, SeriesDataset] {
  return [
    publishLive(reader, segments.slice(0, 2), { first_segment: 0, log_number: 1 }),
    publishLive(reader, segments.slice(2, 4), { first_segment: 2, log_number: 1 }),
    publishLive(reader, segments.slice(4), { first_segment: 4, log_number: 1 }),
  ];
}

function eventsOf(parts: readonly ViewPart[]): DataViewEvent[] {
  return parts.flatMap((part) => {
    const text = gunzipSync(part.bytes).toString('utf8');
    return text
      .slice(0, -1)
      .split('\n')
      .map((line) => {
        const value = JSON.parse(line) as JsonValue;
        expect(canonicalJson(value)).toBe(line);
        return dataViewEventSchema.parse(value);
      });
  });
}

async function codeOf(promise: Promise<unknown>): Promise<BacktestErrorCode | 'ok'> {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    if (error instanceof BacktestError) {
      return error.code;
    }
    throw error;
  }
}

const END = at(3600);

function present<T>(value: T | null): T {
  if (value === null) {
    throw new TypeError('Falta el valor.');
  }
  return value;
}

describe('la vista de cada dataset', () => {
  it('es la vista del log entero, dataset a dataset y con su final', async () => {
    const reader = new MemoryReader();
    const segments = logSegments();
    const datasets = publishLog(reader, segments);

    const written: ViewPart[][] = [];
    let saved: SavedLogView | null = null;
    for (const dataset of datasets) {
      const parts: ViewPart[] = [];
      const output: Awaited<ReturnType<typeof writeDatasetView>> = await writeDatasetView({
        dataset,
        reader,
        saved,
        write: (part) => {
          parts.push(part);
        },
      });
      expect(output.part_count).toBe(parts.length);
      written.push(parts);
      // El motor guarda el estado en JSON entre un dataset y el siguiente.
      saved = JSON.parse(canonicalJson(output.saved as unknown as JsonValue)) as SavedLogView;
    }
    const tail: ViewPart[] = [];
    const last = datasets[2];
    await writeLogEndView({
      dataset: last,
      instant_utc: END,
      reader,
      saved: present(saved),
      write: (part) => {
        tail.push(part);
      },
    });

    // El oráculo: la vista con el log entero, con el segmento del log de cada evento.
    const view = new DataView(liveProfile());
    const expected = segments.map((segment, index) => {
      const dataset = datasets[index < 2 ? 0 : index < 4 ? 1 : 2];
      return segment.flatMap((event) =>
        view.apply(event, { dataset_id: dataset.dataset_id, segment_index: index }),
      );
    });
    const expectedTail = view.finish(END);

    expect(written.map(eventsOf)).toEqual([
      [...(expected[0] ?? []), ...(expected[1] ?? [])],
      [...(expected[2] ?? []), ...(expected[3] ?? [])],
      expected[4],
    ]);
    expect(eventsOf(tail)).toEqual(expectedTail);
    // El log tiene ticks retenidos al cruzar de dataset y al terminar, y un tick repetido.
    expect(expectedTail.length).toBeGreaterThan(0);
    expect(
      eventsOf(written[1] ?? [])
        .filter((event) => event.kind === 'tick')
        .map((event) => event.instant_utc),
    ).toContain(at(10));
  });

  it('cada parte lleva el SHA-256 de su gzip y de su NDJSON, y su número de filas', async () => {
    const reader = new MemoryReader();
    const [dataset] = publishLog(reader, logSegments());
    const parts: ViewPart[] = [];
    await writeDatasetView({
      dataset,
      reader,
      saved: null,
      write: (part) => {
        parts.push(part);
      },
    });
    for (const part of parts) {
      const logical = gunzipSync(part.bytes);
      expect([
        part.object_sha256,
        part.object_bytes,
        part.logical_sha256,
        part.logical_bytes,
        part.row_count,
      ]).toEqual([
        sha256Hex(part.bytes),
        part.bytes.byteLength,
        sha256Hex(logical),
        logical.byteLength,
        logical.toString('utf8').split('\n').length - 1,
      ]);
    }
  });

  // Escribe más de 50 000 eventos: en un runner lento de CI tardó 6,6 s el 2026-12-01.
  it('parte cada 50 000 filas, salvo la última', { timeout: 60_000 }, async () => {
    const view = new DataView(liveProfile());
    const log = new Log().opened(A, null, at(0)).tick(A, 1);
    const [tick] = log.events
      .flatMap((event) =>
        view.apply(event, { dataset_id: `sha256:${'0'.repeat(64)}`, segment_index: 0 }),
      )
      .filter((event) => event.kind === 'tick');
    const parts: ViewPart[] = [];
    const result = await writeViewParts(
      Array.from({ length: BACKTEST_PART_ROWS + 1 }, () => tick as DataViewEvent),
      (part) => {
        parts.push(part);
      },
    );
    expect(result).toEqual({ event_count: BACKTEST_PART_ROWS + 1, part_count: 2 });
    expect(parts.map((part) => [part.part_index, part.row_count])).toEqual([
      [0, BACKTEST_PART_ROWS],
      [1, 1],
    ]);
  });

  it('falla si el dataset no sigue a la vista de su log', async () => {
    const reader = new MemoryReader();
    const [first, second, third] = publishLog(reader, logSegments());
    const write = () => undefined;
    expect(await codeOf(writeDatasetView({ dataset: second, reader, saved: null, write }))).toBe(
      'series_not_contiguous',
    );
    const { saved } = await writeDatasetView({ dataset: first, reader, saved: null, write });
    expect(await codeOf(writeDatasetView({ dataset: third, reader, saved, write }))).toBe(
      'series_not_contiguous',
    );
    expect(
      await codeOf(
        writeDatasetView({ dataset: { ...second, log_number: 2 }, reader, saved, write }),
      ),
    ).toBe('series_not_contiguous');
    expect(
      await codeOf(
        writeDatasetView({ dataset: { ...second, last_segment: 4 }, reader, saved, write }),
      ),
    ).toBe('series_not_contiguous');
    expect(
      await codeOf(
        writeDatasetView({ dataset: { ...second, verified: false }, reader, saved, write }),
      ),
    ).toBe('dataset_not_verified');
  });

  it('falla con log_not_derivable si un dataset no tiene el perfil de su log', async () => {
    const reader = new MemoryReader();
    const segments = logSegments();
    const first = publishLive(reader, segments.slice(0, 2), { first_segment: 0, log_number: 1 });
    const other = publishLive(
      reader,
      segments.slice(2, 4),
      { first_segment: 2, log_number: 1 },
      liveProfile('synthetic-backtest-otro'),
    );
    const write = () => undefined;
    const { saved } = await writeDatasetView({ dataset: first, reader, saved: null, write });
    expect(await codeOf(writeDatasetView({ dataset: other, reader, saved, write }))).toBe(
      'log_not_derivable',
    );
  });

  it('falla con log_not_derivable si el log no se deriva a través de sus datasets', async () => {
    // Cada dataset se publica derivado desde el estado vacío; el log entero cierra A dos veces.
    const reader = new MemoryReader();
    const log = new Log().opened(A, null, at(0)).tick(A, 1).closed(A, at(1, 500));
    const again = new Log('019b76da-a800-7000-8000-1').closed(A, at(2));
    const first = publishLive(reader, [log.events], { first_segment: 0, log_number: 1 });
    const second = publishLive(reader, [again.events], { first_segment: 1, log_number: 1 });
    const write = () => undefined;
    const { saved } = await writeDatasetView({ dataset: first, reader, saved: null, write });
    expect(await codeOf(writeDatasetView({ dataset: second, reader, saved, write }))).toBe(
      'log_not_derivable',
    );
  });

  it('el final del log es el del último dataset que se aplicó', async () => {
    const reader = new MemoryReader();
    const [first, second] = publishLog(reader, logSegments());
    const write = () => undefined;
    const { saved } = await writeDatasetView({ dataset: first, reader, saved: null, write });
    await expect(
      writeLogEndView({ dataset: second, instant_utc: END, reader, saved, write }),
    ).rejects.toThrow(TypeError);
  });

  it('da el instante del primer evento de un log', async () => {
    const reader = new MemoryReader();
    const [first, second] = publishLog(reader, logSegments());
    expect(await logStartInstant(reader, first)).toBe(at(0));
    expect(await codeOf(logStartInstant(reader, second))).toBe('series_not_contiguous');
  });
});
