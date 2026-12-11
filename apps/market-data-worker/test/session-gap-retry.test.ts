import { sha256Hex, type SourceEvent } from '@buoh/contracts';
import {
  DataView,
  deriveMarketData,
  emptyLiveDerivationState,
  foldLiveDerivation,
} from '@buoh/domain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDerivMeasurementProfile } from '../src/deriv/profile.js';
import { contentKey } from '../src/object-keys.js';
import { settle, START_EPOCH, syntheticSchemas, uuid } from './support/connection-harness.js';
import { derivMessages, type FakeDerivSocket } from './support/deriv-fixtures.js';
import { S, STOPPED_GAP, unresolvedGapEvents } from './support/recovery-harness.js';
import { sessionHarness, type SessionRun } from './support/session-harness.js';

// El reintento de un hueco que quedó sin resolver (ADR-0029 §2 a §4), en la sesión de ingesta. El
// log ya tiene un `HistoryRecoveryResult` `unavailable` de las 09:59:55 (`unresolvedGapEvents`):
// su agenda pide a las 10:04:55, 10:14:55, 10:59:55, 12:59:55 y después cada 6 horas. Reloj y
// temporizador manuales, sockets falsos, IDs secuenciales, almacenes en memoria y esquemas
// sintéticos; ningún precio es de mercado.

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

const profile = createDerivMeasurementProfile({ schemas: syntheticSchemas(), symbol: 'SYNTH_100' });

/** El fin del hueco sin resolver, S + 50: el segundo de su extremo posterior. */
const END = S + 50;
/** Una sesión que arranca a las 11:10, después del tercer reintento (10:59:55) y antes del cuarto. */
const MID_AGENDA = '2026-03-02T11:10:00.000Z';
const MID_AGENDA_EPOCH = Date.parse(MID_AGENDA) / 1000;
/** De las 10:00:00 al primer reintento, a las 10:04:55. */
const TO_FIRST_RETRY_MS = 295_000;

/** Las páginas de historia que pidió el socket, sin las demás peticiones. */
const pages = (socket: FakeDerivSocket) =>
  socket.requests().filter((request) => 'ticks_history' in request);

/** La página del hueco sin resolver, con cualquier `req_id`: desde S hasta S + 50. */
const retryPage: unknown = expect.objectContaining({
  end: String(END),
  start: S,
  ticks_history: 'SYNTH_100',
});

/** El `req_id` de la última página pedida. */
function lastReqId(socket: FakeDerivSocket): number {
  const last = pages(socket).at(-1);
  if (typeof last?.['req_id'] !== 'number') {
    throw new TypeError('No se pidió ninguna página.');
  }
  return last['req_id'];
}

/** Responde la última página con la historia del hueco: S y S + 50, con la cotización de S dada. */
async function answer(socket: FakeDerivSocket, startQuote = '100.25'): Promise<void> {
  socket.text(derivMessages.history(lastReqId(socket), [S, END], [startQuote, '100.5']));
  await settle();
}

/** Los `HistoryRecoveryResult` del log. */
async function results(run: SessionRun): Promise<SourceEvent[]> {
  return (await run.events()).filter((event) => event.kind === 'history_recovery_result');
}

/** Para la sesión y responde su `forget_all`. */
async function stopSession(run: SessionRun, socket: FakeDerivSocket) {
  run.session.stop();
  const forget = socket.requests().find((request) => 'forget_all' in request);
  if (typeof forget?.['req_id'] !== 'number') {
    throw new TypeError('La parada no pidió forget_all.');
  }
  socket.text(derivMessages.forgetAll(forget['req_id']));
  return run.done;
}

const unresolvedAlert = (reason: string, status: string) => ({
  event: 'history_retry_unresolved',
  reason,
  status,
  symbol: 'SYNTH_100',
});

describe('el reintento de un hueco sin resolver (ADR-0029)', () => {
  it('sigue la agenda con el reloj: el primero a los 5 minutos y el segundo a los 15, por la conexión suscrita, con el mismo rango', async () => {
    const run = await sessionHarness({ answerPings: true, events: unresolvedGapEvents() });
    await run.subscribe(run.socket(1), START_EPOCH, '100.75');
    await run.clock.advance(TO_FIRST_RETRY_MS - 1);
    expect(pages(run.socket(1))).toEqual([]);
    await run.clock.advance(1);
    await settle();
    expect(pages(run.socket(1))).toEqual([retryPage]);

    // El extremo de S con otra cotización: `partial` con `history_boundary_mismatch`, sin repetir.
    await answer(run.socket(1), '100.3');
    expect(run.alerts).toEqual([unresolvedAlert('history_boundary_mismatch', 'partial')]);
    // No queda ningún resultado nuevo, y el log sigue plegándose con la condición abierta.
    expect(await results(run)).toHaveLength(1);
    const events = await run.events();
    expect(
      foldLiveDerivation(emptyLiveDerivationState(), events, profile).open_conditions,
    ).toHaveLength(1);
    expect(deriveMarketData([events], profile).openConditionTypes).toEqual([
      'event_gap_unresolved',
    ]);
    await run.clock.advance(600_000 - 1);
    expect(pages(run.socket(1))).toHaveLength(1);
    await run.clock.advance(1);
    await settle();
    expect(pages(run.socket(1))).toEqual([retryPage, retryPage]);
    await answer(run.socket(1));
    await stopSession(run, run.socket(1));
  });

  it('un complete resuelve la condición en la derivación completa, en el pliegue y en la vista de cada instante, desde la hora del resultado', async () => {
    const run = await sessionHarness({ answerPings: true, events: unresolvedGapEvents() });
    await run.subscribe(run.socket(1), START_EPOCH, '100.75');
    await run.clock.advance(TO_FIRST_RETRY_MS);
    await settle();
    await answer(run.socket(1));
    await stopSession(run, run.socket(1));

    const events = await run.events();
    const complete = events.findIndex(
      (event) => event.kind === 'history_recovery_result' && event.status === 'complete',
    );
    const result = events[complete];
    expect(result).toMatchObject({
      connection_id: uuid(1),
      ...STOPPED_GAP,
      occurred_at_utc: '2026-03-02T10:04:55.000Z',
      recovered_event_count: 0,
      status: 'complete',
    });
    expect(run.alerts).toEqual([]);

    // La derivación completa y el pliegue: abierta hasta el resultado y resuelta con él.
    const before = events.slice(0, complete);
    expect(deriveMarketData([before], profile).openConditionTypes).toEqual([
      'event_gap_unresolved',
    ]);
    expect(deriveMarketData([events], profile).openConditionTypes).toEqual([]);
    expect(
      foldLiveDerivation(emptyLiveDerivationState(), before, profile).open_conditions,
    ).toHaveLength(1);
    expect(foldLiveDerivation(emptyLiveDerivationState(), events, profile).open_conditions).toEqual(
      [],
    );

    // La vista de cada instante: el cambio de salud llega con el resultado, a su hora.
    const view = new DataView(profile);
    const place = { dataset_id: `sha256:${sha256Hex('log')}`, segment_index: 0 };
    const healths = events
      .flatMap((event) => view.apply(event, place))
      .filter((item) => item.kind === 'health');
    const resultId = result?.kind === 'history_recovery_result' ? result.event_id : null;
    const at = healths.findIndex((item) => item.source_event_id === resultId);
    expect(healths[at]).toMatchObject({
      instant_utc: '2026-03-02T10:04:55.000Z',
      open_conditions: [],
    });
    expect(healths[at - 1]?.open_conditions).toEqual([
      expect.objectContaining({ condition_type: 'event_gap_unresolved', symbol: 'SYNTH_100' }),
    ]);
  });

  it('un unavailable no se persiste: tres intentos con error dejan solo sus respuestas y la alerta, y el log sigue derivándose', async () => {
    const run = await sessionHarness({ answerPings: true, events: unresolvedGapEvents() });
    await run.subscribe(run.socket(1), START_EPOCH, '100.75');
    await run.clock.advance(TO_FIRST_RETRY_MS);
    await settle();
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      run.socket(1).text(derivMessages.historyError(lastReqId(run.socket(1)), 'RequestTimeout'));
      await settle();
      if (attempt < 3) {
        await run.clock.advance(30_000);
        await settle();
      }
    }
    expect(pages(run.socket(1))).toHaveLength(3);
    expect(run.alerts).toEqual([unresolvedAlert('history_error_response', 'unavailable')]);
    // Solo el resultado de la ejecución anterior.
    expect(await results(run)).toHaveLength(1);
    const events = await run.events();
    expect(foldLiveDerivation(emptyLiveDerivationState(), events, profile).open_conditions).toEqual(
      [
        expect.objectContaining({
          condition: expect.objectContaining({ action: 'opened' }) as unknown,
        }) as unknown,
      ],
    );
    expect(deriveMarketData([events], profile).openConditionTypes).toEqual([
      'event_gap_unresolved',
    ]);
    // La agenda sigue: el siguiente, a las 10:14:55.
    expect(run.clock.pendingDelays()).toContain(600_000 - 60_000);
    const end = await stopSession(run, run.socket(1));
    expect(end.end).toEqual({ status: 'completed' });
  });

  it('una sesión que arranca a mitad de la agenda pide una sola vez el reintento vencido y sigue con la hora siguiente', async () => {
    const run = await sessionHarness({
      answerPings: true,
      events: unresolvedGapEvents(),
      start: MID_AGENDA,
    });
    await run.subscribe(run.socket(1), MID_AGENDA_EPOCH, '100.75');
    await settle();
    // Pasaron los de las 10:04:55, 10:14:55 y 10:59:55: sale uno solo.
    expect(pages(run.socket(1))).toEqual([retryPage]);
    await answer(run.socket(1), '100.3');
    // El siguiente, a las 12:59:55.
    const toNext = Date.parse('2026-03-02T12:59:55.000Z') - Date.parse(MID_AGENDA);
    await run.clock.advance(toNext - 1);
    expect(pages(run.socket(1))).toHaveLength(1);
    await run.clock.advance(1);
    await settle();
    expect(pages(run.socket(1))).toHaveLength(2);
    await answer(run.socket(1));
    await stopSession(run, run.socket(1));
  });

  it.each(['history_error_response', 'history_timeout', 'history_boundary_missing'])(
    'reintenta un hueco con %s',
    async (reason) => {
      const run = await sessionHarness({
        answerPings: true,
        events: unresolvedGapEvents(reason),
        start: MID_AGENDA,
      });
      await run.subscribe(run.socket(1), MID_AGENDA_EPOCH, '100.75');
      await settle();
      expect(pages(run.socket(1))).toEqual([retryPage]);
      await answer(run.socket(1));
      await stopSession(run, run.socket(1));
    },
  );

  it.each(['history_invalid', 'history_page_limit', 'history_boundary_mismatch'])(
    'no reintenta un hueco con %s: la misma petición daría la misma respuesta',
    async (reason) => {
      const run = await sessionHarness({
        answerPings: true,
        events: unresolvedGapEvents(reason),
        start: MID_AGENDA,
      });
      await run.subscribe(run.socket(1), MID_AGENDA_EPOCH, '100.75');
      await run.clock.advance(60_000);
      await settle();
      expect(pages(run.socket(1))).toEqual([]);
      expect(run.alerts).toEqual([]);
      await stopSession(run, run.socket(1));
    },
  );

  it('no sale sin una conexión suscrita: espera el primer tick de la conexión', async () => {
    const run = await sessionHarness({ events: unresolvedGapEvents(), start: MID_AGENDA });
    const socket = run.socket(1);
    socket.open();
    await settle();
    socket.text(derivMessages.catalog(1));
    await settle();
    await run.clock.advance(10_000);
    expect(pages(socket)).toEqual([]);
    socket.text(derivMessages.tick(2, MID_AGENDA_EPOCH + 10, '100.75'));
    await settle();
    await settle();
    expect(pages(socket)).toEqual([retryPage]);
    await answer(socket);
    await stopSession(run, socket);
  });

  it('no sale mientras el símbolo tiene una continuidad pendiente ni mientras corre su recuperación: el hueco nuevo va primero', async () => {
    // La ejecución anterior se cortó después del resultado: queda además un hueco desde S + 50.
    const run = await sessionHarness({
      answerPings: true,
      events: unresolvedGapEvents('history_error_response', { remoteClose: true }),
      start: MID_AGENDA,
    });
    const socket = run.socket(1);
    await run.subscribe(socket, MID_AGENDA_EPOCH, '100.75');
    await run.clock.advance(1999);
    expect(pages(socket)).toEqual([]);
    await run.clock.advance(1);
    // La recuperación del hueco nuevo, desde S + 50 hasta el primer tick de esta conexión.
    const newGap: unknown = expect.objectContaining({ end: String(MID_AGENDA_EPOCH), start: END });
    expect(pages(socket)).toEqual([newGap]);
    await run.clock.advance(5000);
    expect(pages(socket)).toEqual([newGap]);

    socket.text(
      derivMessages.history(lastReqId(socket), [END, MID_AGENDA_EPOCH], ['100.5', '100.75']),
    );
    await settle();
    await settle();
    expect(pages(socket)).toEqual([newGap, retryPage]);
    await answer(socket);
    expect(
      (await results(run)).map((event) => event.kind === 'history_recovery_result' && event.status),
    ).toEqual(['unavailable', 'complete', 'complete']);
    expect(deriveMarketData([await run.events()], profile).openConditionTypes).toEqual([]);
    await stopSession(run, socket);
  });

  it('un segmento de los extremos que ya no pasa sus comprobaciones no detiene la captura: el reintento no sale y la agenda sigue', async () => {
    // El log del hueco, cerrado, con su punto de control: la sesión ya no lee ese segmento.
    const run = await sessionHarness({
      answerPings: true,
      closeSegment: true,
      events: unresolvedGapEvents(),
      writeLiveCheckpoints: true,
    });
    await run.subscribe(run.socket(1), START_EPOCH, '100.75');
    const [segment] = run.sourceLog.closed;
    if (segment === undefined) {
      throw new TypeError('Falta el segmento cerrado.');
    }
    const key = contentKey(segment.object_bytes_sha256);
    const altered = Uint8Array.from(run.objects.objects.get(key) ?? new Uint8Array());
    altered[2] = 0x41;
    run.objects.objects.set(key, altered);

    await run.clock.advance(TO_FIRST_RETRY_MS);
    await settle();
    expect(pages(run.socket(1))).toEqual([]);
    expect(run.alerts).toEqual([
      { event: 'history_retry_boundary_unavailable', symbol: 'SYNTH_100' },
    ]);
    expect(run.clock.pendingDelays()).toContain(600_000);
    const end = await stopSession(run, run.socket(1));
    expect(end.end).toEqual({ status: 'completed' });
  });

  it('un fallo de persistencia mientras se leen los extremos cierra la conexión en pausa, sin rechazar la sesión, y la siguiente vuelve a conectar', async () => {
    // La primera consulta al índice espera hasta `release`; el socket avisa del cierre con
    // `finishClose`, como `ws`.
    const gate = Promise.withResolvers<undefined>();
    let lookups = 0;
    const run = await sessionHarness({
      answerPings: true,
      beforeStart: ({ sourceLog }) => {
        const original = sourceLog.sourceEventSegment.bind(sourceLog);
        vi.spyOn(sourceLog, 'sourceEventSegment').mockImplementation(async (source, id) => {
          lookups += 1;
          const value = await original(source, id);
          if (lookups === 1) {
            await gate.promise;
          }
          return value;
        });
      },
      deferClose: true,
      events: unresolvedGapEvents(),
    });
    await run.subscribe(run.socket(1), START_EPOCH, '100.75');
    await run.clock.advance(TO_FIRST_RETRY_MS);
    await settle();
    expect(lookups).toBe(1);

    // R2 no responde con el tick siguiente: el log falla mientras el reintento espera al índice.
    const put = vi.spyOn(run.objects, 'putIfAbsent').mockRejectedValue(new Error('sintético'));
    run.socket(1).text(derivMessages.tick(2, START_EPOCH + 1, '100.8'));
    await settle();
    put.mockRestore();
    gate.resolve(undefined);
    await settle();
    expect(pages(run.socket(1))).toEqual([]);
    run.socket(1).finishClose();
    await settle();
    await run.clock.advance(1000);
    expect(run.sockets).toHaveLength(2);

    run.session.stop();
    run.socket(2).finishClose();
    await settle();
    expect((await run.done).end).toEqual({ status: 'completed' });
  });

  it('la parada, como la del corte del log, termina la agenda, y el log siguiente no tiene nada que reintentar', async () => {
    const run = await sessionHarness({ answerPings: true, events: unresolvedGapEvents() });
    await run.subscribe(run.socket(1), START_EPOCH, '100.75');
    await settle();
    expect(run.clock.pendingDelays()).toContain(TO_FIRST_RETRY_MS);
    await stopSession(run, run.socket(1));
    expect(run.clock.pendingDelays()).not.toContain(TO_FIRST_RETRY_MS);
    await run.clock.advance(TO_FIRST_RETRY_MS);
    expect(pages(run.socket(1))).toEqual([]);

    // El log siguiente empieza sin la condición (ADR-0018 §6).
    const next = await sessionHarness({ answerPings: true, start: MID_AGENDA });
    await next.subscribe(next.socket(1), MID_AGENDA_EPOCH, '100.75');
    await next.clock.advance(TO_FIRST_RETRY_MS);
    expect(pages(next.socket(1))).toEqual([]);
    await stopSession(next, next.socket(1));
  });
});
