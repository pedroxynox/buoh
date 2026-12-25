import { canonicalJson, sha256Hex, type SourceEvent } from '@buoh/contracts';
import { createBatchLogConfig, type BatchLogConfig, type PipelineProfile } from '@buoh/domain';

import {
  readDatasetManifest,
  type ObjectReader,
  type SeriesDataset,
} from '../../../backtest/src/index.js';
import { batchSchema } from '../../../backtest/test/support/datasets.js';
import type { ClosedSegmentRead, LogEventRead } from '../../src/sequence.js';
import type {
  DatasetCatalog,
  IndexCursor,
  IndexRow,
  LogSource,
  PublishedDataset,
  ShadowBatchSequence,
} from '../../src/servicio.js';
import { PROFILE, readOf } from './engine.js';

/**
 * Los logs de varias secuencias en memoria, para el arranque y los lotes (PR 3b2 de ADR-0026 §13):
 * la captura de un símbolo y los logs de los horarios y de las cotizaciones, cada log con segmentos
 * de un tamaño fijo, con su índice, sus objetos y sus segmentos cerrados. Las reglas de los lotes
 * son las 4.0.0 con el esquema sintético de `apps/backtest`, como sus datasets. Sin red ni base.
 */
export class MemoryLogs implements LogSource {
  readonly #logs = new Map<string, Map<number, { events: SourceEvent[]; size: number }>>();
  readonly active = new Map<string, number>();
  /** Los eventos cuyo objeto tiene otros bytes, por su identificador. */
  readonly corrupt = new Set<string>();
  /** Los objetos leídos, por su identificador. */
  readonly reads: string[] = [];
  failReads = false;

  constructor(readonly profile_: PipelineProfile = PROFILE) {}

  add(sequence: string, log: number, events: readonly SourceEvent[], segmentEvents = 1_000_000) {
    const logs =
      this.#logs.get(sequence) ?? new Map<number, { events: SourceEvent[]; size: number }>();
    const known = logs.get(log);
    logs.set(log, { events: [...(known?.events ?? []), ...events], size: segmentEvents });
    this.#logs.set(sequence, logs);
  }

  private log(sequence: string, log: number): { events: SourceEvent[]; size: number } {
    return this.#logs.get(sequence)?.get(log) ?? { events: [], size: 1_000_000 };
  }

  private rows(sequence: string, log: number): IndexRow[] {
    const { events, size } = this.log(sequence, log);
    return events.map((event, index) => {
      const read = readOf(event, {
        log_number: log,
        position: index % size,
        segment_index: Math.floor(index / size),
      });
      return {
        byte_length: read.byte_length,
        event_id: read.event_id,
        log_number: log,
        object_sha256: read.object_sha256,
        position: read.position,
        segment_index: read.segment_index,
      };
    });
  }

  activeLog(sequence: string): Promise<number | null> {
    const known = [...(this.#logs.get(sequence)?.keys() ?? [])];
    return Promise.resolve(
      this.active.get(sequence) ?? (known.length === 0 ? null : Math.max(...known)),
    );
  }

  profile(): Promise<PipelineProfile | null> {
    return Promise.resolve(this.profile_);
  }

  batchConfig(sequence: ShadowBatchSequence): Promise<BatchLogConfig | null> {
    return Promise.resolve(
      createBatchLogConfig({
        quality_rule_version: '4.0.0',
        source_schema_bytes: batchSchema,
        source_schema_release: 'synthetic-v1',
        trading_times_symbols: sequence === 'lotes_horarios' ? ['R_100'] : [],
      }),
    );
  }

  logs(sequence: string): Promise<readonly number[]> {
    return Promise.resolve([...(this.#logs.get(sequence)?.keys() ?? [])].sort((a, b) => a - b));
  }

  rowsAfter(
    sequence: string,
    log: number,
    after: IndexCursor,
    limit: number,
  ): Promise<readonly IndexRow[]> {
    return Promise.resolve(
      this.rows(sequence, log)
        .filter(
          (row) =>
            after === null ||
            row.segment_index > after.segment_index ||
            (row.segment_index === after.segment_index && row.position > after.position),
        )
        .slice(0, limit),
    );
  }

  closedSegment(sequence: string, log: number, segment: number): Promise<ClosedSegmentRead | null> {
    const { events, size } = this.log(sequence, log);
    const lines = events
      .slice(segment * size, (segment + 1) * size)
      .map((event) => `${canonicalJson(event)}\n`);
    if ((segment + 1) * size > events.length) {
      return Promise.resolve(null);
    }
    return Promise.resolve({
      checkpoint: null,
      event_count: lines.length,
      log_number: log,
      logical_content_sha256: sha256Hex(lines.join('')),
      segment_index: segment,
    });
  }

  readEvent(sequence: string, row: IndexRow): Promise<LogEventRead> {
    if (this.failReads) {
      return Promise.reject(Object.assign(new Error('sin R2'), { name: 'InternalError' }));
    }
    const { events, size } = this.log(sequence, row.log_number);
    const event = events[row.segment_index * size + row.position];
    if (event === undefined) {
      return Promise.reject(new Error('sin evento'));
    }
    this.reads.push(row.event_id);
    const read = readOf(event, row);
    if (this.corrupt.has(row.event_id)) {
      const bytes = Uint8Array.from(read.bytes);
      bytes[0] = (bytes[0] ?? 0) ^ 1;
      return Promise.resolve({ ...read, bytes });
    }
    return Promise.resolve(read);
  }
}

/** La hora de publicación de los datasets sintéticos de `apps/backtest`. */
export const PUBLISHED_AT_MS = Date.parse('2026-02-01T00:00:00.000Z');

/**
 * Un catálogo en memoria con los datasets publicados, leídos de sus manifiestos, con su hora de
 * publicación, la de los datasets sintéticos u otra, por su identificador.
 */
export async function catalogOf(
  reader: ObjectReader,
  datasets: readonly SeriesDataset[],
  publishedAt: ReadonlyMap<string, number> = new Map(),
): Promise<DatasetCatalog & { readonly items: PublishedDataset[] }> {
  const items: PublishedDataset[] = [];
  for (const dataset of datasets) {
    const core = (await readDatasetManifest(reader, dataset)).manifest_core;
    items.push({
      dataset_id: dataset.dataset_id,
      event_from_ms:
        core.event_time_from_utc === null ? null : Date.parse(core.event_time_from_utc),
      event_to_ms: core.event_time_to_utc === null ? null : Date.parse(core.event_time_to_utc),
      first_segment: dataset.first_segment,
      last_segment: dataset.last_segment,
      log_number: dataset.log_number,
      manifest: dataset.manifest,
      published_at_ms: publishedAt.get(dataset.dataset_id) ?? PUBLISHED_AT_MS,
      quality_profile_sha256: core.quality_profile_sha256,
      sequence: dataset.sequence,
      source_schema_sha256: core.source_schema_sha256,
    });
  }
  return {
    items,
    published: (sequences) =>
      Promise.resolve(items.filter((item) => sequences.includes(item.sequence))),
  };
}
