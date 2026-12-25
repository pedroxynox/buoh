import { createHash } from 'node:crypto';

import type pg from 'pg';

/**
 * El bloqueo del motor (ADR-0026 §5): un bloqueo de sesión de PostgreSQL, `buoh:senales`, en un
 * cliente propio, fuera del pool, como el de cada fuente de `ingest` (ADR-0018 §5). Una segunda
 * instancia lo espera. Cada `SHADOW_LOCK_HEARTBEAT_MS` comprueba su sesión; si se cierra, da un
 * error o no responde en `SHADOW_LOCK_QUERY_TIMEOUT_MS`, `held` pasa a `false` y el servicio deja
 * de escribir (`ShadowServiceDeps.held`).
 */

/** El nombre del bloqueo. */
export const SHADOW_LOCK_NAME = 'buoh:senales';
/** Cada cuánto lo vuelve a pedir una instancia que espera, y cada cuánto se comprueba la sesión. */
export const SHADOW_LOCK_RETRY_MS = 5_000;
export const SHADOW_LOCK_HEARTBEAT_MS = 5_000;
/** Lo que espera cada consulta del bloqueo: una sesión que no responde en este tiempo se da por perdida. */
export const SHADOW_LOCK_QUERY_TIMEOUT_MS = 5_000;

/** La consulta, o `TimeoutError` si no responde en `ms`. */
function within<T>(ms: number, query: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        Object.assign(new Error('La sesión del bloqueo no responde.'), { name: 'TimeoutError' }),
      );
    }, ms);
  });
  return Promise.race([query, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

/**
 * La clave de `pg_try_advisory_lock`: los 8 primeros bytes del SHA-256 de `buoh:senales`, como
 * entero de 64 bits con signo, como las de las fuentes, que salen de `buoh:source-log:<fuente>`.
 */
export function shadowLockKey(): string {
  const digest = createHash('sha256').update(SHADOW_LOCK_NAME, 'utf8').digest();
  return BigInt.asIntN(64, digest.readBigUInt64BE(0)).toString();
}

export interface ShadowLockInput {
  /** Abre el cliente del bloqueo, ya conectado y fuera de cualquier pool; se cierra al soltarlo. */
  readonly connect: () => Promise<pg.Client>;
  /** Se deja de esperar al abortarse: `acquire` da `null`. */
  readonly signal?: AbortSignal;
  readonly retryMs?: number;
  readonly heartbeatMs?: number;
  /** La espera entre dos intentos; sin ella, un temporizador. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener('abort', done);
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

export class ShadowLock {
  readonly #client: pg.Client;
  readonly #key: string;
  #held = true;
  #beating = false;
  #heartbeat: ReturnType<typeof setInterval> | null = null;

  private constructor(client: pg.Client, key: string, heartbeatMs: number) {
    this.#client = client;
    this.#key = key;
    client.on('error', () => {
      this.#held = false;
    });
    client.on('end', () => {
      this.#held = false;
    });
    this.#heartbeat = setInterval(() => {
      void this.beat();
    }, heartbeatMs);
    this.#heartbeat.unref();
  }

  /**
   * Toma el bloqueo; si lo tiene otra instancia, lo vuelve a pedir cada `retryMs` hasta tenerlo, o
   * da `null` si `signal` se aborta antes.
   */
  static async acquire(input: ShadowLockInput): Promise<ShadowLock | null> {
    const key = shadowLockKey();
    const sleep = input.sleep ?? defaultSleep;
    while (input.signal?.aborted !== true) {
      const client = await input.connect();
      let taken: boolean;
      try {
        const { rows } = await client.query<{ taken: boolean }>(
          'SELECT pg_try_advisory_lock($1::bigint) AS taken',
          [key],
        );
        taken = rows[0]?.taken === true;
      } catch (error) {
        await client.end().catch(() => undefined);
        throw error;
      }
      if (taken) {
        return new ShadowLock(client, key, input.heartbeatMs ?? SHADOW_LOCK_HEARTBEAT_MS);
      }
      await client.end();
      await sleep(input.retryMs ?? SHADOW_LOCK_RETRY_MS, input.signal);
    }
    return null;
  }

  /** Si la sesión del bloqueo sigue viva según su última comprobación. */
  get held(): boolean {
    return this.#held;
  }

  /** Comprueba que la sesión sigue teniendo el bloqueo. */
  async beat(): Promise<boolean> {
    if (!this.#held || this.#beating) {
      return this.#held;
    }
    this.#beating = true;
    try {
      const { rows } = await within(
        SHADOW_LOCK_QUERY_TIMEOUT_MS,
        this.#client.query<{ held: boolean }>(
          `SELECT EXISTS (
           SELECT 1 FROM pg_locks
            WHERE locktype = 'advisory' AND granted AND pid = pg_backend_pid() AND objsubid = 1
              AND classid = (($1::bigint >> 32) & 4294967295)::oid
              AND objid = ($1::bigint & 4294967295)::oid) AS held`,
          [this.#key],
        ),
      );
      this.#held = rows[0]?.held === true;
    } catch {
      this.#held = false;
    } finally {
      this.#beating = false;
    }
    return this.#held;
  }

  /**
   * Suelta el bloqueo y cierra su cliente, sin rechazar: si la sesión no responde, cerrarla también
   * suelta el bloqueo.
   */
  async release(): Promise<void> {
    if (this.#heartbeat !== null) {
      clearInterval(this.#heartbeat);
      this.#heartbeat = null;
    }
    const held = this.#held;
    this.#held = false;
    if (held) {
      await within(
        SHADOW_LOCK_QUERY_TIMEOUT_MS,
        this.#client.query('SELECT pg_advisory_unlock($1::bigint)', [this.#key]),
      ).catch(() => undefined);
    }
    await within(SHADOW_LOCK_QUERY_TIMEOUT_MS, this.#client.end()).catch(() => undefined);
  }
}
