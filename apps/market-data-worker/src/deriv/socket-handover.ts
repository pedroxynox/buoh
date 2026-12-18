import { evaluateSourceLimit } from '@buoh/domain';

import type { OperationalAlert } from '../operational/registry.js';
import type { Scheduler } from './ports.js';
import type { DerivSocket, SocketSignal } from './socket.js';

// El corte semanal sin cerrar la conexión con Deriv (ADR-0031 §5). La conexión del log n deja su
// socket, todavía suscrito, en un `HandedOverSocket`, que guarda en orden lo que llega hasta que la
// primera conexión del log n+1 lo adopta. Ningún frame se escribe en los dos logs: lo que llegó antes
// del cierre del log n es de ese log, y lo que llega después, del siguiente.

/**
 * Lo que espera, como mucho, el socket de un corte a la conexión del log siguiente. Mientras espera no
 * sale ninguna petición; con el último `ping` hasta 45 000 ms antes, el cliente no pasa de 60 s sin
 * enviar nada, el máximo de los 30 a 60 s en que Deriv recomienda un `ping` (ADR-0004 §2). El corte
 * del 2026-11-09 tardó unos 4 s (ADR-0031, «Contexto»). Pasado ese tiempo, el socket se cierra y el
 * log siguiente abre otra conexión, como antes de ADR-0031: el hueco queda entre los dos logs (§8).
 */
export const LOG_CUT_HANDOVER_MAX_MS = 15_000;

/** Quien recibe las señales del socket; con `atUtc`, la hora en que llegó una señal guardada. */
export type SocketListener = (signal: SocketSignal, atUtc?: string) => void;

/**
 * El destino de las señales de un socket, que cambia en el corte: la conexión que lo abrió, el
 * `HandedOverSocket` del corte y la conexión del log siguiente. Así el socket no retiene la conexión
 * del log anterior.
 */
export class SocketRelay {
  #listener: SocketListener;

  constructor(listener: SocketListener) {
    this.#listener = listener;
  }

  /**
   * El `onSignal` que se da al socket. Se crea aquí, fuera de la conexión: una función creada en un
   * método de la conexión compartiría su contexto y la retendría mientras el socket viva.
   */
  forwarder(): (signal: SocketSignal) => void {
    return (signal) => {
      this.deliver(signal);
    };
  }

  /** La señal, al destino de ahora. */
  deliver(signal: SocketSignal): void {
    this.#listener(signal);
  }

  /** Cambia el destino de las señales siguientes. */
  redirect(listener: SocketListener): void {
    this.#listener = listener;
  }
}

/** Lo que todavía retiene la cola del log n: frames y bytes. */
export interface QueueBacklog {
  readonly bytes: number;
  readonly frames: number;
}

export interface HandedOverSocketInput {
  readonly alert: OperationalAlert;
  /**
   * Lo que todavía retiene la cola de ingesta del log n. Cuenta con lo guardado para los límites de
   * ADR-0004 §7, así que entre las dos nunca retienen más que una cola (ADR-0012 §4). Se deja de
   * leer al adoptarlo o al perderlo.
   */
  readonly backlog: () => QueueBacklog;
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

/**
 * Por qué un socket del corte no llegó al log siguiente: nadie lo adoptó a tiempo (`expired`, o
 * `socket_closed` si además la conexión se cerró mientras esperaba), nadie lo va a adoptar
 * (`not_adopted`) o lo guardado no cabe (`queue_limit`).
 */
export type HandoverLossReason = 'expired' | 'not_adopted' | 'queue_limit' | 'socket_closed';

/**
 * El socket de un corte, suscrito, mientras espera a la conexión del log siguiente (ADR-0031 §5).
 * Guarda cada señal en orden, con la hora en que llegó, dentro de los límites de la cola de ingesta
 * (ADR-0004 §7), que cuentan también lo que retiene todavía la cola del log n. La conexión del log
 * siguiente lo adopta con `attach`, una vez, y recibe lo guardado antes que lo que llega después.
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
  readonly #alert: OperationalAlert;
  readonly #now: () => string;
  readonly #buffer: { readonly at: string; readonly signal: SocketSignal }[] = [];
  #backlog: (() => QueueBacklog) | null;
  #frames = 0;
  #bytes = 0;
  #state: 'adopted' | 'discarded' | 'waiting' = 'waiting';
  /** La conexión se cerró mientras esperaba. */
  #socketClosed = false;
  /**
   * Entrega lo guardado a la conexión que lo adoptó: lo que llega mientras tanto, como el cierre del
   * socket que esa conexión corta al recibir un error guardado, va detrás, en orden.
   */
  #replaying = false;
  #cancelExpiry: (() => void) | null;

  constructor(input: HandedOverSocketInput) {
    // Sin guardar `input`: `backlog` lee la cola del log n, y se suelta al adoptarlo o al perderlo.
    this.#alert = input.alert;
    this.#now = input.now;
    this.handed_over_at_utc = input.handed_over_at_utc;
    this.last_req_id = input.last_req_id;
    this.relay = input.relay;
    this.socket = input.socket;
    this.subscription_id = input.subscription_id;
    this.#backlog = input.backlog;
    input.relay.redirect((signal) => {
      this.#receive(signal);
    });
    this.#cancelExpiry = input.scheduler.schedule(LOG_CUT_HANDOVER_MAX_MS, () => {
      this.#cancelExpiry = null;
      this.#lose(this.#socketClosed ? 'socket_closed' : 'expired');
    });
  }

  /** Si todavía espera a la conexión del log siguiente. */
  get waiting(): boolean {
    return this.#state === 'waiting';
  }

  /**
   * La adopción por la conexión del log siguiente: `opened` primero, para que su `ConnectionOpened`
   * vaya antes que todo lo guardado; después, lo guardado, en orden, a `listener`, cada señal con la
   * hora en que llegó, y desde entonces, cada señal que llega. Devuelve `false`, sin llamar a nada, si
   * ya no espera.
   */
  attach(listener: SocketListener, opened: () => void): boolean {
    if (this.#state !== 'waiting') {
      return false;
    }
    this.#state = 'adopted';
    this.#backlog = null;
    this.#cancelExpiry?.();
    this.#cancelExpiry = null;
    opened();
    this.#replaying = true;
    for (let entry = this.#buffer.shift(); entry !== undefined; entry = this.#buffer.shift()) {
      listener(entry.signal, entry.at);
    }
    this.#replaying = false;
    this.#frames = 0;
    this.#bytes = 0;
    this.relay.redirect(listener);
    return true;
  }

  /** Lo descarta quien lo tiene, sin adoptarlo: no hay log siguiente que lo use. */
  discard(): void {
    this.#lose('not_adopted');
  }

  #receive(signal: SocketSignal): void {
    if (this.#replaying) {
      // La conexión ya lo adoptó: va detrás de lo guardado, sin los límites de la espera, que su
      // propia cola aplica.
      this.#buffer.push({ at: this.#now(), signal });
      return;
    }
    if (this.#state !== 'waiting') {
      return;
    }
    if (signal.kind === 'text') {
      const backlog = this.#backlog?.() ?? { bytes: 0, frames: 0 };
      const violation =
        evaluateSourceLimit('in_memory_queue_events', backlog.frames + this.#frames + 1) ??
        evaluateSourceLimit(
          'in_memory_queue_bytes',
          backlog.bytes + this.#bytes + signal.byte_length,
        );
      if (violation !== null) {
        this.#lose('queue_limit');
        return;
      }
      this.#frames += 1;
      this.#bytes += signal.byte_length;
    } else if (signal.kind === 'closed') {
      this.#socketClosed = true;
    }
    this.#buffer.push({ at: this.#now(), signal });
  }

  #lose(reason: HandoverLossReason): void {
    if (this.#state !== 'waiting') {
      return;
    }
    this.#state = 'discarded';
    this.#backlog = null;
    this.#cancelExpiry?.();
    this.#cancelExpiry = null;
    this.#buffer.length = 0;
    this.#frames = 0;
    this.#bytes = 0;
    this.socket.close();
    this.#alert({ event: 'log_cut_handover_lost', reason });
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
