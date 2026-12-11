import {
  connectionClosedSchema,
  connectionOpenedSchema,
  historyRecoveryResultSchema,
  type SourceEvent,
} from '@buoh/contracts';
import { vi } from 'vitest';

import type { HistoryRecoveryRequest } from '../../src/deriv/history-recovery.js';
import { createDerivMeasurementProfile, DERIV_SOURCE } from '../../src/deriv/profile.js';
import { buildRawSourceFrame } from '../../src/ingestion/raw-first-ingestor.js';
import {
  connectionHarness,
  START_EPOCH,
  syntheticSchemas,
  uuid,
  type ConnectionHarnessOptions,
} from './connection-harness.js';
import { derivMessages } from './deriv-fixtures.js';
import type { MemoryObjectStore } from './memory-stores.js';

// Un hueco que recuperar (ADR-0015 §4): la conexión anterior del log, cerrada sin pedirlo, y una
// conexión nueva que la supera, suscrita, con su primer tick posterior al cierre ya durable. Ningún
// precio es de mercado.

/** Conexión anterior del log, que la nueva supera. */
export const PREVIOUS = uuid(9001);
/** S: segundo del high-watermark, el último tick antes del cierre (09:59:00). */
export const S = START_EPOCH - 60;
/** E: segundo del primer tick posterior al cierre, el primero de la conexión nueva (10:00:00). */
export const E = START_EPOCH;

/** El hueco que dan las reglas, y la cotización canónica recibida en cada extremo. */
export const REQUEST: HistoryRecoveryRequest = {
  end_quote: '100.75',
  from_event_time_utc: '2026-03-02T09:59:00.001Z',
  start_quote: '100.25',
  symbol: 'SYNTH_100',
  to_event_time_utc: '2026-03-02T09:59:59.999Z',
};

/** La conexión anterior: su apertura, un tick en S (100.25) y su cierre remoto, que no es pedido. */
export function previousConnectionEvents(): SourceEvent[] {
  const profile = createDerivMeasurementProfile({
    schemas: syntheticSchemas(),
    symbol: 'SYNTH_100',
  });
  return [
    connectionOpenedSchema.parse({
      connection_id: PREVIOUS,
      event_id: uuid(9002),
      kind: 'connection_opened',
      occurred_at_utc: '2026-03-02T09:58:00.000Z',
      schema_version: '1.0.0',
      source: DERIV_SOURCE,
      supersedes_connection_id: null,
    }),
    buildRawSourceFrame(
      {
        connection_id: PREVIOUS,
        observation_id: uuid(9003),
        payload_utf8: derivMessages.tick(2, S, '100.25'),
        received_at_utc: '2026-03-02T09:59:00.000Z',
      },
      profile,
    ),
    connectionClosedSchema.parse({
      affected_symbols: ['SYNTH_100'],
      closure_type: 'remote',
      connection_id: PREVIOUS,
      event_id: uuid(9004),
      kind: 'connection_closed',
      occurred_at_utc: '2026-03-02T09:59:30.000Z',
      reason: 'close_code_1001',
      schema_version: '1.0.0',
      source: DERIV_SOURCE,
    }),
  ];
}

/** La conexión de una ejecución anterior que vio el primer tick posterior al cierre y paró. */
export const STOPPED = uuid(9101);

/**
 * El log de una ejecución anterior que paró antes de recuperar el hueco: la conexión anterior
 * (`previousConnectionEvents`) y otra que la supera, con el primer tick posterior al cierre en
 * S + 50 (100.5) y un cierre pedido. Un cierre pedido no cambia el hueco, que ya tiene fin: desde
 * S + 1 ms hasta S + 50 s − 1 ms.
 */
export function stoppedBeforeRecoveryEvents(): SourceEvent[] {
  const profile = createDerivMeasurementProfile({
    schemas: syntheticSchemas(),
    symbol: 'SYNTH_100',
  });
  return [
    ...previousConnectionEvents(),
    connectionOpenedSchema.parse({
      connection_id: STOPPED,
      event_id: uuid(9102),
      kind: 'connection_opened',
      occurred_at_utc: '2026-03-02T09:59:40.000Z',
      schema_version: '1.0.0',
      source: DERIV_SOURCE,
      supersedes_connection_id: PREVIOUS,
    }),
    buildRawSourceFrame(
      {
        connection_id: STOPPED,
        observation_id: uuid(9103),
        payload_utf8: derivMessages.tick(2, S + 50, '100.5'),
        received_at_utc: '2026-03-02T09:59:50.000Z',
      },
      profile,
    ),
    connectionClosedSchema.parse({
      affected_symbols: ['SYNTH_100'],
      closure_type: 'requested',
      connection_id: STOPPED,
      event_id: uuid(9104),
      kind: 'connection_closed',
      occurred_at_utc: '2026-03-02T09:59:55.000Z',
      reason: 'requested',
      schema_version: '1.0.0',
      source: DERIV_SOURCE,
    }),
  ];
}

/** El hueco de `stoppedBeforeRecoveryEvents`: desde S + 1 ms hasta S + 50 s − 1 ms. */
export const STOPPED_GAP = {
  from_event_time_utc: '2026-03-02T09:59:00.001Z',
  to_event_time_utc: '2026-03-02T09:59:49.999Z',
} as const;

/** Hora del resultado que deja el hueco sin resolver: desde ahí cuenta la agenda (ADR-0029 §2). */
export const UNRESOLVED_AT = '2026-03-02T09:59:55.000Z';

/**
 * El log de una ejecución anterior cuya recuperación dejó el hueco sin resolver (ADR-0029): el de
 * `stoppedBeforeRecoveryEvents` con un `HistoryRecoveryResult` `unavailable`, con `reason`, a las
 * 09:59:55 (`UNRESOLVED_AT`), antes del cierre. Su incidencia `event_gap_unresolved` cita los dos
 * extremos: el tick de S (100.25) y el de S + 50 (100.5). Con `remoteClose`, la conexión termina con
 * un cierre no pedido, y deja además un hueco nuevo pendiente desde S + 50.
 */
export function unresolvedGapEvents(
  reason = 'history_error_response',
  options: { readonly remoteClose?: boolean } = {},
): SourceEvent[] {
  const events = stoppedBeforeRecoveryEvents();
  const close = events.pop();
  if (close?.kind !== 'connection_closed') {
    throw new TypeError('El log de la ejecución anterior termina con su cierre.');
  }
  const result = historyRecoveryResultSchema.parse({
    connection_id: STOPPED,
    event_id: uuid(9105),
    ...STOPPED_GAP,
    kind: 'history_recovery_result',
    occurred_at_utc: UNRESOLVED_AT,
    reason,
    schema_version: '1.0.0',
    source: DERIV_SOURCE,
    status: 'unavailable',
    symbol: 'SYNTH_100',
  });
  const closed =
    options.remoteClose === true
      ? connectionClosedSchema.parse({
          ...close,
          closure_type: 'remote',
          reason: 'close_code_1001',
        })
      : close;
  return [...events, result, closed];
}

/**
 * La conexión nueva, que supera a la anterior, suscrita y con su primer tick (E, 100.75) durable.
 * Después avanza 2000 ms, la espera que hará la sesión antes de pedir la historia. IDs: 1 la
 * conexión, 2 su apertura, 3 el catálogo y 4 el primer tick. El servidor responde cada `ping` del
 * keepalive, porque los tres intentos pasan de 45 000 ms.
 */
export async function recovering(
  options: Pick<
    ConnectionHarnessOptions,
    'deferClose' | 'durationMs' | 'rawWrites' | 'schemaOverrides'
  > = {},
) {
  const run = await connectionHarness({
    ...options,
    answerPings: true,
    events: previousConnectionEvents(),
    supersedes: PREVIOUS,
  });
  await run.subscribe(derivMessages.tick(2, E, '100.75'));
  await run.clock.advance(2000);
  return run;
}

export type RecoveringRun = Awaited<ReturnType<typeof recovering>>;

/** Las páginas pedidas, sin las demás peticiones (catálogo, suscripción, `ping` y `forget_all`). */
export const pagesSent = (run: RecoveringRun) =>
  run
    .socket()
    .requests()
    .filter((request) => 'ticks_history' in request);

/** ¿Se pidió `forget_all`? */
export const forgetAllSent = (run: RecoveringRun) =>
  run
    .socket()
    .requests()
    .some((request) => 'forget_all' in request);

/** Los `HistoryRecoveryResult` del log. */
export async function results(run: RecoveringRun): Promise<SourceEvent[]> {
  return (await run.events()).filter((event) => event.kind === 'history_recovery_result');
}

/** Retiene las escrituras de objetos hasta `release`, para dejar un frame en curso. */
export function holdObjectWrites(objects: MemoryObjectStore) {
  const gate = Promise.withResolvers<undefined>();
  const original = objects.putIfAbsent.bind(objects);
  vi.spyOn(objects, 'putIfAbsent').mockImplementation(async (key, bytes) => {
    await gate.promise;
    return original(key, bytes);
  });
  return {
    release: () => {
      gate.resolve(undefined);
    },
  };
}
