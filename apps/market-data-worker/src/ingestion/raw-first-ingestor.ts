import {
  rawSourceFrameSchema,
  sha256Hex,
  type RawSourceFrame,
  type SourceEvent,
} from '@buoh/contracts';
import {
  CONTRACT_SCHEMA_VERSION,
  evaluateSourceLimit,
  normalizeRawFrame,
  SOURCE_LIMITS,
  sourceEventTime,
  type InvalidFrameReason,
  type PipelineProfile,
  type SegmentCloseReason,
  type SourceLimitViolation,
  type UnflaggedTick,
} from '@buoh/domain';

import type { OperationalRegistry, RecordResult } from '../operational/registry.js';
import type { ClosedSourceSegment } from '../source-log/ports.js';
import {
  previousConnection,
  unrecordedClose,
  type PreviousConnection,
} from '../source-log/previous-connection.js';
import {
  LogPersistenceError,
  LogReadError,
  type SourceEventLog,
} from '../source-log/source-event-log.js';
import type { RawWriteRetry } from './raw-write-retry.js';

/** Destino de lo normalizado en vivo. Solo recibe derivados de frames ya durables. */
export interface TickSink {
  invalidFrame(input: {
    readonly observation_id: string;
    readonly reason: InvalidFrameReason;
  }): void;
  /** Reglas 2.0.0: mensaje durable de otro tipo, para quien lo correlaciona (ping, catálogo…). */
  nonTickFrame?(input: { readonly msg_type: string; readonly observation_id: string }): void;
  tick(tick: UnflaggedTick): void;
}

/** Frame tal como llega del transporte, con ID y recepción ya inyectados. */
export interface FrameInput {
  readonly connection_id: string;
  readonly observation_id: string;
  readonly payload_utf8: string;
  readonly received_at_utc: string;
}

/**
 * `RawSourceFrame` de un frame del transporte. Es pura: el ingestor la usa antes de escribir, y quien
 * correlaciona respuestas la repite sobre el texto que conserva para obtener el mismo frame sin
 * releer el log (ADR-0012 §5). Del perfil solo usa la fuente y el conector, así que sirve también
 * para los lotes (ADR-0021 §3), con el suyo.
 */
export function buildRawSourceFrame(
  frame: FrameInput,
  profile: Pick<PipelineProfile, 'connector_version' | 'source'>,
): RawSourceFrame {
  return rawSourceFrameSchema.parse({
    connection_id: frame.connection_id,
    connector_version: profile.connector_version,
    kind: 'raw_source_frame',
    observation_id: frame.observation_id,
    payload_utf8: frame.payload_utf8,
    // Hash sobre los bytes UTF-8 exactos; nunca se reserializa el payload.
    raw_payload_sha256: sha256Hex(frame.payload_utf8),
    received_at_utc: frame.received_at_utc,
    schema_version: CONTRACT_SCHEMA_VERSION,
    source: profile.source,
  });
}

export type ReceiveOutcome =
  | { readonly position: number; readonly segment_index: number; readonly status: 'durable' }
  | { readonly status: 'input_closed' }
  | { readonly resource: string; readonly status: 'limit_exceeded' }
  | { readonly stage: string; readonly status: 'not_durable' };

type NotDurable = Extract<ReceiveOutcome, { readonly status: 'not_durable' }>;

/**
 * Resultado de `repairUnrecordedClose`. `connection_id` es la conexión anterior del log, la que
 * supera el `ConnectionOpened` siguiente, o `null` si el log no tiene conexiones. `closed_at_utc` es
 * la hora de su `ConnectionClosed` durable (en `repaired`, la del cierre reparado), o `null` sin
 * conexiones: el `ConnectionOpened` siguiente tiene que ser posterior.
 */
export type CloseRepairOutcome =
  | NotDurable
  | {
      readonly closed_at_utc: string | null;
      readonly connection_id: string | null;
      readonly status: 'nothing_to_repair';
    }
  | {
      readonly closed_at_utc: string;
      readonly connection_id: string;
      readonly status: 'repaired';
    };

/** Resumen fail-closed tras perder durabilidad (forma de `expected-persistence-failure.json`). */
export interface PersistenceFailureReport {
  readonly dataset_state: 'not_published';
  readonly emitted_tick_count: number;
  readonly execution_mode: 'disabled';
  readonly incident_evidence: { readonly reason: string; readonly stage: string };
  readonly incident_type: 'persistence_unavailable';
  readonly last_durable_observation_id: string | null;
  readonly required_action: 'close_connection_then_recover';
  readonly schema_version: string;
  readonly service_health: 'paused';
  readonly source_event_count: number;
}

export interface RawFirstIngestorInput {
  readonly log: SourceEventLog;
  /** Nuevo UUIDv7 del generador inyectado (intentos sin `observation_id`). */
  readonly nextId: () => string;
  /** Reloj UTC inyectado (detección de fallos y límites). */
  readonly now: () => string;
  readonly profile: PipelineProfile;
  /**
   * El reintento de las escrituras de objeto del log con la conexión abierta, en las sesiones de
   * `ingest` en vivo (ADR-0030). Sin él, cada escritura se hace una vez, y el primer fallo cierra la
   * entrada, como fija el vector `market-data/v1` (ADR-0030 §5).
   */
  readonly rawWrites?: RawWriteRetry;
  readonly registry: OperationalRegistry;
  /** Reabre el log desde los almacenes tras un fallo de persistencia. */
  readonly reopenLog: () => Promise<SourceEventLog>;
  readonly sink: TickSink;
  /**
   * Recibe cada source event que este ingestor acaba de hacer durable, en el orden del log, también
   * el cierre reparado. Un evento que el índice confirmó aunque informó error no pasa por aquí: el
   * log lo adopta al reabrirse. La sesión lleva con él su cursor, su latido y la retención (ADR-0015
   * §6 y §7). Si lanza, la escritura se rechaza con ese error, como un error de programación.
   */
  readonly onDurable?: (event: SourceEvent) => void;
  /**
   * Recibe cada segmento que este ingestor acaba de cerrar de forma durable, en orden: al rotar antes
   * de un evento, antes de su `onDurable`, y con `rotate`. Un cierre durable que no llega aquí, porque
   * falló el evento que lo siguió o porque la fila quedó confirmada aunque informó error, lo encuentra
   * después en el log quien lo lee. La sesión deriva con él el punto de control del estado vivo
   * (ADR-0017 §5). Si lanza, como `onDurable`.
   */
  readonly onSegmentClosed?: (segment: ClosedSourceSegment) => void;
  /**
   * Lee del log durable la conexión anterior (ADR-0015 §3) para `repairUnrecordedClose`. La sesión de
   * ingesta la lee desde el último punto de control válido (`readPreviousConnection`, ADR-0017 §4);
   * sin ella, del log entero (`previousConnection` de `readDurableSegments`). Como esas lecturas,
   * lanza `LogReadError` si un almacén no responde y `LogIntegrityError` si el contenido no pasa sus
   * comprobaciones.
   */
  readonly readPreviousConnection?: (log: SourceEventLog) => Promise<PreviousConnection | null>;
}

/** La conexión anterior del log entero, sin `readPreviousConnection`. */
async function previousConnectionOfWholeLog(
  log: SourceEventLog,
): Promise<PreviousConnection | null> {
  return previousConnection(await log.readDurableSegments());
}

/**
 * Captura raw-first (F1-STREAM-001): cada frame se convierte en `RawSourceFrame` y se escribe en el
 * log durable **antes** de normalizarse; solo entonces el tick llega al sink. Un fallo de
 * almacenamiento o un límite de fuente pausa la entrada (ADR-0004 §12) y queda en el registro
 * operativo; la entrada se reabre solo con un `ConnectionOpened` durable.
 */
export class RawFirstIngestor {
  readonly #input: RawFirstIngestorInput;
  #log: SourceEventLog;
  /** El log tuvo un fallo de persistencia: la entrada sigue cerrada hasta reabrirlo. */
  #logFailed = false;
  /** El log no falló, pero ya no vale (`markLogStale`): se reabre antes de usarlo. */
  #logStale = false;
  #paused: boolean;
  #emittedTicks = 0;
  #lastFailure: { reason: string; stage: string } | null = null;
  /**
   * Una espera de `rawWrites` abrió su `persistence_unavailable`, y todavía no se resolvió: la
   * resuelve el primer evento durable posterior a la apertura, también un frame (ADR-0030 §3).
   */
  #waitOpened = false;

  constructor(input: RawFirstIngestorInput) {
    this.#input = input;
    this.#log = input.log;
    // Una condición abierta de una ejecución anterior mantiene la entrada cerrada.
    this.#paused = input.registry.openConditions().length > 0;
  }

  get state(): 'accepting' | 'paused' {
    return this.#paused ? 'paused' : 'accepting';
  }

  get emittedTickCount(): number {
    return this.#emittedTicks;
  }

  get log(): SourceEventLog {
    return this.#log;
  }

  /** Una escritura del log espera para repetirse (ADR-0030 §2): el log no está en un momento limpio. */
  get waiting(): boolean {
    return this.#input.rawWrites?.waiting === true;
  }

  /** Cuántas esperas de `rawWrites` empezaron (`RawWriteRetry.waits`); 0 sin él. */
  get waits(): number {
    return this.#input.rawWrites?.waits ?? 0;
  }

  /**
   * Termina sin más reintentos la escritura del log en curso, si la hay: la cola de la conexión
   * llegó a su límite o la sesión se para (ADR-0030 §2). La escritura falla, y el log sigue el
   * camino de siempre (§4).
   */
  endWait(): void {
    this.#input.rawWrites?.cancel();
  }

  /** Último source event confirmado como durable (la instancia fallida conserva ese dato). */
  #relatedRefs(): string[] {
    const last = this.#log.lastEventId;
    return last === null ? [] : [last];
  }

  /**
   * Invalida el log y cierra la entrada tras un fallo de persistencia, y registra su
   * `persistence_unavailable`, salvo si ya la registró la espera de esa escritura (`recorded`): esa
   * sigue abierta hasta que la resuelva un evento durable (ADR-0030 §4).
   */
  async #onPersistenceFailure(
    error: LogPersistenceError,
    observedRef: string,
    recorded = false,
  ): Promise<NotDurable> {
    const relatedRefs = this.#relatedRefs();
    this.#logFailed = true;
    this.#paused = true;
    this.#lastFailure = { reason: error.reason, stage: error.stage };
    if (!recorded) {
      await this.#input.registry.recordPersistenceUnavailable({
        observed_at_utc: this.#input.now(),
        observed_ref: observedRef,
        reason: error.reason,
        related_refs: relatedRefs,
        stage: error.stage,
      });
    }
    return { stage: error.stage, status: 'not_durable' };
  }

  /**
   * La incidencia de una espera (ADR-0030 §3): `persistence_unavailable`, etapa `raw_object_write`,
   * con el motivo del primer fallo, una por espera. Abre su condición, así que `data:health` da
   * `paused` mientras dura, pero la entrada sigue abierta.
   */
  async #openWait(reason: string, observedRef: string): Promise<void> {
    this.#waitOpened = true;
    await this.#input.registry.recordPersistenceUnavailable({
      observed_at_utc: this.#input.now(),
      observed_ref: observedRef,
      reason,
      related_refs: this.#relatedRefs(),
      stage: 'raw_object_write',
    });
  }

  /**
   * `registry.resolveWith` con un evento ya durable. Tras una espera, un evento con una hora que no
   * es posterior a la apertura de una condición que resolvería, como el frame que falló o los que ya
   * esperaban en la cola, no la resuelve, como exigen el registro y `validateConditionCausality`: da
   * `null` y la deja abierta para el siguiente (ADR-0030 §3).
   */
  async #resolveWith(event: SourceEvent): Promise<RecordResult | null> {
    const { registry } = this.#input;
    if (this.#waitOpened) {
      const occurredAt = sourceEventTime(event);
      const early = registry
        .openConditions()
        .some(
          (condition) =>
            (condition.condition_type === 'persistence_unavailable' ||
              event.kind === 'connection_opened') &&
            occurredAt <= condition.occurred_at_utc,
        );
      if (early) {
        return null;
      }
    }
    const resolution = await registry.resolveWith(event);
    if (
      this.#waitOpened &&
      !registry
        .openConditions()
        .some((condition) => condition.condition_type === 'persistence_unavailable')
    ) {
      this.#waitOpened = false;
    }
    return resolution;
  }

  async #append(
    event: SourceEvent,
    observedRef: string,
  ): Promise<Extract<ReceiveOutcome, { readonly status: 'durable' }> | NotDurable> {
    let result: Awaited<ReturnType<SourceEventLog['append']>>;
    // La espera de esta escritura ya registró su incidencia.
    let recorded = false;
    const writeObject = this.#input.rawWrites?.writer({
      observedRef: () => observedRef,
      onWait: async (reason) => {
        recorded = true;
        await this.#openWait(reason, observedRef);
      },
    });
    try {
      result = await this.#log.append(event, writeObject);
    } catch (error) {
      if (error instanceof LogPersistenceError) {
        return this.#onPersistenceFailure(error, observedRef, recorded);
      }
      throw error;
    }
    if (result.closed !== null) {
      this.#input.onSegmentClosed?.(result.closed);
    }
    this.#input.onDurable?.(event);
    return { position: result.position, segment_index: result.segment_index, status: 'durable' };
  }

  /**
   * Reabre desde los almacenes el log que falló o que está desactualizado. Si no se puede porque un
   * almacén no responde (`LogReadError`), registra `persistence_unavailable` (etapa
   * `source_event_index`) con `observedRef` y el motivo saneado, y devuelve el resultado no durable.
   * Cualquier otro error lo relanza sin registrar nada: si el contenido del log no pasa sus
   * comprobaciones (`LogIntegrityError`), no se reintenta con contenido no confiable (ADR-0004 §12),
   * y un error de programación no se reintenta como si fuera una pausa.
   */
  async #reopenLog(observedRef: string): Promise<NotDurable | null> {
    try {
      this.#log = await this.#input.reopenLog();
      this.#logFailed = false;
      this.#logStale = false;
      return null;
    } catch (error) {
      if (!(error instanceof LogReadError)) {
        throw error;
      }
      return this.#onPersistenceFailure(
        new LogPersistenceError('source_event_index', error.reason, { cause: error }),
        observedRef,
      );
    }
  }

  /**
   * Frame del transporte: límite de bytes, escritura raw durable y después normalización. Un log
   * desactualizado (`markLogStale`) se reabre antes; si un almacén no responde al reabrirlo, el frame
   * no se escribe y queda `persistence_unavailable` con su `observation_id`.
   */
  async receiveFrame(frame: FrameInput): Promise<ReceiveOutcome> {
    if (this.#paused) {
      return { status: 'input_closed' };
    }
    if (this.#logStale) {
      const failure = await this.#reopenLog(frame.observation_id);
      if (failure !== null) {
        return failure;
      }
    }
    // Límite antes de construir el RawSourceFrame: nunca se carga contenido fuera del límite.
    const violation = evaluateSourceLimit(
      'websocket_frame',
      Buffer.byteLength(frame.payload_utf8, 'utf8'),
    );
    if (violation !== null) {
      this.#paused = true;
      await this.#input.registry.recordSourceLimitExceeded({
        observed_at_utc: this.#input.now(),
        // El transporte ya asignó el observation_id del frame rechazado (contratos de dominio).
        observed_ref: frame.observation_id,
        related_refs: this.#relatedRefs(),
        violation,
      });
      return { resource: violation.evidence.resource, status: 'limit_exceeded' };
    }

    const raw = buildRawSourceFrame(frame, this.#input.profile);
    const outcome = await this.#append(raw, raw.observation_id);
    if (outcome.status !== 'durable') {
      return outcome;
    }
    if (this.#waitOpened) {
      // Tras una espera, también un frame durable resuelve su condición (ADR-0030 §3). Sin espera,
      // como siempre, solo los demás eventos.
      await this.#resolveWith(raw);
    }

    // Solo un raw durable se normaliza; el normalizador nunca modifica el raw.
    const normalized = normalizeRawFrame(raw, this.#input.profile);
    if (normalized.ok) {
      this.#input.sink.tick(normalized.tick);
      this.#emittedTicks += 1;
    } else if (normalized.reason === 'non_tick') {
      // Reglas 2.0.0: respuesta de la fuente (ping, catálogo…), ya durable; no es un tick.
      this.#input.sink.nonTickFrame?.({
        msg_type: normalized.msg_type,
        observation_id: raw.observation_id,
      });
    } else {
      this.#input.sink.invalidFrame({
        observation_id: raw.observation_id,
        reason: normalized.reason,
      });
    }
    return outcome;
  }

  /**
   * Límite que el transporte detecta antes de `receiveFrame` (ADR-0012 §3 y §4): un frame que `ws`
   * cortó por su tamaño declarado o un frame que no cupo en la cola. Pausa la entrada y registra
   * `source_limit_exceeded`, como `receiveFrame` con un frame de más de 1 MiB. Solo escribe en el
   * registro operativo, nunca en el log; el transporte lo llama desde el mismo consumidor que entrega
   * los frames, así que el ingestor sigue recibiendo una sola llamada a la vez.
   */
  async pauseForSourceLimit(input: {
    readonly observed_at_utc: string;
    /** `observation_id` que el transporte asignó al frame rechazado. */
    readonly observed_ref: string;
    readonly violation: SourceLimitViolation;
  }): Promise<ReceiveOutcome> {
    const { resource } = input.violation.evidence;
    // Solo los límites de frame y de cola pausan la entrada. Los de esquema dejan `failed` y los
    // registra la carga de esquemas.
    if (SOURCE_LIMITS[resource].health !== 'paused') {
      throw new TypeError(`El recurso ${resource} no pausa la entrada.`);
    }
    this.#paused = true;
    await this.#input.registry.recordSourceLimitExceeded({
      observed_at_utc: input.observed_at_utc,
      observed_ref: input.observed_ref,
      related_refs: this.#relatedRefs(),
      violation: input.violation,
    });
    return { resource, status: 'limit_exceeded' };
  }

  /**
   * Evento de conexión o recuperación. Con la entrada pausada se rechazan recuperaciones; se admite
   * el `ConnectionClosed` del cierre de la entrada si el log sigue sano, y un `ConnectionOpened`,
   * que reabre el log si había fallado y, al quedar durable, resuelve las condiciones operativas. Un
   * log desactualizado (`markLogStale`) se reabre antes de escribir cualquier evento. Si al reabrir
   * el log su contenido no pasa sus comprobaciones, se rechaza con `LogIntegrityError`, sin
   * registrar nada; igual con cualquier error al reabrirlo que no sea de un almacén que no responde
   * (`LogReadError`).
   */
  async receiveEvent(
    event: Exclude<SourceEvent, { kind: 'raw_source_frame' }>,
  ): Promise<ReceiveOutcome> {
    if (
      this.#paused &&
      event.kind !== 'connection_opened' &&
      !(event.kind === 'connection_closed' && !this.#logFailed)
    ) {
      return { status: 'input_closed' };
    }
    if (this.#logFailed || this.#logStale) {
      const failure = await this.#reopenLog(event.event_id);
      if (failure !== null) {
        return failure;
      }
    }
    const outcome = await this.#append(event, event.event_id);
    if (outcome.status === 'durable') {
      const resolution = await this.#resolveWith(event);
      if (event.kind === 'connection_opened' && resolution?.status === 'recorded') {
        this.#paused = this.#input.registry.openConditions().length > 0;
      }
    }
    return outcome;
  }

  /**
   * Cierre no registrado (ADR-0015 §3, pendiente 7 de F1.3): antes de abrir el socket siguiente,
   * persiste el `ConnectionClosed` que le falta a la conexión anterior del log, por un fallo de
   * persistencia o una caída del proceso. Solo se llama sin conexión abierta. En este orden:
   *
   * 1. reabre el log si había fallado o está desactualizado (`markLogStale`);
   * 2. vuelve a leer del log la conexión anterior. Si no hay ninguna o ya tiene su cierre, no hay nada
   *    que reparar; también si el índice confirmó el cierre original aunque informó error, porque el
   *    log reabierto lo adopta;
   * 3. escribe el cierre (`transport_error`, motivo `close_not_recorded`, `affected_symbols` y la
   *    hora de la detección) sin reabrir la entrada: sigue como estaba hasta un `ConnectionOpened`
   *    durable. Como cualquier evento durable, el cierre resuelve `persistence_unavailable`.
   *
   * Si el log no se puede reabrir porque un almacén no responde, un almacén no responde al leerlo o
   * el cierre no queda durable, registra `persistence_unavailable` como `receiveEvent`, con el ID
   * del cierre como `observed_ref`, y devuelve `not_durable`: no se debe abrir otro socket. Si el
   * contenido del log no pasa sus comprobaciones, al reabrirlo o al leerlo (`LogIntegrityError`), o
   * ante cualquier otro error al reabrirlo o al leerlo, rechaza sin registrar nada: no se reintenta
   * con contenido no confiable (ADR-0004 §12), ni un error de programación como si fuera una pausa.
   */
  async repairUnrecordedClose(input: {
    /** Símbolos de la sesión, que el cierre da como afectados. */
    readonly affected_symbols: readonly string[];
  }): Promise<CloseRepairOutcome> {
    // El ID del cierre se genera solo cuando hace falta: si hay que reabrir el log, antes.
    let eventId: string | undefined;
    const closeId = () => (eventId ??= this.#input.nextId());
    if (this.#logFailed || this.#logStale) {
      const failure = await this.#reopenLog(closeId());
      if (failure !== null) {
        return failure;
      }
    }
    let previous: PreviousConnection | null;
    try {
      previous = await (this.#input.readPreviousConnection ?? previousConnectionOfWholeLog)(
        this.#log,
      );
    } catch (error) {
      // Solo un almacén que no responde cuenta como no poder reabrir el log: sin leerlo no se sabe
      // qué conexión cerrar. Un contenido que no pasa sus comprobaciones (`LogIntegrityError`) no se
      // reintenta (ADR-0004 §12), y un error de programación tampoco: los dos rechazan la reparación.
      if (!(error instanceof LogReadError)) {
        throw error;
      }
      return this.#onPersistenceFailure(
        new LogPersistenceError('source_event_index', error.reason, { cause: error }),
        closeId(),
      );
    }
    if (previous === null || previous.closed) {
      return {
        closed_at_utc: previous?.closed_at_utc ?? null,
        connection_id: previous?.connection_id ?? null,
        status: 'nothing_to_repair',
      };
    }
    const event = unrecordedClose({
      affected_symbols: input.affected_symbols,
      connection_id: previous.connection_id,
      event_id: closeId(),
      occurred_at_utc: this.#input.now(),
      source: this.#input.profile.source,
    });
    const outcome = await this.#append(event, event.event_id);
    if (outcome.status !== 'durable') {
      return outcome;
    }
    await this.#resolveWith(event);
    return {
      closed_at_utc: event.occurred_at_utc,
      connection_id: previous.connection_id,
      status: 'repaired',
    };
  }

  /**
   * Lee el log durable con `read`, que recibe el log vigente, o da `null` si el log tuvo un fallo de
   * persistencia y todavía no se reabrió: lo que tiene en memoria podría no ser lo durable, y la
   * entrada sigue cerrada. Un log fallido no lo reabre. Uno desactualizado (`markLogStale`) lo
   * reabre antes, como las demás operaciones: si un almacén no responde al reabrirlo, queda
   * `persistence_unavailable` con un ID nuevo como `observed_ref`, como tras un fallo, y da `null`.
   * Llama a `read` sin esperar después de comprobar el log, así que una lectura que toma su foto al
   * llamarla, como `SourceEventLog.readDurableSegments` o las que parten del último punto de control
   * (`readLiveState`), incluye todo lo que ya es durable. La sesión lee así el estado vivo durante una
   * conexión para seguir el hueco pendiente (ADR-0015 §4); un fallo del log cierra esa conexión.
   * Rechaza con lo que lance `read`, y con `LogIntegrityError` si el contenido no pasa sus
   * comprobaciones al reabrirlo.
   */
  async readLog<T>(read: (log: SourceEventLog) => Promise<T>): Promise<T | null> {
    if (this.#logFailed) {
      return null;
    }
    if (this.#logStale && (await this.#reopenLog(this.#input.nextId())) !== null) {
      return null;
    }
    return read(this.#log);
  }

  /**
   * El log abierto ya no vale, aunque no falló. Lo usa la sesión después de tomar un bloqueo nuevo
   * (ADR-0015 §3, «Conexión anterior»): el log abierto escribe con el bloqueo anterior, y en los
   * segundos que tardó en notarse la pérdida otro proceso pudo escribir. Lo siguiente que use el log
   * (un frame, un evento, la reparación del cierre, `readLog` o `rotate`) lo vuelve a
   * abrir antes desde los almacenes con `reopenLog`, sin registrar nada ni cerrar la entrada. Si un
   * almacén no responde al reabrirlo, queda `persistence_unavailable`, como tras un fallo. A
   * diferencia de un log fallido, que sigue cerrado hasta el `ConnectionOpened` o la reparación.
   */
  markLogStale(): void {
    this.#logStale = true;
  }

  /**
   * Cierre explícito del segmento abierto (harness, drenaje o apagado). Con el log fallido no cierra
   * nada (`input_closed`); uno desactualizado (`markLogStale`) lo reabre antes. Si al reabrirlo un
   * almacén no responde, queda `persistence_unavailable` y no cierra nada; si su contenido no pasa
   * sus comprobaciones, se rechaza con `LogIntegrityError` sin registrar nada ni cerrar el
   * segmento, igual que con cualquier otro error al reabrirlo (ver `#reopenLog`).
   */
  async rotate(
    reason: SegmentCloseReason = 'requested',
  ): Promise<
    { readonly segment: ClosedSourceSegment | null; readonly status: 'closed' } | ReceiveOutcome
  > {
    if (this.#logFailed) {
      return { status: 'input_closed' };
    }
    if (this.#logStale) {
      const failure = await this.#reopenLog(this.#input.nextId());
      if (failure !== null) {
        return failure;
      }
    }
    let segment: ClosedSourceSegment | null;
    // El ID del cierre se genera solo cuando hace falta, con el primer fallo.
    let id: string | undefined;
    const observedRef = () => (id ??= this.#input.nextId());
    let recorded = false;
    const writeObject = this.#input.rawWrites?.writer({
      observedRef,
      onWait: async (failure) => {
        recorded = true;
        await this.#openWait(failure, observedRef());
      },
    });
    try {
      segment = await this.#log.close(reason, writeObject);
    } catch (error) {
      if (error instanceof LogPersistenceError) {
        return this.#onPersistenceFailure(error, observedRef(), recorded);
      }
      throw error;
    }
    if (segment !== null) {
      this.#input.onSegmentClosed?.(segment);
    }
    return { segment, status: 'closed' };
  }

  /** Resultado fail-closed tras la última pérdida de durabilidad, o `null` si no hubo. */
  persistenceFailureReport(): PersistenceFailureReport | null {
    if (this.#lastFailure === null) {
      return null;
    }
    return {
      dataset_state: 'not_published',
      emitted_tick_count: this.#emittedTicks,
      execution_mode: 'disabled',
      incident_evidence: this.#lastFailure,
      incident_type: 'persistence_unavailable',
      last_durable_observation_id: this.#log.lastRawObservationId,
      required_action: 'close_connection_then_recover',
      schema_version: CONTRACT_SCHEMA_VERSION,
      service_health: 'paused',
      source_event_count: this.#log.totalEventCount,
    };
  }
}
