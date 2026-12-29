import {
  sha256Hex,
  type ShadowChainRow,
  type ShadowEngineStatus,
  type ShadowPosition,
  type SignalEvent,
} from '@buoh/contracts';
import type { PipelineProfile } from '@buoh/domain';
import { failureReason } from '@buoh/market-data-worker/lectura';
import type { HostItem } from '@buoh/strategy-sdk';

import type { CaptureSource, IndexCursor } from './capture.js';
import {
  ShadowEngine,
  type BatchCursor,
  type EngineSnapshot,
  type RegisteredRows,
} from './engine.js';
import { batchRecordRef, type ShadowBatchRecord } from './records.js';
import type { LogEventRead, LogPosition } from './sequence.js';
import type { SignalStore, SignalWrite, WrittenRow } from './store.js';
import type { Activation, ApiAction } from './version.js';

/**
 * El servicio del motor (ADR-0026 §2 y §5; precisión del PR 3b1 de su §13): lee la captura de cada
 * secuencia que sigue, se la da al núcleo (`ShadowEngine`) evento a evento y guarda lo que sale antes
 * de seguir, con el estado cuando toca, en una transacción. Si la escritura falla, lo que salió queda
 * pendiente y nada más se aplica hasta guardarlo. Arranca desde su último estado guardado y vuelve a
 * aplicar lo durable desde ahí. No tiene reloj ni temporizador propios: los recibe.
 */

/** Cada cuánto se consulta el índice de cada secuencia (§2). */
export const POLL_INTERVAL_MS = 500;
/** Cada cuánto, como mucho, se busca el log activo de una secuencia al acabarse las filas del suyo. */
export const ACTIVE_LOG_CHECK_MS = 5_000;
/** Las filas del índice de cada consulta. */
export const INDEX_PAGE_ROWS = 256;
/** Cuántos objetos se leen a la vez; se aplican en el orden del índice. */
export const READ_CONCURRENCY = 16;
/** Un aviso con la misma causa no se repite antes de este tiempo. */
export const ALERT_REPEAT_MS = 60_000;

/** Un aviso del servicio, con el código del error y sin su mensaje, que puede llevar el servidor (§10). */
export interface ServiceAlert {
  readonly event:
    | 'shadow_activation_failed'
    | 'shadow_batch_read_failed'
    | 'shadow_capture_read_failed'
    | 'shadow_registry_read_failed'
    | 'shadow_restart_blocked'
    | 'shadow_write_failed';
  /**
   * La secuencia que no se pudo leer, o la versión que no se pudo activar; `null` en una escritura o
   * en el registro.
   */
  readonly sequence: string | null;
  readonly reason: string;
}

export interface ShadowServiceDeps {
  readonly capture: CaptureSource;
  readonly store: SignalStore;
  /** La hora del reloj del motor, en milisegundos UTC. */
  readonly now: () => number;
  readonly alert?: (alert: ServiceAlert) => void;
  /** Si el bloqueo `buoh:senales` sigue tomado (`ShadowLock.held`); sin él, no se escribe nada. */
  readonly held: () => boolean;
}

/** Una escritura que no se pudo hacer: lo que salió sigue pendiente. */
export class WriteFailedError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`No se pudo guardar lo que salió del motor (${reason}).`);
    this.name = 'WriteFailedError';
    this.reason = reason;
  }
}

/** Lo que el servicio sabe de cada secuencia, fuera del núcleo: qué log lee y su perfil. */
interface Reading {
  log: number | null;
  profile: PipelineProfile | null;
  /** Antes de esta hora no se vuelve a buscar el log activo. */
  nextLogCheckMs: number;
  /**
   * Si a la última vuelta que leyó bien no le quedó una página entera del índice por leer. Una
   * lectura que falla no lo cambia: si estaba al día, el reloj sigue pasando los plazos y sus
   * versiones se detienen por datos viejos; si se ponía al día, los sigue pasando lo durable (§2).
   */
  caughtUp: boolean;
  /** Si en el reinicio se quedó ante un objeto que no pasa sus comprobaciones. */
  blocked: boolean;
}

/** Lo que sigue pendiente de guardar, en orden. */
interface Pending {
  readonly rows: WrittenRow[];
  readonly signals: SignalEvent[];
  readonly positions: ShadowPosition[];
  readonly records: Map<string, ShadowBatchRecord>;
  readonly statuses: ShadowEngineStatus[];
  state: EngineSnapshot | null;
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

/** Si el objeto leído es el de su fila: su tamaño y su SHA-256, como los comprueba la secuencia. */
function objectPasses(read: LogEventRead): boolean {
  return (
    read.bytes !== null &&
    read.bytes.byteLength === read.byte_length &&
    sha256Hex(read.bytes) === read.object_sha256
  );
}

export class ShadowService {
  readonly #engine: ShadowEngine;
  readonly #deps: ShadowServiceDeps;
  readonly #readings = new Map<string, Reading>();
  readonly #records = new Map<string, ShadowBatchRecord>();
  /** La posición del evento de cada registro de los lotes que se está aplicando, por su SHA-256. */
  readonly #recordEvents = new Map<string, { segment_index: number; position: number }>();
  readonly #alerted = new Map<string, { readonly reason: string; readonly atMs: number }>();
  #pending: Pending | null = null;
  #queue: Promise<unknown> = Promise.resolve();
  #minuteMs: number;
  /** El reinicio en curso: hasta dónde vuelve a aplicar cada secuencia y desde cuándo faltó. */
  #restart: {
    readonly targets: ReadonlyMap<string, LogPosition>;
    readonly unavailableFromMs: number;
  } | null = null;

  private constructor(engine: ShadowEngine, deps: ShadowServiceDeps) {
    this.#engine = engine;
    this.#deps = deps;
    this.#minuteMs = Math.floor(deps.now() / 60_000) * 60_000;
  }

  /**
   * Abre el servicio desde su último estado guardado (§5) y empieza el reinicio: vuelve a aplicar lo
   * durable desde la posición guardada de cada secuencia hasta la mayor entre las de sus filas
   * registradas desde ese estado, la del último evento aplicado al escribir cada una y la de su
   * último estado del minuto, comparando cada fila con la registrada, y después
   * guarda la falta del motor, desde su última escritura hasta su reloj. Si una lectura falla, el
   * reinicio sigue en las vueltas siguientes (`restarting`). Sin estado guardado, empieza sin
   * secuencias.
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
        blocked: false,
        caughtUp: false,
        log: sequence.log?.log_number ?? null,
        nextLogCheckMs: 0,
        profile: profiles.get(sequence.sequence) ?? null,
      });
    }
    const registered = new Map<string, RegisteredRows>();
    const targets = new Map<string, LogPosition>();
    const raise = (sequence: string, position: LogPosition | null) => {
      const target = later(targets.get(sequence) ?? null, position);
      if (target !== null) {
        targets.set(sequence, target);
      }
    };
    for (const version of stored.snapshot.versions) {
      const rows = await deps.store.registeredSince(
        version.strategy_version_id,
        version.chain.next_number,
      );
      registered.set(version.strategy_version_id, rows);
      for (const row of rows.rows) {
        raise(version.sequence, row.log_position);
      }
      // Hasta el evento que escribió la última: una fila de omisiones se escribe después de su
      // posición, con la decisión siguiente.
      raise(version.sequence, rows.applied);
      // El cursor de los lotes no vuelve antes de un evento del que ya hay una entrada registrada:
      // sus registros se aplicaron todos en una transacción (precisión del PR 3b2).
      for (const cursor of rows.batches.values()) {
        const known = engine.batchCursor(cursor.sequence);
        if (known === null || before(known, cursor)) {
          engine.markBatchRead(cursor);
        }
      }
    }
    const status = await deps.store.latestStatus();
    const saved = new Set(engine.sequenceIds());
    for (const item of status?.sequences ?? []) {
      // Una secuencia que el estado guardado no tiene no recibe posición de reinicio.
      if (saved.has(item.sequence)) {
        raise(item.sequence, item.last_applied);
      }
    }
    const unavailableFromMs = (await deps.store.lastWrittenAt()) ?? stored.saved_at_ms;
    engine.beginRestart(registered, deps.now());
    service.#restart = { targets, unavailableFromMs };
    await service.flush();
    await service.advanceRestart();
    return service;
  }

  /** Si el reinicio sigue en curso: hasta que termina, no se activa ni se aplica nada nuevo. */
  get restarting(): boolean {
    return this.#restart !== null;
  }

  /** Empieza a leer la secuencia de un símbolo en vivo, desde el segmento 0 de su log activo. */
  follow(sequence: string): void {
    this.#engine.follow(sequence);
  }

  /** Si a la secuencia no le queda una página entera del índice por leer: una versión se activa entonces. */
  caughtUp(sequence: string): boolean {
    return this.#readings.get(sequence)?.caughtUp === true;
  }

  /** El último evento del ciclo de vida de la API que aplicó cada versión activa, por su id. */
  versionLifecycle(): ReadonlyMap<string, string> {
    return this.#engine.versionLifecycle();
  }

  /** Si el motor lee la secuencia de un símbolo. */
  follows(sequence: string): boolean {
    return this.#engine.sequenceIds().includes(sequence);
  }

  /** Hasta dónde se leyó un log de los lotes, o `null` si todavía no se empezó a leer. */
  batchCursor(sequence: string): BatchCursor | null {
    return this.#engine.batchCursor(sequence);
  }

  /** Empieza a leer un log de los lotes desde su principio: el cursor va antes de su evento 0. */
  startBatchLog(sequence: string, logNumber: number): Promise<void> {
    return this.exclusive(() => {
      this.#engine.markBatchRead({
        log_number: logNumber,
        position: -1,
        segment_index: 0,
        sequence,
      });
      return Promise.resolve();
    });
  }

  /**
   * Los registros de un evento de un log de los lotes (§3; precisión del PR 3b2): los aplica todos,
   * los guarda en una transacción, con la posición del evento en cada entrada `batch_record`, y
   * avanza el cursor. Si la escritura falla rechaza con `WriteFailedError`, y lo que salió queda
   * pendiente, con el cursor ya avanzado. Durante el reinicio no se aplica.
   */
  applyBatchEvent(cursor: BatchCursor, records: readonly ShadowBatchRecord[]): Promise<void> {
    return this.exclusive(async () => {
      if (this.#restart !== null) {
        throw new TypeError('Durante el reinicio no se aplican los lotes.');
      }
      await this.writePending();
      const event = { position: cursor.position, segment_index: cursor.segment_index };
      try {
        for (const record of records) {
          const key = batchRecordRef(record).record_sha256;
          this.#records.set(key, record);
          this.#recordEvents.set(key, event);
          this.#engine.applyBatch(record, this.#deps.now());
        }
        this.#engine.markBatchRead(cursor);
        await this.flush();
      } finally {
        this.#records.clear();
        this.#recordEvents.clear();
      }
    });
  }

  /**
   * Activa una versión con su arranque por partes (§2; precisión del PR 3b2): `build` recibe la
   * posición de la secuencia de su símbolo y el cursor de cada log de los lotes, que no cambian hasta
   * que termina, y da la activación y su arranque. La guarda con el estado. Si el arranque falla, la
   * versión no se activa y no se escribe nada; si la escritura falla, rechaza con `WriteFailedError`
   * y la activación queda pendiente de guardar.
   */
  activateWith(
    sequence: string,
    build: (point: {
      readonly position: LogPosition;
      readonly batches: ReadonlyMap<string, BatchCursor | null>;
    }) => Promise<{
      readonly activation: Activation;
      readonly items: AsyncIterable<HostItem>;
      readonly atLeastMs: number | null;
    }>,
  ): Promise<string> {
    return this.exclusive(async () => {
      if (this.#restart !== null) {
        throw new TypeError('Durante el reinicio no se activa ninguna versión.');
      }
      await this.writePending();
      const position = this.#engine.sequencePosition(sequence);
      if (position === null) {
        throw new TypeError('Una versión se activa con la secuencia ya en su log activo.');
      }
      const batches = new Map(
        ['lotes_cotizaciones', 'lotes_horarios'].map((name) => [
          name,
          this.#engine.batchCursor(name),
        ]),
      );
      const { activation, items, atLeastMs } = await build({ batches, position });
      const pending = this.#engine.beginActivation(activation, atLeastMs);
      try {
        for await (const item of items) {
          pending.add(item);
        }
      } catch (error) {
        this.#engine.abandonActivation();
        throw error;
      }
      const id = pending.finish(this.#deps.now());
      await this.flush();
      return id;
    });
  }

  /**
   * Activa una versión en la posición de su secuencia, y la guarda con el estado (§2). Si la
   * escritura falla rechaza con `WriteFailedError`, y la activación queda pendiente de guardar.
   */
  activate(activation: Activation, warmup: Iterable<HostItem>): Promise<string> {
    return this.exclusive(async () => {
      if (this.#restart !== null) {
        throw new TypeError('Durante el reinicio no se activa ninguna versión.');
      }
      await this.writePending();
      const id = this.#engine.activate(activation, warmup, this.#deps.now());
      await this.flush();
      return id;
    });
  }

  /** Un registro de los lotes, que se guarda con su entrada para volver a aplicarlo (§3 y §5). */
  applyBatch(record: ShadowBatchRecord): Promise<void> {
    return this.exclusive(async () => {
      await this.writePending();
      this.#records.set(batchRecordRef(record).record_sha256, record);
      try {
        this.#engine.applyBatch(record, this.#deps.now());
        await this.flush();
      } finally {
        this.#records.clear();
      }
    });
  }

  /** Una pausa, una reanudación o la retirada de una versión, del registro de la API (§4). */
  applyAction(
    versionId: string,
    action: Parameters<ShadowEngine['applyAction']>[1] & ApiAction,
  ): Promise<void> {
    return this.exclusive(async () => {
      await this.writePending();
      this.#engine.applyAction(versionId, action, this.#deps.now());
      await this.flush();
    });
  }

  /**
   * Una vuelta: guarda antes lo pendiente; lee lo nuevo de cada secuencia y lo aplica; pasa los
   * plazos que nadie pasó a tiempo cuando a ninguna le queda una página entera por leer; y guarda el
   * estado del minuto que terminó. Da `behind` si alguna avanzó y le queda por leer, para seguir sin
   * esperar.
   */
  step(): Promise<'behind' | 'caught_up'> {
    return this.exclusive(async () => {
      try {
        return await this.stepOnce();
      } catch (error) {
        if (error instanceof WriteFailedError) {
          this.warn({ event: 'shadow_write_failed', reason: error.reason, sequence: null });
          return 'caught_up';
        }
        throw error;
      }
    });
  }

  /**
   * Corre vueltas cada `POLL_INTERVAL_MS`, o seguidas mientras alguna secuencia se pone al día, hasta
   * que `signal` se aborta, y entonces para (§5). Sin el bloqueo, termina sin escribir nada más.
   */
  async run(input: {
    readonly signal: AbortSignal;
    readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  }): Promise<'stopped' | 'lock_lost'> {
    while (!input.signal.aborted) {
      if (!this.held()) {
        return 'lock_lost';
      }
      if ((await this.step()) === 'caught_up') {
        await input.sleep(POLL_INTERVAL_MS, input.signal);
      }
    }
    if (!this.held()) {
      return 'lock_lost';
    }
    await this.stop();
    return 'stopped';
  }

  /**
   * Al parar: escribe las filas de omisiones abiertas y el estado. El estado del minuto en curso no se
   * guarda, porque el minuto no terminó (`ShadowEngineStatus`). Durante el reinicio solo guarda lo
   * pendiente: la vuelta siguiente lo repite desde el mismo estado.
   */
  stop(): Promise<void> {
    return this.exclusive(async () => {
      await this.writePending();
      if (this.#restart !== null) {
        return;
      }
      this.#engine.stop();
      await this.flush();
    });
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  private held(): boolean {
    return this.#deps.held();
  }

  /** Avisa, salvo si ya avisó lo mismo hace menos de `ALERT_REPEAT_MS`. */
  private warn(alert: ServiceAlert): void {
    const key = `${alert.event}:${alert.sequence ?? ''}`;
    const now = this.#deps.now();
    const last = this.#alerted.get(key);
    if (last?.reason === alert.reason && now - last.atMs < ALERT_REPEAT_MS) {
      return;
    }
    this.#alerted.set(key, { atMs: now, reason: alert.reason });
    this.#deps.alert?.(alert);
  }

  private async stepOnce(): Promise<'behind' | 'caught_up'> {
    await this.writePending();
    if (this.#restart !== null) {
      return (await this.advanceRestart()) ? 'behind' : 'caught_up';
    }
    let moved = false;
    for (const sequence of this.#engine.sequenceIds()) {
      moved = (await this.poll(sequence, null)) || moved;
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
      await this.flush([status]);
    }
    return behind && moved ? 'behind' : 'caught_up';
  }

  /**
   * Vuelve a aplicar lo durable de cada secuencia hasta su posición del reinicio, y cuando todas
   * llegan, lo termina con la falta del motor (§5). Da si alguna avanzó. Una secuencia que se queda
   * ante un evento cuyo objeto no pasa sus comprobaciones no se lo da al núcleo y lo deja esperando:
   * lo registrado después salió de ese objeto cuando pasaba, así que el reinicio no termina sin él.
   * Avisa (`shadow_restart_blocked`) y lo vuelve a leer en cada vuelta.
   */
  private async advanceRestart(): Promise<boolean> {
    const restart = this.#restart;
    if (restart === null) {
      return false;
    }
    let moved = false;
    let reached = true;
    for (const [sequence, target] of restart.targets) {
      while (before(this.#engine.sequencePosition(sequence), target)) {
        if (!(await this.poll(sequence, target))) {
          break;
        }
        moved = true;
      }
      const arrived = !before(this.#engine.sequencePosition(sequence), target);
      if (!arrived && this.reading(sequence).blocked) {
        this.warn({ event: 'shadow_restart_blocked', reason: 'object_check_failed', sequence });
      }
      reached = reached && arrived;
    }
    if (reached) {
      this.#engine.endRestart(restart.unavailableFromMs, this.#deps.now());
      this.#restart = null;
      await this.flush();
    }
    return moved;
  }

  /**
   * Lee y aplica lo nuevo de la secuencia, sin pasar de `target` si lo hay. Da si avanzó: aplicó
   * algún evento, cerró un segmento o cambió de log. Una lectura que falla avisa y da `false`; una
   * escritura que falla rechaza con `WriteFailedError`.
   */
  private async poll(sequence: string, target: LogPosition | null): Promise<boolean> {
    const reading = this.reading(sequence);
    reading.blocked = false;
    try {
      return await this.pollReading(sequence, reading, target);
    } catch (error) {
      if (error instanceof WriteFailedError) {
        throw error;
      }
      this.warn({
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
      reading = { blocked: false, caughtUp: false, log: null, nextLogCheckMs: 0, profile: null };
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
      // `ingest` todavía no guardó el esquema de fuente en el log: espera, sin aviso.
      reading.profile = await capture.profile(sequence, reading.log);
      if (reading.profile === null) {
        reading.caughtUp = true;
        return false;
      }
    }
    const log = reading.log;
    const profile = reading.profile;
    const position = this.#engine.sequencePosition(sequence);
    const cursor: IndexCursor =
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
        (await this.closeCurrent(sequence, log, profile)) ||
        (await this.nextLog(sequence, reading, cursor))
      );
    }
    let moved = false;
    for (let start = 0; start < rows.length; start += READ_CONCURRENCY) {
      const page = rows.slice(start, start + READ_CONCURRENCY);
      const reads = await Promise.all(page.map((row) => capture.readEvent(sequence, row)));
      for (const read of reads) {
        reading.blocked = target !== null && !objectPasses(read);
        if (reading.blocked) {
          return moved;
        }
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

  /**
   * Sin filas nuevas en su log: si el log activo es otro, más nuevo, la secuencia pasa al siguiente
   * del suyo. `ingest` termina un log antes de escribir en el siguiente (ADR-0018 §6), así que antes
   * de pasar vuelve a consultar el suyo: lo que llegó entre las dos consultas se aplica primero.
   */
  private async nextLog(sequence: string, reading: Reading, cursor: IndexCursor): Promise<boolean> {
    const now = this.#deps.now();
    const log = reading.log;
    if (log === null || now < reading.nextLogCheckMs) {
      return false;
    }
    reading.nextLogCheckMs = now + ACTIVE_LOG_CHECK_MS;
    const active = await this.#deps.capture.activeLog(sequence, now);
    if (active === null || active <= log) {
      return false;
    }
    if ((await this.#deps.capture.rowsAfter(sequence, log, cursor, 1)).length > 0) {
      reading.nextLogCheckMs = 0;
      return true;
    }
    // Y su último segmento se cierra con su fila, si llegó entre las dos consultas.
    if (reading.profile !== null) {
      await this.closeCurrent(sequence, log, reading.profile);
    }
    const profile = await this.#deps.capture.profile(sequence, log + 1);
    if (profile === null) {
      return false;
    }
    reading.log = log + 1;
    reading.profile = profile;
    reading.caughtUp = false;
    return true;
  }

  /** Guarda lo que salió del núcleo, con lo pendiente y el estado si toca, en una transacción. */
  private async flush(statuses: readonly ShadowEngineStatus[] = []): Promise<void> {
    const { positions, rows, signals } = this.#engine.takeOutput();
    const state = this.#engine.takeSaveDue() ? this.#engine.snapshot() : null;
    if (
      rows.length === 0 &&
      signals.length === 0 &&
      positions.length === 0 &&
      statuses.length === 0 &&
      state === null
    ) {
      return;
    }
    const pending: Pending = this.#pending ?? {
      positions: [],
      records: new Map(),
      rows: [],
      signals: [],
      state: null,
      statuses: [],
    };
    pending.rows.push(...rows.map((row) => this.written(row)));
    pending.signals.push(...signals);
    pending.positions.push(...positions);
    pending.statuses.push(...statuses);
    for (const [key, record] of this.#records) {
      pending.records.set(key, record);
    }
    // Un estado posterior lleva todo lo de antes: vale el último.
    pending.state = state ?? pending.state;
    this.#pending = pending;
    await this.writePending();
  }

  /**
   * La fila con la posición del último evento que aplicó la secuencia de su versión y, en una
   * entrada `batch_record`, la del evento de su registro en su log de los lotes.
   */
  private written(row: ShadowChainRow): WrittenRow {
    const sequence = this.#engine.versionSequence(row.strategy_version_id);
    const applied = sequence === null ? null : this.#engine.sequencePosition(sequence);
    const event =
      'input' in row && row.input === 'batch_record'
        ? (this.#recordEvents.get(row.record.record_sha256) ?? null)
        : null;
    return event === null ? { applied, row } : { applied, batch_event: event, row };
  }

  /** Escribe lo pendiente; si falla, sigue pendiente y rechaza con `WriteFailedError`. */
  private async writePending(): Promise<void> {
    const pending = this.#pending;
    if (pending === null) {
      return;
    }
    if (!this.held()) {
      throw new WriteFailedError('lock_lost');
    }
    const batch: SignalWrite = {
      positions: pending.positions,
      records: pending.records,
      rows: pending.rows,
      signals: pending.signals,
      state: pending.state,
      statuses: pending.statuses,
    };
    try {
      await this.#deps.store.write(batch, this.#deps.now());
    } catch (error) {
      throw new WriteFailedError(failureReason(error));
    }
    this.#pending = null;
  }
}
