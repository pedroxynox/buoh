import type { LiveDerivationView, PipelineProfile } from '@buoh/domain';
import { normalizeRawFrame } from '@buoh/domain';

import type { OperationalAlert } from '../operational/registry.js';
import {
  LogIntegrityError,
  LogReadError,
  type SourceEventLog,
} from '../source-log/source-event-log.js';
import type { GapWatchFailure } from './gap-watch.js';
import type {
  HistoryRecoveryReason,
  HistoryRecoveryRequest,
  HistoryRetryOutcome,
} from './history-recovery.js';
import type { Scheduler } from './ports.js';

// El reintento de los huecos que quedaron sin resolver (ADR-0029): la agenda de §2, los extremos de
// §3 y quien los pide por cada conexión suscrita. Lo que se persiste lo decide `retryHistory` (§4).

/** Los primeros reintentos, desde la incidencia de apertura: a los 5, 15, 60 y 180 minutos (§2). */
export const HISTORY_RETRY_FIRST_OFFSETS_MS = [300_000, 900_000, 3_600_000, 10_800_000] as const;
/** Después, uno cada 360 minutos, hasta el corte del log (§2). */
export const HISTORY_RETRY_INTERVAL_MS = 21_600_000;
/** El último de los primeros reintentos: 180 minutos. */
const LAST_FIRST_OFFSET_MS = HISTORY_RETRY_FIRST_OFFSETS_MS[3];

/**
 * Los motivos que se reintentan: los que ADR-0015 §4 ya reintenta (§1). Los demás dependen de lo
 * que Deriv guarda, y la misma petición daría la misma respuesta.
 */
export const RETRIED_GAP_REASONS: ReadonlySet<string> = new Set<HistoryRecoveryReason>([
  'history_boundary_missing',
  'history_error_response',
  'history_timeout',
]);

/** La hora, en ms desde la época, del reintento número `slot`, desde 1. */
export function retrySlotAt(openedAtMs: number, slot: number): number {
  if (!Number.isSafeInteger(slot) || slot < 1) {
    throw new TypeError(`El reintento ${String(slot)} no existe: se cuentan desde 1.`);
  }
  const first: readonly number[] = HISTORY_RETRY_FIRST_OFFSETS_MS;
  const fixed = first[slot - 1];
  if (fixed !== undefined) {
    return openedAtMs + fixed;
  }
  return openedAtMs + LAST_FIRST_OFFSET_MS + (slot - first.length) * HISTORY_RETRY_INTERVAL_MS;
}

/** El último reintento cuya hora ya llegó en `nowMs`, o 0 si todavía ninguno. */
export function dueSlot(openedAtMs: number, nowMs: number): number {
  const elapsed = nowMs - openedAtMs;
  const first = HISTORY_RETRY_FIRST_OFFSETS_MS;
  const passed = first.filter((offset) => elapsed >= offset).length;
  if (passed < first.length) {
    return passed;
  }
  return first.length + Math.floor((elapsed - LAST_FIRST_OFFSET_MS) / HISTORY_RETRY_INTERVAL_MS);
}

/** Un hueco abierto del log que se reintenta (§1 y §3). */
export interface GapRetryTarget {
  /** Los dos frames que cita la incidencia de apertura, en `related_refs`. */
  readonly boundary_refs: readonly [string, string];
  readonly condition_key: string;
  /** `from_event_time_utc` de la evidencia de la incidencia: el de la petición. */
  readonly from_event_time_utc: string;
  /** `observed_at_utc` de la incidencia de apertura, en ms: desde ahí cuenta la agenda. */
  readonly opened_at_ms: number;
  readonly symbol: string;
  /** `to_event_time_utc` de la evidencia: el de la petición. */
  readonly to_event_time_utc: string;
}

/**
 * Los huecos del símbolo que se reintentan, de las condiciones abiertas del estado vivo (§1): una
 * `event_gap_unresolved` cuya incidencia de apertura tiene un motivo de `RETRIED_GAP_REASONS` y
 * cita los dos frames de sus extremos. En orden de apertura y, a la misma hora, de `condition_key`.
 */
export function retryTargets(
  view: Pick<LiveDerivationView, 'openConditions'>,
  symbol: string,
): GapRetryTarget[] {
  const targets: GapRetryTarget[] = [];
  for (const { condition, incident } of view.openConditions) {
    if (
      condition.condition_type !== 'event_gap_unresolved' ||
      incident.incident_type !== 'event_gap_unresolved' ||
      incident.symbol !== symbol ||
      !RETRIED_GAP_REASONS.has(incident.evidence.reason)
    ) {
      continue;
    }
    const [first, second, ...rest] = incident.related_refs;
    // Sin los dos extremos, ningún resultado podría ser `complete` (§3).
    if (first === undefined || second === undefined || rest.length > 0) {
      continue;
    }
    targets.push({
      boundary_refs: [first, second],
      condition_key: condition.condition_key,
      from_event_time_utc: incident.evidence.from_event_time_utc,
      opened_at_ms: Date.parse(incident.observed_at_utc),
      symbol,
      to_event_time_utc: incident.evidence.to_event_time_utc,
    });
  }
  return targets.sort(
    (left, right) =>
      left.opened_at_ms - right.opened_at_ms || (left.condition_key < right.condition_key ? -1 : 1),
  );
}

/** Lo siguiente de la agenda: un reintento vencido, la hora del próximo o nada. */
export type GapRetryStep =
  | { readonly slot: number; readonly status: 'due'; readonly target: GapRetryTarget }
  | { readonly at_ms: number; readonly status: 'wait' }
  | { readonly status: 'none' };

/**
 * La agenda de los reintentos de una sesión (§2). Solo recuerda, en memoria, el último reintento que
 * salió de cada hueco: el resto sale del estado vivo y del reloj, así que una sesión que arranca,
 * como la de un despliegue, empieza con el último vencido de cada uno, aunque ya hubiera salido.
 */
export class GapRetryAgenda {
  readonly #done = new Map<string, number>();

  /**
   * El primer hueco con un reintento vencido que todavía no salió, con el último vencido: si pasaron
   * varias horas sin salir, sale uno solo. Si no hay ninguno, la hora más temprana del siguiente.
   */
  next(targets: readonly GapRetryTarget[], nowMs: number): GapRetryStep {
    let earliest: number | null = null;
    for (const target of targets) {
      const done = this.#done.get(target.condition_key) ?? 0;
      const slot = dueSlot(target.opened_at_ms, nowMs);
      if (slot > done) {
        return { slot, status: 'due', target };
      }
      const at = retrySlotAt(target.opened_at_ms, done + 1);
      earliest = earliest === null || at < earliest ? at : earliest;
    }
    return earliest === null ? { status: 'none' } : { at_ms: earliest, status: 'wait' };
  }

  /** El reintento `slot` del hueco ya salió: el siguiente es el de la hora siguiente. */
  done(conditionKey: string, slot: number): void {
    this.#done.set(conditionKey, Math.max(slot, this.#done.get(conditionKey) ?? 0));
  }
}

/** Un instante UTC con milisegundos, corrido `ms`. */
function shift(instantUtc: string, ms: number): string {
  return new Date(Date.parse(instantUtc) + ms).toISOString();
}

/** Las cotizaciones de los extremos de un hueco, leídas del log, o `unavailable` si falta alguna. */
export type BoundaryQuotes =
  | { readonly end_quote: string; readonly start_quote: string; readonly status: 'ready' }
  | { readonly status: 'unavailable' };

/**
 * Las cotizaciones de los dos extremos de un hueco (§3), de los frames que cita su incidencia,
 * leídos del log (`SourceEventLog.readEvent`) y normalizados con el perfil del log: el tick del
 * símbolo en `from_event_time_utc` − 1 ms es el inicio, y el de `to_event_time_utc` + 1 ms, el fin.
 * `unavailable` si alguno no está en el log, no es un tick del símbolo o no tiene la hora de un
 * extremo, y también si su segmento no pasa sus comprobaciones al leerlo (`LogIntegrityError`):
 * eso no detiene la captura. Toma la foto del segmento abierto al llamarla, sin esperar, así que
 * quien la llama comprueba antes que el log no falló (`RawFirstIngestor.readLog`). Lanza
 * `LogReadError` si un almacén no responde.
 */
export async function readBoundaryQuotes(
  log: SourceEventLog,
  profile: PipelineProfile,
  target: GapRetryTarget,
): Promise<BoundaryQuotes> {
  const startTime = shift(target.from_event_time_utc, -1);
  const endTime = shift(target.to_event_time_utc, 1);
  // Una sola foto del segmento abierto, antes de esperar nada, como `readSinceCheckpoint`: un fallo
  // de persistencia mientras se espera al índice o a un objeto no la cambia.
  const open = log.openSegment();
  let start: string | null = null;
  let end: string | null = null;
  for (const reference of target.boundary_refs) {
    let event: Awaited<ReturnType<SourceEventLog['readEvent']>>;
    try {
      event = await log.readEvent(reference, open);
    } catch (error) {
      // El segmento de un extremo suele quedar por debajo del último punto de control, que la
      // captura ya no lee (ADR-0017 §4, «Integridad de los objetos»): si no pasa sus
      // comprobaciones, porque su objeto falta o cambió o porque el índice no cuadra con él, el
      // reintento no sale y la captura sigue, como al arrancar.
      if (error instanceof LogIntegrityError) {
        return { status: 'unavailable' };
      }
      throw error;
    }
    if (event?.kind !== 'raw_source_frame') {
      continue;
    }
    const normalized = normalizeRawFrame(event, profile);
    if (!normalized.ok || normalized.tick.symbol !== target.symbol) {
      continue;
    }
    if (normalized.tick.event_time_utc === startTime) {
      start = normalized.tick.quote_decimal;
    } else if (normalized.tick.event_time_utc === endTime) {
      end = normalized.tick.quote_decimal;
    }
  }
  return start === null || end === null
    ? { status: 'unavailable' }
    : { end_quote: end, start_quote: start, status: 'ready' };
}

/** Lo que el reintento necesita del estado vivo del log. */
export type GapRetryDerivation = Pick<LiveDerivationView, 'openConditions' | 'pendingGaps'>;

export interface GapRetryInput {
  /** Alerta saneada: un almacén que no responde, o un reintento que no resolvió su hueco. */
  readonly alert: OperationalAlert;
  /** La agenda de la sesión, que dura más que la conexión. */
  readonly agenda: GapRetryAgenda;
  readonly now: () => string;
  /** El reintento no puede seguir: quien lo sigue para la conexión. */
  readonly onFailure: (failure: GapWatchFailure) => void;
  /**
   * Lee las cotizaciones de los extremos del hueco del log (`readBoundaryQuotes`). `null` si el log
   * tuvo un fallo de persistencia: la conexión ya se cierra. Lanza como `read`.
   */
  readonly quotes: (target: GapRetryTarget) => Promise<BoundaryQuotes | null>;
  /**
   * Lee el estado vivo del log, como la vigilancia del hueco (`GapWatchInput.read`): `null` si el log
   * tuvo un fallo de persistencia; lanza `LogReadError` si un almacén no responde y
   * `LogIntegrityError` si el contenido no pasa sus comprobaciones o no se pliega.
   */
  readonly read: () => Promise<GapRetryDerivation | null>;
  /** Reintenta la historia por la conexión (`DerivConnection.retryHistory`). */
  readonly retry: (request: HistoryRecoveryRequest) => Promise<HistoryRetryOutcome>;
  readonly scheduler: Scheduler;
  readonly symbol: string;
}

/** La alerta de un reintento que no resolvió su hueco (§4): no queda nada en el log. */
export const HISTORY_RETRY_UNRESOLVED = 'history_retry_unresolved';
/** La alerta de un reintento que no salió porque el log no tiene los ticks de sus extremos (§3). */
export const HISTORY_RETRY_BOUNDARY_UNAVAILABLE = 'history_retry_boundary_unavailable';

/**
 * Reintenta, durante una conexión, los huecos del símbolo que quedaron sin resolver (ADR-0029 §2):
 *
 * 1. empieza cuando la conexión está suscrita, con su primer tick durable (`onTick`), y ya no queda
 *    recuperación pendiente en ella (`onWatchSettled`);
 * 2. lee el estado vivo del log. Si el símbolo tiene una continuidad pendiente, no hace nada en esta
 *    conexión: el hueco nuevo va primero. Si no, la agenda de la sesión dice qué hueco toca;
 * 3. de uno en uno, lee del log las cotizaciones de sus extremos y lo reintenta con el mismo rango.
 *    Con un `complete` durable, o si el reintento no lo resuelve (`discarded`, con la alerta
 *    `history_retry_unresolved`), anota el reintento en la agenda y vuelve al paso 2; si no tiene los
 *    extremos, también, con la alerta `history_retry_boundary_unavailable`, sin pedir nada;
 * 4. si no toca ninguno, espera a la hora del siguiente y vuelve al paso 2.
 *
 * Si un almacén no responde, avisa con `source_log_unavailable` y lo intenta otra vez con el tick
 * siguiente. Si el log tuvo un fallo de persistencia, o el reintento se abandona o no queda durable,
 * termina: la conexión ya se cierra, y sin anotarlo, el reintento sale en la siguiente. `cancel` lo
 * termina sin pedir nada más: la conexión terminó o llegó la parada.
 */
export class GapRetry {
  readonly #input: GapRetryInput;
  /**
   * `idle`: todavía no empezó; `reading`: lee el estado vivo o los extremos; `waiting`: espera la
   * hora del siguiente reintento; `retrying`: el reintento corre; `stalled`: un almacén no respondió,
   * y espera un tick; `ended`: ya no hace nada en esta conexión.
   */
  #state: 'ended' | 'idle' | 'reading' | 'retrying' | 'stalled' | 'waiting' = 'idle';
  #ticked = false;
  #settled = false;
  #cancelWait: (() => void) | null = null;

  constructor(input: GapRetryInput) {
    this.#input = input;
  }

  /** Ya no queda recuperación pendiente en esta conexión (`GapWatch`). */
  onWatchSettled(): void {
    this.#settled = true;
    this.#startIfReady();
  }

  /** Un tick durable de la conexión: la conexión está suscrita. */
  onTick(symbol: string): void {
    if (symbol !== this.#input.symbol) {
      return;
    }
    this.#ticked = true;
    if (this.#state === 'stalled') {
      this.#evaluate();
    } else {
      this.#startIfReady();
    }
  }

  /** Termina sin pedir nada más: cancela la espera, si corre. */
  cancel(): void {
    this.#end();
  }

  #startIfReady(): void {
    if (this.#state === 'idle' && this.#ticked && this.#settled) {
      this.#evaluate();
    }
  }

  #evaluate(): void {
    this.#state = 'reading';
    this.#guard(this.#input.read(), (derived) => {
      if (derived === null) {
        this.#end();
        return;
      }
      if (derived.pendingGaps.some((gap) => gap.symbol === this.#input.symbol)) {
        // El hueco nuevo va primero (§2), y en esta conexión ya no se resuelve.
        this.#end();
        return;
      }
      const now = Date.parse(this.#input.now());
      const step = this.#input.agenda.next(retryTargets(derived, this.#input.symbol), now);
      if (step.status === 'none') {
        this.#end();
      } else if (step.status === 'wait') {
        this.#state = 'waiting';
        this.#cancelWait = this.#input.scheduler.schedule(Math.max(step.at_ms - now, 0), () => {
          this.#cancelWait = null;
          if (this.#state === 'waiting') {
            this.#evaluate();
          }
        });
      } else {
        this.#readQuotes(step.target, step.slot);
      }
    });
  }

  #readQuotes(target: GapRetryTarget, slot: number): void {
    this.#guard(this.#input.quotes(target), (quotes) => {
      if (quotes === null) {
        this.#end();
        return;
      }
      if (quotes.status === 'unavailable') {
        this.#input.alert({ event: HISTORY_RETRY_BOUNDARY_UNAVAILABLE, symbol: target.symbol });
        this.#input.agenda.done(target.condition_key, slot);
        this.#evaluate();
        return;
      }
      this.#retry(target, slot, {
        end_quote: quotes.end_quote,
        from_event_time_utc: target.from_event_time_utc,
        start_quote: quotes.start_quote,
        symbol: target.symbol,
        to_event_time_utc: target.to_event_time_utc,
      });
    });
  }

  #retry(target: GapRetryTarget, slot: number, request: HistoryRecoveryRequest): void {
    this.#state = 'retrying';
    let outcome: Promise<HistoryRetryOutcome>;
    try {
      outcome = this.#input.retry(request);
    } catch (error) {
      this.#fail({ error, reason: 'unexpected' });
      return;
    }
    outcome
      .then((result) => {
        if (this.#state !== 'retrying') {
          return;
        }
        if (result.status === 'discarded') {
          this.#input.alert({
            event: HISTORY_RETRY_UNRESOLVED,
            reason: result.decision.reason,
            status: result.decision.status,
            symbol: target.symbol,
          });
        } else if (result.status === 'abandoned' || !result.durable) {
          // La conexión ya se cierra, y la siguiente lo reintenta.
          this.#end();
          return;
        }
        this.#input.agenda.done(target.condition_key, slot);
        this.#evaluate();
      })
      .catch((error: unknown) => {
        this.#fail({ error, reason: 'unexpected' });
      });
  }

  /**
   * Sigue con `next` si la lectura termina con el reintento todavía en `reading`. Si un almacén no
   * responde, avisa y espera un tick; si el contenido no pasa sus comprobaciones, el log no se puede
   * derivar.
   */
  #guard<T>(read: Promise<T>, next: (value: T) => void): void {
    read
      .then(
        (value) => {
          if (this.#state === 'reading') {
            next(value);
          }
        },
        (error: unknown) => {
          if (this.#state !== 'reading') {
            return;
          }
          if (error instanceof LogReadError) {
            this.#input.alert({ event: 'source_log_unavailable', reason: error.reason });
            this.#state = 'stalled';
            return;
          }
          this.#fail({
            error,
            reason: error instanceof LogIntegrityError ? 'log_not_derivable' : 'unexpected',
          });
        },
      )
      .catch((error: unknown) => {
        this.#fail({ error, reason: 'unexpected' });
      });
  }

  #fail(failure: GapWatchFailure): void {
    this.#end();
    this.#input.onFailure(failure);
  }

  #end(): void {
    this.#state = 'ended';
    this.#cancelWait?.();
    this.#cancelWait = null;
  }
}
