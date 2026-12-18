import { evaluateSourceLimit } from '@buoh/domain';

import type { OperationalAlert } from '../operational/registry.js';
import type { Scheduler } from './ports.js';
import type { DerivSocket, SocketSignal } from './socket.js';

// El corte semanal sin cerrar la conexión con Deriv (ADR-0031 §5). La conexión del log n deja su
// socket, todavía suscrito, en un `HandedOverSocket`, que guarda en orden lo que llega hasta que la
// primera conexión del log n+1 lo adopta. Ningún frame se escribe en los dos logs: lo que llegó antes
// del cierre del log n es de ese log, y lo que llega después, del siguiente.

/**
 * Lo que espera, como mucho, el socket de un corte a la conexión del log siguiente. Sin ningún `ping`
 * mientras tanto, y con el último enviado hasta 45 000 ms antes, queda lejos de los 2 minutos sin
 * actividad tras los que Deriv cierra una conexión. Pasado ese tiempo, el socket se cierra y el log
 * siguiente abre otra conexión, como antes de ADR-0031: el hueco queda entre los dos logs (§8).
 */
export const LOG_CUT_HANDOVER_MAX_MS = 30_000;

/**
 * El destino de las señales de un socket, que cambia en el corte: la conexión que lo abrió, el
 * `HandedOverSocket` del corte y la conexión del log siguiente. Así el socket no retiene la conexión
 * del log anterior.
 */
export class SocketRelay {
  #listener: (signal: SocketSignal) => void;

  constructor(listener: (signal: SocketSignal) => void) {
    this.#listener = listener;
  }

  /** La señal, al destino de ahora. */
  deliver(signal: SocketSignal): void {
    this.#listener(signal);
  }

  /** Cambia el destino de las señales siguientes. */
  redirect(listener: (signal: SocketSignal) => void): void {
    this.#listener = listener;
  }
}

export interface HandedOverSocketInput {
  readonly alert: OperationalAlert;
  /** La hora del cierre del log n: la del `ConnectionOpened` del log n+1. */
  readonly handed_over_at_utc: string;
  /** El último `req_id` enviado: los del log n+1 siguen después (ADR-0031 §5). */
  readonly last_req_id: number;
  readonly now: () => string;
  readonly relay: SocketRelay;
  readonly scheduler: Scheduler;
  readonly socket: DerivSocket;
  /** `subscription.id` de la suscripción que sigue. */
  readonly subscription_id: string | null;
}

/** Por qué un socket del corte no llegó al log siguiente. */
export type HandoverLossReason = 'expired' | 'not_adopted' | 'queue_limit';

/**
 * El socket de un corte, suscrito, mientras espera a la conexión del log siguiente (ADR-0031 §5).
 * Guarda cada señal en orden, y cada frame con su hora de recepción, dentro de los límites de la cola
 * de ingesta (ADR-0004 §7). La conexión del log siguiente lo adopta con `attach`, una vez, y recibe lo
 * guardado antes que lo que llega después.
 *
 * Si nadie lo adopta en `LOG_CUT_HANDOVER_MAX_MS`, si lo guardado pasa de esos límites o si lo
 * descarta quien lo tiene (`discard`), cierra el socket, olvida lo guardado y deja la alerta
 * `log_cut_handover_lost` con su motivo: es un fallo durante el cambio de log, cuyo hueco queda entre
 * los dos logs (ADR-0031 §8).
 */
export class HandedOverSocket {
  readonly handed_over_at_utc: string;
  readonly last_req_id: number;
  readonly relay: SocketRelay;
  readonly socket: DerivSocket;
  readonly subscription_id: string | null;
  readonly #input: HandedOverSocketInput;
  readonly #buffer: SocketSignal[] = [];
  #frames = 0;
  #bytes = 0;
  #state: 'adopted' | 'discarded' | 'waiting' = 'waiting';
  #cancelExpiry: (() => void) | null;

  constructor(input: HandedOverSocketInput) {
    this.#input = input;
    this.handed_over_at_utc = input.handed_over_at_utc;
    this.last_req_id = input.last_req_id;
    this.relay = input.relay;
    this.socket = input.socket;
    this.subscription_id = input.subscription_id;
    input.relay.redirect((signal) => {
      this.#receive(signal);
    });
    this.#cancelExpiry = input.scheduler.schedule(LOG_CUT_HANDOVER_MAX_MS, () => {
      this.#cancelExpiry = null;
      this.#lose('expired');
    });
  }

  /** Si todavía espera a la conexión del log siguiente. */
  get waiting(): boolean {
    return this.#state === 'waiting';
  }

  /**
   * La adopción por la conexión del log siguiente: `opened` primero, para que su `ConnectionOpened`
   * vaya antes que todo lo guardado; después, lo guardado, en orden, a `listener`, y desde entonces,
   * cada señal que llega. Devuelve `false`, sin llamar a nada, si ya no espera.
   */
  attach(listener: (signal: SocketSignal) => void, opened: () => void): boolean {
    if (this.#state !== 'waiting') {
      return false;
    }
    this.#state = 'adopted';
    this.#cancelExpiry?.();
    this.#cancelExpiry = null;
    opened();
    const saved = this.#buffer.splice(0, this.#buffer.length);
    this.#frames = 0;
    this.#bytes = 0;
    for (const signal of saved) {
      listener(signal);
    }
    this.relay.redirect(listener);
    return true;
  }

  /** Lo descarta quien lo tiene, sin adoptarlo: no hay log siguiente que lo use. */
  discard(): void {
    this.#lose('not_adopted');
  }

  #receive(signal: SocketSignal): void {
    if (this.#state !== 'waiting') {
      return;
    }
    if (signal.kind === 'text') {
      const violation =
        evaluateSourceLimit('in_memory_queue_events', this.#frames + 1) ??
        evaluateSourceLimit('in_memory_queue_bytes', this.#bytes + signal.byte_length);
      if (violation !== null) {
        this.#lose('queue_limit');
        return;
      }
      this.#frames += 1;
      this.#bytes += signal.byte_length;
      this.#buffer.push({ ...signal, received_at_utc: this.#input.now() });
      return;
    }
    this.#buffer.push(signal);
  }

  #lose(reason: HandoverLossReason): void {
    if (this.#state !== 'waiting') {
      return;
    }
    this.#state = 'discarded';
    this.#cancelExpiry?.();
    this.#cancelExpiry = null;
    this.#buffer.length = 0;
    this.#frames = 0;
    this.#bytes = 0;
    this.socket.close();
    this.#input.alert({ event: 'log_cut_handover_lost', reason });
  }
}

/**
 * Dónde deja el corte su socket para la sesión del log siguiente (ADR-0031 §5): uno como mucho. Lo
 * comparten las sesiones sucesivas de una captura en `production`.
 */
export class LogCutHandover {
  #socket: HandedOverSocket | null = null;

  /** Deja el socket del corte; uno anterior que nadie adoptó se descarta. */
  put(socket: HandedOverSocket): void {
    this.#socket?.discard();
    this.#socket = socket;
  }

  /** El socket del corte, que pasa a quien lo pide y deja de estar aquí, si todavía espera, o `null`. */
  take(): HandedOverSocket | null {
    const socket = this.#socket;
    this.#socket = null;
    return socket?.waiting === true ? socket : null;
  }

  /** Descarta el socket que nadie adoptó, si lo hay. */
  discard(): void {
    this.#socket?.discard();
    this.#socket = null;
  }
}
