import type { PipelineProfile } from '@buoh/domain';
import { failureReason } from '@buoh/market-data-worker/lectura';
import type { HostItem } from '@buoh/strategy-sdk';

import type { CaptureSource } from './capture.js';
import { ShadowEngine, type RegisteredRows } from './engine.js';
import { batchRecordRef, type ShadowBatchRecord } from './records.js';
import type { LogEventRead, LogPosition } from './sequence.js';
import type { SignalStore } from './store.js';
import type { Activation, ApiAction } from './version.js';

/**
 * El servicio del motor (ADR-0026 §2 y §5; precisión del PR 3b1 de su §13): lee la captura de cada
 * secuencia que sigue, se la da al núcleo (`ShadowEngine`) evento a evento y guarda lo que sale antes
 * de seguir, con el estado cuando toca, en una transacción. Arranca desde su último estado guardado
 * y vuelve a aplicar lo durable desde ahí. No tiene reloj ni temporizador propios: los recibe.
 */

/** Cada cuánto se consulta el índice de cada secuencia (§2). */
export const POLL_INTERVAL_MS = 500;
/** Cada cuánto, como mucho, se busca el log activo de una secuencia al acabarse las filas del suyo. */
export const ACTIVE_LOG_CHECK_MS = 5_000;
/** Las filas del índice de cada consulta. */
export const INDEX_PAGE_ROWS = 256;
/** Cuántos objetos se leen a la vez; se aplican en el orden del índice. */
export const READ_CONCURRENCY = 16;

/** Un aviso del servicio, sin el mensaje del error, que puede llevar el servidor (§10). */
export interface ServiceAlert {
  readonly event: 'shadow_capture_read_failed';
  readonly sequence: string;
  readonly reason: string;
}

export interface ShadowServiceDeps {
  readonly capture: CaptureSource;
  readonly store: SignalStore;
  /** La hora del reloj del motor, en milisegundos UTC. */
  readonly now: () => number;
  readonly alert?: (alert: ServiceAlert) => void;
}

/** Lo que el servicio sabe de cada secuencia, fuera del núcleo: qué log lee y su perfil. */
interface Reading {
  log: number | null;
  profile: PipelineProfile | null;
  /** Antes de esta hora no se vuelve a buscar el log activo. */
  nextLogCheckMs: number;
  /**
   * Si a la última vuelta no le quedó una página entera del índice por leer. Una lectura que falla
   * no la deja atrás: así el reloj sigue pasando los plazos, y sus versiones se detienen por datos
   * viejos (§2).
   */
  caughtUp: boolean;
}

/** Si `left` va antes que `right` en el log; `null` va antes que cualquier posición. */
function before(left: LogPosition | null, right: LogPosition): boolean {
  return (
    left === null ||
    left.log_number < right.log_number ||
    (left.log_number === right.log_number &&
      (left.segment_index < right.segment_index ||
        (left.segment_index === right.segment_index && left.position < right.position)))
  );
}

function later(left: LogPosition | null, right: LogPosition | null): LogPosition | null {
  if (left === null || right === null) {
    return left ?? right;
  }
  return before(left, right) ? right : left;
}

export class ShadowService {
  readonly #engine: ShadowEngine;
  readonly #deps: ShadowServiceDeps;
  readonly #readings = new Map<string, Reading>();
  readonly #records = new Map<string, ShadowBatchRecord>();
  #minuteMs: number;

  private constructor(engine: ShadowEngine, deps: ShadowServiceDeps) {
    this.#engine = engine;
    this.#deps = deps;
    this.#minuteMs = Math.floor(deps.now() / 60_000) * 60_000;
  }

  /**
   * Abre el servicio desde su último estado guardado (§5): vuelve a aplicar lo durable desde la
   * posición guardada de cada secuencia hasta la última que llegó a guardar, comparando cada fila con
   * la registrada, y después guarda la falta del motor, desde su última escritura hasta su reloj.
   * Sin estado guardado, empieza sin secuencias.
   */
  static async open(deps: ShadowServiceDeps): Promise<ShadowService> {
    const stored = await deps.store.latestState();
    if (stored === null) {
      return new ShadowService(new ShadowEngine(), deps);
    }
    const profiles = new Map<string, PipelineProfile>();
    for (const sequence of stored.snapshot.sequences) {
      if (sequence.log === null) {
        continue;
      }
      const profile = await deps.capture.profile(sequence.sequence, sequence.log.log_number);
      if (profile === null) {
        throw new TypeError(`El log guardado de ${sequence.sequence} ya no tiene su perfil.`);
      }
      profiles.set(sequence.sequence, profile);
    }
    const engine = ShadowEngine.restore(stored.snapshot, profiles);
    const service = new ShadowService(engine, deps);
    for (const sequence of stored.snapshot.sequences) {
      service.#readings.set(sequence.sequence, {
        caughtUp: false,
        log: sequence.log?.log_number ?? null,
        nextLogCheckMs: 0,
        profile: profiles.get(sequence.sequence) ?? null,
      });
    }
    const registered = new Map<string, RegisteredRows>();
    const targets = new Map<string, LogPosition | null>();
    for (const version of stored.snapshot.versions) {
      const rows = await deps.store.registeredSince(
        version.strategy_version_id,
        version.chain.next_number,
      );
      registered.set(version.strategy_version_id, rows);
      let target = targets.get(version.sequence) ?? null;
      for (const row of rows.rows) {
        target = later(target, row.log_position);
      }
      targets.set(version.sequence, target);
    }
    const status = await deps.store.latestStatus();
    for (const item of status?.sequences ?? []) {
      targets.set(item.sequence, later(targets.get(item.sequence) ?? null, item.last_applied));
    }
    const unavailableFrom = (await deps.store.lastWrittenAt()) ?? stored.saved_at_ms;
    engine.beginRestart(registered, deps.now());
    await service.flush();
    for (const sequence of engine.sequenceIds()) {
      const target = targets.get(sequence) ?? null;
      while (target !== null && before(engine.sequencePosition(sequence), target)) {
        const moved = await service.poll(sequence, target);
        if (!moved) {
          break;
        }
      }
    }
    engine.endRestart(unavailableFrom, deps.now());
    await service.flush();
    return service;
  }

  /** Empieza a leer la secuencia de un símbolo en vivo, desde el segmento 0 de su log activo. */
  follow(sequence: string): void {
    this.#engine.follow(sequence);
  }

  /** Si a la secuencia no le queda una página entera del índice por leer: una versión se activa entonces. */
  caughtUp(sequence: string): boolean {
    return this.#readings.get(sequence)?.caughtUp === true;
  }

  /** Activa una versión en la posición de su secuencia, y la guarda con el estado (§2). */
  async activate(activation: Activation, warmup: Iterable<HostItem>): Promise<string> {
    const id = this.#engine.activate(activation, warmup, this.#deps.now());
    await this.flush();
    return id;
  }

  /** Un registro de los lotes, que se guarda con su entrada para volver a aplicarlo (§3 y §5). */
  async applyBatch(record: ShadowBatchRecord): Promise<void> {
    this.#records.set(batchRecordRef(record).record_sha256, record);
    try {
      this.#engine.applyBatch(record, this.#deps.now());
      await this.flush();
    } finally {
      this.#records.clear();
    }
  }

  /** Una pausa, una reanudación o la retirada de una versión, del registro de la API (§4). */
  async applyAction(
    versionId: string,
    action: Parameters<ShadowEngine['applyAction']>[1] & ApiAction,
  ): Promise<void> {
    this.#engine.applyAction(versionId, action, this.#deps.now());
    await this.flush();
  }

  /**
   * Una vuelta: lee lo nuevo de cada secuencia y lo aplica, pasa los plazos que nadie pasó a tiempo
   * cuando a ninguna le queda una página entera por leer, y guarda el estado del minuto que terminó.
   * Da si alguna se quedó atrás, para seguir sin esperar.
   */
  async step(): Promise<'behind' | 'caught_up'> {
    for (const sequence of this.#engine.sequenceIds()) {
      await this.poll(sequence, null);
    }
    const sequences = this.#engine.sequenceIds();
    const behind = !sequences.every((sequence) => this.caughtUp(sequence));
    if (!behind) {
      this.#engine.clock(this.#deps.now());
      await this.flush();
    }
    const now = this.#deps.now();
    const minute = Math.floor(now / 60_000) * 60_000;
    if (minute > this.#minuteMs) {
      const status = this.#engine.status(this.#minuteMs, now);
      this.#minuteMs = minute;
      await this.flush(status);
    }
    return behind ? 'behind' : 'caught_up';
  }

  /**
   * Corre vueltas cada `POLL_INTERVAL_MS`, o seguidas mientras alguna secuencia se pone al día, hasta
   * que `signal` se aborta, y entonces para (§5).
   */
  async run(input: {
    readonly signal: AbortSignal;
    readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
    /** Si el bloqueo sigue; sin él, el servicio se detiene sin guardar nada más. */
    readonly held?: () => boolean;
  }): Promise<'stopped' | 'lock_lost'> {
    while (!input.signal.aborted) {
      if (input.held !== undefined && !input.held()) {
        return 'lock_lost';
      }
      if ((await this.step()) === 'caught_up') {
        await input.sleep(POLL_INTERVAL_MS, input.signal);
      }
    }
    await this.stop();
    return 'stopped';
  }

  /**
   * Al parar: escribe las filas de omisiones abiertas y el estado. El estado del minuto en curso no se
   * guarda, porque el minuto no terminó (`ShadowEngineStatus`).
   */
  async stop(): Promise<void> {
    this.#engine.stop();
    await this.flush();
  }

  /**
   * Lee y aplica lo nuevo de la secuencia, sin pasar de `target` si lo hay. Da si avanzó: aplicó
   * algún evento, cerró un segmento o cambió de log.
   */
  private async poll(sequence: string, target: LogPosition | null): Promise<boolean> {
    const reading = this.reading(sequence);
    try {
      return await this.pollReading(sequence, reading, target);
    } catch (error) {
      reading.caughtUp = true;
      this.#deps.alert?.({
        event: 'shadow_capture_read_failed',
        reason: failureReason(error),
        sequence,
      });
      return false;
    }
  }

  private reading(sequence: string): Reading {
    let reading = this.#readings.get(sequence);
    if (reading === undefined) {
      reading = { caughtUp: false, log: null, nextLogCheckMs: 0, profile: null };
      this.#readings.set(sequence, reading);
    }
    return reading;
  }

  private async pollReading(
    sequence: string,
    reading: Reading,
    target: LogPosition | null,
  ): Promise<boolean> {
    const { capture } = this.#deps;
    if (reading.log === null) {
      reading.log = await capture.activeLog(sequence, this.#deps.now());
      if (reading.log === null) {
        reading.caughtUp = true;
        return false;
      }
    }
    if (reading.profile === null) {
      reading.profile = await capture.profile(sequence, reading.log);
      if (reading.profile === null) {
        reading.caughtUp = true;
        return false;
      }
    }
    const log = reading.log;
    const profile = reading.profile;
    const position = this.#engine.sequencePosition(sequence);
    const cursor =
      position !== null && position.log_number === log
        ? { position: position.position, segment_index: position.segment_index }
        : null;
    let rows = await capture.rowsAfter(sequence, log, cursor, INDEX_PAGE_ROWS);
    const full = rows.length === INDEX_PAGE_ROWS;
    if (target !== null) {
      rows = rows.filter((row) => !before(target, row));
    }
    if (rows.length === 0) {
      reading.caughtUp = !full;
      if (target !== null && !before(position, target)) {
        return false;
      }
      return (
        (await this.closeCurrent(sequence, log, profile)) || (await this.nextLog(sequence, reading))
      );
    }
    let moved = false;
    for (let start = 0; start < rows.length; start += READ_CONCURRENCY) {
      const page = rows.slice(start, start + READ_CONCURRENCY);
      const reads = await Promise.all(page.map((row) => capture.readEvent(sequence, row)));
      for (const read of reads) {
        const applied = await this.applyRead(sequence, read, profile);
        if (applied !== 'applied') {
          reading.caughtUp = true;
          return moved;
        }
        moved = true;
      }
    }
    reading.caughtUp = !full && target === null;
    if (reading.caughtUp) {
      await this.closeCurrent(sequence, log, profile);
    }
    return moved;
  }

  /**
   * Aplica el evento. Antes del primer evento de un segmento, cierra el anterior con su fila de
   * `closed_source_segments`; si todavía no está, espera (`waiting`) y lo vuelve a leer después.
   */
  private async applyRead(
    sequence: string,
    read: LogEventRead,
    profile: PipelineProfile,
  ): Promise<'applied' | 'halted' | 'waiting'> {
    const position = this.#engine.sequencePosition(sequence);
    if (
      position !== null &&
      position.log_number === read.log_number &&
      read.segment_index !== position.segment_index &&
      this.#engine.sequenceClosedSegment(sequence) !== position.segment_index
    ) {
      const closed = await this.#deps.capture.closedSegment(
        sequence,
        position.log_number,
        position.segment_index,
        profile,
      );
      if (closed === null) {
        return 'waiting';
      }
      this.#engine.closeSegment(sequence, closed, this.#deps.now());
      await this.flush();
    }
    const result = this.#engine.applyEvent(sequence, read, profile, this.#deps.now());
    await this.flush();
    return result;
  }

  /** Cierra el segmento del último evento aplicado si ya está cerrado y tiene todos sus eventos. */
  private async closeCurrent(
    sequence: string,
    log: number,
    profile: PipelineProfile,
  ): Promise<boolean> {
    const position = this.#engine.sequencePosition(sequence);
    if (
      position?.log_number !== log ||
      this.#engine.sequenceHalted(sequence) ||
      this.#engine.sequenceClosedSegment(sequence) === position.segment_index
    ) {
      return false;
    }
    const closed = await this.#deps.capture.closedSegment(
      sequence,
      log,
      position.segment_index,
      profile,
    );
    if (closed?.event_count !== position.position + 1) {
      return false;
    }
    this.#engine.closeSegment(sequence, closed, this.#deps.now());
    await this.flush();
    return true;
  }

  /** Sin filas nuevas en su log: si el log activo es otro, más nuevo, la secuencia pasa a él. */
  private async nextLog(sequence: string, reading: Reading): Promise<boolean> {
    const now = this.#deps.now();
    if (reading.log === null || now < reading.nextLogCheckMs) {
      return false;
    }
    reading.nextLogCheckMs = now + ACTIVE_LOG_CHECK_MS;
    const active = await this.#deps.capture.activeLog(sequence, now);
    if (active === null || active <= reading.log) {
      return false;
    }
    const profile = await this.#deps.capture.profile(sequence, active);
    if (profile === null) {
      return false;
    }
    reading.log = active;
    reading.profile = profile;
    reading.caughtUp = false;
    return true;
  }

  /** Guarda lo que salió del núcleo, con el estado si toca, en una transacción. */
  private async flush(status: Parameters<SignalStore['write']>[0]['status'] = null): Promise<void> {
    const { rows, signals } = this.#engine.takeOutput();
    const save = this.#engine.takeSaveDue();
    await this.#deps.store.write(
      {
        records: this.#records,
        rows,
        signals,
        state: save ? this.#engine.snapshot() : null,
        status,
      },
      this.#deps.now(),
    );
  }
}
