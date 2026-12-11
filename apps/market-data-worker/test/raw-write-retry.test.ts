import { Readable } from 'node:stream';

import { GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { SEGMENT_POLICY } from '@buoh/domain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDerivMeasurementProfile, DERIV_SOURCE } from '../src/deriv/profile.js';
import { ObjectReadError } from '../src/errors.js';
import { buildRawSourceFrame, RawFirstIngestor } from '../src/ingestion/raw-first-ingestor.js';
import {
  nextRawWriteAttempt,
  RAW_OBJECT_WRITE_RETRY,
  RAW_WRITE_ATTEMPT_TIMEOUT_MS,
  RAW_WRITE_RETRY_LIMIT_MS,
  RawWriteRetry,
} from '../src/ingestion/raw-write-retry.js';
import { OperationalRegistry, type OperationalAlert } from '../src/operational/registry.js';
import { HEALTH_REQUEST_TIMEOUT_MS } from '../src/runtime.js';
import { S3ObjectStore } from '../src/s3/object-store.js';
import {
  failureReason,
  SourceEventLog,
  writeVerified,
} from '../src/source-log/source-event-log.js';
import { syntheticSchemas, uuid } from './support/connection-harness.js';
import { derivMessages, ManualClock } from './support/deriv-fixtures.js';
import {
  MemoryObjectStore,
  MemoryOperationalStore,
  MemorySourceLogStore,
} from './support/memory-stores.js';
import { PREVIOUS, previousConnectionEvents, S } from './support/recovery-harness.js';

// El reintento de la escritura de un objeto del log (ADR-0030 §1 y §2): la agenda, el plazo de cada
// intento, el tope y la alerta. Reloj y temporizador manuales; los almacenes S3 usan un cliente
// falso o el cliente del SDK con un manejador HTTP falso, sin red. Las credenciales son sintéticas.

function forbidAmbientEffects(): void {
  vi.useFakeTimers({ now: new Date('2099-12-31T23:59:59.999Z'), toFake: ['Date'] });
  vi.spyOn(Math, 'random').mockImplementation(() => {
    throw new Error('Math.random no está permitido.');
  });
  vi.stubGlobal('fetch', () => {
    throw new Error('La red no está permitida.');
  });
}

beforeEach(() => {
  forbidAmbientEffects();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const START = '2026-03-02T10:00:00.000Z';
const START_MS = Date.parse(START);

/** Deja correr lo asíncrono pendiente. */
const flush = () =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/** Un fallo de R2, con su código como el de un `S3ServiceException`. */
const unavailable = () =>
  Object.assign(new Error('sintético: no debe salir en la alerta'), { code: 'ServiceUnavailable' });

/**
 * Un reintento con reloj manual. `write` anota a qué hora, en ms desde el inicio, empieza cada
 * intento, y responde con `answer(n)`, el intento número `n` desde 1.
 */
function retryHarness(
  answer: (attempt: number, signal: AbortSignal | undefined) => Promise<void>,
  options: { canWait?: () => boolean } = {},
) {
  const clock = new ManualClock(START);
  const alerts: Parameters<OperationalAlert>[0][] = [];
  const startedAt: number[] = [];
  const waits: string[] = [];
  const retry = new RawWriteRetry({
    alert: (payload) => alerts.push(payload),
    canWait: options.canWait ?? (() => true),
    now: clock.now,
    scheduler: clock.scheduler,
  });
  const write = retry.writer({
    observedRef: () => 'frame-1',
    onWait: (reason) => {
      waits.push(reason);
      return Promise.resolve();
    },
  });
  let outcome: 'pending' | 'resolved' | { readonly error: unknown } = 'pending';
  /**
   * Empieza la escritura y deja correr su primer intento antes de volver: así el reloj no avanza
   * antes de que empiece. Da la promesa de la escritura, que nunca rechaza, en `done`.
   */
  const run = async (): Promise<{ readonly done: Promise<void> }> => {
    const done = write((signal) => {
      startedAt.push(Date.parse(clock.now()) - START_MS);
      return answer(startedAt.length, signal);
    }).then(
      () => {
        outcome = 'resolved';
      },
      (error: unknown) => {
        outcome = { error };
      },
    );
    await flush();
    return { done };
  };
  return {
    alerts,
    clock,
    outcome: () => outcome,
    retry,
    run,
    startedAt,
    waits,
  };
}

describe('la agenda de los reintentos (ADR-0030 §2)', () => {
  it('desde el primer fallo, a los 1, 3, 7, 15 y 31 s, después cada 30 s hasta los 271 s, y el último en el tope', () => {
    const failedAt = 50_000;
    const attempts: number[] = [];
    // Cada intento falla enseguida, a la hora en que empieza.
    let started = 40_000;
    let ended = failedAt;
    for (;;) {
      const next = nextRawWriteAttempt(failedAt, started, ended);
      if (next === null) {
        break;
      }
      attempts.push(next - failedAt);
      started = next;
      ended = next;
    }
    expect(attempts).toEqual([
      1000, 3000, 7000, 15_000, 31_000, 61_000, 91_000, 121_000, 151_000, 181_000, 211_000, 241_000,
      271_000, 300_000,
    ]);
    // Las esperas entre intentos: 1, 2, 4, 8 y 16 s, después 30 s, y 29 s hasta el tope.
    const gaps = attempts.map((at, index) => at - (attempts[index - 1] ?? 0));
    expect(gaps).toEqual([
      1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000, 30_000, 30_000, 30_000, 30_000,
      30_000, 29_000,
    ]);
  });

  it('si un intento sigue en curso a la hora del siguiente, el siguiente sale al terminar, una sola vez', () => {
    // Empezó a 1 s y terminó a 11 s: pasaron las horas de 3 y 7 s, y sale uno solo, enseguida.
    expect(nextRawWriteAttempt(0, 1000, 11_000)).toBe(11_000);
    // El siguiente es el de la primera hora posterior a su inicio, 15 s.
    expect(nextRawWriteAttempt(0, 11_000, 12_000)).toBe(15_000);
  });

  it('el intento del tope es el último, y también el que sigue en curso a esa hora', () => {
    expect(nextRawWriteAttempt(0, RAW_WRITE_RETRY_LIMIT_MS, RAW_WRITE_RETRY_LIMIT_MS)).toBeNull();
    expect(nextRawWriteAttempt(0, 295_000, 305_000)).toBeNull();
    // Uno que termina justo en el tope ya no está en curso: el último sale enseguida.
    expect(nextRawWriteAttempt(0, 290_000, RAW_WRITE_RETRY_LIMIT_MS)).toBe(
      RAW_WRITE_RETRY_LIMIT_MS,
    );
  });
});

describe('RawWriteRetry (ADR-0030 §2 y §3)', () => {
  it('una escritura que falla y después se confirma: espera con la agenda, avisa de cada intento fallido y registra una sola espera', async () => {
    const run = retryHarness((attempt) =>
      attempt <= 3 ? Promise.reject(unavailable()) : Promise.resolve(),
    );
    await run.run();
    expect(run.retry.waiting).toBe(true);
    expect(run.waits).toEqual(['ServiceUnavailable']);
    await run.clock.advance(7000);
    expect(run.outcome()).toBe('resolved');
    expect(run.startedAt).toEqual([0, 1000, 3000, 7000]);
    expect(run.retry.waiting).toBe(false);
    // Una alerta saneada por intento que falla: su número y su motivo, nunca el mensaje.
    expect(run.alerts).toEqual(
      [1, 2, 3].map((attempt) => ({
        attempt: String(attempt),
        event: RAW_OBJECT_WRITE_RETRY,
        observed_ref: 'frame-1',
        reason: 'ServiceUnavailable',
      })),
    );
    expect(JSON.stringify(run.alerts)).not.toContain('sintético');
    // No queda ningún temporizador: ni la espera ni el plazo de los intentos.
    expect(run.clock.pendingDelays()).toEqual([]);
  });

  it('sin confirmarse, el último intento sale en el tope, a los 300 000 ms, y rechaza con su error', async () => {
    const run = retryHarness(() => Promise.reject(unavailable()));
    await run.run();
    await run.clock.advance(RAW_WRITE_RETRY_LIMIT_MS - 1);
    expect(run.outcome()).toBe('pending');
    await run.clock.advance(1);
    expect(run.startedAt).toEqual([
      0, 1000, 3000, 7000, 15_000, 31_000, 61_000, 91_000, 121_000, 151_000, 181_000, 211_000,
      241_000, 271_000, 300_000,
    ]);
    const outcome = run.outcome();
    expect(outcome).not.toBe('pending');
    expect(outcome).not.toBe('resolved');
    expect(failureReason((outcome as { error: unknown }).error)).toBe('ServiceUnavailable');
    expect(run.alerts.map((alert) => alert['attempt'])).toEqual(
      Array.from({ length: 15 }, (_, index) => String(index + 1)),
    );
    expect(run.waits).toHaveLength(1);
    expect(run.retry.waiting).toBe(false);
    expect(run.clock.pendingDelays()).toEqual([]);
  });

  it('cada intento, también el primero, tiene 10 000 ms: uno que no responde falla con TimeoutError, y la espera termina como mucho a los 310 000 ms', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    // Ningún intento responde, ni cuando su señal se aborta.
    const run = retryHarness((_attempt, signal) => {
      signals.push(signal);
      return new Promise<void>(() => undefined);
    });
    await run.run();
    await run.clock.advance(RAW_WRITE_ATTEMPT_TIMEOUT_MS - 1);
    expect(run.waits).toEqual([]);
    await run.clock.advance(1);
    // El primer fallo, a los 10 s: desde ahí cuenta la agenda.
    expect(run.waits).toEqual(['TimeoutError']);
    expect(signals[0]?.aborted).toBe(true);
    expect(failureReason(signals[0]?.reason)).toBe('TimeoutError');

    // El último intento sale a los 300 s del primer fallo y vence a los 310 s.
    await run.clock.advance(RAW_WRITE_RETRY_LIMIT_MS + RAW_WRITE_ATTEMPT_TIMEOUT_MS - 1);
    expect(run.outcome()).toBe('pending');
    await run.clock.advance(1);
    expect(run.outcome()).not.toBe('pending');
    // Desde el primer fallo, a los 10 s: los intentos a 1 s; a 11 y 21 s, al terminar el anterior;
    // a 31 s, en su hora; después cada 30 s, y el último en el tope, a los 300 s.
    expect(run.startedAt.map((at) => at - 10_000)).toEqual([
      -10_000, 1000, 11_000, 21_000, 31_000, 61_000, 91_000, 121_000, 151_000, 181_000, 211_000,
      241_000, 271_000, 300_000,
    ]);
    expect(failureReason((run.outcome() as { error: unknown }).error)).toBe('TimeoutError');
    expect(signals.every((signal) => signal?.aborted === true)).toBe(true);
    expect(run.clock.pendingDelays()).toEqual([]);
  });

  it('una relectura con otros bytes o mayor que el objeto no se reintenta: rechaza enseguida, sin espera', async () => {
    for (const error of [
      Object.assign(new Error('sintético'), { code: 'object_verification_failed' }),
      new ObjectReadError('too_large', 'sha256/abc'),
    ]) {
      const run = retryHarness(() => Promise.reject(error));
      await (
        await run.run()
      ).done;
      expect(run.outcome()).toEqual({ error });
      expect(run.startedAt).toEqual([0]);
      expect(run.waits).toEqual([]);
      expect(run.alerts).toHaveLength(1);
    }
  });

  it('sin poder esperar no espera; si deja de poder durante la espera, termina en el intento siguiente sin hacerlo', async () => {
    const never = retryHarness(() => Promise.reject(unavailable()), { canWait: () => false });
    await (
      await never.run()
    ).done;
    expect(never.startedAt).toEqual([0]);
    expect(never.waits).toEqual([]);
    expect(failureReason((never.outcome() as { error: unknown }).error)).toBe('ServiceUnavailable');

    let canWait = true;
    const later = retryHarness(() => Promise.reject(unavailable()), { canWait: () => canWait });
    await later.run();
    await later.clock.advance(3000);
    expect(later.startedAt).toEqual([0, 1000, 3000]);
    canWait = false;
    await later.clock.advance(4000);
    expect(later.startedAt).toEqual([0, 1000, 3000]);
    expect(later.outcome()).not.toBe('pending');
    expect(later.clock.pendingDelays()).toEqual([]);
  });

  it('cancel termina la espera enseguida; con un intento en curso, ese es el último', async () => {
    const waiting = retryHarness(() => Promise.reject(unavailable()));
    await waiting.run();
    await waiting.clock.advance(1500);
    waiting.retry.cancel();
    await flush();
    expect(waiting.outcome()).not.toBe('pending');
    expect(waiting.startedAt).toEqual([0, 1000]);
    expect(waiting.clock.pendingDelays()).toEqual([]);

    const gates: PromiseWithResolvers<undefined>[] = [];
    const attempting = retryHarness(() => {
      const gate = Promise.withResolvers<undefined>();
      gates.push(gate);
      return gate.promise;
    });
    await attempting.run();
    gates[0]?.reject(unavailable());
    await flush();
    await attempting.clock.advance(1000);
    expect(attempting.startedAt).toEqual([0, 1000]);
    attempting.retry.cancel();
    gates[1]?.reject(unavailable());
    await flush();
    expect(attempting.outcome()).not.toBe('pending');
    expect(attempting.startedAt).toEqual([0, 1000]);
    // Sin escritura en curso, no hace nada: la siguiente escribe como siempre.
    attempting.retry.cancel();
  });
});

/** Una respuesta HTTP sintética, como la que el manejador del SDK le pasa a su deserializador. */
interface FakeResponse {
  readonly body?: Uint8Array;
  readonly headers?: Record<string, string>;
  readonly statusCode: number;
}

/** El cuerpo XML de un error de S3 o de R2, con su código. */
const errorResponse = (statusCode: number, code: string): FakeResponse => ({
  body: new TextEncoder().encode(
    `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>sintético</Message></Error>`,
  ),
  headers: { 'content-type': 'application/xml' },
  statusCode,
});

/**
 * Un `S3ObjectStore` con el cliente real del SDK y un manejador HTTP falso que responde a cada
 * petición, en orden, con `answer(método, número)`: así cada respuesta, también la de error, pasa
 * por el deserializador del SDK, como las de R2. Sin red.
 */
function storeAnswering(answer: (method: string, call: number) => FakeResponse) {
  const methods: string[] = [];
  const client = new S3Client({
    credentials: { accessKeyId: 'clave-sintética', secretAccessKey: 'secreto-sintético' },
    endpoint: 'http://r2-sintetico.invalid',
    forcePathStyle: true,
    maxAttempts: 1,
    region: 'auto',
    requestHandler: {
      destroy: () => undefined,
      handle: (request: { method: string }) => {
        methods.push(request.method);
        const { body, headers = {}, statusCode } = answer(request.method, methods.length);
        return Promise.resolve({
          response: { body: Readable.from(body === undefined ? [] : [body]), headers, statusCode },
        });
      },
      httpHandlerConfigs: () => ({}),
      updateHttpClientConfig: () => undefined,
    } as never,
  });
  return { methods, store: new S3ObjectStore(client, 'buoh-captura', 'logs/000001/') };
}

describe('el reintento con S3ObjectStore (ADR-0030 §1 y §2)', () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const found = (method: string): FakeResponse =>
    method === 'HEAD'
      ? { headers: { 'content-length': '3' }, statusCode: 200 }
      : { body: bytes, headers: { 'content-length': '3' }, statusCode: 200 };

  for (const [status, code] of [
    [412, 'PreconditionFailed'],
    [409, 'ObjectLockedByBucketPolicy'],
  ] as const) {
    it(`un intento que guardó el objeto y falló al releerlo: el siguiente recibe ${String(status)} ${code}, lo verifica y sigue`, async () => {
      // 1: el PUT guarda el objeto; 2: la relectura falla. 3: el PUT del reintento encuentra la
      // clave; 4 y 5: la relectura la verifica.
      const { methods, store } = storeAnswering((method, call) =>
        call === 1
          ? { statusCode: 200 }
          : call === 2
            ? errorResponse(503, 'ServiceUnavailable')
            : call === 3
              ? errorResponse(status, code)
              : found(method),
      );
      const run = retryHarness((_attempt, signal) =>
        writeVerified(store, 'sha256/abc', bytes, 'application/json', signal),
      );
      await run.run();
      // El SDK responde en varios pasos asíncronos.
      await vi.waitFor(() => {
        expect(run.waits).toEqual(['ServiceUnavailable']);
      });
      await run.clock.advance(1000);
      await vi.waitFor(() => {
        expect(run.outcome()).toBe('resolved');
      });
      expect(methods).toEqual(['PUT', 'HEAD', 'PUT', 'HEAD', 'GET']);
    });
  }

  it('un intento cortado por su plazo mientras llega el cuerpo de la relectura falla con TimeoutError, y el siguiente se confirma', async () => {
    const stalled = new Readable({ read: () => undefined });
    stalled.push(new Uint8Array(1));
    let gets = 0;
    const sent: string[] = [];
    const client = {
      send: (command: unknown, options?: { abortSignal?: AbortSignal }) => {
        sent.push(command?.constructor.name ?? '');
        if (command instanceof HeadObjectCommand) {
          return Promise.resolve({ ContentLength: 3 });
        }
        if (command instanceof GetObjectCommand) {
          gets += 1;
          // La primera relectura empieza a llegar y no termina; la señal del intento la corta.
          expect(options?.abortSignal).toBeInstanceOf(AbortSignal);
          return Promise.resolve({ Body: gets === 1 ? stalled : Readable.from([bytes]) });
        }
        return Promise.resolve({});
      },
    };
    const store = new S3ObjectStore(client as never, 'b');
    const run = retryHarness((_attempt, signal) =>
      writeVerified(store, 'sha256/abc', bytes, 'application/json', signal),
    );
    await run.run();
    await vi.waitFor(() => {
      expect(sent).toEqual(['PutObjectCommand', 'HeadObjectCommand', 'GetObjectCommand']);
    });
    await run.clock.advance(RAW_WRITE_ATTEMPT_TIMEOUT_MS);
    await vi.waitFor(() => {
      expect(run.waits).toEqual(['TimeoutError']);
    });
    expect(stalled.destroyed).toBe(true);
    await run.clock.advance(1000);
    await vi.waitFor(() => {
      expect(run.outcome()).toBe('resolved');
    });
    expect(run.alerts.map((alert) => alert['reason'])).toEqual(['TimeoutError']);
  });

  it('con la señal, la escritura la lleva al SDK, y una petición cortada rechaza con su motivo', async () => {
    const controller = new AbortController();
    const received: unknown[] = [];
    const client = {
      send: (_command: unknown, options?: { abortSignal?: AbortSignal }) => {
        received.push(options?.abortSignal);
        controller.abort(Object.assign(new Error('plazo sintético'), { name: 'TimeoutError' }));
        return Promise.reject(Object.assign(new Error('Request aborted'), { name: 'AbortError' }));
      },
    };
    const store = new S3ObjectStore(client as never, 'b');
    await expect(
      store.putIfAbsent('sha256/abc', bytes, 'application/json', { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(received).toEqual([controller.signal]);
    // Con la señal ya abortada no pide nada.
    await expect(
      store.putIfAbsent('sha256/abc', bytes, 'application/json', { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(received).toHaveLength(1);
  });
});

describe('el objeto de un segmento que se cierra (ADR-0030 §1)', () => {
  const profile = createDerivMeasurementProfile({
    schemas: syntheticSchemas(),
    symbol: 'SYNTH_100',
  });

  /**
   * Un log en memoria con la apertura y el tick de la conexión anterior, que rota antes de cada
   * frame después del primero, y un reintento con reloj manual.
   */
  async function rotatingLog() {
    const clock = new ManualClock('2026-03-02T10:00:00.000Z');
    const objects = new MemoryObjectStore();
    const store = new MemorySourceLogStore();
    const alerts: Parameters<OperationalAlert>[0][] = [];
    const retry = new RawWriteRetry({
      alert: (payload) => alerts.push(payload),
      canWait: () => true,
      now: clock.now,
      scheduler: clock.scheduler,
    });
    const openLog = () =>
      SourceEventLog.open({
        objects,
        policy: { ...SEGMENT_POLICY, maximum_raw_frames: 1 },
        source: DERIV_SOURCE,
        store,
        zlibVersion: 'test',
      });
    const log = await openLog();
    const [opened, frame] = previousConnectionEvents();
    if (opened === undefined || frame === undefined) {
      throw new TypeError('Faltan los eventos de la conexión anterior.');
    }
    await log.append(opened);
    await log.append(frame);
    return { alerts, clock, log, objects, openLog, retry, store };
  }

  it('al rotar antes de un evento, la escritura del segmento se repite con la agenda y después se escribe el evento', async () => {
    const run = await rotatingLog();
    const second = buildRawSourceFrame(
      {
        connection_id: PREVIOUS,
        observation_id: uuid(9010),
        payload_utf8: derivMessages.tick(2, S + 2, '100.5'),
        received_at_utc: '2026-03-02T09:59:02.000Z',
      },
      profile,
    );
    // La primera escritura del append es la del segmento que cierra.
    run.objects.armNextPutFailure('ServiceUnavailable');
    const waits: string[] = [];
    const appending = run.log.append(
      second,
      run.retry.writer({
        observedRef: () => second.observation_id,
        onWait: (reason) => {
          waits.push(reason);
          return Promise.resolve();
        },
      }),
    );
    await flush();
    expect(waits).toEqual(['ServiceUnavailable']);
    expect(run.store.closed).toEqual([]);
    await run.clock.advance(1000);
    const result = await appending;
    expect(result.closed?.segment_index).toBe(0);
    expect(result).toMatchObject({ position: 0, segment_index: 1 });
    expect(run.store.closed).toHaveLength(1);
    expect(run.alerts.map((alert) => alert['attempt'])).toEqual(['1']);
  });

  it('el cierre a pedido del ingestor (rotate) se repite, con una sola incidencia y el ID del cierre pedido solo con el fallo', async () => {
    const run = await rotatingLog();
    let sequence = 0;
    const operational = new MemoryOperationalStore();
    const registry = await OperationalRegistry.open({
      alert: (payload) => run.alerts.push(payload),
      source: DERIV_SOURCE,
      store: operational,
    });
    const ingestor = new RawFirstIngestor({
      log: run.log,
      nextId: () => uuid((sequence += 1)),
      now: run.clock.now,
      profile,
      rawWrites: run.retry,
      registry,
      reopenLog: run.openLog,
      sink: { invalidFrame: () => undefined, tick: () => undefined },
    });
    run.objects.armNextPutFailure('ServiceUnavailable');
    const rotating = ingestor.rotate('requested');
    await flush();
    expect(registry.openConditionTypes()).toEqual(['persistence_unavailable']);
    expect(operational.incidents).toEqual([
      expect.objectContaining({
        evidence: { reason: 'ServiceUnavailable', stage: 'raw_object_write' },
        observed_ref: uuid(1),
      }),
    ]);
    expect(ingestor.waiting).toBe(true);
    await run.clock.advance(1000);
    expect(await rotating).toMatchObject({ segment: { segment_index: 0 }, status: 'closed' });
    expect(ingestor.waiting).toBe(false);
    expect(operational.incidents).toHaveLength(1);
    expect(sequence).toBe(1);
  });
});

it('el plazo de cada intento es el plazo por petición de data:health (ADR-0030 §2)', () => {
  expect(RAW_WRITE_ATTEMPT_TIMEOUT_MS).toBe(HEALTH_REQUEST_TIMEOUT_MS);
});
