import type { Scheduler } from '../deriv/ports.js';
import { ObjectReadError } from '../errors.js';
import type { OperationalAlert } from '../operational/registry.js';
import { failureReason, type ObjectWrite } from '../source-log/source-event-log.js';

// El reintento de la escritura del objeto de un evento o de un segmento del log con la conexión
// abierta (ADR-0030): la agenda, el plazo de cada intento y el tope de §2, y la alerta de §3. Lo
// usa la sesión de `ingest` en vivo; el log sin él escribe una vez (`ObjectWrite`).

/**
 * Los reintentos, desde el primer fallo: a los 1, 3, 7, 15 y 31 s, y después cada 30 s, hasta los
 * 271 s (§2).
 */
export const RAW_WRITE_RETRY_OFFSETS_MS: readonly number[] = [
  1000,
  3000,
  7000,
  15_000,
  31_000,
  ...Array.from({ length: 8 }, (_, index) => 61_000 + index * 30_000),
];
/** El tope, desde el primer fallo: a esa hora sale un último intento (§2). */
export const RAW_WRITE_RETRY_LIMIT_MS = 300_000;
/**
 * El plazo de cada intento entero, también el primero: la escritura y su relectura con el cuerpo
 * (§2). Es el plazo por petición de `data:health` (`HEALTH_REQUEST_TIMEOUT_MS`).
 */
export const RAW_WRITE_ATTEMPT_TIMEOUT_MS = 10_000;
/** La alerta saneada de cada intento que falla (§3). */
export const RAW_OBJECT_WRITE_RETRY = 'raw_object_write_retry';

/** Las horas de los reintentos, con el tope al final, en ms desde el primer fallo. */
const SLOTS_MS: readonly number[] = [...RAW_WRITE_RETRY_OFFSETS_MS, RAW_WRITE_RETRY_LIMIT_MS];

/**
 * La hora, en ms desde la época, del intento que sigue a uno que empezó en `startedAtMs` y falló en
 * `endedAtMs`, o `null` si ese fue el último: el que empezó a la hora del tope o después, o el que
 * seguía en curso a esa hora (§2). Es la primera hora de la agenda posterior al inicio de ese
 * intento. Si ya pasó, porque el intento seguía en curso, sale al terminar, una sola vez: las demás
 * horas que pasaron mientras tanto no dan otro intento.
 */
export function nextRawWriteAttempt(
  failedAtMs: number,
  startedAtMs: number,
  endedAtMs: number,
): number | null {
  const limit = failedAtMs + RAW_WRITE_RETRY_LIMIT_MS;
  if (startedAtMs >= limit || endedAtMs > limit) {
    return null;
  }
  const slot = SLOTS_MS.map((offset) => failedAtMs + offset).find((at) => at > startedAtMs);
  // El tope es posterior a `startedAtMs`, así que siempre hay una hora.
  return Math.max(slot ?? limit, endedAtMs);
}

/**
 * Un error que no se reintenta: la relectura encontró otros bytes (`object_verification_failed`) o
 * un objeto mayor (`ObjectReadError` con `too_large`). Son problemas de integridad (§1; ADR-0004
 * §12), y repetir la escritura daría lo mismo: `putIfAbsent` nunca reemplaza una clave. La sesión
 * lo usa también con el esquema de fuente guardado: con su clave con otros bytes, esperar no lo
 * arregla.
 */
export function holdsOtherBytes(error: unknown): boolean {
  return (
    failureReason(error) === 'object_verification_failed' ||
    (error instanceof ObjectReadError && error.reason === 'too_large')
  );
}

/** El error de un intento que pasó de su plazo, como el de `AbortSignal.timeout`. */
function attemptTimeout(): Error {
  return Object.assign(new Error('El intento de escritura pasó de su plazo.'), {
    name: 'TimeoutError',
  });
}

export interface RawWriteRetryInput {
  readonly alert: OperationalAlert;
  /**
   * Si la espera puede seguir: la sesión no se paró y tiene su bloqueo (§2). Se mira antes de
   * empezar a esperar y antes de cada reintento.
   */
  readonly canWait: () => boolean;
  /** Reloj UTC inyectado. */
  readonly now: () => string;
  readonly scheduler: Scheduler;
}

/** Lo que cada escritura le da al reintento. */
export interface RawWriteHooks {
  /**
   * El ID del evento que se escribe, para la alerta: el `observation_id` de un frame. Es una función
   * para que un ID nuevo, como el de un cierre explícito del segmento, solo se pida si hace falta.
   */
  readonly observedRef: () => string;
  /**
   * El primer fallo de una escritura que se va a repetir, con su motivo saneado: registra la
   * incidencia de la espera (§3). Se llama una vez por espera, antes de esperar.
   */
  readonly onWait: (reason: string) => Promise<void>;
}

interface Run {
  cancelled: boolean;
  waiting: boolean;
  wake: (() => void) | null;
}

/** Si `cancel` terminó la escritura: lo cambia otra llamada mientras esta espera. */
const cancelled = (run: Run): boolean => run.cancelled;

/**
 * El reintento de las escrituras del log de una sesión (ADR-0030 §1 y §2). Cada escritura tiene
 * 10 000 ms por intento. Si falla con un error que se reintenta y la sesión puede esperar, la repite
 * con la agenda, hasta que se confirma, falla con un error de integridad, llega al tope o la espera
 * termina antes (`cancel`, o `canWait` en falso). Entonces rechaza con el error del último intento,
 * y el log falla como siempre (§4). Las escrituras del log van de una en una, por el único
 * consumidor de la cola, así que hay como mucho una en curso.
 */
export class RawWriteRetry {
  readonly #input: RawWriteRetryInput;
  #run: Run | null = null;
  #waits = 0;

  constructor(input: RawWriteRetryInput) {
    this.#input = input;
  }

  /** Hay una espera en curso: falló un intento y la escritura todavía no terminó (§2). */
  get waiting(): boolean {
    return this.#run?.waiting === true;
  }

  /**
   * Cuántas esperas empezaron: quien lee algo que tarda lo compara antes y después, y sabe así si
   * mientras tanto hubo una, aunque ya terminara (§2).
   */
  get waits(): number {
    return this.#waits;
  }

  /**
   * Termina la escritura en curso sin más reintentos: la cola llegó a su límite o la sesión se para
   * (§2). Si espera, deja de esperar y rechaza enseguida; si un intento está en curso, ese es el
   * último. Sin escritura en curso no hace nada.
   */
  cancel(): void {
    const run = this.#run;
    if (run !== null) {
      run.cancelled = true;
      run.wake?.();
    }
  }

  /** El `ObjectWrite` de una escritura del log, con sus `hooks`. */
  writer(hooks: RawWriteHooks): ObjectWrite {
    return (write) => this.#write(write, hooks);
  }

  async #write(
    write: (signal?: AbortSignal) => Promise<void>,
    hooks: RawWriteHooks,
  ): Promise<void> {
    if (this.#run !== null) {
      throw new TypeError('Ya hay una escritura del log en curso.');
    }
    const run: Run = { cancelled: false, waiting: false, wake: null };
    this.#run = run;
    try {
      await this.#attempts(write, hooks, run);
    } finally {
      this.#run = null;
    }
  }

  async #attempts(
    write: (signal?: AbortSignal) => Promise<void>,
    hooks: RawWriteHooks,
    run: Run,
  ): Promise<void> {
    let startedAt = this.#nowMs();
    let attempt = 1;
    let failure = await this.#attempt(write);
    if (failure === null) {
      return;
    }
    const failedAt = this.#nowMs();
    let endedAt = failedAt;
    this.#alertFailure(attempt, hooks, failure.error);
    if (holdsOtherBytes(failure.error) || run.cancelled || !this.#input.canWait()) {
      throw failure.error;
    }
    run.waiting = true;
    this.#waits += 1;
    await hooks.onWait(failureReason(failure.error));
    for (;;) {
      const next = nextRawWriteAttempt(failedAt, startedAt, endedAt);
      if (next === null) {
        throw failure.error;
      }
      await this.#sleep(next - this.#nowMs(), run);
      if (cancelled(run) || !this.#input.canWait()) {
        throw failure.error;
      }
      startedAt = this.#nowMs();
      attempt += 1;
      failure = await this.#attempt(write);
      if (failure === null) {
        return;
      }
      endedAt = this.#nowMs();
      this.#alertFailure(attempt, hooks, failure.error);
      if (holdsOtherBytes(failure.error) || cancelled(run)) {
        throw failure.error;
      }
    }
  }

  /** Un intento con su plazo: la señal corta la escritura, y el plazo vence aunque no la use. */
  async #attempt(
    write: (signal?: AbortSignal) => Promise<void>,
  ): Promise<{ readonly error: unknown } | null> {
    const controller = new AbortController();
    const expired = Promise.withResolvers<never>();
    expired.promise.catch(() => undefined);
    const cancel = this.#input.scheduler.schedule(RAW_WRITE_ATTEMPT_TIMEOUT_MS, () => {
      const error = attemptTimeout();
      controller.abort(error);
      expired.reject(error);
    });
    try {
      await Promise.race([Promise.resolve().then(() => write(controller.signal)), expired.promise]);
      return null;
    } catch (error) {
      return { error };
    } finally {
      cancel();
    }
  }

  /** Espera `ms`, o hasta `cancel`. */
  #sleep(ms: number, run: Run): Promise<void> {
    if (ms <= 0 || run.cancelled) {
      return Promise.resolve();
    }
    const { promise, resolve } = Promise.withResolvers<undefined>();
    const cancelTimer = this.#input.scheduler.schedule(ms, () => {
      resolve(undefined);
    });
    run.wake = () => {
      cancelTimer();
      resolve(undefined);
    };
    return promise.finally(() => {
      run.wake = null;
    });
  }

  #alertFailure(attempt: number, hooks: RawWriteHooks, error: unknown): void {
    this.#input.alert({
      attempt: String(attempt),
      event: RAW_OBJECT_WRITE_RETRY,
      observed_ref: hooks.observedRef(),
      reason: failureReason(error),
    });
  }

  #nowMs(): number {
    return Date.parse(this.#input.now());
  }
}
