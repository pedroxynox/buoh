import { EventEmitter } from 'node:events';

import type pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  SHADOW_LOCK_HEARTBEAT_MS,
  SHADOW_LOCK_QUERY_TIMEOUT_MS,
  ShadowLock,
  shadowLockKey,
} from '../src/servicio.js';

/**
 * El bloqueo `buoh:senales` (ADR-0026 §5) sin red: un cliente falso que da el bloqueo y después deja
 * de responder, con el temporizador falso de Vitest. La prueba contra PostgreSQL está en
 * `integration/servicio.test.ts`.
 */

/** Un cliente que da el bloqueo y deja sin respuesta todas las consultas siguientes. */
function hangingClient() {
  const queries: unknown[][] = [];
  let ended = 0;
  const client = Object.assign(new EventEmitter(), {
    end: () => {
      ended += 1;
      return new Promise<void>(() => undefined);
    },
    query: (...args: unknown[]) => {
      queries.push(args);
      return queries.length === 1
        ? Promise.resolve({ rows: [{ taken: true }] })
        : new Promise(() => undefined);
    },
  });
  return { client: client as unknown as pg.Client, ended: () => ended, queries };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('ShadowLock (ADR-0026 §5)', () => {
  it('su clave sale de buoh:senales, como las de las fuentes', () => {
    expect(shadowLockKey()).toMatch(/^-?[0-9]{1,19}$/u);
    expect(shadowLockKey()).toBe(shadowLockKey());
  });

  it('una sesión que no responde al latido deja de tenerlo, y soltarlo no se cuelga ni rechaza', async () => {
    vi.useFakeTimers();
    const fake = hangingClient();
    const lock = await ShadowLock.acquire({ connect: () => Promise.resolve(fake.client) });
    expect(lock?.held).toBe(true);
    const beat = lock?.beat();
    await vi.advanceTimersByTimeAsync(SHADOW_LOCK_QUERY_TIMEOUT_MS);
    expect(await beat).toBe(false);
    expect(lock?.held).toBe(false);
    const released = lock?.release();
    await vi.advanceTimersByTimeAsync(SHADOW_LOCK_QUERY_TIMEOUT_MS);
    await expect(released).resolves.toBeUndefined();
    expect(fake.ended()).toBe(1);
  });

  it('el latido de cada SHADOW_LOCK_HEARTBEAT_MS lo comprueba solo', async () => {
    vi.useFakeTimers();
    const fake = hangingClient();
    const lock = await ShadowLock.acquire({ connect: () => Promise.resolve(fake.client) });
    await vi.advanceTimersByTimeAsync(SHADOW_LOCK_HEARTBEAT_MS + SHADOW_LOCK_QUERY_TIMEOUT_MS);
    expect(fake.queries).toHaveLength(2);
    expect(lock?.held).toBe(false);
    const released = lock?.release();
    await vi.advanceTimersByTimeAsync(SHADOW_LOCK_QUERY_TIMEOUT_MS);
    await released;
  });

  it('un error de la sesión lo da por perdido', async () => {
    const fake = hangingClient();
    const lock = await ShadowLock.acquire({ connect: () => Promise.resolve(fake.client) });
    (fake.client as unknown as EventEmitter).emit('error', new Error('cerrada'));
    expect(lock?.held).toBe(false);
    vi.useFakeTimers();
    const released = lock?.release();
    await vi.advanceTimersByTimeAsync(SHADOW_LOCK_QUERY_TIMEOUT_MS);
    await released;
    // Sin el bloqueo, soltarlo no pide pg_advisory_unlock.
    expect(fake.queries).toHaveLength(1);
  });
});
