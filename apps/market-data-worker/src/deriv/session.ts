import type { IngestionCursor, SourceEvent } from '@buoh/contracts';
import { liveDerivationView, sourceEventTime, type LiveDerivationView } from '@buoh/domain';

import { RawFirstIngestor } from '../ingestion/raw-first-ingestor.js';
import { holdsOtherBytes, RawWriteRetry } from '../ingestion/raw-write-retry.js';
import {
  INGESTION_CURSOR_SCHEMA_VERSION,
  type IngestionHeartbeat,
  type IngestionStatusStore,
} from '../ingestion/status.js';
import { contentKey } from '../object-keys.js';
import { stderrAlert, type OperationalAlert } from '../operational/registry.js';
import type { ObjectStore } from '../ports.js';
import {
  LiveCheckpointLookup,
  LiveCheckpointWriter,
  type LiveCheckpointFailure,
} from '../source-log/live-checkpoint.js';
import { liveWatermark, readLiveState, readPreviousConnection } from '../source-log/live-reader.js';
import {
  failureReason,
  LogIntegrityError,
  LogReadError,
  writeVerified,
  type SourceEventLog,
} from '../source-log/source-event-log.js';
import {
  assertDuration,
  prepareDerivAdapter,
  startDerivAttempt,
  type DerivAdapterInput,
  type DerivAttempt,
  type DerivPreparation,
  type DerivSchemaSummary,
} from './adapter.js';
import type { LogQualityProfileRow } from './log-profile.js';
import {
  MARKET_CLOSED,
  type DerivConnection,
  type DerivConnectionResult,
  type DerivSessionEnd,
} from './connection.js';
import { GapRetry, GapRetryAgenda, readBoundaryQuotes } from './gap-retry.js';
import { GapWatch, type GapWatchFailure } from './gap-watch.js';
import type { HistoryRecoveryOutcome } from './history-recovery.js';
import {
  checkLogSinceCheckpoint,
  type StartupCheck,
  type StartupLog,
  type StoredCursors,
} from './log-check.js';
import { DERIV_SCHEMA_RELEASE, SOURCE_SCHEMA_ENTRY } from './schema-release.js';
import type { LogCutHandover } from './socket-handover.js';

/** El bloqueo de la fuente que tiene la sesión (ADR-0012 §9): `SourceLock` en PostgreSQL. */
export interface SessionLock {
  /**
   * El PID de PostgreSQL de la sesión que lo tiene (`pg_backend_pid()`). La sesión de ingesta lo
   * escribe en cada latido (ADR-0015 §6), para que `data:health` (ADR-0015 §8, PR 6) reconozca al
   * escritor vivo de este esquema. Sin él, la sesión no escribe latidos: el bloqueo en memoria del
   * smoke no lo tiene.
   */
  readonly backendPid?: number;
  /** `false` desde que se perdió: las escrituras del log protegido por él fallan. */
  readonly held: boolean;
  /** Lo suelta. Nunca falla. */
  release(): Promise<void>;
}

/**
 * PostgreSQL no respondió al tomar el bloqueo de la fuente: no dice nada de quién lo tiene, así que
 * la sesión espera y lo intenta otra vez (ADR-0015 §3, «Bloqueo»). Se crea con la causa, el error
 * de la conexión o de la consulta, y la guarda como `cause`. `reason` sale de ella saneado
 * (`failureReason`: su código o su nombre, nunca su mensaje, que puede llevar el rol, la base de
 * datos o el host), y el mensaje solo lleva ese motivo.
 */
export class SourceLockUnavailableError extends Error {
  readonly reason: string;

  constructor(cause: unknown) {
    const reason = failureReason(cause);
    super(`Bloqueo de la fuente no disponible: ${reason}`, { cause });
    this.name = 'SourceLockUnavailableError';
    this.reason = reason;
  }
}

/**
 * Toma el bloqueo de la fuente. En PostgreSQL envuelve `SourceLock.acquire`: un fallo de la conexión
 * o de la consulta lo convierte en `new SourceLockUnavailableError(causa)`, que sanea el motivo.
 */
export interface SessionLockProvider {
  /**
   * Devuelve el bloqueo tomado (`held` es `true` al devolverlo), o `null` si lo tiene otro proceso.
   * Si PostgreSQL no responde, lanza `SourceLockUnavailableError`, y la sesión espera y lo intenta
   * otra vez. Cualquier otro rechazo es un error de programación: la sesión suelta su bloqueo y se
   * rechaza con él.
   */
  acquire(): Promise<SessionLock | null>;
}

/** Motivo de la alerta de un bloqueo que ya no está tomado al recibirlo, como `SOURCE_LOCK_LOST`. */
const LOCK_LOST = 'source_lock_lost';

/**
 * Los puertos del adaptador, salvo el log ya abierto, `reopenLog` y la duración de cada conexión: la
 * sesión abre el log con su bloqueo. Más el bloqueo, la apertura del log y el azar de la espera.
 */
export interface DerivSessionInput extends Pick<
  DerivAdapterInput,
  | 'alert'
  | 'catalog'
  | 'connect'
  | 'expected'
  | 'fetch'
  | 'nextId'
  | 'now'
  | 'registry'
  | 'requestedResponses'
  | 'scheduler'
  | 'schemaUrl'
  | 'serverTime'
  | 'sink'
  | 'symbol'
> {
  /**
   * Dónde deja el corte semanal su socket para la sesión del log siguiente y de dónde lo toma el
   * primer intento de esta sesión (ADR-0031 §5; `cut`). Sin él, el corte para la sesión como hoy.
   */
  readonly handover?: LogCutHandover;
  readonly lock: SessionLockProvider;
  /**
   * Abre el log con el almacén protegido por ese bloqueo (`lockedSourceLogStore` en PostgreSQL). Si
   * un almacén no responde, lanza `LogReadError`; si el contenido no pasa sus comprobaciones,
   * `LogIntegrityError` (`SourceEventLog.open`).
   */
  readonly openLog: (lock: SessionLock) => Promise<SourceEventLog>;
  /**
   * Suelta un bloqueo de la sesión, el que ya no necesita o el que tiene al terminar: por defecto,
   * su `release`. En `production`, el corte de los logs lo retiene al terminar para la sesión del
   * log siguiente (ADR-0018 §6, `LockRetention`). Nunca falla.
   */
  readonly releaseLock?: (lock: SessionLock) => Promise<void>;
  /** Azar de la espera entre intentos, en [0, 1). */
  readonly random: () => number;
  /**
   * Duración prevista de toda la sesión, en milisegundos (ADR-0015 §4 y §9): un entero positivo, o
   * `startDerivSession` lanza `TypeError`. Cuenta desde el primer tick durable de la sesión, como el
   * corte (`interruptAfterMs`), y al cumplirse la sesión pide el cierre previsto (`finish`) a la
   * conexión en curso; sin ningún tick durable, no empieza a contar. Si queda una recuperación de
   * historia pendiente, lo pide después de su resultado, como mucho 300 000 ms después del plazo;
   * pasado ese tope, para. Después de `finish` no reconecta ni pide más historia. Es de la sesión,
   * nunca de una conexión: la sesión no la pasa a sus conexiones. Sin ella, la sesión sigue hasta la
   * parada o un fallo.
   */
  readonly durationMs?: number;
  /**
   * La fila de `log_quality_profile` del log en el que se captura, o `null` o sin ella si no tiene:
   * la preparación arma con ella el perfil de la sesión (ADR-0020 §4), que usan también la
   * reparación de cierres, la vigilancia de huecos y el punto de control del estado vivo.
   */
  readonly logProfile?: LogQualityProfileRow | null;
  /**
   * El corte del smoke de reconexión (ADR-0015 §9), en milisegundos: un entero positivo, o
   * `startDerivSession` lanza `TypeError`. Cuenta desde el primer tick durable de la sesión, y al
   * cumplirse corta una sola vez la conexión en curso con `interrupt('smoke_interrupt')`, como una
   * pérdida (`transport_error`): la sesión reconecta y recupera el hueco como tras cualquier cierre
   * no pedido. No corta nada si entonces no hay conexión en curso, porque espera para reconectar, o
   * si ya se cumplió el plazo del cierre previsto (`durationMs`), que cuenta desde el mismo tick: eso
   * solo pasa con un corte que no es menor que la duración. Sin él, la sesión nunca corta su
   * conexión.
   */
  readonly interruptAfterMs?: number;
  /**
   * El cursor y el latido de la ingesta (ADR-0015 §6): `PostgresIngestionStatusStore` en
   * PostgreSQL. Al arrancar, después de leer el log, la sesión lee de él el último cursor del símbolo
   * y los símbolos con algún cursor de la fuente, y comprueba el log con ellos (ADR-0015 §5). Si no
   * responde, avisa con `ingestion_status_unavailable` y el motivo saneado, espera y lo intenta otra
   * vez, como con el log. Después escribe en él el cursor del símbolo, tras cada `ConnectionClosed`
   * durable y al terminar, y, si el bloqueo expone su `backendPid`, el latido. Una escritura que
   * falla deja la misma alerta, y la ingesta sigue. Sin él, como en el smoke, la sesión no lee ni
   * escribe cursor ni latido.
   */
  readonly status?: IngestionStatusStore;
  /**
   * La retención del log, en milisegundos (ADR-0015 §7): un entero positivo, o `startDerivSession`
   * lanza `TypeError`; `ingest` pasa 23 horas. Si el evento durable más antiguo del log ya la
   * cumplió, la sesión no arranca (`retention_expired`); si no, para como con `stop` cuando la
   * cumple. Con un log vacío al arrancar, empieza a contar con el primer evento que la sesión hace
   * durable, desde el evento durable más antiguo del log, que puede ser uno que el log adoptó al
   * reabrirse. Sin ella, la sesión no mira la antigüedad del log.
   */
  readonly retentionMs?: number;
  /**
   * El almacenamiento de objetos donde la sesión guarda, antes de su primera conexión, el esquema de
   * fuente del perfil: los bytes de `ticks_response.schema.json` de la release, con la clave de su
   * SHA-256 fijado (`contentKey`) y la escritura verificada del log (ADR-0015 §7), para que
   * `data:health` (ADR-0015 §8, PR 6) derive el log sin descargar nada. Si no responde, avisa con
   * `source_schema_unavailable` y el motivo saneado, espera como entre intentos y lo vuelve a
   * intentar. Si la clave ya tiene otros bytes, que la escritura no reemplaza, no conecta y termina
   * `failed` con `source_schema_mismatch` (ADR-0015 §5). `ingest` pasa el de su log; sin él, como en
   * el smoke, la sesión no lo guarda.
   */
  readonly schemaObjects?: ObjectStore;
  /**
   * Con `true`, la sesión escribe el punto de control del estado vivo con el log protegido por su
   * bloqueo (ADR-0017 §5 y §6, `LiveCheckpointWriter`): antes de la primera conexión reconstruye por
   * partes los que falten hasta el último segmento cerrado, y después escribe el de cada segmento
   * que cierra. Un almacén que no responde solo avisa con `checkpoint_unavailable`, y la ingesta
   * sigue. Si el pliegue falla o un segmento cerrado no pasa sus comprobaciones, la sesión para la
   * conexión en curso y termina `failed` con `log_not_derivable`; con dos puntos de control distintos
   * del mismo segmento, con `checkpoint_conflict` y ese segmento como `detail`. Solo lo pasa
   * `ingest`; sin él, como en el smoke, la sesión no escribe ninguno.
   */
  readonly writeLiveCheckpoints?: boolean;
  /**
   * Repite con la conexión abierta la escritura del objeto de un evento o de un segmento que se
   * cierra, si falla, con la agenda, el plazo de cada intento y el tope de ADR-0030 §2, mientras la
   * sesión no se pare y tenga su bloqueo (`RawWriteRetry`). Solo lo pasa `ingest`; sin él, como en
   * el smoke, cada escritura se hace una vez y el primer fallo cierra la entrada.
   */
  readonly rawWriteRetry?: boolean;
}

/** Motivo del corte del smoke de reconexión (ADR-0015 §9). */
export const SMOKE_INTERRUPT_REASON = 'smoke_interrupt';

/** Cada cuánto escribe la sesión su latido mientras tiene el bloqueo (ADR-0015 §6). */
export const INGESTION_HEARTBEAT_INTERVAL_MS = 15_000;

/** Una conexión de la sesión: su ID (`null` si no llegó a abrirse), su cierre y cómo terminó. */
export interface DerivSessionConnection {
  readonly closure: DerivConnectionResult['closure'];
  readonly connection_id: string | null;
  readonly end: DerivSessionEnd;
}

export interface DerivSessionResult {
  /**
   * Catálogo vigente del último intento, o `null` si ese intento no llegó a abrirse o no lo
   * obtuvo.
   */
  readonly catalog: DerivConnectionResult['catalog'];
  /** Las conexiones, en orden. */
  readonly connections: readonly DerivSessionConnection[];
  /**
   * `completed` tras la parada o el cierre previsto; `failed` si no se puede seguir sin
   * intervención, con un motivo estable (`reason`) y un dato saneado (`detail`).
   */
  readonly end:
    | { readonly status: 'completed' }
    | { readonly detail: string | null; readonly reason: string; readonly status: 'failed' };
  /**
   * Cómo terminó cada recuperación de historia que la sesión pidió, en orden: como mucho una por
   * conexión (`recoverHistory`, ADR-0015 §4).
   */
  readonly recoveries: readonly HistoryRecoveryOutcome[];
  /**
   * El `profile_id` del perfil de calidad de la sesión (ADR-0020 §4), o `null` si la preparación
   * falló.
   */
  readonly quality_profile_id: string | null;
  /** Release y SHA-256 de los esquemas cargados, o `null` si la carga falló. */
  readonly schemas: DerivSchemaSummary | null;
  /**
   * Desfase con el servidor medido en el último intento, o `null` si ese intento no llegó a abrirse
   * o no lo midió.
   */
  readonly server_time_offset_ms: number | null;
  /**
   * La sesión paró porque el evento durable más antiguo del log cumplió `retentionMs` (ADR-0015 §7):
   * como con `stop`, su fin es `completed`, salvo que antes falle algo que no se puede reintentar.
   */
  readonly stopped_for_retention: boolean;
  /**
   * `subscription.id` del último intento, o `null` si ese intento no llegó a abrirse o no recibió
   * el primer tick de su suscripción.
   */
  readonly subscription_id: string | null;
  /**
   * Las esperas antes de cada reintento, en milisegundos y en orden, también la que corta una
   * parada.
   */
  readonly waits_ms: readonly number[];
}

export interface DerivSession {
  /**
   * Se resuelve cuando la sesión termina; se rechaza solo con un error de programación, después de
   * soltar el bloqueo.
   */
  readonly done: Promise<DerivSessionResult>;
  /**
   * El estado vivo del log de la sesión, desde su último punto de control válido y con el perfil de
   * medición, como lo lee la vigilancia del hueco (`readLiveState`, ADR-0017 §4). `null` si la sesión
   * todavía no abrió su log o ya se pidió su parada, si el log tuvo un fallo de persistencia o
   * mientras una escritura del log espera para repetirse (ADR-0030 §2). Lanza
   * `LogReadError` si un almacén no responde y `LogIntegrityError` si el contenido no pasa sus
   * comprobaciones. Solo lee: lo usa el corte de los logs de producción (ADR-0018 §6).
   */
  liveView(): Promise<LiveDerivationView | null>;
  /**
   * Si la sesión sigue: `false` desde que se pidió su parada, por una señal o por el corte, o desde
   * que terminó por su cuenta. Lo mira el corte antes de decidir (ADR-0018 §6).
   */
  running(): boolean;
  /** La parada por señal (ADR-0015 §3, «Parada»). No hace nada si ya se pidió. */
  stop(): void;
  /**
   * El corte semanal sin cerrar la conexión (ADR-0031 §5): si la conexión en curso puede dejar su
   * socket al log siguiente (`DerivConnection.handOver`), lo deja en `handover`, y después para la
   * sesión como `stop`. Si no puede, porque no hay conexión suscrita, hay una recuperación de
   * historia en curso o la sesión no tiene `handover`, es `stop`, que cierra la conexión como hoy.
   */
  cut(): void;
}

type SessionEnd = DerivSessionResult['end'];

const COMPLETED: SessionEnd = { status: 'completed' };

/** Tope de d, en milisegundos (ADR-0015 §3, «Espera»). */
const MAX_BACKOFF_MS = 60_000;
/**
 * La espera creciente con el mercado cerrado (ADR-0021 §2), sin la hora de apertura, con una que ya
 * pasó o si a esa hora sigue cerrado: 1 minuto, el doble cada vez, hasta 1 hora.
 */
export const MARKET_CLOSED_FIRST_WAIT_MS = 60_000;
export const MARKET_CLOSED_MAX_WAIT_MS = 3_600_000;
/**
 * Tiempo seguido de conexión con ticks durables, desde el primero hasta el fin, que devuelve el
 * contador de intentos a 1 (ADR-0015 §3, «Espera»).
 */
const STEADY_CONNECTION_MS = 60_000;
/**
 * Lo que el cierre previsto espera, después del plazo, a una recuperación de historia pendiente;
 * pasado, la sesión para y la abandona.
 */
const PLANNED_CLOSE_BOUND_MS = 300_000;
/**
 * Lo más que la parada por retención espera de una vez antes de volver a mirar el reloj, como la
 * espera para pasar el cierre anterior: un ajuste del reloj, o un temporizador que se retrasa con el
 * equipo suspendido, se nota en un minuto como mucho, y una retención enorme nunca llega entera al
 * temporizador.
 */
const RETENTION_STEP_MS = 60_000;

/**
 * La espera del intento n, desde 1 (ADR-0015 §3, «Espera»): con d = mín(60 000, 1000 · 2^(n−1)) ms,
 * d/2 + `random` · d/2, en milisegundos enteros. d/2 es entero, así que redondear hacia abajo la
 * parte aleatoria deja la espera entre d/2 y d − 1.
 */
function backoffDelay(attempt: number, random: number): number {
  if (!(random >= 0 && random < 1)) {
    throw new TypeError(`random() tiene que dar un número en [0, 1), no ${String(random)}.`);
  }
  const half = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** (attempt - 1)) / 2;
  return half + Math.floor(random * half);
}

const failed = (reason: string, detail: string | null = null): SessionEnd => ({
  detail,
  reason,
  status: 'failed',
});

/** El log no se puede derivar (ADR-0015 §2 y §5): hace falta un log nuevo. */
const notDerivable = (error: unknown): SessionEnd =>
  failed('log_not_derivable', failureReason(error));

/**
 * Un intento o una conexión que se rechazan: con `LogIntegrityError`, el log no pasa sus
 * comprobaciones (`log_not_derivable`); cualquier otro error es de programación y se relanza.
 */
function integrityEnd(error: unknown): SessionEnd {
  if (error instanceof LogIntegrityError) {
    return notDerivable(error);
  }
  throw error;
}

const isNotDerivable = (end: SessionEnd): boolean =>
  end.status === 'failed' && end.reason === 'log_not_derivable';

/** Lo que impide seguir a la sesión: la vigilancia del hueco o el punto de control del estado vivo. */
type SessionFailure = GapWatchFailure | LiveCheckpointFailure;

/**
 * El fin de una sesión que no puede seguir: `log_not_derivable` o `checkpoint_conflict`, con el
 * segmento como `detail`. Un error de programación se relanza.
 */
function failureEnd(failure: SessionFailure): SessionEnd {
  if (failure.reason === 'unexpected') {
    throw failure.error;
  }
  if (failure.reason === 'checkpoint_conflict') {
    return failed(
      'checkpoint_conflict',
      failure.segment_index === null ? null : String(failure.segment_index),
    );
  }
  return notDerivable(failure.error);
}

/**
 * El esquema de fuente guardado no coincide con su SHA-256 fijado (ADR-0015 §5): su clave ya tiene
 * otros bytes. Como con las demás comprobaciones del arranque, hace falta un log nuevo.
 */
const SOURCE_SCHEMA_MISMATCH = 'source_schema_mismatch';

const isSchemaMismatch = (end: SessionEnd): boolean =>
  end.status === 'failed' && end.reason === SOURCE_SCHEMA_MISMATCH;

/** El último cursor del símbolo y los símbolos con algún cursor de la fuente. */
async function readCursors(
  status: IngestionStatusStore,
  of: Pick<DerivPreparation, 'profile' | 'symbol'>,
): Promise<StoredCursors> {
  const { source } = of.profile;
  const symbols = await status.cursorSymbols(source);
  const latest = await status.latestCursor(source, of.symbol);
  return { latest: latest?.cursor ?? null, symbols };
}

/**
 * Una sesión en curso: su estado vive aquí, y `startDerivSession` expone `done`, `liveView`,
 * `running` y `stop`.
 */
class SessionRun {
  readonly done: Promise<DerivSessionResult>;
  readonly #input: DerivSessionInput;
  readonly #connections: DerivSessionConnection[] = [];
  readonly #waits: number[] = [];
  #stopped = false;
  /** La sesión terminó, de cualquier forma: `done` ya se resolvió o se rechazó. */
  #ended = false;
  #lock: SessionLock | null = null;
  #ingestor: RawFirstIngestor | null = null;
  #connection: DerivConnection | null = null;
  #summary: DerivSchemaSummary | null = null;
  #last: DerivConnectionResult | null = null;
  /** Corta la espera en curso, entre intentos o para volver a tomar el bloqueo. */
  #cancelWait: (() => void) | null = null;
  /** Aborta el intento en curso antes de su conexión: la reparación o la espera para pasarla. */
  #abort: AbortController | null = null;
  /** n, el intento desde el último reinicio del contador: da la próxima espera. */
  #attempt = 1;
  /**
   * La última conexión terminó con el mercado cerrado (ADR-0021 §2), con la hora de apertura que
   * trajo, o `null` sin ella: la espera siguiente es la del mercado cerrado. `undefined` si no.
   */
  #marketClosed: string | null | undefined = undefined;
  /** Desde el último tick, ya se esperó una vez a la hora de apertura. */
  #waitedForOpening = false;
  /** Esperas crecientes seguidas con el mercado cerrado, desde el último tick. */
  #closedWaits = 0;
  /** Cuándo quedó durable el primer tick de la conexión en curso, en ms desde la época. */
  #firstTickAt: number | null = null;
  /** La vigilancia del hueco pendiente durante la conexión en curso (ADR-0015 §4). */
  #watch: GapWatch | null = null;
  /** El reintento de los huecos sin resolver durante la conexión en curso (ADR-0029 §2). */
  #retry: GapRetry | null = null;
  /** La agenda de esos reintentos, que dura toda la sesión, es decir, todo el log (ADR-0029 §2). */
  readonly #retryAgenda = new GapRetryAgenda();
  /** Los resultados de las recuperaciones pedidas, en orden. */
  readonly #recoveries: Promise<HistoryRecoveryOutcome>[] = [];
  /**
   * La vigilancia del hueco o el punto de control no pudieron seguir: la sesión termina cuando la
   * conexión en curso termine, o antes de la siguiente.
   */
  #failure: SessionFailure | null = null;
  /** Quien escribe el punto de control del estado vivo, con `writeLiveCheckpoints`. */
  #checkpoints: LiveCheckpointWriter | null = null;
  /**
   * La búsqueda del último punto de control válido que comparten los lectores en vivo de la sesión y
   * quien los escribe (ADR-0017 §4 y §6): avisa una sola vez de cada fila rechazada. Se crea con la
   * preparación.
   */
  #lookup: LiveCheckpointLookup | null = null;
  /** Ya empezó a contar el plazo del cierre previsto, con el primer tick durable de la sesión. */
  #deadlineArmed = false;
  #cancelDeadline: (() => void) | null = null;
  /** El plazo ya se cumplió: se pide el cierre previsto en cuanto no quede recuperación pendiente. */
  #due = false;
  /**
   * Una conexión aceptó el cierre previsto (`finish` devolvió `true`): desde entonces la sesión no
   * reconecta ni empieza ninguna recuperación de historia.
   */
  #finishAsked = false;
  /** Cancela el tope de la espera a la recuperación pendiente después del plazo. */
  #cancelBound: (() => void) | null = null;
  /** Ya empezó a contar el corte del smoke, con el primer tick durable de la sesión. */
  #interruptArmed = false;
  #cancelInterrupt: (() => void) | null = null;
  /** Ya empezó a contar la retención, desde el evento durable más antiguo del log. */
  #retentionArmed = false;
  #cancelRetention: (() => void) | null = null;
  /** La retención paró la sesión. */
  #stoppedForRetention = false;
  /** La preparación, para el cursor y el latido: se conoce después de cargar los esquemas. */
  #preparation: DerivPreparation | null = null;
  /** La ejecución que va en cada latido: un UUIDv7 del arranque, solo con `status`. */
  readonly #runId: string | null;
  /** El estado de la conexión que va en el latido. */
  #connectionState: IngestionHeartbeat['connection_state'] = 'connecting';
  /**
   * La conexión del intento en curso cuyo `ConnectionOpened` durable puso el latido en `connected`:
   * su `ConnectionClosed` durable lo pone en `disconnected`. `null` sin ella y al terminar el intento.
   */
  #connectedId: string | null = null;
  #heartbeatsStarted = false;
  #cancelHeartbeat: (() => void) | null = null;
  /** Las escrituras del cursor y del latido, en orden. Nunca se rechaza: un fallo solo avisa. */
  #statusWrites: Promise<void> = Promise.resolve();
  /** La conexión del último evento durable del log: la del cursor. */
  #lastConnectionId: string | null = null;
  /** El high-watermark del símbolo: la hora del último tick durable, la mayor, o `null`. */
  #highWatermark: string | null = null;

  constructor(input: DerivSessionInput) {
    this.#input = input;
    // Lo primero que pide al generador: así la ejecución es el primer ID de la sesión.
    this.#runId = input.status === undefined ? null : input.nextId();
    this.done = this.#run();
  }

  /**
   * La parada (ADR-0015 §3, «Parada»): con una conexión en curso, la para, y la sesión termina cuando
   * esa conexión termina, sin reconectar; si espera, corta la espera, y si un intento todavía no
   * conectó, lo aborta sin socket. Una recuperación de historia que espera sus 2000 ms ya no se pide;
   * una en curso la abandona la conexión.
   */
  stop(): void {
    if (this.#stopped) {
      return;
    }
    this.#stopped = true;
    this.#cancelTimers();
    this.#watch?.cancel();
    this.#retry?.cancel();
    this.#cancelWait?.();
    this.#abort?.abort();
    this.#stopConnection();
  }

  /** `DerivSession.cut`. */
  cut(): void {
    if (this.#stopped) {
      return;
    }
    const { handover } = this.#input;
    const socket = handover === undefined ? null : (this.#connection?.handOver() ?? null);
    if (socket !== null) {
      handover?.put(socket);
    }
    this.stop();
  }

  /**
   * `DerivSession.liveView`: lee con el log del ingestor de la sesión, como `#watchGap`. Mientras
   * una escritura del log espera para repetirse, da `null`, como con un log que falló: el log no
   * está en el momento limpio que pide el corte (ADR-0030 §2; ADR-0018 §6).
   */
  async liveView(): Promise<LiveDerivationView | null> {
    const ingestor = this.#ingestor;
    const lookup = this.#lookup;
    if (ingestor === null || lookup === null) {
      return null;
    }
    const waits = ingestor.waits;
    const unclean = (): boolean => this.#stopped || ingestor.waiting || ingestor.waits !== waits;
    if (unclean()) {
      return null;
    }
    const view = await ingestor.readLog(async (log) =>
      liveDerivationView(await readLiveState(log, lookup)),
    );
    // Una espera que empezó mientras se leía, aunque ya terminara, o una parada, tampoco dejan
    // cortar: lo leído es de antes.
    return unclean() ? null : view;
  }

  /** `DerivSession.running`. */
  running(): boolean {
    return !this.#stopped && !this.#ended;
  }

  async #run(): Promise<DerivSessionResult> {
    try {
      return await this.#runSession();
    } finally {
      this.#ended = true;
    }
  }

  async #runSession(): Promise<DerivSessionResult> {
    let end: SessionEnd;
    try {
      end = await this.#session();
    } catch (error) {
      this.#cancelTimers();
      await this.#checkpoints?.settle();
      await this.#settleStatus();
      await this.#releaseLock();
      throw error;
    }
    this.#cancelTimers();
    try {
      // Con el log sano y el bloqueo vigente, cierra el segmento abierto (ADR-0015 §3, «Parada»).
      // Un log que no pasa sus comprobaciones no se toca, uno fallido no lo cierra `rotate`, y uno
      // desactualizado tras volver a tomar el bloqueo lo reabre antes con el bloqueo nuevo: si
      // entonces su contenido no pasa las comprobaciones, el fin es `log_not_derivable` y el
      // segmento queda abierto. Con un esquema de fuente guardado que no coincide, tampoco se toca,
      // como tras las demás comprobaciones del arranque (ADR-0015 §5).
      if (
        this.#ingestor !== null &&
        this.#lock?.held === true &&
        !isNotDerivable(end) &&
        !isSchemaMismatch(end)
      ) {
        try {
          await this.#ingestor.rotate('requested');
        } catch (error) {
          end = integrityEnd(error);
        }
        // El cursor al parar, después de cerrar el segmento (ADR-0015 §6). Como todo cursor, solo
        // si al escribirlo el bloqueo sigue tomado: si se perdió durante el cierre, otro proceso
        // pudo tomarlo y escribir los suyos.
        if (!isNotDerivable(end)) {
          this.#persistCursor();
        }
      }
    } finally {
      // Antes de soltar el bloqueo: después de `done` no se escribe nada más. El punto de control del
      // segmento que cerró la parada también.
      await this.#checkpoints?.settle();
      await this.#settleStatus();
      await this.#releaseLock();
    }
    // El punto de control de un cierre posterior al último intento, como el de la parada, también
    // puede impedir seguir: el fin lo dice, si no había fallado ya (ADR-0017 §5).
    if (end.status === 'completed' && this.#failure !== null) {
      end = failureEnd(this.#failure);
    }
    const last = this.#last;
    // Cada una se resolvió antes de que terminara su conexión.
    const recoveries = await Promise.all(this.#recoveries);
    return {
      catalog: last?.catalog ?? null,
      connections: [...this.#connections],
      end,
      recoveries,
      quality_profile_id: this.#preparation?.profile.quality_profile.profile_id ?? null,
      schemas: this.#summary,
      server_time_offset_ms: last?.server_time_offset_ms ?? null,
      stopped_for_retention: this.#stoppedForRetention,
      subscription_id: last?.subscription_id ?? null,
      waits_ms: [...this.#waits],
    };
  }

  async #session(): Promise<SessionEnd> {
    const input = this.#input;
    const preparation = await prepareDerivAdapter({ ...input, related_refs: [] });
    this.#summary = preparation.summary;
    if (preparation.status === 'failed') {
      return preparation.end;
    }
    this.#preparation = preparation;
    const lookup = new LiveCheckpointLookup({
      alert: (payload) => {
        this.#alert(payload);
      },
      profile: preparation.profile,
      symbol: preparation.symbol,
    });
    this.#lookup = lookup;
    const opened = await this.#openLog(lookup);
    if ('end' in opened) {
      return opened.end;
    }
    const { log, startup } = opened;
    // El cursor parte de lo que el arranque derivó del log (ADR-0015 §5 y §6).
    this.#lastConnectionId = startup.connection_id;
    this.#raiseWatermark(startup.high_watermark_utc);
    const ingestor = new RawFirstIngestor({
      log,
      nextId: input.nextId,
      now: input.now,
      onDurable: (event) => {
        this.#onDurable(event);
      },
      onSegmentClosed: (segment) => {
        this.#checkpoints?.onClosed(segment);
      },
      profile: preparation.profile,
      // Con `rawWriteRetry`, las escrituras de objeto del log se repiten con la conexión abierta
      // mientras la sesión no se pare y tenga su bloqueo (ADR-0030 §2).
      ...(input.rawWriteRetry === true
        ? {
            rawWrites: new RawWriteRetry({
              alert: (payload) => {
                this.#alert(payload);
              },
              canWait: () => !this.#stopped && this.#failure === null && this.#lock?.held === true,
              now: input.now,
              scheduler: input.scheduler,
            }),
          }
        : {}),
      // La conexión anterior, desde el último punto de control válido (ADR-0017 §4).
      readPreviousConnection: (current) => readPreviousConnection(current, lookup),
      registry: input.registry,
      // Siempre con el bloqueo vigente: después de perderlo, la sesión toma otro antes de escribir.
      reopenLog: () => input.openLog(this.#heldLock()),
      sink: {
        invalidFrame: (item) => {
          input.sink.invalidFrame(item);
        },
        nonTickFrame: (item) => {
          input.sink.nonTickFrame?.(item);
        },
        tick: (tick) => {
          this.#firstTickAt ??= Date.parse(input.now());
          this.#armDeadline();
          this.#armInterrupt();
          if (tick.symbol === preparation.symbol) {
            this.#raiseWatermark(tick.event_time_utc);
          }
          input.sink.tick(tick);
          // Ya durable: si es posterior al high-watermark del hueco, la sesión vuelve a derivar.
          this.#watch?.onTick(tick);
          // Y la conexión está suscrita: los huecos sin resolver se pueden reintentar.
          this.#retry?.onTick(tick.symbol);
        },
      },
    });
    this.#ingestor = ingestor;
    if (input.writeLiveCheckpoints === true) {
      this.#checkpoints = new LiveCheckpointWriter({
        alert: (payload) => {
          this.#alert(payload);
        },
        // El log vigente del ingestor: también el que reabrió con un bloqueo nuevo.
        log: () => ingestor.log,
        lookup,
        now: input.now,
        onFailure: (failure) => {
          this.#onCheckpointFailure(failure);
        },
        profile: preparation.profile,
        symbol: preparation.symbol,
      });
    }
    if (startup.oldest_utc !== null) {
      this.#armRetention(startup.oldest_utc);
    }
    const stored = await this.#storeSourceSchema(preparation);
    if (stored !== null) {
      return stored;
    }
    // Antes de la primera conexión, los puntos de control que falten (ADR-0017 §6).
    await this.#checkpoints?.rebuild();
    for (;;) {
      if (this.#failure !== null) {
        return failureEnd(this.#failure);
      }
      if (this.#stopped) {
        return COMPLETED;
      }
      if (this.#lock?.held !== true) {
        // Antes de reconectar, un bloqueo nuevo (ADR-0015 §3, «Bloqueo»).
        const retaken = await this.#takeLock();
        if (retaken !== null) {
          return retaken;
        }
        // El log abierto escribe con el bloqueo anterior, y otro proceso pudo escribir mientras
        // tanto: la reparación del intento lo reabre y relee la conexión anterior.
        ingestor.markLogStale();
        continue;
      }
      const end = await this.#connect(ingestor, preparation);
      if (end !== null) {
        return end;
      }
      if (!(await this.#backoff())) {
        return COMPLETED;
      }
    }
  }

  /**
   * Toma el bloqueo, abre el log con él, lee el cursor si tiene `status` y comprueba el log antes de
   * conectar, desde su último punto de control válido (`checkLogSinceCheckpoint`, ADR-0015 §5 y
   * ADR-0017 §4). Si un almacén del log o el del cursor no responde, espera y lo intenta otra vez,
   * con un bloqueo nuevo si mientras tanto se perdió. Si el contenido del log no pasa sus
   * comprobaciones, el fin es `log_not_derivable`.
   */
  async #openLog(
    lookup: LiveCheckpointLookup,
  ): Promise<
    { readonly end: SessionEnd } | { readonly log: SourceEventLog; readonly startup: StartupLog }
  > {
    for (;;) {
      // También una parada durante la carga de los esquemas, que no se corta: termina al acabar.
      if (this.#stopped) {
        return { end: COMPLETED };
      }
      if (this.#lock?.held !== true) {
        const taken = await this.#takeLock();
        if (taken !== null) {
          return { end: taken };
        }
        // El latido de arranque, con el primer bloqueo (ADR-0015 §6).
        this.#startHeartbeats();
        continue;
      }
      let log: SourceEventLog;
      try {
        log = await this.#input.openLog(this.#heldLock());
      } catch (error) {
        const end = await this.#onStartupReadFailure(error);
        if (end !== null) {
          return { end };
        }
        continue;
      }
      const { status } = this.#input;
      let cursors: StoredCursors | null = null;
      if (status !== undefined) {
        try {
          cursors = await readCursors(status, lookup);
        } catch (error) {
          // Cualquier rechazo cuenta como un almacén que no responde: la interfaz del almacén no
          // separa ese caso del de una fila que no pasa sus comprobaciones. El motivo sale saneado:
          // el mensaje de PostgreSQL puede llevar el host o el rol.
          this.#alert({ event: 'ingestion_status_unavailable', reason: failureReason(error) });
          if (!(await this.#backoff())) {
            return { end: COMPLETED };
          }
          continue;
        }
      }
      let checked: StartupCheck;
      try {
        checked = await checkLogSinceCheckpoint(log, lookup, {
          cursors,
          // Se lee al comprobar la retención, después de leer el log (ADR-0015 §7).
          now: () => this.#input.now(),
          retentionMs: this.#input.retentionMs,
        });
      } catch (error) {
        const end = await this.#onStartupReadFailure(error);
        if (end !== null) {
          return { end };
        }
        continue;
      }
      return checked.status === 'failed'
        ? { end: failed(checked.reason, checked.detail) }
        : { log, startup: checked.startup };
    }
  }

  /**
   * Un rechazo al abrir o leer el log en el arranque: con `LogIntegrityError`, el log no se puede
   * derivar, y ese es el fin. Con `LogReadError`, un almacén no respondió: avisa con
   * `source_log_unavailable` y espera, y da `null` para intentarlo otra vez, o `completed` si la
   * parada no deja empezar la espera. Cualquier otro error es de programación y se relanza.
   */
  async #onStartupReadFailure(error: unknown): Promise<SessionEnd | null> {
    if (error instanceof LogIntegrityError) {
      return notDerivable(error);
    }
    if (!(error instanceof LogReadError)) {
      throw error;
    }
    this.#alert({ event: 'source_log_unavailable', reason: error.reason });
    return (await this.#backoff()) ? null : COMPLETED;
  }

  /**
   * Toma un bloqueo nuevo, después de soltar el anterior si lo había: devuelve `null` cuando lo
   * tiene, o el fin `failed` con `source_lock_taken` si lo tiene otro proceso. Si PostgreSQL no
   * responde (`SourceLockUnavailableError`), o si el bloqueo que recibe ya no está tomado, y entonces
   * lo suelta, avisa con `source_lock_unavailable` y su motivo, espera y lo intenta otra vez
   * (ADR-0015 §3, «Bloqueo»). Cualquier otro rechazo de `acquire` es de programación y se relanza.
   * Tras la parada, el fin es `completed` y no toma otro; si el punto de control del estado vivo ya
   * no puede seguir, el de ese fallo. Quien la llama vuelve a mirar la parada antes de seguir: un
   * bloqueo tomado mientras llegaba la parada lo suelta el cierre de la sesión.
   */
  async #takeLock(): Promise<SessionEnd | null> {
    await this.#releaseLock();
    for (;;) {
      // Si el punto de control ya no puede seguir, la sesión termina con su motivo, sin otro
      // bloqueo (ADR-0017 §5).
      if (this.#failure !== null) {
        return failureEnd(this.#failure);
      }
      // Una parada mientras se soltaba el bloqueo anterior: no se toma otro.
      if (this.#stopped) {
        return COMPLETED;
      }
      let lock: SessionLock | null;
      try {
        lock = await this.#input.lock.acquire();
      } catch (error) {
        if (!(error instanceof SourceLockUnavailableError)) {
          throw error;
        }
        this.#alert({ event: 'source_lock_unavailable', reason: error.reason });
        if (!(await this.#backoff())) {
          return COMPLETED;
        }
        continue;
      }
      if (lock === null) {
        return failed('source_lock_taken');
      }
      if (!lock.held) {
        // Perdido antes de usarlo: tomar otro enseguida volvería a tomar y soltar sin esperar.
        await lock.release();
        this.#alert({ event: 'source_lock_unavailable', reason: LOCK_LOST });
        if (!(await this.#backoff())) {
          return COMPLETED;
        }
        continue;
      }
      this.#lock = lock;
      return null;
    }
  }

  /**
   * Guarda el esquema de fuente en `schemaObjects` antes de la primera conexión (ADR-0015 §7): los
   * bytes de la entrada que la carga ya comprobó contra su SHA-256 fijado, con la clave de ese
   * SHA-256. Si la escritura verificada falla porque la clave ya tiene otros bytes, devuelve el fin
   * `failed` con `source_schema_mismatch` (ADR-0015 §5); si falla de otra forma, porque el almacén no
   * responde, avisa con `source_schema_unavailable` y el motivo saneado, espera como entre intentos
   * y lo vuelve a intentar. Devuelve `null` cuando queda guardado, o sin `schemaObjects`, y el fin
   * `completed` si llega la parada.
   */
  async #storeSourceSchema(preparation: DerivPreparation): Promise<SessionEnd | null> {
    const objects = this.#input.schemaObjects;
    if (objects === undefined) {
      return null;
    }
    const pinned = (this.#input.expected ?? DERIV_SCHEMA_RELEASE).entries_sha256[
      SOURCE_SCHEMA_ENTRY
    ];
    const { bytes } = preparation.schemas.schema('ticks', 'response');
    for (;;) {
      if (this.#stopped) {
        return COMPLETED;
      }
      try {
        await writeVerified(objects, contentKey(pinned), bytes, 'application/json');
        return null;
      } catch (error) {
        if (holdsOtherBytes(error)) {
          return failed(SOURCE_SCHEMA_MISMATCH);
        }
        this.#alert({ event: 'source_schema_unavailable', reason: failureReason(error) });
        if (!(await this.#backoff())) {
          return COMPLETED;
        }
      }
    }
  }

  /** Alerta saneada, en stderr por defecto. */
  #alert(payload: Parameters<OperationalAlert>[0]): void {
    (this.#input.alert ?? stderrAlert)(payload);
  }

  /** El bloqueo vigente; la sesión solo abre el log después de tomarlo. */
  #heldLock(): SessionLock {
    if (this.#lock === null) {
      throw new TypeError('La sesión abre el log sin bloqueo.');
    }
    return this.#lock;
  }

  /**
   * Un intento y su conexión, entre el latido `connecting`, al empezarlo, y el `disconnected`
   * (ADR-0015 §6): lo escribe el `ConnectionClosed` durable de la conexión (`#onDurable`) o, si su
   * cierre nunca quedó durable o no llegó a abrirse, el final del intento, de cualquier forma.
   * Devuelve el fin de la sesión según cómo terminó la conexión (ADR-0015 §3), o `null` para esperar
   * y reconectar: no conectó, o la conexión terminó `disconnected` o `paused`.
   */
  async #connect(
    ingestor: RawFirstIngestor,
    preparation: DerivPreparation,
  ): Promise<SessionEnd | null> {
    this.#setConnectionState('connecting');
    try {
      return await this.#runAttempt(ingestor, preparation);
    } finally {
      this.#connectedId = null;
      if (this.#connectionState !== 'disconnected') {
        this.#setConnectionState('disconnected');
      }
    }
  }

  /** Si la conexión del intento en curso tuvo un tick durable: lo anota la sesión al recibirlo. */
  #tickedInAttempt(): boolean {
    return this.#firstTickAt !== null;
  }

  /** El intento de `#connect`. */
  async #runAttempt(
    ingestor: RawFirstIngestor,
    preparation: DerivPreparation,
  ): Promise<SessionEnd | null> {
    const input = this.#input;
    this.#firstTickAt = null;
    const abort = new AbortController();
    this.#abort = abort;
    let attempt: DerivAttempt;
    try {
      // Sin `durationMs`: el cierre previsto es de toda la sesión, nunca de cada conexión por su
      // cuenta (ADR-0015 §4 y §9).
      // El socket del corte del log anterior, en el primer intento de la sesión (ADR-0031 §5).
      const adopt = input.handover?.take() ?? null;
      attempt = await startDerivAttempt({
        ...(adopt === null ? {} : { adopt }),
        ...(input.alert === undefined ? {} : { alert: input.alert }),
        catalog: input.catalog,
        connect: input.connect,
        ingestor,
        nextId: input.nextId,
        now: input.now,
        preparation,
        requestedResponses: input.requestedResponses,
        scheduler: input.scheduler,
        serverTime: input.serverTime,
        signal: abort.signal,
      });
    } catch (error) {
      return integrityEnd(error);
    } finally {
      this.#abort = null;
    }
    if (attempt.status === 'not_connected') {
      // Sin socket: el cierre reparado no quedó durable o un almacén no respondió, y se espera; o
      // llegó la parada, y la espera no empieza; o el punto de control del cierre que rotó la
      // reparación no pudo seguir, y la sesión termina.
      return this.#failure === null ? null : failureEnd(this.#failure);
    }
    const { connection } = attempt;
    this.#connection = connection;
    if (this.#stopped || this.#failure !== null) {
      // Una parada o un fallo que llegaron mientras se creaba la conexión, antes de verla aquí.
      connection.stop();
    } else {
      this.#watchGap(connection, ingestor, preparation);
    }
    let result: DerivConnectionResult;
    try {
      result = await attempt.result;
    } catch (error) {
      return integrityEnd(error);
    } finally {
      this.#connection = null;
      // Con la conexión terminada, la recuperación pendiente la pide la siguiente (ADR-0015 §4), y
      // también el reintento que tocaba (ADR-0029 §2).
      this.#watch?.cancel();
      this.#watch = null;
      this.#retry?.cancel();
      this.#retry = null;
    }
    this.#connections.push({
      closure: result.closure,
      connection_id: result.connection_id,
      end: result.end,
    });
    this.#last = result;
    const failure = this.#failure;
    if (failure !== null) {
      return failureEnd(failure);
    }
    const { end } = result;
    if (end.status === 'completed') {
      return COMPLETED;
    }
    if (end.status === 'failed') {
      return failed(end.reason, end.detail);
    }
    if (this.#finishAsked) {
      // Después del cierre previsto, como después de la parada, no se reconecta aunque la conexión se
      // perdiera antes de responder `forget_all`: la conexión nueva tendría que recuperar el hueco de
      // esta pérdida, y después de `finish` no empieza ninguna recuperación. La ejecución siguiente lo
      // recupera.
      return COMPLETED;
    }
    if (end.status === 'disconnected' && end.reason === MARKET_CLOSED) {
      // La espera siguiente es la del mercado cerrado, sin contar como un intento (ADR-0021 §2).
      this.#marketClosed = end.detail;
      return null;
    }
    if (this.#tickedInAttempt()) {
      // Con un tick, el mercado abrió: la próxima vez que cierre se espera otra vez a su apertura.
      this.#waitedForOpening = false;
      this.#closedWaits = 0;
    }
    // `disconnected` o `paused`: se espera y se reconecta. Después de la parada, la espera no empieza,
    // aunque la conexión no terminara con el cierre pedido.
    if (this.#wasSteady()) {
      this.#attempt = 1;
    }
    return null;
  }

  /**
   * Vigila durante la conexión el hueco pendiente del símbolo y pide su historia por ella, una vez
   * como mucho (ADR-0015 §4, «Cuándo»; ver `GapWatch`). Lee el estado vivo del log del ingestor de
   * la sesión, ya con el cierre reparado del intento, desde su último punto de control válido y con
   * el perfil de medición (`readLiveState`, ADR-0017 §4); cada lectura sube también el
   * high-watermark del cursor. Cada recuperación pedida entra en el resultado de la sesión. Cuando
   * ya no queda recuperación pendiente en la conexión, reintenta por ella los huecos sin resolver
   * del log, con la agenda de la sesión (ADR-0029 §2; ver `GapRetry`). Los reintentos no entran en
   * el resultado: lo que dejan está en el log y, si no resuelven su hueco, en una alerta.
   */
  #watchGap(
    connection: DerivConnection,
    ingestor: RawFirstIngestor,
    preparation: DerivPreparation,
  ): void {
    const lookup = this.#lookup;
    if (lookup === null) {
      throw new TypeError('La vigilancia del hueco necesita la búsqueda de puntos de control.');
    }
    const read = () =>
      ingestor.readLog(async (log) => {
        const view = liveDerivationView(await readLiveState(log, lookup));
        // Todo lo leído es durable, también un tick que el log adoptó al reabrirse, que no pasó
        // por el sink: el high-watermark del cursor sale también del log (ADR-0015 §3).
        this.#raiseWatermark(liveWatermark(view, preparation.symbol));
        return view;
      });
    const retry: GapRetry = new GapRetry({
      agenda: this.#retryAgenda,
      alert: (payload) => {
        this.#alert(payload);
      },
      now: this.#input.now,
      onFailure: (failure) => {
        this.#onRetryFailure(retry, failure);
      },
      quotes: (target) =>
        ingestor.readLog((log) => readBoundaryQuotes(log, lookup.profile, target)),
      read,
      retry: (request) => connection.retryHistory(request),
      scheduler: this.#input.scheduler,
      symbol: preparation.symbol,
    });
    this.#retry = retry;
    const watch: GapWatch = new GapWatch({
      alert: (payload) => {
        this.#alert(payload);
      },
      onFailure: (failure) => {
        this.#onWatchFailure(watch, failure);
      },
      onSettled: () => {
        this.#onSettled(watch);
        // Sin recuperación pendiente en la conexión, los huecos sin resolver se reintentan
        // (ADR-0029 §2).
        retry.onWatchSettled();
      },
      read,
      recover: (request) => {
        const outcome = connection.recoverHistory(request);
        this.#recoveries.push(outcome);
        return outcome;
      },
      scheduler: this.#input.scheduler,
      symbol: preparation.symbol,
    });
    this.#watch = watch;
    watch.start();
  }

  /**
   * El reintento de los huecos no puede seguir: como la vigilancia del hueco, para la conexión, y la
   * sesión termina cuando esa conexión termine (`#onWatchFailure`).
   */
  #onRetryFailure(retry: GapRetry, failure: GapWatchFailure): void {
    if (this.#retry !== retry) {
      return;
    }
    this.#failure ??= failure;
    this.#stopConnection();
  }

  /**
   * La vigilancia del hueco no puede seguir: para la conexión, y la sesión termina cuando esa
   * conexión termine, con `log_not_derivable` si el log no se puede derivar (ADR-0015 §2) o
   * rechazándose con el error de programación.
   */
  #onWatchFailure(watch: GapWatch, failure: GapWatchFailure): void {
    if (this.#watch !== watch) {
      return;
    }
    this.#failure ??= failure;
    this.#stopConnection();
  }

  /**
   * El punto de control del estado vivo no puede seguir (ADR-0017 §5): para la conexión en curso, y
   * la sesión termina cuando esa conexión termine, con `log_not_derivable` o `checkpoint_conflict`,
   * o rechazándose con el error de programación. Sin conexión, corta la espera o aborta el intento
   * que todavía no conectó, y la sesión termina antes de conectar otra vez.
   */
  #onCheckpointFailure(failure: LiveCheckpointFailure): void {
    this.#failure ??= failure;
    this.#cancelWait?.();
    this.#abort?.abort();
    this.#stopConnection();
  }

  /**
   * Para la conexión en curso, y la escritura del log que espera para repetirse, si la hay: la
   * sesión se para o va a terminar, así que ya no espera (ADR-0030 §2).
   */
  #stopConnection(): void {
    this.#connection?.stop();
    this.#ingestor?.endWait();
  }

  /** Ya no queda recuperación pendiente en la conexión: si el plazo pasó, pide el cierre previsto. */
  #onSettled(watch: GapWatch): void {
    if (this.#due && this.#watch === watch) {
      this.#finish();
    }
  }

  /**
   * Pide el cierre previsto a la conexión en curso; desde entonces la sesión ya no reconecta. Si
   * esa conexión ya había decidido otro cierre, `finish` no hace nada: la sesión la trata como
   * cualquier cierre no pedido, reconecta y pide el cierre previsto a la conexión siguiente cuando
   * termina su recuperación (`#onSettled`).
   */
  #finish(): void {
    if (this.#connection?.finish() === true) {
      this.#finishAsked = true;
    }
  }

  /**
   * El primer tick durable de la sesión pone en marcha el plazo del cierre previsto: `durationMs`
   * después (ADR-0015 §4 y §9). Es el mismo instante desde el que cuenta el corte del smoke, así que
   * un corte menor que la duración llega siempre antes del plazo.
   */
  #armDeadline(): void {
    const { durationMs } = this.#input;
    if (durationMs === undefined || this.#deadlineArmed || this.#stopped) {
      return;
    }
    this.#deadlineArmed = true;
    this.#cancelDeadline = this.#input.scheduler.schedule(durationMs, () => {
      this.#cancelDeadline = null;
      this.#onDeadline();
    });
  }

  /**
   * El plazo del cierre previsto (ADR-0015 §4 y §9): pide `finish` a la conexión en curso, salvo que
   * quede una recuperación pendiente, porque la sesión reconecta tras un cierre no pedido o porque en
   * la conexión en curso se espera el primer tick posterior al cierre, se esperan los 2000 ms o la
   * recuperación corre. Entonces lo pide en cuanto esa recuperación termine (`#onSettled`), también
   * en la conexión siguiente si esta se pierde antes. Espera como mucho 300 000 ms desde el plazo:
   * después, para la sesión, que abandona la recuperación. Después de `finish`, la sesión termina
   * cuando termina esa conexión (`#connect`).
   */
  #onDeadline(): void {
    if (this.#stopped) {
      return;
    }
    this.#due = true;
    this.#cancelBound = this.#input.scheduler.schedule(PLANNED_CLOSE_BOUND_MS, () => {
      this.#cancelBound = null;
      this.stop();
    });
    if (this.#watch?.pending === false) {
      this.#finish();
    }
  }

  /**
   * El primer tick durable de la sesión pone en marcha el corte del smoke de reconexión:
   * `interruptAfterMs` después, una sola vez (ADR-0015 §9). Al cumplirse corta la conexión en
   * curso, si la hay y el plazo del cierre previsto no se cumplió: el corte es para antes de ese
   * cierre.
   */
  #armInterrupt(): void {
    const { interruptAfterMs } = this.#input;
    if (interruptAfterMs === undefined || this.#interruptArmed || this.#stopped) {
      return;
    }
    this.#interruptArmed = true;
    this.#cancelInterrupt = this.#input.scheduler.schedule(interruptAfterMs, () => {
      this.#cancelInterrupt = null;
      if (!this.#due) {
        this.#connection?.interrupt(SMOKE_INTERRUPT_REASON);
      }
    });
  }

  /**
   * Un source event que el ingestor de la sesión acaba de hacer durable. Su conexión es la del
   * cursor. Con un log vacío al arrancar, el primero pone en marcha la retención, desde el evento
   * durable más antiguo del log: puede ser uno que el log adoptó al reabrirse, que no pasó por aquí.
   * Un `ConnectionOpened` cambia el latido a `connected`; el `ConnectionClosed` de esa conexión, a
   * `disconnected`, aunque el socket todavía no termine de cerrarse; y cualquier `ConnectionClosed`,
   * también uno reparado, escribe el cursor (ADR-0015 §6 y §7).
   */
  #onDurable(event: SourceEvent): void {
    this.#lastConnectionId = event.connection_id;
    if (this.#input.retentionMs !== undefined && !this.#retentionArmed) {
      const eventTime = sourceEventTime(event);
      const first = this.#ingestor?.log.firstEventTimeUtc ?? eventTime;
      this.#armRetention(first < eventTime ? first : eventTime);
    }
    if (event.kind === 'connection_opened') {
      this.#connectedId = event.connection_id;
      this.#setConnectionState('connected');
    } else if (event.kind === 'connection_closed') {
      if (event.connection_id === this.#connectedId) {
        this.#connectedId = null;
        this.#setConnectionState('disconnected');
      }
      this.#persistCursor();
    }
  }

  /** Sube el high-watermark del cursor a `eventTimeUtc`, si es posterior; nunca lo baja. */
  #raiseWatermark(eventTimeUtc: string | null): void {
    if (
      eventTimeUtc !== null &&
      (this.#highWatermark === null || eventTimeUtc > this.#highWatermark)
    ) {
      this.#highWatermark = eventTimeUtc;
    }
  }

  /**
   * El cursor del símbolo con el estado durable (ADR-0015 §6): la conexión del último evento
   * durable; el segmento abierto, los eventos, el último evento y el último raw del log del
   * ingestor, que tras reabrirse incluye los eventos que adoptó; el high-watermark del símbolo; y la
   * hora. `null` mientras el log no tenga ningún evento.
   */
  #cursor(): IngestionCursor | null {
    const log = this.#ingestor?.log;
    const connectionId = this.#lastConnectionId;
    const preparation = this.#preparation;
    const lastEventId = log?.lastEventId ?? null;
    if (
      log === undefined ||
      lastEventId === null ||
      connectionId === null ||
      preparation === null
    ) {
      return null;
    }
    return {
      active_segment_index: log.openSegmentIndex,
      connection_id: connectionId,
      high_watermark_event_time_utc: this.#highWatermark,
      last_durable_observation_id: log.lastRawObservationId,
      last_durable_source_event_id: lastEventId,
      schema_version: INGESTION_CURSOR_SCHEMA_VERSION,
      source: log.source,
      source_event_count: log.totalEventCount,
      symbol: preparation.symbol,
      updated_at_utc: this.#input.now(),
    };
  }

  /**
   * Escribe el cursor, si hay almacén y el log ya tiene un evento. Nunca sin el bloqueo vigente
   * tomado: como el latido, lo mira justo antes de escribir, detrás de las escrituras anteriores.
   * Después de perderlo, otro proceso puede tomarlo y escribir sus cursores, y uno de esta sesión que
   * llegara después volvería atrás el último. Un cursor que no se escribe no hace falta: el arranque
   * siguiente deriva el estado del log, y un cursor que va por detrás del log es válido.
   */
  #persistCursor(): void {
    const { status } = this.#input;
    const lock = this.#lock;
    if (status === undefined || lock === null) {
      return;
    }
    const cursor = this.#cursor();
    if (cursor !== null) {
      this.#writeStatus(() => (lock.held ? status.appendCursor(cursor) : Promise.resolve()));
    }
  }

  /**
   * El latido de arranque y, desde él, uno cada 15 000 ms hasta el final de la sesión (ADR-0015
   * §6). Solo la primera vez, con `status` y un bloqueo que expone su `backendPid`.
   */
  #startHeartbeats(): void {
    if (
      this.#heartbeatsStarted ||
      this.#input.status === undefined ||
      this.#lock?.backendPid === undefined
    ) {
      return;
    }
    this.#heartbeatsStarted = true;
    this.#writeHeartbeat();
    const next = (): void => {
      this.#cancelHeartbeat = this.#input.scheduler.schedule(
        INGESTION_HEARTBEAT_INTERVAL_MS,
        () => {
          this.#writeHeartbeat();
          next();
        },
      );
    };
    next();
  }

  /** Un cambio del estado de la conexión, con su latido (ADR-0015 §6). */
  #setConnectionState(state: IngestionHeartbeat['connection_state']): void {
    this.#connectionState = state;
    this.#writeHeartbeat();
  }

  /**
   * Escribe el latido: la fuente, la ejecución, la hora, el PID del bloqueo, el estado de la
   * conexión y el backlog de la cola de la conexión en curso, o 0 sin ella (ADR-0015 §6). Nunca sin
   * ese bloqueo tomado: lo mira justo antes de escribir, detrás de las escrituras anteriores, así que
   * tampoco si se pierde mientras espera. Un bloqueo perdido no vuelve a estar tomado.
   */
  #writeHeartbeat(): void {
    const { status } = this.#input;
    const lock = this.#lock;
    const pid = lock?.backendPid;
    const source = this.#preparation?.profile.source;
    if (
      status === undefined ||
      this.#runId === null ||
      source === undefined ||
      lock === null ||
      pid === undefined
    ) {
      return;
    }
    const heartbeat: IngestionHeartbeat = {
      backlog_bytes: this.#connection?.backlogBytes ?? 0,
      backlog_count: this.#connection?.backlogCount ?? 0,
      connection_state: this.#connectionState,
      heartbeat_id: this.#input.nextId(),
      observed_at_utc: this.#input.now(),
      pg_backend_pid: pid,
      run_id: this.#runId,
      source,
    };
    this.#writeStatus(() => (lock.held ? status.appendHeartbeat(heartbeat) : Promise.resolve()));
  }

  /**
   * Encadena una escritura del cursor o del latido detrás de las anteriores, para que se guarden en
   * orden. Un fallo no detiene la ingesta, porque no es la durabilidad de los datos: deja la alerta
   * `ingestion_status_unavailable` con el motivo saneado, nunca el mensaje, que en PostgreSQL puede
   * llevar texto del servidor (ADR-0015 §6).
   */
  #writeStatus(write: () => Promise<unknown>): void {
    this.#statusWrites = this.#statusWrites.then(write).then(
      () => undefined,
      (error: unknown) => {
        this.#alert({ event: 'ingestion_status_unavailable', reason: failureReason(error) });
      },
    );
  }

  /** Al terminar: cancela el latido periódico y espera a las escrituras pendientes. */
  async #settleStatus(): Promise<void> {
    this.#cancelHeartbeat?.();
    this.#cancelHeartbeat = null;
    await this.#statusWrites;
  }

  /**
   * Pone en marcha la parada por retención, una sola vez (ADR-0015 §7): cuando el reloj llega a la
   * hora del evento durable más antiguo del log (`oldestUtc`) más `retentionMs`, la sesión para como
   * con `stop` y su resultado lo dice (`stopped_for_retention`). Espera en tramos de 60 000 ms como
   * mucho y vuelve a mirar el reloj después de cada uno. Sin `retentionMs` o tras la parada, no hace
   * nada.
   */
  #armRetention(oldestUtc: string): void {
    const { retentionMs } = this.#input;
    if (retentionMs === undefined || this.#retentionArmed || this.#stopped) {
      return;
    }
    this.#retentionArmed = true;
    const due = Date.parse(oldestUtc) + retentionMs;
    const step = (): void => {
      this.#cancelRetention = null;
      const wait = due - Date.parse(this.#input.now());
      if (wait <= 0) {
        this.#stoppedForRetention = true;
        this.stop();
        return;
      }
      this.#cancelRetention = this.#input.scheduler.schedule(
        Math.min(wait, RETENTION_STEP_MS),
        step,
      );
    };
    step();
  }

  /** Cancela los temporizadores de la sesión: el plazo, su tope, el corte del smoke y la retención. */
  #cancelTimers(): void {
    this.#cancelDeadline?.();
    this.#cancelDeadline = null;
    this.#cancelBound?.();
    this.#cancelBound = null;
    this.#cancelInterrupt?.();
    this.#cancelInterrupt = null;
    this.#cancelRetention?.();
    this.#cancelRetention = null;
  }

  /**
   * La conexión que acaba de terminar tuvo ticks durables durante 60 000 ms seguidos, desde el
   * primero hasta su fin: el contador de intentos vuelve a 1 (ADR-0015 §3, «Espera»).
   */
  #wasSteady(): boolean {
    const first = this.#firstTickAt;
    return first !== null && Date.parse(this.#input.now()) - first >= STEADY_CONNECTION_MS;
  }

  /**
   * Espera antes del intento siguiente (ADR-0015 §3, «Espera») y la anota en el resultado. Devuelve
   * `false` si llegó la parada, antes o durante la espera, que entonces se corta.
   */
  async #backoff(): Promise<boolean> {
    if (this.#stopped) {
      return false;
    }
    const closed = this.#marketClosed;
    this.#marketClosed = undefined;
    let delay: number;
    if (closed === undefined) {
      delay = backoffDelay(this.#attempt, this.#input.random());
      this.#attempt += 1;
    } else {
      delay = this.#marketClosedDelay(closed);
      this.#alert({ event: MARKET_CLOSED, opens_at_utc: closed, wait_ms: String(delay) });
    }
    this.#waits.push(delay);
    await new Promise<void>((resolve) => {
      const cancel = this.#input.scheduler.schedule(delay, resolve);
      this.#cancelWait = () => {
        cancel();
        resolve();
      };
    });
    this.#cancelWait = null;
    return !this.#stopped;
  }

  /**
   * La espera con el mercado cerrado (ADR-0021 §2): hasta la hora de apertura que trajo Deriv, la
   * primera vez desde el último tick; si no la trae, si ya pasó o si a esa hora sigue cerrado, la
   * creciente, de `MARKET_CLOSED_FIRST_WAIT_MS` a `MARKET_CLOSED_MAX_WAIT_MS`.
   */
  #marketClosedDelay(opensAt: string | null): number {
    const left = opensAt === null ? 0 : Date.parse(opensAt) - Date.parse(this.#input.now());
    if (!this.#waitedForOpening && left > 0) {
      this.#waitedForOpening = true;
      return left;
    }
    this.#closedWaits += 1;
    return Math.min(
      MARKET_CLOSED_MAX_WAIT_MS,
      MARKET_CLOSED_FIRST_WAIT_MS * 2 ** (this.#closedWaits - 1),
    );
  }

  async #releaseLock(): Promise<void> {
    const lock = this.#lock;
    this.#lock = null;
    if (lock !== null) {
      await (this.#input.releaseLock ?? ((held: SessionLock) => held.release()))(lock);
    }
  }
}

/**
 * La sesión de ingesta de Deriv (ADR-0015 §3, §4 y §5). Prepara los esquemas una vez, toma el
 * bloqueo de la fuente, abre el log con él y lo comprueba, y sigue una conexión por intento con un
 * solo `RawFirstIngestor`: tras una conexión que se pierde o se pausa, o un intento que no conecta,
 * espera y lo intenta otra vez, con un bloqueo nuevo si perdió el suyo. En cada conexión pide la
 * historia del hueco pendiente, 2000 ms después del primer tick durable posterior al cierre. Termina
 * con la parada, la retención (`retentionMs`, ADR-0015 §7) o el cierre previsto por `durationMs`
 * (`completed`), o cuando no puede seguir sin intervención (`failed`). Con `interruptAfterMs`, corta
 * una vez su conexión, como el smoke de reconexión (ADR-0015 §9). Con `status`, comprueba el log
 * contra el cursor al arrancar y escribe el cursor y el latido (ADR-0015 §5 y §6). Al terminar
 * cierra el segmento abierto, si el log está sano y el bloqueo sigue tomado, escribe el cursor una
 * última vez, espera a las escrituras pendientes y suelta el bloqueo. Un `durationMs`, un
 * `interruptAfterMs` o un `retentionMs` que no es un entero positivo de milisegundos es un error de
 * programación: lanza `TypeError` sin empezar nada.
 */
export function startDerivSession(input: DerivSessionInput): DerivSession {
  if (input.durationMs !== undefined) {
    assertDuration(input.durationMs);
  }
  const { interruptAfterMs, retentionMs } = input;
  if (
    interruptAfterMs !== undefined &&
    !(Number.isSafeInteger(interruptAfterMs) && interruptAfterMs > 0)
  ) {
    throw new TypeError('interruptAfterMs debe ser un entero positivo de milisegundos.');
  }
  if (retentionMs !== undefined && !(Number.isSafeInteger(retentionMs) && retentionMs > 0)) {
    throw new TypeError('retentionMs debe ser un entero positivo de milisegundos.');
  }
  const run = new SessionRun(input);
  return {
    done: run.done,
    cut: () => {
      run.cut();
    },
    liveView: () => run.liveView(),
    running: () => run.running(),
    stop: () => {
      run.stop();
    },
  };
}
