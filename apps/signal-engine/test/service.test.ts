import {
  canonicalJson,
  sha256Hex,
  type ShadowChainRow,
  type ShadowEngineStatus,
  type SignalEvent,
  type SourceEvent,
} from '@buoh/contracts';
import type { PipelineProfile } from '@buoh/domain';
import { describe, expect, it } from 'vitest';

import type { EngineSnapshot, RegisteredRows } from '../src/index.js';
import {
  INDEX_PAGE_ROWS,
  ShadowService,
  type CaptureSource,
  type IndexCursor,
  type IndexRow,
  type ServiceAlert,
  type SignalStore,
  type SignalWrite,
  type StoredState,
} from '../src/servicio.js';
import type { ClosedSegmentRead, LogEventRead } from '../src/sequence.js';
import {
  A,
  activationOf,
  at,
  dayRecords,
  definition,
  Log,
  PROFILE,
  readOf,
  ticks,
} from './support/engine.js';

/**
 * El servicio del motor (`ShadowService`; PR 3b1 de ADR-0026 §13) sin red ni base: una captura en
 * memoria, con su índice y sus segmentos, y un almacén en memoria. El reloj es falso. Las pruebas
 * contra PostgreSQL y R2 están en `integration/servicio.test.ts`.
 */

/** Una captura en memoria de R_100: los eventos de cada log y dónde cierra cada segmento. */
class MemoryCapture implements CaptureSource {
  readonly logs = new Map<number, SourceEvent[]>();
  /** El tamaño de cada segmento de cada log, menos el abierto, que lleva el resto. */
  readonly sizes = new Map<number, number[]>();
  /** Cuántos segmentos de cada log tienen su fila de cierre; sin dato, todos los de `sizes`. */
  readonly closedRows = new Map<number, number>();
  active = 1;
  failReads = false;

  add(log: number, events: readonly SourceEvent[]): void {
    this.logs.set(log, [...(this.logs.get(log) ?? []), ...events]);
  }

  private place(log: number, index: number): { segment_index: number; position: number } {
    let start = 0;
    let segment = 0;
    for (const size of this.sizes.get(log) ?? []) {
      if (index < start + size) {
        return { position: index - start, segment_index: segment };
      }
      start += size;
      segment += 1;
    }
    return { position: index - start, segment_index: segment };
  }

  private rows(log: number): IndexRow[] {
    return (this.logs.get(log) ?? []).map((event, index) => {
      const read = readOf(event, { log_number: log, ...this.place(log, index) });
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

  activeLog(): Promise<number | null> {
    return Promise.resolve(this.active);
  }

  profile(): Promise<PipelineProfile | null> {
    return Promise.resolve(PROFILE);
  }

  rowsAfter(
    _sequence: string,
    log: number,
    after: IndexCursor,
    limit: number,
  ): Promise<readonly IndexRow[]> {
    return Promise.resolve(
      this.rows(log)
        .filter(
          (row) =>
            after === null ||
            row.segment_index > after.segment_index ||
            (row.segment_index === after.segment_index && row.position > after.position),
        )
        .slice(0, limit),
    );
  }

  closedSegment(
    _sequence: string,
    log: number,
    segment: number,
  ): Promise<ClosedSegmentRead | null> {
    const sizes = this.sizes.get(log) ?? [];
    if (segment >= (this.closedRows.get(log) ?? sizes.length)) {
      return Promise.resolve(null);
    }
    const lines = (this.logs.get(log) ?? [])
      .filter((_, index) => this.place(log, index).segment_index === segment)
      .map((event) => `${canonicalJson(event)}\n`);
    return Promise.resolve({
      checkpoint: null,
      event_count: lines.length,
      log_number: log,
      logical_content_sha256: sha256Hex(lines.join('')),
      segment_index: segment,
    });
  }

  readEvent(_sequence: string, row: IndexRow): Promise<LogEventRead> {
    if (this.failReads) {
      return Promise.reject(
        Object.assign(new Error('R2 no responde en https://cuenta.example'), {
          name: 'InternalError',
        }),
      );
    }
    const event = (this.logs.get(row.log_number) ?? []).find(
      (item) =>
        (item.kind === 'raw_source_frame' ? item.observation_id : item.event_id) === row.event_id,
    );
    if (event === undefined) {
      return Promise.reject(new Error('sin evento'));
    }
    return Promise.resolve(readOf(event, row));
  }
}

/** Un almacén en memoria con lo que escribiría `PostgresSignalStore`. */
class MemoryStore implements SignalStore {
  readonly rows: ShadowChainRow[] = [];
  readonly signals: SignalEvent[] = [];
  readonly statuses: ShadowEngineStatus[] = [];
  readonly states: StoredState[] = [];
  writes = 0;

  write(batch: SignalWrite, writtenAtMs: number): Promise<void> {
    if (
      batch.rows.length === 0 &&
      batch.signals.length === 0 &&
      batch.status === null &&
      batch.state === null
    ) {
      return Promise.resolve();
    }
    this.writes += 1;
    this.rows.push(...batch.rows);
    this.signals.push(...batch.signals);
    if (batch.status !== null) {
      this.statuses.push(batch.status);
    }
    if (batch.state !== null) {
      this.states.push({
        saved_at_ms: writtenAtMs,
        snapshot: JSON.parse(JSON.stringify(batch.state)) as EngineSnapshot,
      });
    }
    return Promise.resolve();
  }

  latestState(): Promise<StoredState | null> {
    return Promise.resolve(this.states.at(-1) ?? null);
  }

  registeredSince(): Promise<RegisteredRows> {
    return Promise.reject(new Error('sin reinicio en estas pruebas'));
  }

  latestStatus(): Promise<ShadowEngineStatus | null> {
    return Promise.resolve(this.statuses.at(-1) ?? null);
  }

  lastWrittenAt(): Promise<number | null> {
    return Promise.resolve(null);
  }
}

/** Un servicio sobre la captura y el almacén, con una versión activa tras los primeros eventos. */
async function running(prefix: readonly SourceEvent[]) {
  const capture = new MemoryCapture();
  const store = new MemoryStore();
  const alerts: ServiceAlert[] = [];
  const clock = { ms: Date.parse(at(1)) };
  capture.add(1, prefix);
  const service = await ShadowService.open({
    alert: (alert) => alerts.push(alert),
    capture,
    now: () => clock.ms,
    store,
  });
  service.follow('R_100');
  await service.step();
  const strategy = definition();
  const id = await service.activate(activationOf(strategy, { apiAt: at(1) }), []);
  for (const record of dayRecords()) {
    await service.applyBatch(record);
  }
  return { alerts, capture, clock, id, service, store };
}

const decisions = (rows: readonly ShadowChainRow[]) =>
  rows.flatMap((row) => ('decision' in row ? [`${row.decision}:${row.cause}`] : []));

describe('ShadowService (ADR-0026 §2 y §5; PR 3b1)', () => {
  it('sin estado guardado empieza sin secuencias, y la activación se guarda con su estado', async () => {
    const log = new Log('019b76da-a800-7000-8000-1', 'R_100').opened(A, null, at(0, 500));
    const { store } = await running(log.events);
    expect(store.rows[0]).toMatchObject({ chain_number: 0, input: 'activation' });
    expect(store.states).toHaveLength(1);
    expect(store.states[0]?.snapshot.versions).toHaveLength(1);
  });

  it('si la lectura falla avisa con el código, sin el mensaje, y el reloj detiene la versión por datos viejos', async () => {
    const log = new Log('019b76da-a800-7000-8000-2', 'R_100').opened(A, null, at(0, 500));
    ticks(log, A, 1, 10);
    const { alerts, capture, clock, service, store } = await running(log.events.slice(0, 1));
    capture.add(1, log.events.slice(1));
    clock.ms = Date.parse(at(11));
    await service.step();
    expect(decisions(store.rows)).toContain('reanudar:data_policy_met');
    capture.add(1, ticks(new Log('019b76da-a800-7000-8000-3', 'R_100'), A, 11, 12).events);
    capture.failReads = true;
    clock.ms = Date.parse(at(20));
    await service.step();
    expect(alerts).toEqual([
      { event: 'shadow_capture_read_failed', reason: 'InternalError', sequence: 'R_100' },
    ]);
    expect(JSON.stringify(alerts)).not.toContain('example');
    expect(decisions(store.rows).at(-1)).toBe('detener:data_stale');
    capture.failReads = false;
    clock.ms = Date.parse(at(20, 500));
    await service.step();
    expect(alerts).toHaveLength(1);
  });

  it('antes del primer evento de un segmento espera la fila de su cierre', async () => {
    const log = new Log('019b76da-a800-7000-8000-4', 'R_100').opened(A, null, at(0, 500));
    ticks(log, A, 1, 6);
    const { alerts, capture, clock, service, store } = await running(log.events.slice(0, 1));
    // El índice ya tiene el segmento 1, pero el 0 todavía no tiene su fila de cierre.
    capture.add(1, log.events.slice(1));
    capture.sizes.set(1, [4]);
    capture.closedRows.set(1, 0);
    clock.ms = Date.parse(at(7));
    await service.step();
    const applied = store.statuses.length;
    expect(service.caughtUp('R_100')).toBe(true);
    // Sin el cierre se queda en el último evento del segmento 0.
    clock.ms = Date.parse(at(61));
    await service.step();
    expect(store.statuses.at(-1)?.sequences[0]?.last_applied).toEqual({
      log_number: 1,
      position: 3,
      segment_index: 0,
    });
    capture.closedRows.set(1, 1);
    clock.ms = Date.parse(at(62));
    await service.step();
    clock.ms = Date.parse(at(121));
    await service.step();
    expect(store.statuses.length).toBeGreaterThan(applied);
    expect(store.statuses.at(-1)?.sequences[0]?.last_applied).toEqual({
      log_number: 1,
      position: 2,
      segment_index: 1,
    });
    expect(alerts).toEqual([]);
  });

  it('mientras le queda una página entera por leer no pasa los plazos con el reloj', async () => {
    const log = new Log('019b76da-a800-7000-8000-5', 'R_100').opened(A, null, at(0, 500));
    ticks(log, A, 1, INDEX_PAGE_ROWS + 20);
    const { capture, clock, service, store } = await running(log.events.slice(0, 1));
    capture.add(1, log.events.slice(1));
    // El reloj va mucho más allá de los ticks, como al ponerse al día tras un reinicio.
    clock.ms = Date.parse(at(10_000));
    expect(await service.step()).toBe('behind');
    expect(store.rows.some((row) => 'input' in row && row.input === 'time')).toBe(false);
    expect(await service.step()).toBe('caught_up');
    const last = store.rows.at(-1);
    expect(last).toMatchObject({ decision: 'detener', cause: 'data_stale' });
  });
});
