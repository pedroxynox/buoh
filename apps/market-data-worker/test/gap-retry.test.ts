import { emptyLiveDerivationState, foldLiveDerivation, liveDerivationView } from '@buoh/domain';
import { describe, expect, it } from 'vitest';

import {
  dueSlot,
  GapRetry,
  GapRetryAgenda,
  readBoundaryQuotes,
  retrySlotAt,
  retryTargets,
  type GapRetryDerivation,
  type GapRetryInput,
  type GapRetryTarget,
} from '../src/deriv/gap-retry.js';
import type { HistoryRecoveryRequest, HistoryRetryOutcome } from '../src/deriv/history-recovery.js';
import { createDerivMeasurementProfile, DERIV_SOURCE } from '../src/deriv/profile.js';
import { contentKey } from '../src/object-keys.js';
import {
  LogIntegrityError,
  LogReadError,
  SourceEventLog,
} from '../src/source-log/source-event-log.js';
import { syntheticSchemas, uuid } from './support/connection-harness.js';
import { ManualClock } from './support/deriv-fixtures.js';
import { MemoryObjectStore, MemorySourceLogStore } from './support/memory-stores.js';
import { STOPPED_GAP, UNRESOLVED_AT, unresolvedGapEvents } from './support/recovery-harness.js';

// La agenda, los huecos que se reintentan, los extremos y el orden de los reintentos de ADR-0029, sin
// conexión: reloj manual y lecturas falsas. Ningún precio es de mercado.

const MINUTE = 60_000;
const OPENED = Date.parse(UNRESOLVED_AT);
const profile = createDerivMeasurementProfile({ schemas: syntheticSchemas(), symbol: 'SYNTH_100' });

/** La vista viva del log con el hueco sin resolver, con `reason`. */
function viewOf(reason = 'history_error_response') {
  return liveDerivationView(
    foldLiveDerivation(emptyLiveDerivationState(), unresolvedGapEvents(reason), profile),
  );
}

describe('la agenda (ADR-0029 §2)', () => {
  it('pide a los 5, 15, 60 y 180 minutos de la incidencia y después cada 360', () => {
    expect(
      [1, 2, 3, 4, 5, 6, 7].map((slot) => (retrySlotAt(OPENED, slot) - OPENED) / MINUTE),
    ).toEqual([5, 15, 60, 180, 540, 900, 1260]);
    expect(() => retrySlotAt(OPENED, 0)).toThrow(TypeError);
  });

  it('el reintento vencido es el último cuya hora llegó, también justo en su hora', () => {
    const at = (minutes: number, ms = 0) => dueSlot(OPENED, OPENED + minutes * MINUTE + ms);
    expect([at(5, -1), at(5), at(15, -1), at(15), at(60), at(180, -1), at(180)]).toEqual([
      0, 1, 1, 2, 3, 3, 4,
    ]);
    expect([at(540, -1), at(540), at(900), at(900 + 359)]).toEqual([4, 5, 6, 6]);
    // Una incidencia con una hora posterior al reloj, como tras un ajuste hacia atrás.
    expect(dueSlot(OPENED, OPENED - MINUTE)).toBe(0);
  });

  it('sale cada uno en su hora, y la agenda espera a la siguiente', () => {
    const agenda = new GapRetryAgenda();
    const [target] = retryTargets(viewOf(), 'SYNTH_100');
    if (target === undefined) {
      throw new TypeError('Falta el hueco.');
    }
    expect(agenda.next([target], OPENED + MINUTE)).toEqual({
      at_ms: OPENED + 5 * MINUTE,
      status: 'wait',
    });
    expect(agenda.next([target], OPENED + 5 * MINUTE)).toEqual({ slot: 1, status: 'due', target });
    agenda.done(target.condition_key, 1);
    expect(agenda.next([target], OPENED + 5 * MINUTE)).toEqual({
      at_ms: OPENED + 15 * MINUTE,
      status: 'wait',
    });
  });

  it('a mitad de la agenda, como al arrancar, sale una sola vez el último vencido y sigue con la hora siguiente', () => {
    const agenda = new GapRetryAgenda();
    const [target] = retryTargets(viewOf(), 'SYNTH_100');
    if (target === undefined) {
      throw new TypeError('Falta el hueco.');
    }
    const now = OPENED + 70 * MINUTE;
    expect(agenda.next([target], now)).toEqual({ slot: 3, status: 'due', target });
    agenda.done(target.condition_key, 3);
    expect(agenda.next([target], now)).toEqual({ at_ms: OPENED + 180 * MINUTE, status: 'wait' });
    // Anotar uno anterior no la hace retroceder.
    agenda.done(target.condition_key, 1);
    expect(agenda.next([target], now)).toEqual({ at_ms: OPENED + 180 * MINUTE, status: 'wait' });
  });

  it('sin huecos, nada', () => {
    expect(new GapRetryAgenda().next([], OPENED)).toEqual({ status: 'none' });
  });
});

describe('qué se reintenta (ADR-0029 §1 y §3)', () => {
  it.each(['history_error_response', 'history_timeout', 'history_boundary_missing'])(
    'una event_gap_unresolved con %s, con su rango y los dos frames de sus extremos',
    (reason) => {
      const view = viewOf(reason);
      const [opened] = view.openConditions;
      expect(retryTargets(view, 'SYNTH_100')).toEqual([
        {
          boundary_refs: [uuid(9003), uuid(9103)],
          condition_key: opened?.condition.condition_key,
          ...STOPPED_GAP,
          opened_at_ms: OPENED,
          symbol: 'SYNTH_100',
        },
      ]);
    },
  );

  it.each(['history_invalid', 'history_page_limit', 'history_boundary_mismatch'])(
    'no una con %s',
    (reason) => {
      expect(retryTargets(viewOf(reason), 'SYNTH_100')).toEqual([]);
    },
  );

  it('no la de otro símbolo, ni una sin los dos extremos, ni una connection_lost', () => {
    const view = viewOf();
    expect(retryTargets(view, 'SYNTH_50')).toEqual([]);
    const [opened] = view.openConditions;
    if (opened === undefined) {
      throw new TypeError('Falta la condición.');
    }
    const oneBoundary = {
      ...opened,
      incident: { ...opened.incident, related_refs: [uuid(9003)] },
    };
    expect(retryTargets({ openConditions: [oneBoundary] }, 'SYNTH_100')).toEqual([]);
    const threeRefs = {
      ...opened,
      incident: { ...opened.incident, related_refs: [uuid(9003), uuid(9103), uuid(9104)] },
    };
    expect(retryTargets({ openConditions: [threeRefs] }, 'SYNTH_100')).toEqual([]);
    const withLost = viewOf();
    const lost = liveDerivationView(
      foldLiveDerivation(
        emptyLiveDerivationState(),
        unresolvedGapEvents('history_error_response', { remoteClose: true }),
        profile,
      ),
    ).openConditions.filter((item) => item.condition.condition_type === 'connection_lost');
    expect(lost).toHaveLength(1);
    expect(retryTargets({ openConditions: lost }, 'SYNTH_100')).toEqual([]);
    expect(retryTargets(withLost, 'SYNTH_100')).toHaveLength(1);
  });

  it('varios, en orden de apertura', () => {
    const [opened] = viewOf().openConditions;
    if (opened === undefined) {
      throw new TypeError('Falta la condición.');
    }
    const earlier = {
      condition: { ...opened.condition, condition_key: 'z-anterior' },
      incident: { ...opened.incident, observed_at_utc: '2026-03-02T09:00:00.000Z' },
    };
    expect(
      retryTargets({ openConditions: [opened, earlier] }, 'SYNTH_100').map(
        (target) => target.condition_key,
      ),
    ).toEqual(['z-anterior', opened.condition.condition_key]);
  });
});

describe('los extremos, leídos del log (ADR-0029 §3)', () => {
  /** El log del hueco sin resolver con el segmento cerrado tras el tick de S: el extremo posterior queda en el abierto. */
  async function logOf(
    objects = new MemoryObjectStore(),
    store = new MemorySourceLogStore(),
  ): Promise<SourceEventLog> {
    const log = await SourceEventLog.open({
      objects,
      source: DERIV_SOURCE,
      store,
      zlibVersion: 'test',
    });
    const events = unresolvedGapEvents();
    for (const [index, event] of events.entries()) {
      await log.append(event);
      if (index === 1) {
        await log.close('requested');
      }
    }
    return log;
  }

  const target = (refs: readonly [string, string]): GapRetryTarget => ({
    boundary_refs: refs,
    condition_key: 'c',
    ...STOPPED_GAP,
    opened_at_ms: OPENED,
    symbol: 'SYNTH_100',
  });

  it('da las cotizaciones del tick de S, en un segmento cerrado, y del de S + 50, en el abierto', async () => {
    const log = await logOf();
    expect(await readBoundaryQuotes(log, profile, target([uuid(9103), uuid(9003)]))).toEqual({
      // La cotización canónica, con el `pip_size` del tick.
      end_quote: '100.50',
      start_quote: '100.25',
      status: 'ready',
    });
  });

  it('unavailable si un frame no está en el log, si no es un tick o si no tiene la hora de un extremo', async () => {
    const log = await logOf();
    for (const refs of [
      [uuid(9003), uuid(8888)],
      [uuid(9003), uuid(9102)],
      [uuid(9003), uuid(9003)],
    ] as const) {
      expect(await readBoundaryQuotes(log, profile, target(refs)), refs.join()).toEqual({
        status: 'unavailable',
      });
    }
    expect(
      await readBoundaryQuotes(log, profile, {
        ...target([uuid(9003), uuid(9103)]),
        to_event_time_utc: '2026-03-02T09:59:48.999Z',
      }),
    ).toEqual({ status: 'unavailable' });
  });

  it('unavailable, sin detener la captura, si el objeto del segmento cerrado de un extremo cambió', async () => {
    const objects = new MemoryObjectStore();
    const store = new MemorySourceLogStore();
    const log = await logOf(objects, store);
    const [segment] = store.closed;
    if (segment === undefined) {
      throw new TypeError('Falta el segmento cerrado.');
    }
    const key = contentKey(segment.object_bytes_sha256);
    const altered = Uint8Array.from(objects.objects.get(key) ?? new Uint8Array());
    altered[2] = 0x41;
    objects.objects.set(key, altered);
    expect(await readBoundaryQuotes(log, profile, target([uuid(9003), uuid(9103)]))).toEqual({
      status: 'unavailable',
    });
  });

  it('un almacén que no busca eventos sueltos, como el de solo lectura de data:health, es un error de programación', async () => {
    const store = new MemorySourceLogStore();
    Object.defineProperty(store, 'sourceEventSegment', { value: undefined });
    const log = await SourceEventLog.open({
      objects: new MemoryObjectStore(),
      source: DERIV_SOURCE,
      store,
      zlibVersion: 'test',
    });
    await expect(log.readEvent(uuid(9003), log.openSegment())).rejects.toThrow(
      'no busca eventos sueltos',
    );
  });

  it('un segmento cerrado sin el evento que le asigna el índice no pasa las comprobaciones', async () => {
    const store = new MemorySourceLogStore();
    const log = await SourceEventLog.open({
      objects: new MemoryObjectStore(),
      source: DERIV_SOURCE,
      store,
      zlibVersion: 'test',
    });
    const [opened, frame] = unresolvedGapEvents();
    if (opened === undefined || frame === undefined) {
      throw new TypeError('Faltan eventos.');
    }
    await log.append(opened);
    await log.append(frame);
    await log.close('requested');
    const row = store.rows.find((item) => item.event_id === uuid(9003));
    if (row === undefined) {
      throw new TypeError('Falta la fila.');
    }
    store.rows.push({ ...row, event_id: uuid(7777) });
    await expect(log.readEvent(uuid(7777), log.openSegment())).rejects.toBeInstanceOf(
      LogIntegrityError,
    );
  });
});

describe('GapRetry: de uno en uno, por la conexión (ADR-0029 §2)', () => {
  /** El estado vivo con el hueco sin resolver y, con `twoGaps`, otro abierto a la misma hora. */
  function derivation(options: { readonly pending?: boolean; readonly twoGaps?: boolean } = {}) {
    const view = viewOf();
    const [opened] = view.openConditions;
    if (opened === undefined) {
      throw new TypeError('Falta la condición.');
    }
    const other = {
      condition: { ...opened.condition, condition_key: `${opened.condition.condition_key}-otro` },
      incident: opened.incident,
    };
    return {
      openConditions: options.twoGaps === true ? [opened, other] : [opened],
      pendingGaps:
        options.pending === true
          ? [{ ...STOPPED_GAP, symbol: 'SYNTH_100', to_event_time_utc: null }]
          : [],
    } satisfies GapRetryDerivation;
  }

  function retryRun(
    options: {
      readonly read?: () => Promise<GapRetryDerivation | null>;
      readonly startAt?: string;
    } = {},
  ) {
    const clock = new ManualClock(options.startAt ?? '2026-03-02T11:10:00.000Z');
    const alerts: unknown[] = [];
    const failures: unknown[] = [];
    const requests: HistoryRecoveryRequest[] = [];
    const pending: PromiseWithResolvers<HistoryRetryOutcome>[] = [];
    let current: GapRetryDerivation = derivation();
    const input: GapRetryInput = {
      agenda: new GapRetryAgenda(),
      alert: (payload) => alerts.push(payload),
      now: clock.now,
      onFailure: (failure) => failures.push(failure.reason),
      quotes: () =>
        Promise.resolve({ end_quote: '100.5', start_quote: '100.25', status: 'ready' as const }),
      read: options.read ?? (() => Promise.resolve(current)),
      retry: (request) => {
        requests.push(request);
        const outcome = Promise.withResolvers<HistoryRetryOutcome>();
        pending.push(outcome);
        return outcome.promise;
      },
      scheduler: clock.scheduler,
      symbol: 'SYNTH_100',
    };
    const retry = new GapRetry(input);
    return {
      agenda: input.agenda,
      alerts,
      clock,
      failures,
      pending,
      requests,
      retry,
      set: (next: GapRetryDerivation) => {
        current = next;
      },
    };
  }

  const discarded: HistoryRetryOutcome = {
    attempts: 1,
    decision: { reason: 'history_boundary_mismatch', recovered_event_count: 0, status: 'partial' },
    pages: 1,
    status: 'discarded',
  };

  it('empieza con la recuperación de la conexión terminada y su primer tick, no antes', async () => {
    const run = retryRun();
    run.retry.onWatchSettled();
    await run.clock.advance(0);
    expect(run.requests).toEqual([]);
    run.retry.onTick('SYNTH_50');
    await run.clock.advance(0);
    expect(run.requests).toEqual([]);
    run.retry.onTick('SYNTH_100');
    await run.clock.advance(0);
    expect(run.requests).toEqual([
      {
        end_quote: '100.5',
        ...STOPPED_GAP,
        start_quote: '100.25',
        symbol: 'SYNTH_100',
      },
    ]);
  });

  it('dos huecos vencidos salen de uno en uno: el segundo, cuando termina el primero', async () => {
    const run = retryRun();
    run.set(derivation({ twoGaps: true }));
    run.retry.onTick('SYNTH_100');
    run.retry.onWatchSettled();
    await run.clock.advance(0);
    expect(run.requests).toHaveLength(1);
    run.retry.onTick('SYNTH_100');
    await run.clock.advance(MINUTE);
    expect(run.requests).toHaveLength(1);
    run.pending[0]?.resolve(discarded);
    await run.clock.advance(0);
    expect(run.requests).toHaveLength(2);
    expect(run.alerts).toEqual([
      {
        event: 'history_retry_unresolved',
        reason: 'history_boundary_mismatch',
        status: 'partial',
        symbol: 'SYNTH_100',
      },
    ]);
  });

  it('con una continuidad pendiente del símbolo no reintenta nada en esa conexión', async () => {
    const run = retryRun();
    run.set(derivation({ pending: true }));
    run.retry.onWatchSettled();
    run.retry.onTick('SYNTH_100');
    await run.clock.advance(7 * 60 * MINUTE);
    expect(run.requests).toEqual([]);
    expect(run.clock.pendingDelays()).toEqual([]);
  });

  it('un reintento abandonado no se anota: la conexión siguiente lo pide otra vez', async () => {
    const run = retryRun();
    run.retry.onWatchSettled();
    run.retry.onTick('SYNTH_100');
    await run.clock.advance(0);
    run.pending[0]?.resolve({ status: 'abandoned' });
    await run.clock.advance(0);
    expect(run.clock.pendingDelays()).toEqual([]);
    const [target] = retryTargets(derivation(), 'SYNTH_100');
    if (target === undefined) {
      throw new TypeError('Falta el hueco.');
    }
    // La agenda, que es de la sesión: el vencido sigue sin salir.
    expect(run.agenda.next([target], Date.parse(run.clock.now()))).toMatchObject({
      slot: 3,
      status: 'due',
    });
  });

  it('un complete que no quedó durable tampoco se anota: la conexión ya se cierra', async () => {
    const run = retryRun();
    run.retry.onWatchSettled();
    run.retry.onTick('SYNTH_100');
    await run.clock.advance(0);
    const [target] = retryTargets(derivation(), 'SYNTH_100');
    if (target === undefined) {
      throw new TypeError('Falta el hueco.');
    }
    run.pending[0]?.resolve({
      attempts: 1,
      durable: false,
      pages: 1,
      result: {
        connection_id: uuid(1),
        event_id: uuid(2),
        ...STOPPED_GAP,
        kind: 'history_recovery_result',
        occurred_at_utc: run.clock.now(),
        recovered_event_count: 0,
        schema_version: '1.0.0',
        source: DERIV_SOURCE,
        status: 'complete',
        symbol: 'SYNTH_100',
      },
      status: 'finished',
    });
    await run.clock.advance(MINUTE);
    expect(run.requests).toHaveLength(1);
    expect(run.agenda.next([target], Date.parse(run.clock.now()))).toMatchObject({
      status: 'due',
    });
  });

  it('con un almacén que no responde, avisa y lo intenta otra vez con el tick siguiente', async () => {
    let calls = 0;
    const run = retryRun({
      read: () => {
        calls += 1;
        return calls === 1
          ? Promise.reject(new LogReadError('ECONNREFUSED'))
          : Promise.resolve(derivation());
      },
    });
    run.retry.onWatchSettled();
    run.retry.onTick('SYNTH_100');
    await run.clock.advance(0);
    expect(run.alerts).toEqual([{ event: 'source_log_unavailable', reason: 'ECONNREFUSED' }]);
    expect(run.requests).toEqual([]);
    run.retry.onTick('SYNTH_100');
    await run.clock.advance(0);
    expect(run.requests).toHaveLength(1);
  });

  it('un log que no se deriva termina el reintento con log_not_derivable', async () => {
    const run = retryRun({ read: () => Promise.reject(new LogIntegrityError('sintético')) });
    run.retry.onWatchSettled();
    run.retry.onTick('SYNTH_100');
    await run.clock.advance(0);
    expect(run.failures).toEqual(['log_not_derivable']);
  });

  it('cancel termina la espera del siguiente', async () => {
    const run = retryRun({ startAt: '2026-03-02T10:00:00.000Z' });
    run.retry.onWatchSettled();
    run.retry.onTick('SYNTH_100');
    await run.clock.advance(0);
    expect(run.clock.pendingDelays()).toEqual([295_000]);
    run.retry.cancel();
    expect(run.clock.pendingDelays()).toEqual([]);
  });
});
