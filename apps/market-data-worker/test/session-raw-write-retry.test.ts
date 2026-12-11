import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  RAW_OBJECT_WRITE_RETRY,
  RAW_WRITE_RETRY_LIMIT_MS,
} from '../src/ingestion/raw-write-retry.js';
import { LOG_CUT_CHECK_MS, LogCutWatch, logLocation, type LogCutDecision } from '../src/index.js';
import { REQUEST_TIMEOUT_MS } from '../src/deriv/connection.js';
import { settle, START_EPOCH, uuid } from './support/connection-harness.js';
import { derivMessages } from './support/deriv-fixtures.js';
import {
  E,
  pagesSent,
  previousConnectionEvents,
  recovering,
  REQUEST,
  S,
} from './support/recovery-harness.js';
import { sessionHarness, type SessionRun } from './support/session-harness.js';

// La captura durante un fallo de R2 (ADR-0030 §2 a §4), en la sesión de ingesta: la escritura del
// objeto de un frame falla y se repite con la conexión abierta. Reloj y temporizador manuales,
// sockets falsos, IDs secuenciales, almacenes en memoria y esquemas sintéticos; ningún precio es de
// mercado. Tras `subscribe`, los IDs 1 a 4 son la conexión, su apertura, el catálogo y el primer
// tick.

function forbidAmbientEffects(): void {
  vi.useFakeTimers({ now: new Date('2099-12-31T23:59:59.999Z'), toFake: ['Date'] });
  vi.spyOn(Math, 'random').mockImplementation(() => {
    throw new Error('Math.random no está permitido.');
  });
  vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() => {
    throw new Error('crypto.randomUUID no está permitido.');
  });
  vi.stubGlobal('fetch', () => {
    throw new Error('La red no está permitida.');
  });
  vi.stubGlobal('WebSocket', function forbidden() {
    throw new Error('El WebSocket global no está permitido.');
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

/** Las alertas del reintento, sin las demás. */
const retryAlerts = (run: SessionRun) =>
  run.alerts.filter((alert) => alert['event'] === RAW_OBJECT_WRITE_RETRY);

/** Las incidencias `persistence_unavailable` del registro operativo. */
const persistenceIncidents = (run: SessionRun) =>
  run.operational.incidents.filter(
    (incident) => incident.incident_type === 'persistence_unavailable',
  );

/** Los frames durables del log, con su ID y su hora de recepción, en orden. */
async function frames(run: SessionRun) {
  return (await run.events()).flatMap((event) =>
    event.kind === 'raw_source_frame'
      ? [{ id: event.observation_id, received_at_utc: event.received_at_utc }]
      : [],
  );
}

/** Una sesión suscrita cuyo tick siguiente (ID 5, a las 10:00:00.000) no se guarda en R2. */
async function failingSecondTick(options: Parameters<typeof sessionHarness>[0] = {}) {
  const run = await sessionHarness({ ...options, rawWriteRetry: true });
  await run.subscribe(run.socket(1), START_EPOCH);
  run.objects.armNextPutFailure('ServiceUnavailable');
  run.socket(1).text(derivMessages.tick(2, START_EPOCH + 1, '100.5'));
  await settle();
  return run;
}

describe('la sesión mientras una escritura del log espera (ADR-0030 §2 y §3)', () => {
  it('una escritura que falla y después se confirma: sin cierre ni reconexión, los frames en su orden y con su hora, los ticks solo después de ser durables, una incidencia y su condición resuelta por el primer evento durable posterior', async () => {
    const run = await failingSecondTick();
    // La incidencia de la espera, una sola, y su condición: `data:health` da `paused`.
    expect(run.registry.openConditionTypes()).toEqual(['persistence_unavailable']);
    expect(persistenceIncidents(run)).toEqual([
      expect.objectContaining({
        evidence: { reason: 'ServiceUnavailable', stage: 'raw_object_write' },
        observed_ref: uuid(5),
        severity: 'critical',
      }),
    ]);
    expect(retryAlerts(run)).toEqual([
      {
        attempt: '1',
        event: RAW_OBJECT_WRITE_RETRY,
        observed_ref: uuid(5),
        reason: 'ServiceUnavailable',
      },
    ]);
    // El tick siguiente (ID 6) llega durante la espera y espera en la cola.
    await run.clock.advance(400);
    run.socket(1).text(derivMessages.tick(2, START_EPOCH + 2, '100.6'));
    await settle();
    expect(run.ticks).toHaveLength(1);
    expect(run.socket(1).ended).toBeNull();
    // Mientras espera, el log no está en el momento limpio del corte.
    expect(await run.session.liveView()).toBeNull();

    // El reintento, a 1 s del fallo, se confirma, y después el frame que esperaba.
    await run.clock.advance(600);
    await settle();
    expect(run.ticks.map((tick) => tick.event_time_utc)).toEqual([
      '2026-03-02T10:00:00.000Z',
      '2026-03-02T10:00:01.000Z',
      '2026-03-02T10:00:02.000Z',
    ]);
    expect((await frames(run)).slice(-2)).toEqual([
      { id: uuid(5), received_at_utc: '2026-03-02T10:00:00.000Z' },
      { id: uuid(6), received_at_utc: '2026-03-02T10:00:00.400Z' },
    ]);
    expect(run.sockets).toHaveLength(1);
    expect(run.socket(1).ended).toBeNull();
    expect((await run.events()).map((event) => event.kind)).not.toContain('connection_closed');
    // El frame que falló no la resuelve, porque no es posterior a la apertura; sí el siguiente.
    expect(run.registry.openConditionTypes()).toEqual([]);
    const resolution = run.operational.conditions.at(-1);
    expect(resolution).toMatchObject({
      action: 'resolved',
      resolution_reason: 'persistence_restored',
    });
    expect(resolution?.cause_refs).toContain(uuid(6));
    expect(resolution?.cause_refs).not.toContain(uuid(5));
    expect(persistenceIncidents(run)).toHaveLength(1);
    expect(retryAlerts(run)).toHaveLength(1);
    expect(await run.session.liveView()).not.toBeNull();

    run.session.stop();
    run.socket(1).text(derivMessages.forgetAll(3));
    await settle();
    expect((await run.done).end).toEqual({ status: 'completed' });
  });

  it('un intento que guardó el objeto y falló al releerlo: el siguiente lo encuentra, lo verifica y sigue', async () => {
    const run = await sessionHarness({ rawWriteRetry: true });
    await run.subscribe(run.socket(1), START_EPOCH);
    run.objects.armNextGetFailure('ServiceUnavailable');
    run.socket(1).text(derivMessages.tick(2, START_EPOCH + 1, '100.5'));
    await settle();
    const stored = run.objects.objects.size;
    expect(run.ticks).toHaveLength(1);

    await run.clock.advance(1000);
    expect(run.ticks).toHaveLength(2);
    // El objeto ya estaba guardado: el reintento no escribe otro.
    expect(run.objects.objects.size).toBe(stored);
    expect(run.socket(1).ended).toBeNull();
    expect(run.registry.openConditionTypes()).toEqual(['persistence_unavailable']);
    // Lo resuelve el siguiente evento durable posterior a la apertura.
    await run.clock.advance(500);
    run.socket(1).text(derivMessages.tick(2, START_EPOCH + 2, '100.6'));
    await settle();
    expect(run.registry.openConditionTypes()).toEqual([]);
    run.session.stop();
  });

  it('la respuesta al ping llega durante la espera y no cierra la conexión: su plazo termina al recibirla', async () => {
    const run = await sessionHarness({ answerPings: true, rawWriteRetry: true });
    await run.subscribe(run.socket(1), START_EPOCH);
    await run.clock.advance(1000);
    // R2 falla desde el tick siguiente, también con el ping de los 45 s y su respuesta en la cola.
    run.objects.failPut = () => true;
    run.socket(1).text(derivMessages.tick(2, START_EPOCH + 1, '100.5'));
    await settle();
    await run.clock.advance(49_000);
    expect(
      run
        .socket(1)
        .requests()
        .filter((request) => 'ping' in request),
    ).toHaveLength(1);
    // A los 60 s, el plazo de 15 000 ms del ping ya habría cerrado la conexión con `ping_timeout`.
    await run.clock.advance(10_000);
    expect(run.socket(1).ended).toBeNull();
    run.objects.failPut = () => false;
    // El intento de los 61 s desde el fallo, a las 10:01:02, se confirma.
    await run.clock.advance(2000);
    await settle();
    expect(run.socket(1).ended).toBeNull();
    expect(run.ticks).toHaveLength(2);
    expect(run.registry.openConditionTypes()).toEqual([]);
    expect(run.sockets).toHaveLength(1);
    run.session.stop();
  });
});

describe('lo que no se reintenta y cuando la espera termina (ADR-0030 §1, §2 y §4)', () => {
  it('object_verification_failed no se reintenta: la conexión se cierra enseguida, como hoy', async () => {
    const run = await sessionHarness({ rawWriteRetry: true });
    await run.subscribe(run.socket(1), START_EPOCH);
    let altered = false;
    run.objects.onRead = (_key, bytes) => {
      if (altered) {
        return bytes;
      }
      altered = true;
      return new Uint8Array(bytes.byteLength);
    };
    run.socket(1).text(derivMessages.tick(2, START_EPOCH + 1, '100.5'));
    await settle();
    expect(run.socket(1).ended).toBe('terminate');
    expect(retryAlerts(run)).toEqual([
      expect.objectContaining({ attempt: '1', reason: 'object_verification_failed' }),
    ]);
    expect(persistenceIncidents(run)).toEqual([
      expect.objectContaining({
        evidence: { reason: 'object_verification_failed', stage: 'raw_object_write' },
      }),
    ]);
    // El camino de hoy: espera, repara el cierre y vuelve a conectar.
    expect(run.clock.pendingDelays()).toEqual([500]);
    await run.clock.advance(501);
    expect(run.sockets).toHaveLength(2);
    run.session.stop();
    const result = await run.done;
    expect(result.connections[0]?.end).toEqual({
      detail: 'raw_object_write',
      reason: 'persistence_unavailable',
      status: 'paused',
    });
  });

  it('un fallo del índice no se reintenta: la conexión se cierra enseguida, sin alerta del reintento', async () => {
    const run = await sessionHarness({ rawWriteRetry: true });
    await run.subscribe(run.socket(1), START_EPOCH);
    run.sourceLog.armNextIndexFailure();
    run.socket(1).text(derivMessages.tick(2, START_EPOCH + 1, '100.5'));
    await settle();
    expect(run.socket(1).ended).toBe('terminate');
    expect(retryAlerts(run)).toEqual([]);
    expect(persistenceIncidents(run)).toEqual([
      expect.objectContaining({
        evidence: { reason: 'synthetic_index_failure', stage: 'source_event_index' },
      }),
    ]);
    run.session.stop();
  });

  it('en el tope, el último intento falla y la captura sigue el camino de hoy, sin otra incidencia: repara el cierre y vuelve a conectar', async () => {
    const run = await sessionHarness({ answerPings: true, rawWriteRetry: true });
    await run.subscribe(run.socket(1), START_EPOCH);
    run.objects.failPut = () => true;
    run.socket(1).text(derivMessages.tick(2, START_EPOCH + 1, '100.5'));
    await settle();

    await run.clock.advance(RAW_WRITE_RETRY_LIMIT_MS - 1);
    expect(run.socket(1).ended).toBeNull();
    await run.clock.advance(1);
    await settle();
    expect(run.socket(1).ended).toBe('terminate');
    expect(retryAlerts(run)).toHaveLength(15);
    expect(persistenceIncidents(run)).toHaveLength(1);
    expect(run.registry.openConditionTypes()).toEqual(['persistence_unavailable']);

    run.objects.failPut = () => false;
    await run.clock.advance(500);
    // El cierre reparado la resuelve, como hoy.
    expect(run.registry.openConditionTypes()).toEqual([]);
    expect((await run.events()).at(-1)).toMatchObject({
      kind: 'connection_closed',
      reason: 'close_not_recorded',
    });
    await run.clock.advance(1);
    expect(run.sockets).toHaveLength(2);
    run.session.stop();
    expect((await run.done).connections[0]?.end).toEqual({
      detail: 'raw_object_write',
      reason: 'persistence_unavailable',
      status: 'paused',
    });
  });

  it('la cola llena termina la espera: la entrada se cierra con su límite, registra source_limit_exceeded y una sola persistence_unavailable', async () => {
    const run = await failingSecondTick();
    let sent = 0;
    while (run.socket(1).ended === null && sent < 2000) {
      run.socket(1).text(derivMessages.tick(2, START_EPOCH + 2 + sent, '100.6'));
      sent += 1;
    }
    await settle();
    expect(run.socket(1).ended).toBe('terminate');
    expect(sent).toBeLessThan(2000);
    expect(run.registry.openConditionTypes()).toEqual([
      'persistence_unavailable',
      'source_limit_exceeded',
    ]);
    expect(persistenceIncidents(run)).toHaveLength(1);
    // Ningún tick salió de la espera.
    expect(run.ticks).toHaveLength(1);
    run.session.stop();
    const result = await run.done;
    expect(result.connections[0]?.end).toEqual({
      detail: null,
      reason: 'in_memory_queue_events',
      status: 'paused',
    });
  });

  it('el bloqueo perdido, sin otro proceso que lo tenga, termina la espera en el intento siguiente: la sesión toma otro, repara el cierre y vuelve a conectar', async () => {
    const run = await failingSecondTick();
    // R2 sigue fallando: sin el bloqueo, la espera termina sin el intento de 1 s.
    run.objects.failPut = () => true;
    run.provider.lock(1).lose();
    await run.clock.advance(1000);
    await settle();
    expect(run.socket(1).ended).toBe('terminate');
    // El intento de 1 s no salió: sin bloqueo, la espera terminó.
    expect(retryAlerts(run)).toHaveLength(1);
    expect(persistenceIncidents(run)).toHaveLength(1);
    // R2 vuelve. Después de la espera entre intentos, toma otro bloqueo y repara el cierre antes del
    // socket.
    run.objects.failPut = () => false;
    await run.clock.advance(500);
    await run.clock.advance(1);
    expect(run.timeline).toEqual(['acquire:1', 'connect:1', 'release:1', 'acquire:2', 'connect:2']);
    expect((await run.events()).at(-1)).toMatchObject({ reason: 'close_not_recorded' });
    run.session.stop();
  });

  it('el bloqueo perdido, con otro proceso que lo tiene, termina la espera y la sesión con source_lock_taken', async () => {
    const run = await failingSecondTick({ locks: ['lock', 'taken'] });
    run.objects.failPut = () => true;
    run.provider.lock(1).lose();
    await run.clock.advance(1000);
    expect(run.socket(1).ended).toBe('terminate');
    await run.clock.advance(500);
    const result = await run.done;
    expect(result.end).toEqual({ detail: null, reason: 'source_lock_taken', status: 'failed' });
    expect(run.sockets).toHaveLength(1);
    expect(persistenceIncidents(run)).toHaveLength(1);
  });

  it('la parada durante la espera la termina enseguida: la sesión termina sin reconectar, y el cierre queda para el próximo arranque', async () => {
    const run = await failingSecondTick();
    await run.clock.advance(500);
    run.session.stop();
    await settle();
    expect(run.socket(1).ended).toBe('terminate');
    const result = await run.done;
    expect(result.connections[0]?.end).toEqual({
      detail: 'raw_object_write',
      reason: 'persistence_unavailable',
      status: 'paused',
    });
    expect(retryAlerts(run)).toHaveLength(1);
    expect(persistenceIncidents(run)).toHaveLength(1);
    expect((await run.events()).map((event) => event.kind)).not.toContain('connection_closed');
    await run.clock.advance(600_000);
    expect(run.sockets).toHaveLength(1);
  });
});

describe('el corte y las páginas de historia durante una espera (ADR-0030 §2 y §3)', () => {
  it('el corte no se decide durante una espera, y sí al terminar', async () => {
    // La sesión captura en la hora de corte del log 2, cuya primera escritura fue el lunes anterior.
    const cut = '2026-03-09T00:00:00.000Z';
    const run = await sessionHarness({ answerPings: true, rawWriteRetry: true, start: cut });
    const epoch = Date.parse(cut) / 1000;
    await run.subscribe(run.socket(1), epoch);
    const decisions: LogCutDecision[] = [];
    const watch = new LogCutWatch({
      alert: () => undefined,
      log: logLocation(2),
      now: run.clock.now,
      onCut: (decision) => decisions.push(decision),
      reads: {
        firstWrite: () => Promise.resolve('2026-03-02T10:00:00.000Z'),
        readiness: () => Promise.resolve('ready'),
      },
      scheduler: run.clock.scheduler,
      session: run.session,
    });
    run.objects.failPut = () => true;
    run.socket(1).text(derivMessages.tick(2, epoch + 1, '100.5'));
    await settle();

    watch.start();
    await run.clock.advance(0);
    expect(decisions).toEqual([]);
    // A los 30 s sigue esperando: el intento siguiente es a los 31 s.
    await run.clock.advance(LOG_CUT_CHECK_MS);
    expect(decisions).toEqual([]);
    expect(run.session.running()).toBe(true);
    run.objects.failPut = () => false;
    await run.clock.advance(1000);
    expect(run.ticks).toHaveLength(2);
    // En el sondeo siguiente, con la espera terminada, corta.
    await run.clock.advance(LOG_CUT_CHECK_MS - 1000);
    expect(decisions).toEqual([{ forced: false, log: logLocation(2), next: logLocation(3) }]);
    expect(run.session.running()).toBe(false);
    watch.stop();
  });

  it('una espera que empieza mientras se lee la vista tampoco deja cortar: lo leído es de antes del fallo', async () => {
    // El log ya tiene un segmento cerrado, así que la vista lo lee del índice; la lectura espera a
    // `gate` mientras `hold`.
    const gate = Promise.withResolvers<undefined>();
    let hold = false;
    let held = 0;
    const run = await sessionHarness({
      beforeStart: ({ sourceLog }) => {
        const list = sourceLog.listClosedSegments.bind(sourceLog);
        vi.spyOn(sourceLog, 'listClosedSegments').mockImplementation(async (...args) => {
          const value = await list(...args);
          if (hold) {
            held += 1;
            await gate.promise;
          }
          return value;
        });
      },
      closeSegment: true,
      events: previousConnectionEvents(),
      rawWriteRetry: true,
    });
    await run.subscribe(run.socket(1), E, '100.75');
    expect(await run.session.liveView()).not.toBeNull();

    hold = true;
    const reading = run.session.liveView();
    await settle();
    expect(held).toBe(1);
    // Mientras se lee, falla la escritura del tick siguiente y empieza la espera.
    run.objects.armNextPutFailure('ServiceUnavailable');
    run.socket(1).text(derivMessages.tick(2, E + 1, '100.8'));
    await settle();
    expect(retryAlerts(run)).toHaveLength(1);
    hold = false;
    gate.resolve(undefined);
    expect(await reading).toBeNull();
    // Al terminar la espera, la vista vuelve.
    await run.clock.advance(1000);
    expect(await run.session.liveView()).not.toBeNull();
    run.session.stop();
  });

  it('una espera que empieza y termina sin confirmarse durante una lectura de la vista tampoco deja cortar', async () => {
    const gate = Promise.withResolvers<undefined>();
    let hold = false;
    const run = await sessionHarness({
      beforeStart: ({ sourceLog }) => {
        const list = sourceLog.listClosedSegments.bind(sourceLog);
        vi.spyOn(sourceLog, 'listClosedSegments').mockImplementation(async (...args) => {
          const value = await list(...args);
          if (hold) {
            await gate.promise;
          }
          return value;
        });
      },
      closeSegment: true,
      events: previousConnectionEvents(),
      rawWriteRetry: true,
    });
    await run.subscribe(run.socket(1), E, '100.75');
    hold = true;
    const reading = run.session.liveView();
    await settle();
    // Mientras se lee: la escritura falla, se pierde el bloqueo y la espera termina sin confirmarla.
    run.objects.failPut = () => true;
    run.socket(1).text(derivMessages.tick(2, E + 1, '100.8'));
    await settle();
    run.provider.lock(1).lose();
    await run.clock.advance(1000);
    await settle();
    expect(run.socket(1).ended).toBe('terminate');
    hold = false;
    gate.resolve(undefined);
    expect(await reading).toBeNull();
    run.session.stop();
  });

  it('una página de historia que llega durante la espera no vence: se interpreta cuando es durable, sin pedirla otra vez', async () => {
    const run = await recovering({ rawWrites: true });
    const outcome = run.connection.recoverHistory(REQUEST);
    await settle();
    expect(pagesSent(run)).toHaveLength(1);
    // R2 falla con el tick siguiente; la página llega mientras tanto y espera en la cola.
    run.objects.failPut = () => true;
    run.socket().text(derivMessages.tick(2, E + 3, '100.8'));
    await settle();
    run.socket().text(derivMessages.history(3, [S, S + 20, E], ['100.25', '100.5', '100.75']));
    await settle();
    // Pasado el plazo de 15 000 ms, la página no venció.
    await run.clock.advance(REQUEST_TIMEOUT_MS + 1000);
    expect(run.socket().ended).toBeNull();
    run.objects.failPut = () => false;
    // El intento de los 31 s desde el fallo se confirma, y la página después.
    await run.clock.advance(15_000);
    const finished = await outcome;
    expect(finished).toMatchObject({ attempts: 1, durable: true, pages: 1, status: 'finished' });
    expect(pagesSent(run)).toHaveLength(1);
    expect(run.socket().ended).toBeNull();
  });
});
