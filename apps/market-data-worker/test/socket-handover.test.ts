import type { SourceEvent } from '@buoh/contracts';
import { describe, expect, it } from 'vitest';

import { LOG_CUT_CLOSE_REASON } from '../src/deriv/connection.js';
import {
  LOG_CUT_HANDOVER_MAX_MS,
  LogCutHandover,
  type HandedOverSocket,
} from '../src/deriv/socket-handover.js';
import { connectionHarness, settle, START_EPOCH } from './support/connection-harness.js';
import { catalogEntry, derivMessages } from './support/deriv-fixtures.js';
import { REQUEST } from './support/recovery-harness.js';

// El corte semanal sin cerrar la conexión (ADR-0031 §5): la conexión del log n deja su socket,
// suscrito, y la primera del log n+1 lo adopta. Cada harness es un log, con sus almacenes; los dos
// comparten el reloj.

type Harness = Awaited<ReturnType<typeof connectionHarness>>;

const tick = (seconds: number, quote = '100.25') =>
  derivMessages.tick(2, START_EPOCH + seconds, quote, 'SYNTH_100');

/** Los frames de un log, por su texto y su hora de recepción. */
const frames = (events: readonly SourceEvent[]) =>
  events.flatMap((event) =>
    event.kind === 'raw_source_frame'
      ? [{ payload: event.payload_utf8, received_at_utc: event.received_at_utc }]
      : [],
  );

/** El log n: suscrito, con un tick durable. */
async function logN(): Promise<Harness> {
  const run = await connectionHarness({ durationMs: null });
  await run.subscribe(tick(0));
  return run;
}

/** La conexión del log n+1, con el socket del corte y el reloj del log n. */
const logNext = (previous: Harness, adopt: HandedOverSocket) =>
  connectionHarness({ adopt, clock: previous.clock, durationMs: null, firstId: 1000 });

/** El socket que dejó `handOver`, que falla si no lo dejó. */
function handOver(run: Harness): HandedOverSocket {
  const socket = run.connection.handOver();
  if (socket === null) {
    throw new TypeError('La conexión no dejó su socket.');
  }
  return socket;
}

describe('El corte sin cerrar la conexión (ADR-0031 §5)', () => {
  it('no pierde ni duplica frames, también con frames en la cola: lo de antes del cierre va al log n y lo de después, al n+1, con su hora de recepción', async () => {
    const n = await logN();
    // Un tick todavía en la cola cuando se decide el corte.
    n.socket().text(tick(1));
    const handed = handOver(n);
    // Mientras espera a la conexión del log siguiente, el socket guarda lo que llega.
    const savedAt = n.clock.now();
    n.socket().text(tick(2));
    n.clock.jumpWallClock(1500);
    n.socket().text(tick(3));
    const secondAt = n.clock.now();
    await settle();
    const result = await n.run;
    expect(result.end).toEqual({ status: 'completed' });
    expect(result.closure).toEqual({
      closure_type: 'requested',
      persisted: true,
      reason: LOG_CUT_CLOSE_REASON,
    });
    // Sin forget_all y con el socket abierto.
    expect(n.socket().requests()).toEqual([
      expect.objectContaining({ active_symbols: 'brief', req_id: 1 }),
      expect.objectContaining({ req_id: 2, ticks: 'SYNTH_100' }),
    ]);
    expect(n.socket().ended).toBeNull();

    n.clock.jumpWallClock(2000);
    const next = await logNext(n, handed);
    // Lo que llega después de la adopción, también al log n+1.
    n.socket().text(tick(4));
    await settle();

    const eventsN = await n.events();
    expect(eventsN.at(-1)).toMatchObject({
      affected_symbols: [],
      closure_type: 'requested',
      kind: 'connection_closed',
      reason: 'log_cut',
    });
    const eventsNext = await next.events();
    expect(eventsNext[0]).toMatchObject({
      kind: 'connection_opened',
      occurred_at_utc: handed.handed_over_at_utc,
      supersedes_connection_id: null,
    });
    const ticksN = frames(eventsN).filter((frame) => frame.payload.includes('"tick"'));
    const ticksNext = frames(eventsNext).filter((frame) => frame.payload.includes('"tick"'));
    expect(ticksN.map((frame) => frame.payload)).toEqual([tick(0), tick(1)]);
    expect(ticksNext).toEqual([
      { payload: tick(2), received_at_utc: savedAt },
      { payload: tick(3), received_at_utc: secondAt },
      { payload: tick(4), received_at_utc: n.clock.now() },
    ]);
    // El catálogo del log n+1 sale por el mismo socket, con el req_id siguiente, sin suscribirse otra
    // vez; su respuesta queda en el log n+1.
    expect(n.socket().requests().at(-1)).toMatchObject({ active_symbols: 'brief', req_id: 3 });
    n.socket().text(derivMessages.catalog(3));
    await settle();
    expect(
      n
        .socket()
        .requests()
        .some((request, index) => index > 1 && 'ticks' in request),
    ).toBe(false);
    expect(frames(await next.events()).at(-1)?.payload).toBe(derivMessages.catalog(3));
    // La conexión del log n+1 ya está suscrita: su parada pide forget_all.
    next.connection.stop();
    expect(n.socket().requests().at(-1)).toMatchObject({ forget_all: 'ticks', req_id: 4 });
    n.socket().text(derivMessages.forgetAll(4));
    await settle();
    expect((await next.run).closure).toMatchObject({ closure_type: 'requested', persisted: true });
    expect((await next.events()).at(-1)).toMatchObject({ affected_symbols: ['SYNTH_100'] });
  });

  it('si la conexión se pierde durante el cambio, el log n+1 recibe lo guardado y el cierre no pedido, con su símbolo afectado', async () => {
    const n = await logN();
    const handed = handOver(n);
    n.socket().text(tick(1));
    n.socket().emit({ code: 1006, kind: 'closed' });
    await n.run;
    const next = await logNext(n, handed);
    await settle();
    const result = await next.run;
    expect(result.end).toEqual({
      detail: '1006',
      reason: 'transport_error',
      status: 'disconnected',
    });
    const events = await next.events();
    expect(events.map((event) => event.kind)).toEqual([
      'connection_opened',
      'raw_source_frame',
      'connection_closed',
    ]);
    expect(events.at(-1)).toMatchObject({
      affected_symbols: ['SYNTH_100'],
      closure_type: 'transport_error',
    });
    // El log n terminó limpio, como si nada se hubiera perdido en él.
    expect((await n.events()).at(-1)).toMatchObject({ affected_symbols: [], reason: 'log_cut' });
  });

  it('no deja el socket con una recuperación de historia en curso, como un reintento de ADR-0029: la parada cierra como hoy, con forget_all y su símbolo afectado', async () => {
    const n = await logN();
    void n.connection.retryHistory(REQUEST);
    expect(n.connection.handOver()).toBeNull();
    n.connection.stop();
    const forget = n.socket().requests().at(-1) as { forget_all?: string; req_id: number };
    expect(forget.forget_all).toBe('ticks');
    n.socket().text(derivMessages.forgetAll(forget.req_id));
    await settle();
    expect((await n.run).closure?.reason).toBe('requested');
    expect((await n.events()).at(-1)).toMatchObject({
      affected_symbols: ['SYNTH_100'],
      closure_type: 'requested',
    });
    expect(n.socket().ended).toBe('close');
  });

  it('no deja el socket sin la suscripción confirmada, ni después de decidir el cierre', async () => {
    const run = await connectionHarness({ durationMs: null });
    run.socket().open();
    await settle();
    expect(run.connection.handOver()).toBeNull();
    run.socket().text(derivMessages.catalog(1));
    await settle();
    // La petición `ticks` espera su respuesta.
    expect(run.connection.handOver()).toBeNull();
    run.socket().text(tick(0));
    await settle();
    run.connection.stop();
    expect(run.connection.handOver()).toBeNull();
  });

  it.each([
    ['antes de su primer tick', false],
    ['después de su primer tick', true],
  ])(
    'si el catálogo falla en el log nuevo %s, la conexión se cierra como hoy, pero con su símbolo afectado',
    async (_when, withTick) => {
      const n = await logN();
      const handed = handOver(n);
      if (withTick) {
        n.socket().text(tick(1));
      }
      await n.run;
      const next = await logNext(n, handed);
      await settle();
      // Un catálogo sin el símbolo.
      n.socket().text(derivMessages.catalog(3, [catalogEntry('SYNTH_50', 'Synthetic 50 Index')]));
      await settle();
      const result = await next.run;
      expect(result.end).toEqual({
        detail: null,
        reason: 'symbol_not_in_catalog',
        status: 'failed',
      });
      const events = await next.events();
      expect(events.at(-1)).toMatchObject({
        affected_symbols: ['SYNTH_100'],
        closure_type: 'requested',
        kind: 'connection_closed',
      });
      expect(frames(events).filter((frame) => frame.payload.includes('"tick"'))).toHaveLength(
        withTick ? 1 : 0,
      );
      // Sin forget_all: cerrar el socket termina la suscripción.
      expect(
        n
          .socket()
          .requests()
          .some((request) => 'forget_all' in request),
      ).toBe(false);
      expect(n.socket().ended).toBe('close');
    },
  );

  it(`si nadie lo adopta en ${String(LOG_CUT_HANDOVER_MAX_MS)} ms, cierra el socket y olvida lo guardado: la conexión siguiente abre otro`, async () => {
    const n = await logN();
    const handed = handOver(n);
    n.socket().text(tick(1));
    await n.clock.advance(LOG_CUT_HANDOVER_MAX_MS);
    expect(n.socket().ended).toBe('close');
    expect(n.alerts).toContainEqual({ event: 'log_cut_handover_lost', reason: 'expired' });
    expect(handed.waiting).toBe(false);
    const next = await logNext(n, handed);
    // No lo adoptó: abrió su propio socket.
    next.socket().open();
    await settle();
    expect(frames(await next.events())).toEqual([]);
    expect((await next.events())[0]).toMatchObject({ kind: 'connection_opened' });
  });

  it('si lo guardado pasa del límite de la cola de ingesta, cierra el socket y olvida lo guardado', async () => {
    const n = await logN();
    const handed = handOver(n);
    for (let index = 1; index <= 1001; index += 1) {
      n.socket().text(tick(index));
    }
    expect(handed.waiting).toBe(false);
    expect(n.socket().ended).toBe('close');
    expect(n.alerts).toContainEqual({ event: 'log_cut_handover_lost', reason: 'queue_limit' });
  });

  it('LogCutHandover: da el socket una vez, y descarta el que nadie adoptó', async () => {
    const first = await logN();
    const slot = new LogCutHandover();
    const handed = handOver(first);
    slot.put(handed);
    expect(slot.take()).toBe(handed);
    expect(slot.take()).toBeNull();
    const second = await logN();
    slot.put(handOver(second));
    slot.discard();
    expect(second.socket().ended).toBe('close');
    expect(second.alerts).toContainEqual({ event: 'log_cut_handover_lost', reason: 'not_adopted' });
    expect(slot.take()).toBeNull();
  });
});
