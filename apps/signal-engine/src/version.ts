import {
  canonicalJson,
  deriveShadowRowSha256,
  deriveSignalEventId,
  deriveStrategyVersionId,
  SHADOW_SCHEMA_VERSION,
  SHADOW_STOP_CAUSES,
  SHADOW_VERSIONS,
  shadowDecisionSchema,
  shadowInputSchema,
  shadowPositionSchema,
  shortestDecimal,
  signalEventSchema,
  type DataViewTickFlag,
  type JsonValue,
  type ShadowChainRow,
  type ShadowDecision,
  type ShadowInput,
  type ShadowIntegrityCheck,
  type ShadowPosition,
  type ShadowStopCause,
  type SignalEvent,
  type StrategyDefinition,
} from '@buoh/contracts';
import {
  advanceHost,
  deadlineClasses,
  evaluate,
  hostInputInstant,
  hostRecordApplies,
  hostStep,
  initialHostState,
  type EvaluatorDeadlineClass,
  type EvaluatorDecision,
  type EvaluatorEvent,
  type EvaluatorHealth,
  type EvaluatorPlace,
  type EvaluatorPosition,
  type HostItem,
  type HostPrelude,
  type HostState,
  type HostStep,
} from '@buoh/strategy-sdk';

import {
  batchHostInput,
  batchRecordRef,
  checkBatchRecord,
  type ShadowBatchRecord,
} from './records.js';
import type { LogInfo, LogPosition } from './sequence.js';

/**
 * Una versión en `shadow` (ADR-0026 §3 a §6): su anfitrión (`strategy-host-1.0.0`), con el
 * evaluador dentro, y su cadena de entradas y decisiones. Cada entrada se guarda antes de aplicarse,
 * y cada decisión del evaluador sale como `ShadowDecision`, con su señal si es un `entrar` o una
 * fila de omisiones de `entrar`, y su posición si es un `liquidar` (§7; precisión del PR 7a). Las
 * omisiones seguidas con la misma causa van en una fila.
 */

/** El margen del reloj del motor sobre un plazo antes de pasarlo él (ADR-0026 §2). */
export const CLOCK_MARGIN_MS = 1000;

/**
 * La primera fila registrada que no sale igual al volver a aplicar: su número, su hash y el de la
 * fila que salió en su lugar, o `null` si no salió ninguna.
 */
export interface ReplayDivergence {
  readonly chain_number: number;
  readonly recorded_row_sha256: string;
  readonly replayed_row_sha256: string | null;
}

/** Lo que la versión necesita de su registro y de su evaluación, que le da quien lee la API. */
export interface VersionContext {
  readonly definition: StrategyDefinition;
  readonly evidence: { readonly report_id: string; readonly approval_audit_event_id: string };
  /**
   * El SHA-256 del esquema de fuente de su evaluación: un log con otro detiene la versión con
   * `schema_incompatible` hasta que la reanuda el propietario (ADR-0026 §4; precisión del PR 3a).
   */
  readonly source_schema_sha256: string;
}

/** Una acción del registro de la API sobre la versión: su evento del ciclo de vida y su hora. */
export interface ApiAction {
  readonly lifecycle_event_id: string;
  readonly api_recorded_at_utc: string;
}

/** La activación, con su arranque (ADR-0026 §2) y lo que el anfitrión aplica hacia atrás. */
export interface Activation extends ApiAction {
  readonly context: VersionContext;
  readonly start: {
    readonly indicators_from_utc: string;
    readonly execution: { readonly latency_ms: number; readonly cost_scale: '1' };
  };
  readonly prelude: HostPrelude;
}

type OmitCause = Extract<ShadowDecision, { decision: 'omitir' }>['cause'];
type SignalQuality = SignalEvent['quality'];

/** Lo que una señal toma de la decisión que la da, o de la que habría dado la entrada omitida. */
interface SignalData {
  readonly tick: NonNullable<ShadowDecision['place']>;
  readonly purchase_utc: string;
  readonly expires_utc: string;
  readonly indicator_values: readonly (string | null)[];
  readonly quality: SignalQuality;
}

/** El `entrar` cuya señal sigue pendiente: su fila, los datos de su señal y su identidad. */
interface PendingEntry {
  readonly chain_number: number;
  readonly row_sha256: string;
  readonly signal: SignalData;
  /** `signal_id` de la señal emitida de su `entrar` (precisión del PR 7a). */
  readonly signal_id: string;
}

/**
 * La posición abierta de una versión (§7; precisión del PR 7a): su número en el evaluador y el
 * `entrar`, por su fila, y la señal de los que sale. El evaluador la abre en la compra, sin decisión,
 * y como mucho una a la vez (ADR-0022 §1).
 */
export interface OpenPosition {
  readonly position_number: number;
  readonly chain_number: number;
  readonly row_sha256: string;
  readonly signal_id: string;
}

/** La fila de omisiones abierta: la primera omisión, cuántas lleva y la última. */
interface OpenGroup {
  readonly key: string;
  readonly row: Omit<Extract<ShadowDecision, { decision: 'omitir' }>, ChainField | 'count'>;
  readonly count: number;
  readonly last_instant_utc: string;
  readonly pending: PendingEntry | null;
  readonly signal: SignalData | null;
}

type ChainField = 'chain_number' | 'previous_row_sha256' | 'row_sha256';

export interface FailedCheck {
  readonly check: ShadowIntegrityCheck;
  readonly passes_again: boolean;
  /** Dónde falló: no se vuelve a guardar la misma comprobación en el mismo lugar. */
  readonly at: LogPosition | null;
}

export interface VersionState {
  readonly strategy_version_id: string;
  readonly sequence: string;
  readonly context: VersionContext;
  readonly host: HostState;
  readonly chain: { readonly next_number: number; readonly last_row_sha256: string | null };
  readonly position: LogPosition | null;
  readonly log: LogInfo | null;
  readonly group: OpenGroup | null;
  readonly pending_entry: PendingEntry | null;
  /** La posición abierta, con su `entrar`; sin ella, `null`, o `undefined` en un estado anterior. */
  readonly open_position?: OpenPosition | null;
  /**
   * Si un reinicio dio una fila distinta de la registrada (`replayed_row`): desde entonces el estado
   * sale de lo que volvió a aplicar y no de lo registrado, así que la versión no guarda más posiciones
   * (precisión del PR 7a). Sin él, `false`.
   */
  readonly replay_diverged?: boolean;
  readonly failed_checks: readonly FailedCheck[];
  /** La última salud de la vista, con lo que la impone, o `null`. */
  readonly view_health: EvaluatorHealth | null;
  /**
   * El último evento del ciclo de vida de la API que aplicó la versión: el de su activación o el de
   * su última pausa o reanudación (precisión del PR 3b2). Tras un reinicio, lo vuelve a dar la
   * entrada registrada que se aplica otra vez.
   */
  readonly last_lifecycle_event_id: string;
  /** Dónde se guardó la última entrada de un log que no se deriva; `undefined` sin ninguna. */
  readonly not_derivable_at?: LogPosition | null;
  readonly retired: boolean;
}

/** Lo que el motor escribe, en orden, y los retrasos de sus decisiones para el estado del minuto. */
export interface Outbox {
  readonly rows: ShadowChainRow[];
  readonly signals: SignalEvent[];
  /** La posición de cada `liquidar` nuevo (§7; precisión del PR 7a). */
  readonly positions: ShadowPosition[];
  readonly delays: { readonly instantMs: number; readonly processedMs: number }[];
}

const PENDING_CAUSES: ReadonlySet<string> = new Set([
  ...SHADOW_STOP_CAUSES,
  'engine_unavailable',
  'signal_expired',
]);
const STOP_CAUSES: ReadonlySet<string> = new Set(SHADOW_STOP_CAUSES);
const OBJECT_CHECKS: ReadonlySet<string> = new Set(['event_object_sha256', 'event_object_size']);
const HOUR_MS = 3_600_000;

const utc = (ms: number): string => new Date(ms).toISOString();

function samePosition(left: LogPosition | null, right: LogPosition | null): boolean {
  return (
    left === right ||
    (left !== null &&
      right !== null &&
      left.log_number === right.log_number &&
      left.segment_index === right.segment_index &&
      left.position === right.position)
  );
}

/** Si `left` va antes que `right` en el log; `null` va antes que cualquier posición. */
function before(left: LogPosition | null, right: LogPosition): boolean {
  if (left === null) {
    return true;
  }
  return (
    left.log_number < right.log_number ||
    (left.log_number === right.log_number &&
      (left.segment_index < right.segment_index ||
        (left.segment_index === right.segment_index && left.position < right.position)))
  );
}

function placeOf(place: EvaluatorPlace): NonNullable<ShadowDecision['place']> {
  return {
    log_number: place.logNumber,
    observation_id: place.observationId,
    sequence: place.sequence,
    source_time_utc: utc(place.sourceTimeMs),
  };
}

/** La versión aplicada a su anfitrión: los registros de la vista, de los lotes y del motor. */
export class ShadowVersion {
  private state: VersionState;
  /** Las filas ya registradas que tienen que salir iguales tras un reinicio (ADR-0026 §5). */
  private expected: ShadowChainRow[] | null = null;
  private expectedPayloads: ReadonlyMap<number, ShadowBatchRecord> = new Map();
  private registeredHead: { next_number: number; last_row_sha256: string | null } | null = null;
  /** La última acción de la API registrada desde el estado guardado, y si fue la retirada. */
  private registeredAction: { lifecycle_event_id: string; retired: boolean } | null = null;
  private mismatch = false;
  /** La primera fila registrada que no salió igual al volver a aplicar, o `null` (`replayStatus`). */
  private divergence: ReplayDivergence | null = null;

  private constructor(state: VersionState) {
    this.state = state;
  }

  static restore(state: VersionState): ShadowVersion {
    if (deriveStrategyVersionId(state.context.definition) !== state.strategy_version_id) {
      throw new TypeError('El estado no es el de su definición.');
    }
    // Un estado de antes del PR 7a no lleva la señal de su `entrar` pendiente ni la posición abierta,
    // así que su posición no se podría guardar con su entrar y su señal (§7).
    const pending: { readonly signal_id?: string } | null = state.pending_entry;
    if (
      (pending !== null && pending.signal_id === undefined) ||
      (state.open_position === undefined && state.host.evaluator.position !== null)
    ) {
      throw new TypeError('El estado no lleva la señal de su entrar o su posición abierta.');
    }
    return new ShadowVersion(state);
  }

  /**
   * La activación (ADR-0026 §2 y §3): arma el anfitrión desde `indicators_from_utc` con lo que se
   * aplicó antes, en el orden del backtest y sin filas (`warmup`, cuyos instantes no pasan del de
   * la activación), guarda la fila 0 y abre la ventana en el milisegundo siguiente, para que nada de
   * lo aplicado antes quede dentro (precisión del PR 3a). El instante de la activación es el mayor
   * entre su hora en la API y el último instante de la secuencia.
   */
  static activate(input: {
    readonly sequence: string;
    readonly activation: Activation;
    readonly warmup: Iterable<HostItem>;
    readonly sequenceInstantMs: number | null;
    readonly position: LogPosition | null;
    readonly log: LogInfo | null;
    readonly nowMs: number;
    readonly out: Outbox;
  }): ShadowVersion {
    const warmup = ShadowVersion.beginActivation(input);
    for (const item of input.warmup) {
      warmup.add(item);
    }
    return warmup.finish(input.nowMs, input.out);
  }

  /**
   * La activación por partes (precisión del PR 3b2): el arranque llega de uno en uno (`add`), leído
   * de los datasets y del log, sin tenerlo entero en memoria, y `finish` la termina como
   * `activate`. Entre las dos, nada más se aplica a la secuencia.
   */
  static beginActivation(input: {
    readonly sequence: string;
    readonly activation: Activation;
    readonly sequenceInstantMs: number | null;
    readonly position: LogPosition | null;
    readonly log: LogInfo | null;
  }): VersionWarmup {
    const { activation } = input;
    const definition = activation.context.definition;
    if (definition.market.data !== 'ticks' || definition.market.symbol !== input.sequence) {
      throw new TypeError('Solo una estrategia de ticks de su secuencia va a shadow.');
    }
    const apiMs = Date.parse(activation.api_recorded_at_utc);
    const instantMs = Math.max(apiMs, input.sequenceInstantMs ?? apiMs);
    const host = initialHostState(
      definition,
      {
        execution: { costScale: '1', latencyMs: activation.start.execution.latency_ms },
        historyProfile: null,
        indicatorsFromMs: Date.parse(activation.start.indicators_from_utc),
        windowFromMs: instantMs + 1,
        windowToMs: null,
      },
      activation.prelude,
    );
    return new VersionWarmup(input, host, instantMs, (state) => new ShadowVersion(state));
  }

  /**
   * La fila 0 y la apertura de la ventana en el milisegundo siguiente a la activación. Solo la llama
   * `VersionWarmup.finish`.
   */
  open(activation: Activation, instantMs: number, nowMs: number, out: Outbox): void {
    const definition = this.state.context.definition;
    this.pushInput(
      {
        api_recorded_at_utc: activation.api_recorded_at_utc,
        input: 'activation',
        lifecycle_event_id: activation.lifecycle_event_id,
        start: activation.start,
      },
      instantMs,
      out,
    );
    // La ventana se abre en el milisegundo siguiente: lo que da al abrirse sale ya.
    this.advanceBefore(instantMs + 2, nowMs, out);
    this.runHost(advanceHost(definition, this.state.host, instantMs + 1), null, [], nowMs, out);
    if (this.state.log !== null) {
      // El log en que se activa también tiene que tener el esquema de su evaluación.
      this.startLog(this.state.log, instantMs + 1, nowMs, out);
    }
  }

  get id(): string {
    return this.state.strategy_version_id;
  }

  /** El último evento del ciclo de vida de la API que aplicó: su activación o su última acción. */
  get lastLifecycleEventId(): string {
    return this.state.last_lifecycle_event_id;
  }

  get sequence(): string {
    return this.state.sequence;
  }

  get retired(): boolean {
    return this.state.retired;
  }

  snapshot(): VersionState {
    return this.state;
  }

  /** El próximo plazo del evaluador, o `null`. */
  nextDeadline(): number | null {
    return (
      deadlineClasses(this.state.context.definition, this.state.host.evaluator)?.instantMs ?? null
    );
  }

  // -------------------------------------------------------------------------------------------
  // Las entradas

  /** Un evento de la vista, en su posición, después del paso del tiempo de cada plazo anterior. */
  applyView(
    input: Parameters<typeof hostInputInstant>[0],
    flags: readonly DataViewTickFlag[],
    position: LogPosition,
    log: LogInfo,
    nowMs: number,
    out: Outbox,
  ): void {
    if (this.state.retired) {
      return;
    }
    const instantMs = hostInputInstant(input);
    this.advanceBefore(instantMs, nowMs, out);
    this.state = {
      ...this.state,
      log,
      position,
      ...(input.kind === 'health' ? { view_health: input.health } : {}),
    };
    this.objectPassesAgain(position);
    const step = hostStep(this.state.context.definition, this.state.host, { input, instantMs });
    this.runHost(step, null, flags, nowMs, out);
  }

  /**
   * El primer evento de un log: si su esquema de fuente no es el de la evaluación, la versión se
   * detiene con `schema_incompatible` (ADR-0026 §4), con una salud `failed` que el evaluador recibe
   * antes que nada del log. No es una entrada del motor: la réplica la deriva igual del dataset.
   */
  startLog(log: LogInfo, instantMs: number, nowMs: number, out: Outbox): void {
    if (this.state.retired) {
      return;
    }
    this.state = { ...this.state, log };
    this.checkSchema(instantMs, nowMs, out);
  }

  /**
   * Si el log tiene otro esquema que la evaluación, la salud `failed` con `schema_incompatible`, con
   * las condiciones y la continuidad de la última salud de la vista: al empezar el log, al activarse
   * en él y tras cada reanudación del propietario, así que en ese log no vuelve a decidir.
   */
  private checkSchema(instantMs: number, nowMs: number, out: Outbox): void {
    const log = this.state.log;
    if (log === null || log.source_schema_sha256 === this.state.context.source_schema_sha256) {
      return;
    }
    this.advanceBefore(instantMs, nowMs, out);
    const last = this.state.view_health;
    const step = hostStep(this.state.context.definition, this.state.host, {
      input: {
        health: {
          failure: 'schema_incompatible',
          openConditionTypes: last?.openConditionTypes ?? [],
          pendingContinuity: last?.pendingContinuity ?? false,
          serviceHealth: 'failed',
        },
        instantMs,
        kind: 'health',
      },
      instantMs,
    });
    this.runHost(step, null, [], nowMs, out);
  }

  /** Un registro de los lotes, desde que el motor lo lee (ADR-0026 §3). Los que no le tocan, no. */
  applyBatch(raw: ShadowBatchRecord, nowMs: number, out: Outbox): void {
    if (this.state.retired) {
      return;
    }
    const record = checkBatchRecord(raw);
    const input = batchHostInput(record);
    const definition = this.state.context.definition;
    if (!hostRecordApplies(definition, input)) {
      return;
    }
    const instantMs = Math.max(hostInputInstant(input), this.lastInstant());
    this.advanceBefore(instantMs, nowMs, out);
    this.pushInput({ input: 'batch_record', record: batchRecordRef(record) }, instantMs, out);
    const step = hostStep(definition, this.state.host, { input, instantMs });
    this.runHost(step, null, [], nowMs, out);
  }

  /** Una pausa del propietario o por deriva, su reanudación o la retirada (ADR-0026 §4 y §7). */
  applyAction(
    action: ApiAction &
      (
        | { readonly kind: 'pause'; readonly cause: 'drift' | 'owner_pause' }
        | { readonly kind: 'resume' | 'retirement' }
      ),
    nowMs: number,
    out: Outbox,
  ): void {
    if (this.state.retired) {
      return;
    }
    const instantMs = Math.max(Date.parse(action.api_recorded_at_utc), this.lastInstant());
    this.advanceBefore(instantMs, nowMs, out);
    const common = {
      api_recorded_at_utc: action.api_recorded_at_utc,
      lifecycle_event_id: action.lifecycle_event_id,
    };
    this.state = { ...this.state, last_lifecycle_event_id: action.lifecycle_event_id };
    switch (action.kind) {
      case 'pause':
        this.pushInput({ ...common, cause: action.cause, input: 'pause' }, instantMs, out);
        this.runEvaluator({ cause: action.cause, instantMs, kind: 'pause' }, nowMs, out);
        break;
      case 'resume': {
        this.pushInput({ ...common, input: 'resume' }, instantMs, out);
        this.runEvaluator({ instantMs, kind: 'resume' }, nowMs, out);
        // El evaluador vacía todas las causas que vuelven a mano, también un incidente de integridad,
        // pero solo se levantan las comprobaciones que vuelven a pasar (ADR-0026 §4; precisión del PR
        // 7a): cada una que no, como la de un incidente que el motor registró después de la petición
        // y antes de aplicarla, vuelve a detenerla en el mismo instante, con su entrada.
        const failing = this.state.failed_checks
          .filter((item) => !item.passes_again)
          .sort((left, right) => (left.check < right.check ? -1 : 1));
        this.state = { ...this.state, failed_checks: failing };
        for (const item of failing) {
          this.pushInput(
            { cause: 'integrity_incident', failed_check: item.check, input: 'integrity' },
            instantMs,
            out,
          );
          this.runEvaluator(
            { cause: 'integrity_incident', instantMs, kind: 'integrity' },
            nowMs,
            out,
          );
        }
        this.checkSchema(instantMs, nowMs, out);
        break;
      }
      case 'retirement':
        this.pushInput({ ...common, input: 'retirement' }, instantMs, out);
        this.state = { ...this.state, retired: true };
        break;
    }
  }

  /**
   * Un incidente de integridad o un log que no se deriva (ADR-0026 §2): la detiene hasta que la
   * reanuda el propietario. La misma comprobación en el mismo lugar no se vuelve a guardar.
   */
  applyIntegrity(check: ShadowIntegrityCheck | null, nowMs: number, out: Outbox): void {
    if (this.state.retired) {
      return;
    }
    const at = this.state.position;
    if (
      check !== null &&
      this.state.failed_checks.some((item) => item.check === check && samePosition(item.at, at))
    ) {
      // La misma comprobación en el mismo lugar no se vuelve a guardar, pero vuelve a no pasar.
      this.state = {
        ...this.state,
        failed_checks: this.state.failed_checks.map((item) =>
          item.check === check ? { ...item, passes_again: false } : item,
        ),
      };
      return;
    }
    if (
      check === null &&
      this.state.not_derivable_at !== undefined &&
      samePosition(this.state.not_derivable_at, at)
    ) {
      return;
    }
    if (check === null) {
      this.state = { ...this.state, not_derivable_at: at };
    }
    const cause = check === null ? 'log_not_derivable' : 'integrity_incident';
    const instantMs = this.lastInstant();
    this.pushInput({ cause, failed_check: check, input: 'integrity' }, instantMs, out);
    if (check !== null) {
      const others = this.state.failed_checks.filter((item) => item.check !== check);
      this.state = {
        ...this.state,
        failed_checks: [...others, { at, check, passes_again: false }],
      };
    }
    this.runEvaluator({ cause, instantMs, kind: 'integrity' }, nowMs, out);
  }

  /**
   * Las comprobaciones del objeto que fallaron vuelven a pasar con el primer dato de la vista en una
   * posición posterior a la suya, que solo puede llegar después de leerse bien el objeto, porque la
   * secuencia no pasa de él (ADR-0026 §4). Sale de lo aplicado, así que tras un reinicio da lo mismo:
   * puede llegar más tarde que la lectura, nunca antes. Si el objeto vuelve a fallar en su lugar,
   * `applyIntegrity` las deja otra vez sin pasar.
   */
  private objectPassesAgain(position: LogPosition): void {
    if (
      !this.state.failed_checks.some(
        (item) => OBJECT_CHECKS.has(item.check) && !item.passes_again && before(item.at, position),
      )
    ) {
      return;
    }
    this.state = {
      ...this.state,
      failed_checks: this.state.failed_checks.map((item) =>
        OBJECT_CHECKS.has(item.check) && before(item.at, position)
          ? { ...item, passes_again: true }
          : item,
      ),
    };
  }

  /**
   * La falta del motor (ADR-0026 §5): desde su último registro durable hasta su reloj al volver,
   * con el instante del último evento aplicado. La vuelta nunca es anterior a ese instante ni al
   * principio del intervalo, que no está vacío.
   */
  applyEngineUnavailable(fromMs: number, nowMs: number, out: Outbox): void {
    if (this.state.retired) {
      return;
    }
    const instantMs = this.lastInstant();
    const untilMs = Math.max(nowMs, fromMs + 1, instantMs);
    this.pushInput(
      {
        input: 'engine_unavailable',
        unavailable_from_utc: utc(fromMs),
        unavailable_until_utc: utc(untilMs),
      },
      instantMs,
      out,
    );
    this.runEvaluator({ instantMs, kind: 'engine_unavailable', untilMs }, nowMs, out);
  }

  /**
   * El reloj del motor (ADR-0026 §2): pasa cada plazo que lleva más de `CLOCK_MARGIN_MS` cumplido,
   * porque ningún evento durable con un instante igual o anterior se vio a tiempo.
   */
  applyClock(nowMs: number, out: Outbox): void {
    if (this.state.retired) {
      return;
    }
    for (;;) {
      const deadline = this.nextDeadline();
      if (deadline === null || nowMs < deadline + CLOCK_MARGIN_MS) {
        return;
      }
      this.advanceBefore(deadline + 1, nowMs, out);
    }
  }

  /** Antes de guardar el estado al parar: la fila de omisiones abierta se escribe (ADR-0026 §6). */
  flush(out: Outbox): void {
    this.flushGroup(out);
  }

  // -------------------------------------------------------------------------------------------
  // Tras un reinicio (ADR-0026 §5)

  /**
   * Empieza a volver a aplicar lo durable desde el estado guardado: `rows` son las filas
   * registradas después de él, en orden, y `payloads`, el registro de los lotes de cada fila
   * `batch_record`, por su número.
   */
  beginReplay(
    rows: readonly ShadowChainRow[],
    payloads: ReadonlyMap<number, ShadowBatchRecord>,
    registered: { readonly next_number: number; readonly last_row_sha256: string | null },
  ): void {
    this.expected = [...rows];
    this.expectedPayloads = payloads;
    this.registeredHead = registered;
    this.mismatch = false;
    this.divergence = null;
    this.registeredAction = null;
    for (const row of rows) {
      if (
        'input' in row &&
        (row.input === 'pause' || row.input === 'resume' || row.input === 'retirement')
      ) {
        this.registeredAction = {
          lifecycle_event_id: row.lifecycle_event_id,
          retired: row.input === 'retirement',
        };
      }
    }
  }

  /**
   * Aplica las entradas registradas en la posición actual que no salen de la vista, en su orden: el
   * paso del tiempo, los registros de los lotes, las acciones de la API, los incidentes y la falta
   * del motor. Las que salen igual se comparan con su fila.
   */
  replayInputsHere(nowMs: number, out: Outbox): void {
    for (;;) {
      // La fila de omisiones abierta la cierra la entrada que la sigue en la cadena: esa entrada es
      // la que hay que aplicar, y escribe antes la fila.
      const first = this.expected?.[0];
      const closing =
        this.state.group !== null &&
        first !== undefined &&
        'decision' in first &&
        first.decision === 'omitir';
      const head = this.expected?.[closing ? 1 : 0];
      if (
        head === undefined ||
        !('input' in head) ||
        !samePosition(head.log_position, this.state.position)
      ) {
        return;
      }
      const before = this.expected?.length ?? 0;
      this.replayInput(head, nowMs, out);
      if (this.expected !== null && this.expected.length === before) {
        // La entrada no salió igual: es un incidente y deja de comparar.
        this.markMismatch(this.expected[0] ?? head, null);
      }
      if (this.expected === null) {
        return;
      }
    }
  }

  /** Termina de volver a aplicar: lo registrado que no salió es un incidente (`replayed_row`). */
  endReplay(nowMs: number, out: Outbox): void {
    if (this.expected !== null && this.expected.length > 0) {
      this.markMismatch(this.expected[0] ?? null, null);
    }
    this.closeMismatch(nowMs, out);
    this.expected = null;
    this.registeredHead = null;
  }

  replaying(): boolean {
    return this.expected !== null;
  }

  private replayInput(row: ShadowInput, nowMs: number, out: Outbox): void {
    switch (row.input) {
      case 'time':
        this.advanceBefore(Date.parse(row.instant_utc) + 1, nowMs, out);
        break;
      case 'batch_record': {
        const payload = this.expectedPayloads.get(row.chain_number);
        if (payload === undefined) {
          this.markMismatch(row, null);
          return;
        }
        this.applyBatch(payload, nowMs, out);
        break;
      }
      case 'pause':
        this.applyAction({ ...row, kind: 'pause' }, nowMs, out);
        break;
      case 'resume':
      case 'retirement':
        this.applyAction({ ...row, kind: row.input }, nowMs, out);
        break;
      case 'integrity':
        this.applyIntegrity(row.failed_check, nowMs, out);
        break;
      case 'engine_unavailable':
        this.applyEngineUnavailable(
          Date.parse(row.unavailable_from_utc),
          Date.parse(row.unavailable_until_utc),
          out,
        );
        break;
      case 'activation':
        this.markMismatch(row, null);
        break;
    }
  }

  /**
   * Lo que va de volver a aplicar (`decisions:replay`, ADR-0026 §9): cuántas filas registradas
   * quedan por salir, o `null` si ya no compara, y la primera que no salió igual.
   */
  replayStatus(): {
    readonly remaining: number | null;
    readonly divergence: ReplayDivergence | null;
  } {
    return { divergence: this.divergence, remaining: this.expected?.length ?? null };
  }

  private markMismatch(recorded: ShadowChainRow | null, replayedSha256: string | null): void {
    if (this.expected !== null) {
      this.mismatch = true;
      this.expected = null;
      this.divergence ??=
        recorded === null
          ? null
          : {
              chain_number: recorded.chain_number,
              recorded_row_sha256: recorded.row_sha256,
              replayed_row_sha256: replayedSha256,
            };
    }
  }

  /**
   * Tras una fila distinta, la cadena sigue después de la última registrada, y la versión, con la
   * última acción de la API registrada, aunque no se volvió a aplicar: así el registro no la vuelve a
   * dar, y una retirada registrada la deja retirada (precisión del PR 3b2).
   */
  private closeMismatch(nowMs: number, out: Outbox): void {
    if (!this.mismatch || this.registeredHead === null) {
      return;
    }
    this.mismatch = false;
    const action = this.registeredAction;
    this.state = {
      ...this.state,
      chain: this.registeredHead,
      group: null,
      replay_diverged: true,
      ...(action === null ? {} : { last_lifecycle_event_id: action.lifecycle_event_id }),
    };
    this.registeredHead = null;
    this.registeredAction = null;
    // El incidente se guarda antes de la retirada, que dejaría la versión sin filas nuevas.
    this.applyIntegrity('replayed_row', nowMs, out);
    if (action?.retired === true) {
      this.state = { ...this.state, retired: true };
    }
  }

  // -------------------------------------------------------------------------------------------
  // El anfitrión

  private lastInstant(): number {
    const value = this.state.host.lastInstantMs;
    if (value === null) {
      throw new TypeError('La versión no tiene instante: le falta su activación.');
    }
    return value;
  }

  /** Pasa el tiempo en cada plazo anterior a `limitMs`, cada uno con su entrada (ADR-0026 §3). */
  private advanceBefore(limitMs: number, nowMs: number, out: Outbox): void {
    const definition = this.state.context.definition;
    for (;;) {
      const deadline = deadlineClasses(definition, this.state.host.evaluator);
      if (deadline === null || deadline.instantMs >= limitMs) {
        return;
      }
      // Si en el mismo instante se abre la ventana, el plazo llega dentro de ella, sin paso del
      // tiempo (ADR-0024 §3), y el anfitrión solo pasa la apertura.
      const step = advanceHost(definition, this.state.host, deadline.instantMs);
      this.runHost(step, deadline, [], nowMs, out);
      if (
        deadlineClasses(definition, this.state.host.evaluator)?.instantMs === deadline.instantMs
      ) {
        throw new TypeError('El anfitrión no pasó el plazo del evaluador.');
      }
    }
  }

  /** Un evento del motor que no pasa por el anfitrión: la pausa, la reanudación y los demás. */
  private runEvaluator(event: EvaluatorEvent, nowMs: number, out: Outbox): void {
    const definition = this.state.context.definition;
    const step = evaluate(definition, this.state.host.evaluator, event);
    const host = { ...this.state.host, evaluator: step.state, lastInstantMs: event.instantMs };
    this.runHost(
      {
        decisionEvents: step.decisions.map(() => 0),
        decisions: step.decisions,
        events: [event],
        state: host,
      },
      null,
      [],
      nowMs,
      out,
    );
  }

  /**
   * Guarda lo que dio un paso del anfitrión, en orden: el paso del tiempo con las clases de su
   * plazo, antes que sus decisiones, y cada decisión. Solo puede haber un paso del tiempo, el que
   * se pidió: los demás plazos los pasa `advanceBefore` antes de cada registro.
   */
  private runHost(
    step: HostStep,
    deadline: {
      readonly instantMs: number;
      readonly classes: readonly EvaluatorDeadlineClass[];
    } | null,
    flags: readonly DataViewTickFlag[],
    nowMs: number,
    out: Outbox,
  ): void {
    const before = this.state.host;
    this.state = { ...this.state, host: step.state };
    this.noteOpenedPosition(before, step.state);
    let times = 0;
    step.events.forEach((event, index) => {
      if (event.kind === 'time') {
        times += 1;
        if (deadline === null || times > 1 || event.instantMs !== deadline.instantMs) {
          throw new TypeError('Un paso del tiempo que el motor no guardó.');
        }
        this.pushInput({ deadlines: [...deadline.classes], input: 'time' }, event.instantMs, out);
      }
      step.decisions.forEach((decision, number) => {
        if (step.decisionEvents[number] === index) {
          this.onDecision(decision, flags, nowMs, out);
        }
      });
    });
    if (before.evaluator.pending !== null && step.state.evaluator.pending === null) {
      this.state = { ...this.state, pending_entry: null };
    }
  }

  /**
   * La posición que abre en este paso la señal pendiente (precisión del PR 7a): el evaluador la abre
   * en la compra, sin decisión, así que se anota antes de las decisiones del paso, por si se liquida
   * en él. Sale del `entrar` de la señal pendiente, y no hay otra abierta (ADR-0022 §1).
   */
  private noteOpenedPosition(before: HostState, after: HostState): void {
    const opened = after.evaluator.positionCount - before.evaluator.positionCount;
    if (opened === 0) {
      return;
    }
    const entry = this.state.pending_entry;
    if (opened !== 1 || entry === null || (this.state.open_position ?? null) !== null) {
      throw new TypeError(
        'Una posición se abre con la señal pendiente de su entrar, de una en una.',
      );
    }
    this.state = {
      ...this.state,
      open_position: {
        chain_number: entry.chain_number,
        position_number: before.evaluator.positionCount,
        row_sha256: entry.row_sha256,
        signal_id: entry.signal_id,
      },
    };
  }

  // -------------------------------------------------------------------------------------------
  // Las filas

  private chainFields(instantMs: number) {
    return {
      instant_utc: utc(instantMs),
      log_position:
        this.state.position === null
          ? null
          : { ...this.state.position, sequence: this.state.sequence },
      schema_version: SHADOW_SCHEMA_VERSION,
      strategy_version_id: this.state.strategy_version_id,
    } as const;
  }

  private pushInput(
    body: DistributiveOmit<ShadowInput, CommonField>,
    instantMs: number,
    out: Outbox,
  ): void {
    this.flushGroup(out);
    this.write({ ...this.chainFields(instantMs), ...body }, out);
  }

  /** Numera, encadena y valida una fila, y la compara con la registrada si vuelve a aplicar. */
  private write(body: Unchained<ShadowChainRow>, out: Outbox): ShadowChainRow | null {
    const { next_number, last_row_sha256 } = this.state.chain;
    const draft = {
      ...body,
      chain_number: next_number,
      previous_row_sha256: last_row_sha256,
      row_sha256: '',
    } as ShadowChainRow;
    const row = { ...draft, row_sha256: deriveShadowRowSha256(draft) } as ShadowChainRow;
    const checked = ('input' in row ? shadowInputSchema : shadowDecisionSchema).parse(row);
    this.state = {
      ...this.state,
      chain: { last_row_sha256: checked.row_sha256, next_number: next_number + 1 },
    };
    if (this.expected !== null) {
      const head = this.expected[0];
      if (head !== undefined) {
        if (head.chain_number === checked.chain_number && head.row_sha256 === checked.row_sha256) {
          this.expected.shift();
          return null;
        }
        this.markMismatch(head, checked.row_sha256);
        return null;
      }
      // Lo registrado se acabó: lo que sigue son filas nuevas.
      this.expected = null;
      this.registeredHead = null;
    }
    if (this.mismatch) {
      return null;
    }
    out.rows.push(checked);
    if ('decision' in checked && checked.decision !== 'omitir') {
      out.delays.push({
        instantMs: Date.parse(checked.instant_utc),
        processedMs: Date.parse(checked.processed_at_utc),
      });
    }
    return checked;
  }

  private decisionFields(decision: EvaluatorDecision, nowMs: number) {
    const log = this.state.log;
    if (log === null) {
      throw new TypeError('Una decisión sin el log de sus datos.');
    }
    return {
      ...this.chainFields(decision.instantMs),
      place: decision.place === null ? null : placeOf(decision.place),
      processed_at_utc: utc(nowMs),
      quality_profile_id: decision.profile.id,
      quality_profile_sha256: decision.profile.sha256,
      source_schema_release: log.source_schema_release,
      source_schema_sha256: log.source_schema_sha256,
      versions: { ...SHADOW_VERSIONS },
    };
  }

  /** La calidad de una señal en el instante de su decisión (`SignalEvent`). */
  private quality(instantMs: number, flags: readonly DataViewTickFlag[]): SignalQuality {
    const evaluator = this.state.host.evaluator;
    const last = evaluator.lastData;
    return {
      data_age_ms: last === null ? null : Math.max(0, instantMs - last.timeMs),
      service_health: evaluator.health?.serviceHealth ?? 'starting',
      tick_flags: [...new Set(flags)].sort(),
    };
  }

  private indicatorValues(): readonly (string | null)[] {
    return this.state.host.evaluator.values.map((value) =>
      value === null ? null : shortestDecimal(value),
    );
  }

  private onDecision(
    decision: EvaluatorDecision,
    flags: readonly DataViewTickFlag[],
    nowMs: number,
    out: Outbox,
  ): void {
    const definition = this.state.context.definition;
    const fields = this.decisionFields(decision, nowMs);
    switch (decision.decision) {
      case 'entrar': {
        if (decision.signalExpiresMs === null) {
          throw new TypeError('En shadow cada señal vence.');
        }
        this.flushGroup(out);
        const row = this.write(
          {
            ...fields,
            cause: 'entry_rule',
            contract: decision.contract,
            decision: 'entrar',
            place: placeOf(decision.place),
            purchase_utc: utc(decision.purchaseMs),
            signal_expires_utc: utc(decision.signalExpiresMs),
            stake: definition.position.stake,
          },
          out,
        );
        const signal: SignalData = {
          expires_utc: utc(decision.signalExpiresMs),
          indicator_values: this.indicatorValues(),
          purchase_utc: utc(decision.purchaseMs),
          quality: this.quality(decision.instantMs, flags),
          tick: placeOf(decision.place),
        };
        const ref = this.lastRef();
        // La señal se arma también al volver a aplicar lo registrado: su identidad va en la posición.
        const emitted = this.signal(
          ref,
          null,
          signal,
          'emitted',
          null,
          1,
          fields.instant_utc,
          fields.instant_utc,
        );
        this.state = {
          ...this.state,
          pending_entry: { ...ref, signal, signal_id: emitted.signal_id },
        };
        if (row !== null) {
          out.signals.push(emitted);
        }
        break;
      }
      case 'omitir':
        this.onOmission(decision, fields, flags, out);
        break;
      case 'salir':
        this.flushGroup(out);
        this.write(
          {
            ...fields,
            cause: 'exit_rule',
            decision: 'salir',
            position_number: decision.positionNumber,
          },
          out,
        );
        break;
      case 'liquidar': {
        if (decision.cause === 'window_close') {
          throw new TypeError('En shadow la ventana no se cierra.');
        }
        this.flushGroup(out);
        const row = this.write(
          {
            ...fields,
            cause: decision.cause,
            contract: decision.position.contract,
            decision: 'liquidar',
            position_number: decision.positionNumber,
            result_cents: decision.resultCents,
          },
          out,
        );
        const open = this.state.open_position ?? null;
        if (open?.position_number !== decision.positionNumber) {
          throw new TypeError('Una liquidación sin la posición abierta de su entrar.');
        }
        this.state = { ...this.state, open_position: null };
        // Tras un `replayed_row`, la posición podría citar un `entrar` o un número que la base no
        // tiene: el `liquidar` sigue en la cadena, sin su posición (precisión del PR 7a).
        if (row !== null && this.state.replay_diverged !== true) {
          out.positions.push(this.position(decision.position, open, this.lastRef()));
        }
        break;
      }
      case 'detener':
        this.flushGroup(out);
        this.write({ ...fields, cause: decision.cause, decision: 'detener' }, out);
        break;
      case 'reanudar':
        this.flushGroup(out);
        this.write({ ...fields, cause: decision.cause, decision: 'reanudar' }, out);
        break;
    }
  }

  private onOmission(
    decision: Extract<EvaluatorDecision, { decision: 'omitir' }>,
    fields: ReturnType<ShadowVersion['decisionFields']>,
    flags: readonly DataViewTickFlag[],
    out: Outbox,
  ): void {
    if (decision.cause === 'window_closing') {
      throw new TypeError('En shadow la ventana no se cierra.');
    }
    const cause: OmitCause = decision.cause;
    const pendingEntry = this.state.pending_entry;
    // La omisión de una señal pendiente (`omitPending`) cita su `entrar`: una detención, la falta
    // del motor o su vencimiento, con la señal todavía pendiente.
    const pending =
      decision.omitted === 'entrar' && pendingEntry !== null && PENDING_CAUSES.has(cause)
        ? pendingEntry
        : null;
    if (pending !== null) {
      this.state = { ...this.state, pending_entry: null };
    }
    const key = `${cause}:${decision.omitted}:${pending === null ? '-' : String(pending.chain_number)}`;
    const group = this.state.group;
    if (group !== null && group.key === key && pending === null) {
      this.state = {
        ...this.state,
        group: { ...group, count: group.count + 1, last_instant_utc: fields.instant_utc },
      };
      return;
    }
    this.flushGroup(out);
    if (this.expected === null && !this.mismatch) {
      // El retraso de una fila de omisiones es el de la primera, en su minuto, aunque se escriba
      // después (ADR-0026 §6).
      out.delays.push({
        instantMs: Date.parse(fields.instant_utc),
        processedMs: Date.parse(fields.processed_at_utc),
      });
    }
    let signal: SignalData | null = null;
    if (decision.omitted === 'entrar') {
      if (pending !== null) {
        // El tick, la compra, el vencimiento, la condición y las marcas, los de su `entrar`; la
        // salud y la antigüedad, las del instante de la omisión (`SignalEvent`).
        signal = {
          ...pending.signal,
          quality: this.quality(decision.instantMs, pending.signal.quality.tick_flags),
        };
      } else {
        if (decision.place === null) {
          throw new TypeError('Una entrada omitida sin el tick que la decidió.');
        }
        const latency = this.state.host.config.execution.latencyMs;
        const purchaseMs = decision.place.sourceTimeMs + latency;
        signal = {
          expires_utc: utc(purchaseMs + this.state.context.definition.signals.signal_expiry_ms),
          indicator_values: this.indicatorValues(),
          purchase_utc: utc(purchaseMs),
          quality: this.quality(decision.instantMs, flags),
          tick: placeOf(decision.place),
        };
      }
    }
    this.state = {
      ...this.state,
      group: {
        count: 1,
        key,
        last_instant_utc: fields.instant_utc,
        pending,
        row: {
          ...fields,
          cause,
          decision: 'omitir',
          last_instant_utc: fields.instant_utc,
          omitted: decision.omitted,
        },
        signal,
      },
    };
  }

  private flushGroup(out: Outbox): void {
    const group = this.state.group;
    if (group === null) {
      return;
    }
    this.state = { ...this.state, group: null };
    const row = this.write(
      { ...group.row, count: group.count, last_instant_utc: group.last_instant_utc },
      out,
    );
    if (row !== null && group.signal !== null) {
      out.signals.push(
        this.signal(
          this.lastRef(),
          group.pending === null
            ? null
            : { chain_number: group.pending.chain_number, row_sha256: group.pending.row_sha256 },
          group.signal,
          'omitted',
          group.row.cause,
          group.count,
          group.row.instant_utc,
          group.last_instant_utc,
        ),
      );
    }
  }

  /**
   * La posición de un `liquidar` (§7; precisión del PR 7a): los campos de `BacktestPosition`, como
   * los arma `apps/backtest`, con su `entrar`, su `liquidar` y la señal de su `entrar`.
   */
  private position(
    position: EvaluatorPosition,
    open: OpenPosition,
    close: { chain_number: number; row_sha256: string },
  ): ShadowPosition {
    const cause = position.exit.cause;
    if (cause === 'window_close' || position.liquidatedAtWindowClose) {
      throw new TypeError('En shadow la ventana no se cierra.');
    }
    const quote = position.costs.quote;
    return shadowPositionSchema.parse({
      close_decision_number: close.chain_number,
      close_row_sha256: close.row_sha256,
      contract: position.contract,
      costs: {
        applied: position.costs.applied,
        basis: position.costs.basis,
        kind: position.costs.kind,
        quote: {
          log_number: quote.logNumber,
          observation_id: quote.observationId,
          received_at_utc: utc(quote.receivedAtMs),
          sequence: quote.sequence,
        },
        quoted: position.costs.quoted,
      },
      entry: { place: placeOf(position.entry.place), price: position.entry.price },
      entry_decision_number: open.chain_number,
      entry_row_sha256: open.row_sha256,
      estimated: position.estimated,
      exit: { cause, place: placeOf(position.exit.place), price: position.exit.price },
      liquidated_at_window_close: false,
      offer_basis: position.offerBasis,
      position_number: position.positionNumber,
      purchase_utc: utc(position.purchaseMs),
      result_cents: position.resultCents,
      schema_version: SHADOW_SCHEMA_VERSION,
      signal_id: open.signal_id,
      stake: this.state.context.definition.position.stake,
      stale_quote:
        position.costs.basis === 'quote' &&
        position.entry.place.sourceTimeMs - quote.receivedAtMs > HOUR_MS,
      strategy_version_id: this.state.strategy_version_id,
      won: position.won,
    });
  }

  private lastRef(): { chain_number: number; row_sha256: string } {
    const { last_row_sha256, next_number } = this.state.chain;
    if (last_row_sha256 === null) {
      throw new TypeError('La cadena no tiene filas.');
    }
    return { chain_number: next_number - 1, row_sha256: last_row_sha256 };
  }

  private signal(
    decision: { chain_number: number; row_sha256: string },
    entry: { chain_number: number; row_sha256: string } | null,
    data: SignalData,
    emission: 'emitted' | 'omitted',
    cause: OmitCause | null,
    count: number,
    instantUtc: string,
    lastInstantUtc: string,
  ): SignalEvent {
    const { definition, evidence } = this.state.context;
    const body = {
      condition: { indicator_values: [...data.indicator_values] },
      contract: definition.contract,
      count,
      decision,
      emission,
      entry,
      evidence: { ...evidence },
      execution_mode: 'shadow',
      expires_utc: data.expires_utc,
      instant_utc: instantUtc,
      last_instant_utc: lastInstantUtc,
      omit_cause: cause,
      purchase_utc: data.purchase_utc,
      quality: data.quality,
      schema_version: SHADOW_SCHEMA_VERSION,
      signal_id: '',
      strategy: {
        semantic_version: definition.semantic_version,
        strategy_id: definition.strategy_id,
        version_id: this.state.strategy_version_id,
      },
      symbol: definition.market.symbol,
      tick: data.tick,
    } as SignalEvent;
    return signalEventSchema.parse({
      ...body,
      signal_id: deriveSignalEventId(body),
    });
  }
}

type CommonField =
  ChainField | 'instant_utc' | 'log_position' | 'schema_version' | 'strategy_version_id';
type Unchained<T> = T extends unknown ? Omit<T, ChainField> : never;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/**
 * El arranque de una versión que se activa (ADR-0026 §2; precisión del PR 3b2): aplica al anfitrión
 * cada registro anterior a la activación, sin decidir, y la termina con su fila 0.
 */
export class VersionWarmup {
  #host: HostState;
  #viewHealth: EvaluatorHealth | null = null;
  #done = false;

  constructor(
    private readonly input: {
      readonly sequence: string;
      readonly activation: Activation;
      readonly position: LogPosition | null;
      readonly log: LogInfo | null;
    },
    host: HostState,
    /** El instante de la activación: ningún registro del arranque pasa de él. */
    readonly instantMs: number,
    private readonly create: (state: VersionState) => ShadowVersion,
  ) {
    this.#host = host;
  }

  add(item: HostItem): void {
    if (this.#done) {
      throw new TypeError('La activación ya terminó.');
    }
    if (item.instantMs > this.instantMs) {
      throw new RangeError('El arranque no pasa del instante de la activación.');
    }
    if (item.input.kind === 'health') {
      this.#viewHealth = item.input.health;
    }
    const step = hostStep(this.input.activation.context.definition, this.#host, item);
    if (step.decisions.length > 0) {
      throw new TypeError('El arranque no decide.');
    }
    this.#host = step.state;
  }

  finish(nowMs: number, out: Outbox): ShadowVersion {
    if (this.#done) {
      throw new TypeError('La activación ya terminó.');
    }
    this.#done = true;
    const { activation } = this.input;
    const definition = activation.context.definition;
    const instantMs = this.instantMs;
    let host = this.#host;
    if (host.lastInstantMs === null || host.lastInstantMs <= instantMs) {
      host = advanceHost(definition, host, instantMs).state;
    }
    const version = this.create({
      chain: { last_row_sha256: null, next_number: 0 },
      context: activation.context,
      failed_checks: [],
      group: null,
      host,
      last_lifecycle_event_id: activation.lifecycle_event_id,
      log: this.input.log,
      open_position: null,
      pending_entry: null,
      position: this.input.position,
      view_health: this.#viewHealth,
      retired: false,
      sequence: this.input.sequence,
      strategy_version_id: deriveStrategyVersionId(definition),
    });
    version.open(activation, instantMs, nowMs, out);
    return version;
  }
}

/** Las causas abiertas de una versión, en orden: vacías en marcha (`ShadowEngineStatus`). */
export function openStopCauses(state: VersionState): ShadowStopCause[] {
  const evaluator = state.host.evaluator;
  if (evaluator.stopCause === null) {
    return [];
  }
  const causes = new Set<string>([...evaluator.manualCauses, evaluator.stopCause]);
  if (evaluator.dataCause !== null) {
    causes.add(evaluator.dataCause);
  }
  return [...causes].filter((cause) => STOP_CAUSES.has(cause)).sort() as ShadowStopCause[];
}

/** El JCS del estado de una versión, para su hash. */
export function versionStateJson(state: VersionState): string {
  return canonicalJson(state as unknown as JsonValue);
}
