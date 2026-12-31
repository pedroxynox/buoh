import {
  deriveStrategyVersionId,
  EVALUATION_LIVE_SYMBOLS,
  SHADOW_ENGINE_VERSION,
  SHADOW_SCHEMA_VERSION,
  SHADOW_VERSIONS_MAX,
  shadowEngineStatusSchema,
  type ShadowChainRow,
  type ShadowEngineStatus,
  type ShadowIntegrityCheck,
  type ShadowPosition,
  type SignalEvent,
} from '@buoh/contracts';
import type { PipelineProfile } from '@buoh/domain';
import type { HostItem } from '@buoh/strategy-sdk';

import type { ShadowBatchRecord } from './records.js';
import {
  LiveSequence,
  type ClosedSegmentRead,
  type LogEventRead,
  type LogPosition,
  type SequenceState,
} from './sequence.js';
import {
  openStopCauses,
  ShadowVersion,
  type Activation,
  type ApiAction,
  type Outbox,
  type VersionState,
  type VersionWarmup,
} from './version.js';

/**
 * El núcleo del motor de señales `shadow` (ADR-0026 §2 a §6; precisión del PR 3a de su §13): las
 * secuencias en vivo que lee, cada una con su vista, y las versiones que sigue, cada una con su
 * anfitrión y su cadena. No lee la red, la base ni el reloj: quien lo corre le da cada evento del
 * log con los bytes de su objeto, cada segmento cerrado, cada registro de los lotes, cada acción de
 * la API y la hora de su reloj, y escribe lo que sale (`takeOutput`) antes de seguir.
 */

/** Cada cuántos segmentos cerrados de una secuencia se guarda el estado: unas 6 horas (§5). */
export const SAVE_EVERY_CLOSED_SEGMENTS = 72;

export interface EngineSnapshot {
  readonly engine_version: typeof SHADOW_ENGINE_VERSION;
  readonly sequences: readonly SequenceState[];
  readonly versions: readonly VersionState[];
  /** Hasta dónde se leyó cada log de los lotes (precisión del PR 3b2), por su secuencia. */
  readonly batches: readonly BatchCursor[];
}

/**
 * El último evento de un log de los lotes cuyos registros ya se aplicaron todos (ADR-0026 §3;
 * precisión del PR 3b2). Antes del primer evento de un log, su posición es -1 en el segmento 0.
 */
export interface BatchCursor {
  readonly sequence: string;
  readonly log_number: number;
  readonly segment_index: number;
  readonly position: number;
}

/** Una activación en curso: su arranque llega por partes y `finish` la termina. */
export interface EngineActivation {
  /** El instante de la activación: ningún registro del arranque pasa de él. */
  readonly instantMs: number;
  add(item: HostItem): void;
  /** Termina la activación y da el identificador de la versión. */
  finish(nowMs: number): string;
}

/** Lo registrado de una versión después del estado guardado, para volver a aplicarlo (§5). */
export interface RegisteredRows {
  readonly rows: readonly ShadowChainRow[];
  readonly payloads: ReadonlyMap<number, ShadowBatchRecord>;
  /** La última fila registrada de su cadena. */
  readonly head: { readonly next_number: number; readonly last_row_sha256: string | null };
}

const LIVE_SYMBOLS: ReadonlySet<string> = new Set(EVALUATION_LIVE_SYMBOLS);

function emptyOutbox(): Outbox {
  return { delays: [], positions: [], rows: [], signals: [] };
}

/** La media redondeada al milisegundo, al par (`ShadowEngineStatus`). */
export function halfEvenMean(sum: number, count: number): number {
  const quotient = Math.floor(sum / count);
  const twice = 2 * (sum - quotient * count);
  if (twice > count || (twice === count && quotient % 2 === 1)) {
    return quotient + 1;
  }
  return quotient;
}

export class ShadowEngine {
  private readonly sequences = new Map<string, LiveSequence>();
  private readonly versions = new Map<string, ShadowVersion>();
  private readonly batches = new Map<string, BatchCursor>();
  private activating = false;
  private readonly minutes = new Map<number, { count: number; sum: number; max: number }>();
  private out: Outbox = emptyOutbox();
  private saveDue = false;
  private restarting = false;

  /** Vuelve a abrir un estado guardado, con el perfil del log activo de cada secuencia. */
  static restore(
    snapshot: EngineSnapshot,
    profiles: ReadonlyMap<string, PipelineProfile>,
  ): ShadowEngine {
    if ((snapshot.engine_version as string) !== SHADOW_ENGINE_VERSION) {
      throw new TypeError('El estado guardado es de otra versión del motor.');
    }
    const engine = new ShadowEngine();
    for (const state of snapshot.sequences) {
      engine.sequences.set(
        state.sequence,
        new LiveSequence(state, profiles.get(state.sequence) ?? null),
      );
    }
    for (const state of snapshot.versions) {
      const version = ShadowVersion.restore(state);
      engine.versions.set(version.id, version);
    }
    for (const cursor of snapshot.batches) {
      engine.batches.set(cursor.sequence, cursor);
    }
    return engine;
  }

  snapshot(): EngineSnapshot {
    return {
      engine_version: SHADOW_ENGINE_VERSION,
      sequences: [...this.sequences.values()]
        .map((item) => item.state())
        .sort((left, right) => (left.sequence < right.sequence ? -1 : 1)),
      versions: [...this.versions.values()]
        .filter((item) => !item.retired)
        .map((item) => item.snapshot())
        .sort((left, right) => (left.strategy_version_id < right.strategy_version_id ? -1 : 1)),
      batches: [...this.batches.values()].sort((left, right) =>
        left.sequence < right.sequence ? -1 : 1,
      ),
    };
  }

  /** Hasta dónde se leyó el log de los lotes de la secuencia, o `null` si todavía no se leyó. */
  batchCursor(sequence: string): BatchCursor | null {
    return this.batches.get(sequence) ?? null;
  }

  /**
   * Marca leído un evento de un log de los lotes, con todos sus registros ya aplicados: el cursor
   * solo avanza. Se guarda con el estado.
   */
  markBatchRead(cursor: BatchCursor): void {
    const previous = this.batches.get(cursor.sequence);
    if (
      previous !== undefined &&
      (cursor.log_number < previous.log_number ||
        (cursor.log_number === previous.log_number &&
          (cursor.segment_index < previous.segment_index ||
            (cursor.segment_index === previous.segment_index &&
              cursor.position <= previous.position))))
    ) {
      throw new RangeError('El cursor de los lotes solo avanza.');
    }
    this.batches.set(cursor.sequence, { ...cursor });
  }

  /** El último evento del ciclo de vida de la API que aplicó cada versión activa, por su id. */
  versionLifecycle(): ReadonlyMap<string, string> {
    return new Map(
      this.activeVersions().map((version) => [version.id, version.lastLifecycleEventId]),
    );
  }

  /** Lo que salió desde la última vez, en orden: se escribe antes de aplicar nada más. */
  takeOutput(): {
    readonly rows: readonly ShadowChainRow[];
    readonly signals: readonly SignalEvent[];
    readonly positions: readonly ShadowPosition[];
  } {
    const { delays, positions, rows, signals } = this.out;
    for (const { instantMs, processedMs } of delays) {
      const minute = Math.floor(processedMs / 60_000) * 60_000;
      const delay = Math.max(0, processedMs - instantMs);
      const item = this.minutes.get(minute) ?? { count: 0, max: 0, sum: 0 };
      this.minutes.set(minute, {
        count: item.count + 1,
        max: Math.max(item.max, delay),
        sum: item.sum + delay,
      });
    }
    this.out = emptyOutbox();
    return { positions, rows, signals };
  }

  /** Si toca guardar el estado: cada 72 segmentos cerrados, en cada corte de log y al activar. */
  takeSaveDue(): boolean {
    const due = this.saveDue;
    this.saveDue = false;
    return due;
  }

  /** La secuencia de la captura de un símbolo en vivo, que el motor empieza a leer. */
  follow(sequence: string): void {
    if (!LIVE_SYMBOLS.has(sequence)) {
      throw new TypeError(`${sequence} no es un símbolo en vivo.`);
    }
    if (!this.sequences.has(sequence)) {
      this.sequences.set(sequence, LiveSequence.empty(sequence));
    }
  }

  sequencePosition(sequence: string): LogPosition | null {
    return this.sequences.get(sequence)?.currentPosition() ?? null;
  }

  /** Las secuencias que lee, en orden. */
  sequenceIds(): readonly string[] {
    return [...this.sequences.keys()].sort();
  }

  /** El último segmento cerrado del log activo de la secuencia, o `null` (§2). */
  sequenceClosedSegment(sequence: string): number | null {
    return this.requireSequence(sequence).lastClosedSegment();
  }

  /** Si la secuencia se quedó en un evento cuyo objeto no pasó sus comprobaciones. */
  sequenceHalted(sequence: string): boolean {
    return this.requireSequence(sequence).halted();
  }

  versionIds(): readonly string[] {
    return [...this.versions.keys()].sort();
  }

  /** La secuencia de una versión que sigue, o `null`. */
  versionSequence(versionId: string): string | null {
    return this.versions.get(versionId)?.sequence ?? null;
  }

  /**
   * Activa una versión en la secuencia de su símbolo, en la posición en que está (§2): `warmup` es
   * lo que el anfitrión aplica antes, en el orden del backtest, desde `indicators_from_utc` hasta esa
   * posición.
   */
  activate(activation: Activation, warmup: Iterable<HostItem>, nowMs: number): string {
    const pending = this.beginActivation(activation);
    for (const item of warmup) {
      pending.add(item);
    }
    return pending.finish(nowMs);
  }

  /**
   * La activación por partes (precisión del PR 3b2): su arranque llega por partes con `add`, y
   * `finish` la termina. Su instante es el mayor entre su hora en la API, el último instante de la
   * secuencia y `atLeastMs`, la última recepción de los registros de los lotes de su arranque, así
   * que ninguno pasa de él. Mientras está en curso, el motor no aplica nada más.
   */
  beginActivation(activation: Activation, atLeastMs: number | null = null): EngineActivation {
    this.assertLive();
    const sequence = activation.context.definition.market.symbol;
    this.follow(sequence);
    const live = this.requireSequence(sequence);
    if (live.currentLog() === null) {
      throw new TypeError('Una versión se activa con la secuencia ya en su log activo.');
    }
    const active = [...this.versions.values()].filter((item) => !item.retired);
    if (active.length >= SHADOW_VERSIONS_MAX) {
      throw new RangeError('El motor sigue como mucho 10 versiones (ADR-0026 §1).');
    }
    const id = deriveStrategyVersionId(activation.context.definition);
    if (this.versions.has(id)) {
      throw new TypeError('La versión ya está activa.');
    }
    const instants = [live.lastInstant(), atLeastMs].filter(
      (value): value is number => value !== null,
    );
    const warmup: VersionWarmup = ShadowVersion.beginActivation({
      activation,
      log: live.currentLog(),
      position: live.currentPosition(),
      sequence,
      sequenceInstantMs: instants.length === 0 ? null : Math.max(...instants),
    });
    this.activating = true;
    let open = true;
    return {
      add: (item) => {
        if (!open) {
          throw new TypeError('La activación ya terminó.');
        }
        warmup.add(item);
      },
      finish: (nowMs) => {
        if (!open) {
          throw new TypeError('La activación ya terminó.');
        }
        open = false;
        this.activating = false;
        const version = warmup.finish(nowMs, this.out);
        this.versions.set(version.id, version);
        this.saveDue = true;
        return version.id;
      },
      instantMs: warmup.instantMs,
    };
  }

  /** Abandona una activación en curso, sin filas, si su arranque falló. */
  abandonActivation(): void {
    this.activating = false;
  }

  /**
   * Un evento de la secuencia, con los bytes de su objeto. Da `halted` si el objeto no es el de su
   * fila: se guarda el incidente una vez y el evento se vuelve a leer después.
   */
  applyEvent(
    sequence: string,
    read: LogEventRead,
    profile: PipelineProfile,
    nowMs: number,
  ): 'applied' | 'halted' {
    this.assertNotActivating();
    const live = this.requireSequence(sequence);
    const versions = this.versionsOf(sequence);
    const before = live.currentLog();
    const step = live.apply(read, profile);
    if (step.kind === 'integrity') {
      // Cada versión guarda la comprobación una vez en su posición, aunque el evento se lea otra vez.
      for (const version of versions) {
        version.applyIntegrity(step.check, nowMs, this.out);
      }
      return 'halted';
    }
    for (const item of step.items) {
      for (const version of versions) {
        switch (item.kind) {
          case 'view':
            version.applyView(item.input, item.flags, item.position, item.log, nowMs, this.out);
            break;
          case 'log_start':
            version.startLog(item.log, item.instantMs, nowMs, this.out);
            break;
          case 'not_derivable':
            version.applyIntegrity(null, nowMs, this.out);
            break;
        }
      }
      if (item.kind === 'log_start' && before !== null) {
        this.saveDue = true;
        live.resetClosedSegments();
      }
    }
    this.replayHere(versions, nowMs);
    return 'applied';
  }

  /** Un segmento cerrado de la secuencia, con su punto de control (§2). */
  closeSegment(sequence: string, segment: ClosedSegmentRead, nowMs: number): void {
    this.assertNotActivating();
    const live = this.requireSequence(sequence);
    const versions = this.versionsOf(sequence);
    const failed = live.closeSegment(segment);
    for (const check of failed) {
      for (const version of versions) {
        version.applyIntegrity(check, nowMs, this.out);
      }
    }
    if (live.closedSegments() >= SAVE_EVERY_CLOSED_SEGMENTS) {
      this.saveDue = true;
      live.resetClosedSegments();
    }
    this.replayHere(versions, nowMs);
  }

  /** Un registro de los lotes, para cada versión a la que le toca (§3). */
  applyBatch(record: ShadowBatchRecord, nowMs: number): void {
    this.assertLive();
    for (const version of this.activeVersions()) {
      version.applyBatch(record, nowMs, this.out);
    }
  }

  /** Una pausa, una reanudación o la retirada de una versión, del registro de la API (§4). */
  applyAction(
    versionId: string,
    action: ApiAction &
      (
        | { readonly kind: 'pause'; readonly cause: 'drift' | 'owner_pause' }
        | { readonly kind: 'resume' | 'retirement' }
      ),
    nowMs: number,
  ): void {
    this.assertLive();
    const version = this.versions.get(versionId);
    if (version === undefined || version.retired) {
      throw new TypeError('La versión no está activa en el motor.');
    }
    version.applyAction(action, nowMs, this.out);
    if (action.kind === 'retirement') {
      this.versions.delete(versionId);
      this.saveDue = true;
    }
  }

  /** El reloj del motor: pasa los plazos que nadie pasó a tiempo (§2). */
  clock(nowMs: number): void {
    this.assertLive();
    for (const version of this.activeVersions()) {
      version.applyClock(nowMs, this.out);
    }
  }

  /** Al parar con `SIGTERM`: escribe las filas de omisiones abiertas y pide guardar el estado. */
  stop(): void {
    for (const version of this.activeVersions()) {
      version.flush(this.out);
    }
    this.saveDue = true;
  }

  /**
   * Tras un reinicio (§5): desde el estado guardado, las filas registradas de cada versión tienen
   * que salir iguales al volver a aplicar lo durable. Quien lo corre pasa después los eventos desde
   * la posición guardada hasta la última aplicada y llama a `endRestart`.
   */
  beginRestart(registered: ReadonlyMap<string, RegisteredRows>, nowMs: number): void {
    this.restarting = true;
    for (const version of this.activeVersions()) {
      const rows = registered.get(version.id);
      if (rows !== undefined) {
        version.beginReplay(rows.rows, rows.payloads, rows.head);
      }
    }
    for (const sequence of this.sequences.keys()) {
      this.replayHere(this.versionsOf(sequence), nowMs);
    }
  }

  /**
   * Termina el reinicio: lo registrado que no salió igual es un incidente (`replayed_row`), y cada
   * versión guarda la falta del motor desde `unavailableFromMs`, su último registro durable, hasta
   * `nowMs`, su reloj al volver.
   */
  endRestart(unavailableFromMs: number, nowMs: number): void {
    for (const version of this.activeVersions()) {
      version.endReplay(nowMs, this.out);
      version.applyEngineUnavailable(unavailableFromMs, nowMs, this.out);
    }
    this.restarting = false;
  }

  /**
   * Lo que va de volver a aplicar lo registrado de una versión (`decisions:replay`, ADR-0026 §9), o
   * `null` si el motor no la sigue.
   */
  replayStatus(versionId: string): ReturnType<ShadowVersion['replayStatus']> | null {
    return this.versions.get(versionId)?.replayStatus() ?? null;
  }

  /** El estado del servicio del minuto que empieza en `minuteMs` (§6, `ShadowEngineStatus`). */
  status(minuteMs: number, recordedAtMs: number): ShadowEngineStatus {
    const delays = this.minutes.get(minuteMs) ?? null;
    for (const key of this.minutes.keys()) {
      if (key <= minuteMs) {
        this.minutes.delete(key);
      }
    }
    const status = {
      delay_ms:
        delays === null
          ? null
          : {
              decisions: delays.count,
              max: delays.max,
              mean: halfEvenMean(delays.sum, delays.count),
            },
      engine_version: SHADOW_ENGINE_VERSION,
      execution_mode: 'shadow',
      minute_utc: new Date(minuteMs).toISOString(),
      recorded_at_utc: new Date(recordedAtMs).toISOString(),
      schema_version: SHADOW_SCHEMA_VERSION,
      sequences: [...this.sequences.values()]
        .map((item) => {
          const position = item.currentPosition();
          return {
            last_applied:
              position === null
                ? null
                : {
                    log_number: position.log_number,
                    position: position.position,
                    segment_index: position.segment_index,
                  },
            sequence: item.sequence,
          };
        })
        .sort((left, right) => (left.sequence < right.sequence ? -1 : 1)),
      versions: this.activeVersions()
        .map((version) => {
          const state = version.snapshot();
          const causes = openStopCauses(state);
          const checks = new Map<ShadowIntegrityCheck, boolean>();
          if (causes.includes('integrity_incident')) {
            for (const item of state.failed_checks) {
              checks.set(item.check, (checks.get(item.check) ?? true) && item.passes_again);
            }
          }
          return {
            integrity_checks: [...checks.entries()]
              .sort(([left], [right]) => (left < right ? -1 : 1))
              .map(([check, passes_again]) => ({ check, passes_again })),
            running: causes.length === 0,
            stop_causes: causes,
            strategy_version_id: state.strategy_version_id,
          };
        })
        .sort((left, right) => (left.strategy_version_id < right.strategy_version_id ? -1 : 1)),
    };
    return shadowEngineStatusSchema.parse(status);
  }

  private replayHere(versions: readonly ShadowVersion[], nowMs: number): void {
    if (!this.restarting) {
      return;
    }
    for (const version of versions) {
      if (version.replaying()) {
        version.replayInputsHere(nowMs, this.out);
      }
    }
  }

  private assertLive(): void {
    if (this.restarting) {
      throw new TypeError('Durante el reinicio solo se vuelve a aplicar lo durable.');
    }
    this.assertNotActivating();
  }

  private assertNotActivating(): void {
    if (this.activating) {
      throw new TypeError('Durante una activación no se aplica nada más.');
    }
  }

  private activeVersions(): ShadowVersion[] {
    return [...this.versions.values()]
      .filter((item) => !item.retired)
      .sort((left, right) => (left.id < right.id ? -1 : 1));
  }

  private versionsOf(sequence: string): ShadowVersion[] {
    return this.activeVersions().filter((item) => item.sequence === sequence);
  }

  private requireSequence(sequence: string): LiveSequence {
    const live = this.sequences.get(sequence);
    if (live === undefined) {
      throw new TypeError(`El motor no lee ${sequence}.`);
    }
    return live;
  }
}
