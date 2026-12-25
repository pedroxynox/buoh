import type { ShadowChainRow, SourceEvent } from '@buoh/contracts';
import { describe, expect, it } from 'vitest';

import { offerFrame, quoteFrame, sessionFrame } from '../../backtest/test/support/records.js';
import { DAY } from '../../backtest/test/support/scenario.js';
import { BatchFeed, ShadowService, type ServiceAlert } from '../src/servicio.js';
import { A, activationOf, at, definition, Log, must, T0, ticks } from './support/engine.js';
import { MemoryLogs } from './support/logs.js';
import { MemoryStore } from './support/service.js';

/**
 * Los registros de los lotes que el motor lee de sus logs cada 30 s (ADR-0026 §2 y §3; PR 3b2 de su
 * §13): cada evento de los horarios y de las cotizaciones, derivado con las reglas de su log y
 * aplicado en una transacción, con la posición de su evento; el cursor, que no vuelve atrás tras un
 * reinicio; un objeto que no es el de su fila; y el corte de log. Sin red ni base: los logs y el
 * almacén están en memoria, y el reloj es falso.
 */

const idOf = (event: SourceEvent): string =>
  event.kind === 'raw_source_frame' ? event.observation_id : event.event_id;

const batchInputs = (rows: readonly ShadowChainRow[]) =>
  rows.flatMap((row) =>
    'input' in row && row.input === 'batch_record'
      ? [`${row.record.sequence}:${row.record.record_class}`]
      : [],
  );

async function running() {
  const logs = new MemoryLogs();
  const log = new Log('019b76da-a800-7000-8000-1', 'R_100').opened(A, null, at(0, 500));
  ticks(log, A, 1, 30);
  logs.add('R_100', 1, log.events);
  // Los horarios y la oferta del día, y una cotización, en los logs de los lotes.
  logs.add('lotes_horarios', 1, [sessionFrame(DAY, 'R_100', T0 + 5), offerFrame('R_100', T0 + 5)]);
  logs.add('lotes_cotizaciones', 1, [
    quoteFrame({ commission: '0.36', receivedSecond: T0 + 6, symbol: 'R_100' }),
  ]);
  const store = new MemoryStore();
  const alerts: ServiceAlert[] = [];
  const clock = { ms: Date.parse(at(31)) };
  const deps = {
    alert: (alert: ServiceAlert) => alerts.push(alert),
    capture: logs,
    held: () => true,
    now: () => clock.ms,
    store,
  };
  const service = await ShadowService.open(deps);
  service.follow('R_100');
  while ((await service.step()) === 'behind') {
    // Hasta ponerse al día.
  }
  const id = await service.activate(activationOf(definition(), { apiAt: at(31) }), []);
  const feed = new BatchFeed({ alert: deps.alert, capture: logs, now: deps.now, service });
  return { alerts, clock, deps, feed, id, logs, service, store };
}

describe('BatchFeed (PR 3b2 de ADR-0026 §13)', () => {
  it('aplica cada evento de los lotes, primero los horarios, con la posición de su evento, y no lo repite', async () => {
    const { feed, id, service, store } = await running();
    expect(feed.caughtUp()).toBe(false);
    await feed.sync();
    expect(feed.caughtUp()).toBe(true);
    expect(batchInputs(store.rows.filter((row) => row.strategy_version_id === id))).toEqual([
      'lotes_horarios:trading_session',
      'lotes_horarios:contract_offer',
      'lotes_cotizaciones:contract_quote',
    ]);
    expect([...store.batchEvents.values()]).toEqual([
      { position: 0, segment_index: 0 },
      { position: 1, segment_index: 0 },
      { position: 0, segment_index: 0 },
    ]);
    expect(service.batchCursor('lotes_horarios')).toEqual({
      log_number: 1,
      position: 1,
      segment_index: 0,
      sequence: 'lotes_horarios',
    });
    const rows = store.rows.length;
    await feed.sync();
    expect(store.rows).toHaveLength(rows);
  });

  it('tras un reinicio desde un estado anterior, el cursor sigue después de lo registrado', async () => {
    const { deps, feed, id, logs, store } = await running();
    await feed.sync();
    const rows = store.rows.length;
    // El único estado guardado es el de la activación, con los cursores antes de los lotes.
    expect(store.states.at(-1)?.snapshot.batches).toEqual([]);
    const reopened = await ShadowService.open(deps);
    expect(reopened.restarting).toBe(false);
    expect(reopened.batchCursor('lotes_cotizaciones')).toMatchObject({ position: 0 });
    expect(reopened.batchCursor('lotes_horarios')).toMatchObject({ position: 1 });
    const again = new BatchFeed({
      alert: deps.alert,
      capture: logs,
      now: deps.now,
      service: reopened,
    });
    await again.sync();
    // Solo la falta del motor, del reinicio: ningún registro de los lotes otra vez.
    expect(batchInputs(store.rows.slice(rows))).toEqual([]);
    expect(
      store.rows.slice(rows).map((row) => ('input' in row ? row.input : row.decision)),
    ).toEqual(expect.arrayContaining(['engine_unavailable']));
    logs.add('lotes_cotizaciones', 1, [
      quoteFrame({ commission: '0.37', receivedSecond: T0 + 40, symbol: 'R_100' }),
    ]);
    await again.sync();
    expect(
      batchInputs(store.rows.slice(rows).filter((row) => row.strategy_version_id === id)),
    ).toEqual(['lotes_cotizaciones:contract_quote']);
  });

  it('un objeto que no es el de su fila avisa y no avanza el cursor hasta leerse bien', async () => {
    const { alerts, feed, logs, service } = await running();
    const corrupt = sessionFrame(DAY, 'R_100', T0 + 7);
    logs.add('lotes_horarios', 1, [corrupt]);
    logs.corrupt.add(idOf(corrupt));
    await feed.sync();
    expect(alerts).toContainEqual({
      event: 'shadow_batch_read_failed',
      reason: 'object_check_failed',
      sequence: 'lotes_horarios',
    });
    expect(feed.caughtUp()).toBe(false);
    expect(service.batchCursor('lotes_horarios')).toMatchObject({ position: 1 });
    // Las cotizaciones sí se leen.
    expect(service.batchCursor('lotes_cotizaciones')).toMatchObject({ position: 0 });
    logs.corrupt.clear();
    await feed.sync();
    expect(feed.caughtUp()).toBe(true);
    expect(service.batchCursor('lotes_horarios')).toMatchObject({ position: 2 });
  });

  it('en el corte pasa al log siguiente, desde su segmento 0, cuando el suyo ya no tiene filas nuevas', async () => {
    const { clock, feed, logs, service, store } = await running();
    await feed.sync();
    logs.add('lotes_cotizaciones', 2, [
      quoteFrame({ commission: '0.38', receivedSecond: T0 + 50, symbol: 'R_100' }),
    ]);
    logs.active.set('lotes_cotizaciones', 2);
    clock.ms += 10_000;
    const rows = store.rows.length;
    await feed.sync();
    expect(service.batchCursor('lotes_cotizaciones')).toEqual({
      log_number: 2,
      position: 0,
      segment_index: 0,
      sequence: 'lotes_cotizaciones',
    });
    expect(batchInputs(store.rows.slice(rows))).toEqual(['lotes_cotizaciones:contract_quote']);
    expect(must(store.rows.at(-1))).toMatchObject({ record: { log_number: 2 } });
  });
});
