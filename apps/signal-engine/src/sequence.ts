import {
  canonicalJson,
  sha256Hex,
  sourceEventSchema,
  type DataViewEvent,
  type DataViewTickFlag,
  type JsonValue,
  type LiveDerivationState,
  type SourceEvent,
} from '@buoh/contracts';
import { DataView, type DataViewState, type PipelineProfile } from '@buoh/domain';
import type { EvaluatorProfile, HostInput } from '@buoh/strategy-sdk';

/**
 * Una secuencia en vivo (ADR-0026 §2): la vista de cada instante de su log activo (ADR-0024 §2),
 * que el motor aplica evento a evento, en el orden de `source_event_index`, desde el segmento 0 de
 * cada log. Comprueba el objeto de cada evento contra su fila y, en cada segmento cerrado, el estado
 * vivo contra su `LiveDerivationCheckpoint` y lo aplicado contra el hash lógico del segmento. Su
 * estado es JSON. No lee nada: quien lee el log le da cada evento con los bytes de su objeto.
 */

/**
 * El `dataset_id` de la vista en vivo. La vista nombra el dataset de cada evento, y un segmento que
 * se acaba de escribir todavía no lo tiene (ADR-0020 §7). Ninguna fila del motor lo guarda: el lugar
 * de un dato en `shadow` es su secuencia, su log y su `observation_id` (`Place`).
 */
export const LIVE_DATASET_ID = `sha256:${'0'.repeat(64)}`;

/** La posición de un evento en el log de su secuencia (`source_event_index`). */
export interface LogPosition {
  readonly log_number: number;
  readonly segment_index: number;
  readonly position: number;
}

/**
 * Un evento del log, con su fila del índice y los bytes de su objeto, leído con una petición.
 * `bytes` es `null` si la respuesta no tenía el tamaño de la fila, y entonces no se leyó su cuerpo
 * (`getSized`, ADR-0026 §2), o si el objeto no está: los dos dan `event_object_size`.
 */
export interface LogEventRead extends LogPosition {
  readonly event_id: string;
  readonly byte_length: number;
  readonly object_sha256: string;
  readonly bytes: Uint8Array | null;
}

/** Un segmento cerrado (`closed_source_segments`) y su punto de control, si lo hay. */
export interface ClosedSegmentRead {
  readonly log_number: number;
  readonly segment_index: number;
  readonly event_count: number;
  readonly logical_content_sha256: string;
  /** `null` sin punto de control; `versions_match`, si sus versiones son las de la vista. */
  readonly checkpoint: {
    readonly versions_match: boolean;
    readonly state: LiveDerivationState;
  } | null;
}

/** El perfil y el esquema de fuente de un log, como los guardan las decisiones. */
export interface LogInfo {
  readonly log_number: number;
  readonly quality_profile_id: string;
  readonly quality_profile_sha256: string;
  readonly source_schema_release: string;
  readonly source_schema_sha256: string;
}

export function logInfoOf(logNumber: number, profile: PipelineProfile): LogInfo {
  return {
    log_number: logNumber,
    quality_profile_id: profile.quality_profile.profile_id,
    quality_profile_sha256: profile.quality_profile_sha256,
    source_schema_release: profile.source_schema_release,
    source_schema_sha256: profile.source_schema_sha256,
  };
}

/** Lo que da aplicar un evento, en orden. */
export type SequenceItem =
  | {
      /** Un evento de la vista como entrada del anfitrión, en `position`. */
      readonly kind: 'view';
      readonly input: HostInput;
      readonly flags: readonly DataViewTickFlag[];
      readonly position: LogPosition;
      readonly log: LogInfo;
    }
  | {
      /** El primer evento de un log, antes que lo que dé (precisión del PR 3a, el esquema). */
      readonly kind: 'log_start';
      readonly log: LogInfo;
      readonly instantMs: number;
    }
  | {
      /** El log no se deriva (ADR-0024 §2): sus eventos siguientes no se aplican. */
      readonly kind: 'not_derivable';
      readonly position: LogPosition | null;
    };

export type SequenceStep =
  | { readonly kind: 'applied'; readonly items: readonly SequenceItem[] }
  | {
      /** El objeto no es el de su fila: el evento no se aplica, y se vuelve a leer después. */
      readonly kind: 'integrity';
      readonly check: ObjectCheck;
    };

export type ObjectCheck = 'event_object_size' | 'event_object_sha256';

export interface SequenceState {
  readonly sequence: string;
  readonly log: LogInfo | null;
  readonly view: DataViewState | null;
  /** El log no se deriva: sus eventos avanzan la posición sin aplicarse. */
  readonly dead: boolean;
  readonly position: LogPosition | null;
  /** El instante del último evento de la vista, el de su reloj (ADR-0024 §3). */
  readonly last_instant_ms: number | null;
  /** Las líneas aplicadas del segmento abierto, para su hash lógico al cerrarse. */
  readonly lines: readonly string[];
  /** El último segmento cerrado del log activo, o `null`. */
  readonly closed_segment: number | null;
  /**
   * El evento cuyo objeto no pasó sus comprobaciones, con las que fallaron: la secuencia sigue en
   * él, y el siguiente que aplica tiene que ser ese. `null` sin ninguno.
   */
  readonly halt: { readonly position: LogPosition; readonly checks: readonly ObjectCheck[] } | null;
  readonly closed_since_save: number;
}

const decoder = new TextDecoder('utf-8', { fatal: true });

function evaluatorProfileOf(log: LogInfo): EvaluatorProfile {
  return { id: log.quality_profile_id, sha256: log.quality_profile_sha256 };
}

function sameLogInfo(left: LogInfo, right: LogInfo): boolean {
  return (
    canonicalJson(left as unknown as JsonValue) === canonicalJson(right as unknown as JsonValue)
  );
}

/** El instante de un source event: la recepción de su frame o su ocurrencia (ADR-0024 §3). */
export function eventInstant(event: SourceEvent): string {
  return event.kind === 'raw_source_frame' ? event.received_at_utc : event.occurred_at_utc;
}

function eventIdOf(event: SourceEvent): string {
  return event.kind === 'raw_source_frame' ? event.observation_id : event.event_id;
}

/** Un evento de la vista como entrada del anfitrión, como en el backtest (`viewInput`). */
export function viewInput(event: DataViewEvent, log: LogInfo, sequence: string): HostInput {
  const instantMs = Date.parse(event.instant_utc);
  if (event.kind === 'health') {
    return {
      health: {
        failure: null,
        openConditionTypes: event.report.open_condition_types,
        pendingContinuity: event.pending_continuity_symbols.length > 0,
        serviceHealth: event.report.service_health,
      },
      instantMs,
      kind: 'health',
    };
  }
  return {
    afterUnrecorded: event.quality_flags.includes('after_unrecorded'),
    instantMs,
    kind: 'view_tick',
    origin: event.origin === 'history_recovery' ? 'history_recovery' : 'stream',
    place: { logNumber: log.log_number, observationId: event.observation_id, sequence },
    price: event.quote_decimal,
    profile: evaluatorProfileOf(log),
    sourceTimeMs: Date.parse(event.event_time_utc),
    symbol: event.symbol,
  };
}

/**
 * El source event de un objeto leído, con las comprobaciones de `LiveSequence.apply`: `object` si
 * el objeto no es el de su fila (su tamaño o su SHA-256), `not_derivable` si su línea no es el source
 * event JCS de su fila, o el evento (precisión del PR 3b2: el arranque lee así la cola del log).
 */
export function checkedEvent(
  read: LogEventRead,
): { readonly event: SourceEvent } | { readonly failed: ObjectCheck | 'not_derivable' } {
  const bytes = read.bytes;
  if (bytes?.byteLength !== read.byte_length) {
    return { failed: 'event_object_size' };
  }
  if (sha256Hex(bytes) !== read.object_sha256) {
    return { failed: 'event_object_sha256' };
  }
  try {
    const line = decoder.decode(bytes);
    const parsed = sourceEventSchema.parse(JSON.parse(line));
    if (canonicalJson(parsed) === line && eventIdOf(parsed) === read.event_id) {
      return { event: parsed };
    }
  } catch {
    // Una línea que no es un source event: el log no se deriva.
  }
  return { failed: 'not_derivable' };
}

function follows(previous: LogPosition | null, next: LogPosition): boolean {
  if (previous === null || next.log_number > previous.log_number) {
    return next.segment_index === 0 && next.position === 0;
  }
  if (next.log_number < previous.log_number) {
    return false;
  }
  return next.segment_index === previous.segment_index
    ? next.position === previous.position + 1
    : next.segment_index === previous.segment_index + 1 && next.position === 0;
}

export class LiveSequence {
  readonly sequence: string;
  private log: LogInfo | null;
  private view: DataView | null;
  private dead: boolean;
  private position: LogPosition | null;
  private lastInstantMs: number | null;
  private lines: string[];
  private closedSinceSave: number;
  private closedSegment: number | null;
  private halt: SequenceState['halt'];

  constructor(
    state: SequenceState,
    private profile: PipelineProfile | null,
  ) {
    this.sequence = state.sequence;
    this.log = state.log;
    this.dead = state.dead;
    this.position = state.position;
    this.lastInstantMs = state.last_instant_ms;
    this.lines = [...state.lines];
    this.closedSinceSave = state.closed_since_save;
    this.closedSegment = state.closed_segment;
    this.halt = state.halt;
    if (state.view !== null && profile === null) {
      throw new TypeError('La vista guardada necesita el perfil de su log.');
    }
    this.view = state.view === null || profile === null ? null : new DataView(profile, state.view);
  }

  static empty(sequence: string): LiveSequence {
    return new LiveSequence(
      {
        closed_segment: null,
        closed_since_save: 0,
        halt: null,
        dead: false,
        last_instant_ms: null,
        lines: [],
        log: null,
        position: null,
        sequence,
        view: null,
      },
      null,
    );
  }

  state(): SequenceState {
    return {
      closed_segment: this.closedSegment,
      closed_since_save: this.closedSinceSave,
      halt: this.halt,
      dead: this.dead,
      last_instant_ms: this.lastInstantMs,
      lines: [...this.lines],
      log: this.log,
      position: this.position,
      sequence: this.sequence,
      view: this.view?.state() ?? null,
    };
  }

  currentPosition(): LogPosition | null {
    return this.position;
  }

  currentLog(): LogInfo | null {
    return this.log;
  }

  lastInstant(): number | null {
    return this.lastInstantMs;
  }

  closedSegments(): number {
    return this.closedSinceSave;
  }

  /** Si se quedó en un evento cuyo objeto no pasó sus comprobaciones. */
  halted(): boolean {
    return this.halt !== null;
  }

  /** El último segmento cerrado del log activo, o `null`. */
  lastClosedSegment(): number | null {
    return this.closedSegment;
  }

  resetClosedSegments(): void {
    this.closedSinceSave = 0;
  }

  /**
   * Comprueba el objeto del evento con su fila (su tamaño y su SHA-256) y lo aplica. Un objeto que
   * no es el de su fila no se aplica (`integrity`). Un log que no se deriva, también una línea que no
   * es el source event JCS de su fila, da `not_derivable` y sus eventos siguientes no se aplican. Al
   * empezar un log, la vista del anterior da antes lo que retenía, con el instante de este evento.
   */
  apply(read: LogEventRead, profile: PipelineProfile): SequenceStep {
    if (!follows(this.position, read)) {
      throw new TypeError('El evento no sigue al último aplicado en el log.');
    }
    const halted = this.halt?.position;
    if (
      halted !== undefined &&
      (halted.log_number !== read.log_number ||
        halted.segment_index !== read.segment_index ||
        halted.position !== read.position)
    ) {
      throw new TypeError('La secuencia vuelve a leer el evento cuyo objeto no pasó.');
    }
    if (
      this.position !== null &&
      read.log_number === this.position.log_number &&
      read.segment_index !== this.position.segment_index &&
      this.closedSegment !== this.position.segment_index
    ) {
      throw new TypeError('El segmento anterior se cierra antes del primer evento del siguiente.');
    }
    const bytes = read.bytes;
    const failed: ObjectCheck | null =
      bytes?.byteLength !== read.byte_length
        ? 'event_object_size'
        : sha256Hex(bytes) !== read.object_sha256
          ? 'event_object_sha256'
          : null;
    if (failed !== null || bytes === null) {
      const position = {
        log_number: read.log_number,
        position: read.position,
        segment_index: read.segment_index,
      };
      const checks = new Set(this.halt?.checks ?? []);
      const check = failed ?? 'event_object_size';
      checks.add(check);
      this.halt = { checks: [...checks].sort(), position };
      return { check, kind: 'integrity' };
    }
    this.halt = null;
    const items: SequenceItem[] = [];
    let event: SourceEvent | null = null;
    let line: string | null = null;
    try {
      line = decoder.decode(bytes);
      const parsed = sourceEventSchema.parse(JSON.parse(line));
      if (canonicalJson(parsed) === line && eventIdOf(parsed) === read.event_id) {
        event = parsed;
      }
    } catch {
      event = null;
    }
    const newLog = read.log_number !== this.position?.log_number;
    if (newLog) {
      if (event !== null) {
        this.endLog(eventInstant(event), items);
      }
      this.startLog(read.log_number, profile);
      const log = this.log;
      if (log !== null) {
        items.push({
          instantMs: event === null ? (this.lastInstantMs ?? 0) : Date.parse(eventInstant(event)),
          kind: 'log_start',
          log,
        });
      }
    } else if (this.log !== null && !sameLogInfo(this.log, logInfoOf(read.log_number, profile))) {
      throw new TypeError('El perfil no es el del log.');
    }
    if (read.segment_index !== this.position?.segment_index || newLog) {
      this.lines = [];
    }
    this.position = {
      log_number: read.log_number,
      position: read.position,
      segment_index: read.segment_index,
    };
    if (line !== null) {
      this.lines.push(line);
    }
    if (this.dead) {
      return { items, kind: 'applied' };
    }
    if (event === null) {
      this.kill(items);
      return { items, kind: 'applied' };
    }
    let events: DataViewEvent[];
    try {
      events = this.requireView().apply(event, {
        dataset_id: LIVE_DATASET_ID,
        segment_index: read.segment_index,
      });
    } catch {
      this.kill(items);
      return { items, kind: 'applied' };
    }
    this.pushViewEvents(events, items);
    return { items, kind: 'applied' };
  }

  /**
   * Un segmento cerrado: comprueba que lo aplicado tiene su número de eventos y su hash lógico, y
   * que el estado vivo de la vista es el de su punto de control si sus versiones coinciden (ADR-0026
   * §2). Da las comprobaciones que fallan. Un log que no se deriva no se comprueba.
   */
  closeSegment(
    segment: ClosedSegmentRead,
  ): readonly ('live_checkpoint' | 'segment_logical_sha256')[] {
    const position = this.position;
    if (
      position?.log_number !== segment.log_number ||
      position.segment_index !== segment.segment_index
    ) {
      throw new TypeError('El segmento cerrado no es el del último evento aplicado.');
    }
    this.closedSegment = segment.segment_index;
    this.closedSinceSave += 1;
    const lines = this.lines;
    this.lines = [];
    if (this.dead) {
      return [];
    }
    const failed: ('live_checkpoint' | 'segment_logical_sha256')[] = [];
    if (segment.checkpoint?.versions_match === true) {
      const live = this.requireView().state().live;
      if (canonicalJson(live) !== canonicalJson(segment.checkpoint.state)) {
        failed.push('live_checkpoint');
      }
    }
    const logical = lines.map((item) => `${item}\n`).join('');
    if (
      lines.length !== segment.event_count ||
      sha256Hex(logical) !== segment.logical_content_sha256
    ) {
      failed.push('segment_logical_sha256');
    }
    return failed;
  }

  private startLog(logNumber: number, profile: PipelineProfile): void {
    this.profile = profile;
    this.log = logInfoOf(logNumber, profile);
    this.view = new DataView(profile);
    this.dead = false;
    this.closedSegment = null;
  }

  /** El fin del log anterior: lo que retenía, con el instante del primer evento del siguiente. */
  private endLog(instantUtc: string, items: SequenceItem[]): void {
    const view = this.view;
    if (view === null || this.dead) {
      return;
    }
    let events: DataViewEvent[];
    try {
      events = view.finish(instantUtc);
    } catch {
      this.kill(items);
      return;
    }
    this.pushViewEvents(events, items);
  }

  private kill(items: SequenceItem[]): void {
    this.dead = true;
    this.view = null;
    items.push({ kind: 'not_derivable', position: this.position });
  }

  private pushViewEvents(events: readonly DataViewEvent[], items: SequenceItem[]): void {
    const log = this.log;
    const position = this.position;
    if (log === null || position === null) {
      throw new TypeError('La vista da eventos sin log.');
    }
    for (const event of events) {
      this.lastInstantMs = Math.max(this.lastInstantMs ?? 0, Date.parse(event.instant_utc));
      items.push({
        flags: event.kind === 'tick' ? event.quality_flags : [],
        input: viewInput(event, log, this.sequence),
        kind: 'view',
        log,
        position,
      });
    }
  }

  private requireView(): DataView {
    if (this.view === null) {
      throw new TypeError('La secuencia no tiene vista.');
    }
    return this.view;
  }

  /** El perfil del log activo, para guardar el estado y volver a abrirlo. */
  currentProfile(): PipelineProfile | null {
    return this.profile;
  }
}
