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

import type { EngineSnapshot, ShadowBatchRecord } from '../src/index.js';
import type { LogPosition } from '../src/sequence.js';
import {
  snapshotJcs,
  INDEX_PAGE_ROWS,
  ShadowService,
  type CaptureSource,
  type IndexCursor,
  type IndexRow,
  type ServiceAlert,
  type SignalStore,
  type SignalWrite,
  type StoredRows,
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
  must,
  readOf,
  sessionRecord,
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
  /** Lo que pasa al buscar el log activo, como un evento que llega entre dos consultas. */
  onActiveLog: (() => void) | null = null;
  /** Los eventos cuyo objeto se leyó. */
  readonly read = new Set<string>();
  /** Los eventos cuyo objeto falta. */
  readonly missing = new Set<string>();
  /** Los eventos cuyo objeto tiene otros bytes, del mismo tamaño o de otro. */
  readonly corrupt = new Map<string, 'same_size' | 'other_size'>();
  /** Los segmentos cerrados, `<log>:<segmento>`, cuya fila tiene otro hash lógico. */
  readonly badHash = new Set<string>();
  /** Si el perfil de los logs no es uno que el código arme. */
  badProfile = false;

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
    this.onActiveLog?.();
    return Promise.resolve(this.active);
  }

  profile(): Promise<PipelineProfile | null> {
    if (this.badProfile) {
      return Promise.reject(new TypeError('El log no tiene el esquema de fuente de la release.'));
    }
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
      logical_content_sha256: this.badHash.has(`${String(log)}:${String(segment)}`)
        ? 'f'.repeat(64)
        : sha256Hex(lines.join('')),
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
    this.read.add(row.event_id);
    const read = readOf(event, row);
    const corrupt = this.corrupt.get(row.event_id);
    if (corrupt !== undefined) {
      const bytes = Uint8Array.from(read.bytes);
      bytes[0] = (bytes[0] ?? 0) ^ 1;
      return Promise.resolve({
        ...read,
        bytes: corrupt === 'same_size' ? bytes : Uint8Array.of(...bytes, 32),
      });
    }
    return Promise.resolve(this.missing.has(row.event_id) ? { ...read, bytes: null } : read);
  }
}

/** Si `left` va después que `right` en el log. */
function later(left: LogPosition, right: LogPosition): boolean {
  return (
    left.log_number > right.log_number ||
    (left.log_number === right.log_number &&
      (left.segment_index > right.segment_index ||
        (left.segment_index === right.segment_index && left.position > right.position)))
  );
}

/** Un almacén en memoria con lo que escribiría `PostgresSignalStore`. */
class MemoryStore implements SignalStore {
  readonly rows: ShadowChainRow[] = [];
  readonly signals: SignalEvent[] = [];
  readonly statuses: ShadowEngineStatus[] = [];
  readonly states: StoredState[] = [];
  readonly payloads = new Map<string, ShadowBatchRecord>();
  readonly applied = new Map<string, LogPosition | null>();
  failWrites = false;
  lastMs: number | null = null;

  write(batch: SignalWrite, writtenAtMs: number): Promise<void> {
    if (this.failWrites) {
      return Promise.reject(Object.assign(new Error('sin base'), { code: '57P01' }));
    }
    if (
      batch.rows.length === 0 &&
      batch.signals.length === 0 &&
      batch.statuses.length === 0 &&
      batch.state === null
    ) {
      return Promise.resolve();
    }
    for (const { applied, row } of batch.rows) {
      this.applied.set(`${row.strategy_version_id}:${String(row.chain_number)}`, applied);
      const last = this.rows
        .filter((item) => item.strategy_version_id === row.strategy_version_id)
        .at(-1);
      // La clave foránea de la cadena: cada fila cita la anterior.
      if ((last?.row_sha256 ?? null) !== row.previous_row_sha256) {
        return Promise.reject(Object.assign(new Error('cadena'), { code: '23503' }));
      }
      this.rows.push(row);
      if ('input' in row && row.input === 'batch_record') {
        const record = batch.records.get(row.record.record_sha256);
        if (record === undefined) {
          return Promise.reject(new TypeError('sin registro'));
        }
        this.payloads.set(`${row.strategy_version_id}:${String(row.chain_number)}`, record);
      }
    }
    this.signals.push(...batch.signals);
    this.statuses.push(...batch.statuses);
    if (batch.state !== null) {
      this.states.push({
        saved_at_ms: writtenAtMs,
        snapshot: JSON.parse(snapshotJcs(batch.state)) as EngineSnapshot,
      });
    }
    this.lastMs = writtenAtMs;
    return Promise.resolve();
  }

  latestState(): Promise<StoredState | null> {
    return Promise.resolve(this.states.at(-1) ?? null);
  }

  registeredSince(versionId: string, fromNumber: number): Promise<StoredRows> {
    const rows = this.rows.filter((row) => row.strategy_version_id === versionId);
    const last = rows.at(-1);
    const since = rows.filter((row) => row.chain_number >= fromNumber);
    const payloads = new Map<number, ShadowBatchRecord>();
    let applied: LogPosition | null = null;
    for (const row of since) {
      const position = this.applied.get(`${versionId}:${String(row.chain_number)}`) ?? null;
      if (position !== null && (applied === null || later(position, applied))) {
        applied = position;
      }
      const record = this.payloads.get(`${versionId}:${String(row.chain_number)}`);
      if (record !== undefined) {
        payloads.set(row.chain_number, record);
      }
    }
    return Promise.resolve({
      applied,
      head:
        last === undefined
          ? { last_row_sha256: null, next_number: 0 }
          : { last_row_sha256: last.row_sha256, next_number: last.chain_number + 1 },
      payloads,
      rows: since,
    });
  }

  latestStatus(): Promise<ShadowEngineStatus | null> {
    return Promise.resolve(this.statuses.at(-1) ?? null);
  }

  lastWrittenAt(): Promise<number | null> {
    return Promise.resolve(this.lastMs);
  }
}

/** El estado del servicio del minuto en curso, cuando termine: pasa el reloj al minuto siguiente. */
async function statusOf(
  service: ShadowService,
  clock: { ms: number },
  store: MemoryStore,
): Promise<ShadowEngineStatus | undefined> {
  clock.ms = (Math.floor(clock.ms / 60_000) + 1) * 60_000 + 1;
  await service.step();
  return store.statuses.at(-1);
}

/** Un servicio sobre la captura y el almacén, con una versión activa tras los primeros eventos. */
async function running(
  prefix: readonly SourceEvent[],
  records: readonly ShadowBatchRecord[] = dayRecords(),
) {
  const capture = new MemoryCapture();
  const store = new MemoryStore();
  const alerts: ServiceAlert[] = [];
  const clock = { ms: Date.parse(at(1)) };
  capture.add(1, prefix);
  const service = await ShadowService.open({
    alert: (alert) => alerts.push(alert),
    capture,
    held: () => true,
    now: () => clock.ms,
    store,
  });
  service.follow('R_100');
  await service.step();
  const strategy = definition();
  const id = await service.activate(activationOf(strategy, { apiAt: at(1), records }), []);
  for (const record of records) {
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
    // El mismo fallo no se vuelve a avisar antes de un minuto.
    clock.ms = Date.parse(at(20, 200));
    await service.step();
    expect(alerts).toHaveLength(1);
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

  it('si la escritura falla, lo que salió queda pendiente y no se aplica nada más hasta guardarlo', async () => {
    const log = new Log('019b76da-a800-7000-8000-6', 'R_100').opened(A, null, at(0, 500));
    ticks(log, A, 1, 12);
    const { alerts, capture, clock, id, service, store } = await running(log.events.slice(0, 1));
    capture.add(1, log.events.slice(1, 6));
    store.failWrites = true;
    clock.ms = Date.parse(at(6));
    await service.step();
    expect(alerts).toEqual([{ event: 'shadow_write_failed', reason: '57P01', sequence: null }]);
    const written = store.rows.length;
    // Mientras falla, ni lee ni aplica lo nuevo.
    capture.add(1, log.events.slice(6));
    clock.ms = Date.parse(at(13));
    await service.step();
    expect(store.rows).toHaveLength(written);
    store.failWrites = false;
    clock.ms = Date.parse(at(13, 200));
    await service.step();
    await service.step();
    const chain = store.rows.filter((row) => row.strategy_version_id === id);
    expect(chain.map((row) => row.chain_number)).toEqual(chain.map((_, index) => index));
    expect(chain.length).toBeGreaterThan(written);
  });

  it('en el corte lee antes lo que llegó al log anterior, y pasa al log siguiente del suyo', async () => {
    const log = new Log('019b76da-a800-7000-8000-7', 'R_100').opened(A, null, at(0, 500));
    ticks(log, A, 1, 8);
    const { capture, clock, service } = await running(log.events.slice(0, 1));
    capture.add(1, log.events.slice(1, 5));
    clock.ms = Date.parse(at(5));
    await service.step();
    // El log 3 es el activo, y los últimos eventos del log 1 llegan entre las dos consultas.
    const next = new Log('019b76da-a800-7000-8000-8', 'R_100').opened(A, null, at(9));
    capture.add(2, next.events);
    capture.add(3, new Log('019b76da-a800-7000-8000-9', 'R_100').opened(A, null, at(10)).events);
    capture.active = 3;
    capture.onActiveLog = () => {
      capture.onActiveLog = null;
      capture.add(1, log.events.slice(5));
    };
    for (let second = 11; second < 30; second += 1) {
      clock.ms = Date.parse(at(second));
      await service.step();
    }
    for (const event of [...log.events, ...next.events]) {
      expect(
        capture.read.has(event.kind === 'raw_source_frame' ? event.observation_id : event.event_id),
      ).toBe(true);
    }
  });

  it('un fallo de lectura en el reinicio no da filas distintas: lo vuelve a intentar en la vuelta siguiente', async () => {
    const log = new Log('019b76da-a800-7000-8000-a', 'R_100').opened(A, null, at(0, 500));
    ticks(log, A, 1, 12);
    const { capture, clock, id, service, store } = await running(log.events.slice(0, 1));
    capture.add(1, log.events.slice(1));
    clock.ms = Date.parse(at(13));
    await service.step();
    const before = store.rows.filter((row) => row.strategy_version_id === id).length;
    // Se cae sin parar; al volver, R2 no responde.
    capture.failReads = true;
    clock.ms = Date.parse(at(30));
    const alerts: ServiceAlert[] = [];
    const restarted = await ShadowService.open({
      alert: (alert) => alerts.push(alert),
      capture,
      held: () => true,
      now: () => clock.ms,
      store,
    });
    expect(restarted.restarting).toBe(true);
    expect(alerts.map((alert) => alert.event)).toEqual(['shadow_capture_read_failed']);
    capture.failReads = false;
    clock.ms = Date.parse(at(31));
    await restarted.step();
    expect(restarted.restarting).toBe(false);
    const added = store.rows.filter((row) => row.strategy_version_id === id).slice(before);
    expect(added.map((row) => ('input' in row ? row.input : row.decision))).toEqual([
      'engine_unavailable',
    ]);
  });

  it('sin el bloqueo no escribe nada y run termina con lock_lost', async () => {
    const capture = new MemoryCapture();
    const store = new MemoryStore();
    let held = true;
    capture.add(
      1,
      new Log('019b76da-a800-7000-8000-b', 'R_100').opened(A, null, at(0, 500)).events,
    );
    const service = await ShadowService.open({
      capture,
      held: () => held,
      now: () => Date.parse(at(1)),
      store,
    });
    service.follow('R_100');
    await service.step();
    held = false;
    await expect(
      service.activate(activationOf(definition(), { apiAt: at(1) }), []),
    ).rejects.toMatchObject({ name: 'WriteFailedError', reason: 'lock_lost' });
    expect(store.rows).toEqual([]);
    const controller = new AbortController();
    expect(await service.run({ signal: controller.signal, sleep: () => Promise.resolve() })).toBe(
      'lock_lost',
    );
    expect(store.rows).toEqual([]);
  });

  it('en el corte cierra antes el último segmento del log anterior, si su fila llega entre las dos consultas', async () => {
    const log = new Log('019b76da-a800-7000-8000-c', 'R_100').opened(A, null, at(0, 500));
    ticks(log, A, 1, 4);
    const { capture, clock, id, service, store } = await running(log.events.slice(0, 1));
    capture.add(1, log.events.slice(1));
    capture.sizes.set(1, [5]);
    capture.closedRows.set(1, 0);
    capture.badHash.add('1:0');
    clock.ms = Date.parse(at(5));
    await service.step();
    capture.add(2, new Log('019b76da-a800-7000-8000-d', 'R_100').opened(A, null, at(9)).events);
    capture.active = 2;
    capture.onActiveLog = () => {
      capture.onActiveLog = null;
      capture.closedRows.set(1, 1);
    };
    for (let second = 10; second < 30; second += 1) {
      clock.ms = Date.parse(at(second));
      await service.step();
    }
    expect(
      store.rows.filter(
        (row) =>
          row.strategy_version_id === id &&
          'input' in row &&
          row.input === 'integrity' &&
          row.failed_check === 'segment_logical_sha256',
      ),
    ).toHaveLength(1);
  });

  it('en el reinicio, un objeto que ya no está lo deja esperando, con su aviso, sin filas distintas', async () => {
    const log = new Log('019b76da-a800-7000-8000-e', 'R_100').opened(A, null, at(0, 500));
    ticks(log, A, 1, 12);
    const { capture, clock, id, service, store } = await running(log.events.slice(0, 1));
    capture.add(1, log.events.slice(1));
    clock.ms = Date.parse(at(13));
    await service.step();
    const before = store.rows.filter((row) => row.strategy_version_id === id).length;
    // El primer tick, el de la reanudación registrada después del estado guardado.
    const gone = must(log.events[1]);
    const goneId = gone.kind === 'raw_source_frame' ? gone.observation_id : gone.event_id;
    capture.missing.add(goneId);
    clock.ms = Date.parse(at(30));
    const alerts: ServiceAlert[] = [];
    const restarted = await ShadowService.open({
      alert: (alert) => alerts.push(alert),
      capture,
      held: () => true,
      now: () => clock.ms,
      store,
    });
    clock.ms = Date.parse(at(31));
    await restarted.step();
    expect(restarted.restarting).toBe(true);
    expect(alerts).toEqual([
      { event: 'shadow_restart_blocked', reason: 'object_check_failed', sequence: 'R_100' },
    ]);
    expect(store.rows.filter((row) => row.strategy_version_id === id)).toHaveLength(before);
    // Una vuelta en que falla R2 no lee ningún objeto: avisa el fallo, no otra espera.
    capture.failReads = true;
    clock.ms = Date.parse(at(100));
    await restarted.step();
    expect(alerts.slice(1).map((alert) => alert.event)).toEqual(['shadow_capture_read_failed']);
    capture.failReads = false;
    // El objeto vuelve: las filas salen iguales y queda solo la falta del motor.
    capture.missing.delete(goneId);
    clock.ms = Date.parse(at(101));
    await restarted.step();
    expect(restarted.restarting).toBe(false);
    const added = store.rows.filter((row) => row.strategy_version_id === id).slice(before);
    expect(added.map((row) => ('input' in row ? row.input : row.decision))).toEqual([
      'engine_unavailable',
    ]);
  });

  it('en el reinicio, una secuencia que el estado guardado no tiene no recibe posición', async () => {
    const log = new Log('019b76da-a800-7000-8000-1', 'R_100').opened(A, null, at(0, 500));
    ticks(log, A, 1, 4);
    const { capture, clock, service, store } = await running(log.events.slice(0, 1));
    capture.add(1, log.events.slice(1));
    clock.ms = Date.parse(at(5));
    await service.step();
    const last = must(store.statuses.at(-1) ?? (await statusOf(service, clock, store)));
    store.statuses.push({
      ...last,
      sequences: [
        ...last.sequences,
        { last_applied: { log_number: 9, position: 9, segment_index: 9 }, sequence: 'frxXAUUSD' },
      ],
    });
    clock.ms = Date.parse(at(200));
    const restarted = await ShadowService.open({
      capture,
      held: () => true,
      now: () => clock.ms,
      store,
    });
    expect(restarted.restarting).toBe(false);
  });

  it('durante el reinicio no activa ninguna versión', async () => {
    const log = new Log('019b76da-a800-7000-8000-f', 'R_100').opened(A, null, at(0, 500));
    ticks(log, A, 1, 4);
    const { capture, clock, service, store } = await running(log.events.slice(0, 1));
    capture.add(1, log.events.slice(1));
    clock.ms = Date.parse(at(5));
    await service.step();
    // Se cae sin parar, con filas después del estado guardado, y al volver R2 no responde.
    capture.failReads = true;
    clock.ms = Date.parse(at(30));
    const restarted = await ShadowService.open({
      capture,
      held: () => true,
      now: () => clock.ms,
      store,
    });
    expect(restarted.restarting).toBe(true);
    await expect(
      restarted.activate(
        activationOf(definition({ strategy_id: 'otra-del-reinicio' }), { apiAt: at(30) }),
        [],
      ),
    ).rejects.toThrow('Durante el reinicio no se activa ninguna versión.');
  });

  it('un log con otro esquema de fuente avisa con el código del error', async () => {
    const capture = new MemoryCapture();
    const store = new MemoryStore();
    const alerts: ServiceAlert[] = [];
    capture.add(
      1,
      new Log('019b76da-a800-7000-8000-0', 'R_100').opened(A, null, at(0, 500)).events,
    );
    capture.badProfile = true;
    const service = await ShadowService.open({
      alert: (alert) => alerts.push(alert),
      capture,
      held: () => true,
      now: () => Date.parse(at(1)),
      store,
    });
    service.follow('R_100');
    await service.step();
    expect(alerts).toEqual([
      { event: 'shadow_capture_read_failed', reason: 'TypeError', sequence: 'R_100' },
    ]);
    expect(store.rows).toEqual([]);
  });

  it('el reinicio vuelve a aplicar hasta el evento que escribió la última fila, no solo hasta su posición', async () => {
    const log = new Log('019b76da-a800-7000-8000-2', 'R_100').opened(A, null, at(0, 500));
    ticks(log, A, 1, 14);
    // El mercado cierra a los 6 s: el paso del tiempo de ese plazo lleva la posición del último
    // tick anterior, y se escribe con el tick siguiente, que es durable (ADR-0024 §3).
    const records = [sessionRecord('R_100', at(-3600), [[0, 6]]), ...dayRecords().slice(1)];
    const { capture, clock, id, service, store } = await running(log.events.slice(0, 1), records);
    capture.add(1, log.events.slice(1, 8));
    clock.ms = Date.parse(at(7, 200));
    await service.step();
    const late = store.rows.filter((row) => {
      const applied = store.applied.get(`${row.strategy_version_id}:${String(row.chain_number)}`);
      return row.log_position !== null && applied?.position !== row.log_position.position;
    });
    expect(late.map((row) => ('input' in row ? row.input : row.decision))).toEqual(['time']);
    expect(store.statuses).toEqual([]);
    const before = store.rows.filter((row) => row.strategy_version_id === id).length;
    // Se cae sin parar y sin ningún estado del minuto.
    capture.read.clear();
    clock.ms = Date.parse(at(20));
    const restarted = await ShadowService.open({
      capture,
      held: () => true,
      now: () => clock.ms,
      store,
    });
    expect(restarted.restarting).toBe(false);
    // El reinicio volvió a aplicar hasta el tick que escribió el paso del tiempo.
    const writer = must(log.events[6]);
    expect(
      capture.read.has(
        writer.kind === 'raw_source_frame' ? writer.observation_id : writer.event_id,
      ),
    ).toBe(true);
    const added = store.rows.filter((row) => row.strategy_version_id === id).slice(before);
    expect(added.map((row) => ('input' in row ? row.input : row.decision))).toEqual([
      'engine_unavailable',
    ]);
  });

  it.each(['same_size', 'other_size'] as const)(
    'en el reinicio, un objeto con otros bytes (%s) tampoco llega al núcleo',
    async (kind) => {
      const log = new Log('019b76da-a800-7000-8000-4', 'R_100').opened(A, null, at(0, 500));
      ticks(log, A, 1, 12);
      const { capture, clock, id, service, store } = await running(log.events.slice(0, 1));
      capture.add(1, log.events.slice(1));
      clock.ms = Date.parse(at(13));
      await service.step();
      const before = store.rows.filter((row) => row.strategy_version_id === id).length;
      const bad = must(log.events[1]);
      const badId = bad.kind === 'raw_source_frame' ? bad.observation_id : bad.event_id;
      capture.corrupt.set(badId, kind);
      clock.ms = Date.parse(at(30));
      const alerts: ServiceAlert[] = [];
      const restarted = await ShadowService.open({
        alert: (alert) => alerts.push(alert),
        capture,
        held: () => true,
        now: () => clock.ms,
        store,
      });
      expect(restarted.restarting).toBe(true);
      expect(alerts.map((alert) => alert.event)).toEqual(['shadow_restart_blocked']);
      expect(store.rows.filter((row) => row.strategy_version_id === id)).toHaveLength(before);
      // Con el objeto bueno, las filas salen iguales: solo queda la falta del motor.
      capture.corrupt.delete(badId);
      clock.ms = Date.parse(at(31));
      await restarted.step();
      expect(restarted.restarting).toBe(false);
      const added = store.rows.filter((row) => row.strategy_version_id === id).slice(before);
      expect(added.map((row) => ('input' in row ? row.input : row.decision))).toEqual([
        'engine_unavailable',
      ]);
    },
  );

  it('el reinicio llega al evento que cerró una fila de omisiones con otra clave', async () => {
    const log = new Log('019b76da-a800-7000-8000-5', 'R_100').opened(A, null, at(0, 500));
    ticks(log, A, 1, 20);
    const { capture, clock, id, service, store } = await running(log.events.slice(0, 1));
    // Falta el objeto 3: la secuencia se queda en él, y el motor para.
    const gone = must(log.events[3]);
    const goneId = gone.kind === 'raw_source_frame' ? gone.observation_id : gone.event_id;
    capture.missing.add(goneId);
    capture.add(1, log.events.slice(1, 9));
    clock.ms = Date.parse(at(9));
    await service.step();
    await service.stop();
    // El objeto vuelve y el motor sigue en vivo, con las omisiones de su falta.
    capture.missing.delete(goneId);
    clock.ms = Date.parse(at(9, 500));
    const second = await ShadowService.open({
      capture,
      held: () => true,
      now: () => clock.ms,
      store,
    });
    capture.add(1, log.events.slice(9, 16));
    for (let second_ = 10; second_ <= 15; second_ += 1) {
      clock.ms = Date.parse(at(second_));
      await second.step();
    }
    expect(store.statuses).toEqual([]);
    const before = store.rows.filter((row) => row.strategy_version_id === id);
    // La última fila registrada es de omisiones, y la escribió un evento posterior a su posición.
    const last = must(before.at(-1));
    expect('decision' in last && last.decision).toBe('omitir');
    expect(store.applied.get(`${id}:${String(last.chain_number)}`)?.position ?? -1).toBeGreaterThan(
      last.log_position?.position ?? -1,
    );
    // Se cae sin parar y sin ningún estado del minuto: las filas registradas salen iguales.
    clock.ms = Date.parse(at(30));
    const third = await ShadowService.open({
      capture,
      held: () => true,
      now: () => clock.ms,
      store,
    });
    expect(third.restarting).toBe(false);
    const added = store.rows.filter((row) => row.strategy_version_id === id).slice(before.length);
    expect(added.map((row) => ('input' in row ? row.input : row.decision))).not.toContain(
      'integrity',
    );
    expect(added.at(-1)).toMatchObject({ input: 'engine_unavailable' });
  });
});
