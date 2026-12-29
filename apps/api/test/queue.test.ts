import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';

import type { ApiLogLine } from '../src/log.js';
import type { RunningChild } from '../src/queue/child.js';
import { createEvaluationQueue, QUEUE_INTERVAL_MS } from '../src/queue/queue.js';
import { useDeterminismGuards } from './support.js';

// La cola del proceso hijo de la API (ADR-0019 §12, precisiones de los PR 4a de ADR-0025 y de la
// cola que arranca): da una vuelta al arrancar, cada minuto y después de registrar un resumen, y solo
// mira PostgreSQL con sus migraciones. En producción arranca antes de que la API las compruebe, así
// que su primera vuelta no mira nada; las siguientes tienen que mirar. Lo que hace con cada trabajo
// lo prueban `integration/family.test.ts` y `integration/reviews.test.ts`, con `drain`.
useDeterminismGuards();

/** Un planificador falso: guarda las tareas y las corre cuando la prueba lo pide. */
function fakeScheduler() {
  const tasks: { run: () => void; ms: number; cancelled: boolean }[] = [];
  return {
    tasks,
    schedule: (run: () => void, ms: number) => {
      const task = { run, ms, cancelled: false };
      tasks.push(task);
      return () => {
        task.cancelled = true;
      };
    },
    runNext() {
      const task = tasks.find((candidate) => !candidate.cancelled);
      if (task === undefined) {
        throw new Error('No hay ninguna tarea pendiente.');
      }
      tasks.splice(tasks.indexOf(task), 1);
      task.run();
      return task.ms;
    },
  };
}

/** Deja correr las promesas y los `setImmediate` pendientes. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Un pool falso sin trabajos: guarda cada consulta, y la cola no encuentra ninguno. */
function emptyPool() {
  const queries: string[] = [];
  const pool = {
    query: (text: string) => {
      queries.push(text);
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
  } as unknown as Pool;
  return { pool, queries };
}

/** Las veces que la cola buscó los estadísticos pendientes. */
const statisticsLookups = (queries: readonly string[]) =>
  queries.filter((text) => text.includes('research_search_summaries')).length;

function queueWith(ready: { value: boolean }) {
  const scheduler = fakeScheduler();
  const { pool, queries } = emptyPool();
  const lines: ApiLogLine[] = [];
  const queue = createEvaluationQueue({
    pool,
    clock: () => Date.parse('2026-12-24T05:25:53.000Z'),
    newId: () => '00000000-0000-7000-8000-000000000000',
    log: (line) => lines.push(line),
    isReady: () => ready.value,
    startStatistics: (): RunningChild => {
      throw new Error('Sin trabajos, la cola no arranca ningún hijo.');
    },
    reviews: null,
    outOfSample: null,
    drift: null,
    schedule: scheduler.schedule,
  });
  return { queue, scheduler, queries, lines };
}

describe('createEvaluationQueue', () => {
  it('arranca sin las migraciones y mira la cola en su vuelta siguiente, cuando ya las tiene', async () => {
    const ready = { value: false };
    const { queue, scheduler, queries, lines } = queueWith(ready);

    queue.start();
    await settle();
    expect(statisticsLookups(queries)).toBe(0);

    ready.value = true;
    expect(scheduler.runNext()).toBe(QUEUE_INTERVAL_MS);
    await settle();
    expect(statisticsLookups(queries)).toBe(1);

    expect(scheduler.runNext()).toBe(QUEUE_INTERVAL_MS);
    await settle();
    expect(statisticsLookups(queries)).toBe(2);
    expect(lines).toEqual([]);
    await queue.stop();
  });

  it('mira la cola con un aviso, como el del registro de un resumen, después de una vuelta sin las migraciones', async () => {
    const ready = { value: false };
    const { queue, queries, lines } = queueWith(ready);

    await queue.drain();
    expect(statisticsLookups(queries)).toBe(0);

    ready.value = true;
    queue.notify();
    await settle();
    expect(statisticsLookups(queries)).toBe(1);

    await queue.drain();
    expect(statisticsLookups(queries)).toBe(2);
    expect(lines).toEqual([]);
    await queue.stop();
  });
});
