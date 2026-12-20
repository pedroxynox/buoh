import { BATCH_SEGMENT_POLICY } from '@buoh/domain';
import { describe, expect, it } from 'vitest';

import {
  derivBatchLogProfileRow,
  derivCandleHistoryProfile,
  derivScheduleDayHistoryProfile,
  derivScheduleHistoryProfile,
  derivHistoryProfile,
} from '../src/deriv/batch-profile.js';
import { batchProfileKindOf } from '../src/deriv/batch-rounds.js';
import { historyPlan } from '../src/deriv/history-pages.js';
import { DERIV_SOURCE } from '../src/deriv/profile.js';
import {
  HISTORY_BLOCK_DEADLINE_MS,
  HISTORY_LOCK_ATTEMPTS,
  HISTORY_LOCK_RETRY_MS,
  HISTORY_MAX_FAILURES,
  HISTORY_PACING_MS,
  HISTORY_RATE_LIMIT_WAIT_MS,
  HISTORY_RETRY_WAIT_MS,
  historyCommand,
  type HistoryDependencies,
} from '../src/history/command.js';
import {
  HISTORY_CANDLES_SEQUENCE,
  HISTORY_SCHEDULE_DAY_SEQUENCE,
  HISTORY_SCHEDULES_SEQUENCE,
  HISTORY_GOLD_SEQUENCE,
  HISTORY_R_100_SEQUENCE,
  logLocation,
  SourceEventLog,
  type LogLocation,
  type LogSequence,
} from '../src/index.js';
import type { LogReadiness } from '../src/log-cut.js';
import type { ChildResult } from '../src/operations/child.js';
import { answer, AnsweringSocket, BATCH_FIXTURE, type Respond } from './support/batch-fixtures.js';
import {
  candlePageText,
  historyPageText,
  sessionText,
  writeBatchLog,
} from './support/batch-frames.js';
import { uuid } from './support/connection-harness.js';
import { ManualClock } from './support/deriv-fixtures.js';
import { MemoryObjectStore, MemorySourceLogStore } from './support/memory-stores.js';

// El comando de la historia (precisión del PR 6c de ADR-0021 §9) sin servicios: los logs en memoria,
// un socket que responde solo, un reloj manual y `datasets:publish` falso. Los vectores salen de la
// precisión: el bloque más antiguo de las historias primero, una petición cada 2,1 s, la historia
// desde su log sin pedir nada dos veces, un bloque a medias sin cortar el log, cada bloque publicado
// en cuanto termina, y el final cuando todas están pedidas y publicadas. Desde el PR 6d, con la
// historia de las velas, un día por bloque; salvo en sus pruebas (`candles: 'fresh'`), su log ya
// tiene la última página, así que no pide nada. Desde el PR de los horarios que faltan, con la
// historia de los horarios, un `trading_times` por bloque; salvo en sus pruebas
// (`schedules: 'fresh'`), su log ya tiene el último horario, así que tampoco pide nada. Desde el
// PR del horario del 2026-07-14, con la historia de ese día, igual (`scheduleDay: 'fresh'`).

const ENV = {
  BUOH_DEPLOYMENT_ENVIRONMENT: 'production',
  BUOH_HISTORIA_POSTGRES_DB: 'buoh',
  BUOH_HISTORIA_POSTGRES_HOST: 'pg-sintetico.invalid',
  BUOH_HISTORIA_POSTGRES_PORT: '5432',
  BUOH_HISTORIA_POSTGRES_SSLMODE: 'verify-full',
  BUOH_LOTES_POSTGRES_PASSWORD: 'lotes-sintetica-0123456789',
  BUOH_LOTES_S3_ACCESS_KEY_ID: 'clave-lotes-sintetica',
  BUOH_LOTES_S3_BUCKET: 'buoh-captura',
  BUOH_LOTES_S3_ENDPOINT: 'https://cuenta-sintetica.r2.invalid',
  BUOH_LOTES_S3_REGION: 'auto',
  BUOH_LOTES_S3_SECRET_ACCESS_KEY: 'secreto-lotes-sintetico',
  BUOH_PUBLICACION_POSTGRES_PASSWORD: 'publicacion-sintetica-0123',
  BUOH_OPERACIONES_S3_ACCESS_KEY_ID: 'clave-operaciones-sintetica',
  BUOH_OPERACIONES_S3_BUCKET: 'buoh-captura',
  BUOH_OPERACIONES_S3_ENDPOINT: 'https://cuenta-sintetica.r2.invalid',
  BUOH_OPERACIONES_S3_REGION: 'auto',
  BUOH_OPERACIONES_S3_SECRET_ACCESS_KEY: 'secreto-operaciones-sintetico',
};

const R_100 = historyPlan(derivHistoryProfile('R_100'));
const GOLD = historyPlan(derivHistoryProfile('frxXAUUSD'));
const GOLD_LAST = GOLD.firsts.at(-1) ?? 0;
const R_100_LAST = R_100.firsts.at(-1) ?? 0;
const R_100_PREVIOUS = R_100.firsts.at(-2) ?? 0;
const CANDLES = historyPlan(derivCandleHistoryProfile());
/** La historia de las velas, ya pedida entera: así la ve `history_started`. */
const CANDLES_DONE = {
  next: CANDLES.requests.length,
  requests: CANDLES.requests.length,
  sequence: 'lotes_historia_velas',
};

const SCHEDULES = historyPlan(derivScheduleHistoryProfile());
/** La historia de los horarios, ya pedida entera: así la ve `history_started`. */
const SCHEDULES_DONE = {
  next: SCHEDULES.requests.length,
  requests: SCHEDULES.requests.length,
  sequence: 'lotes_historia_horarios',
};

const SCHEDULE_DAY = historyPlan(derivScheduleDayHistoryProfile());
/** La historia del horario del 2026-07-14, ya pedida entera: así la ve `history_started`. */
const SCHEDULE_DAY_DONE = {
  next: SCHEDULE_DAY.requests.length,
  requests: SCHEDULE_DAY.requests.length,
  sequence: 'lotes_historia_horarios_b',
};

/**
 * 2027-10-31T16:00Z: el borde de los 365 días es el 2026-10-31T16:00Z, y el primer bloque de R_100
 * que empieza una hora después, el de las 18:00, el penúltimo.
 */
const START = '2027-10-31T16:00:00.000Z';

interface LogState {
  /** El número del log activo; por defecto, 1. */
  active: number;
  first: string | null;
  nextReadiness: LogReadiness;
}

function world(
  options: {
    /** Cuántos intentos del bloqueo, por secuencia, dan `null`: con `true`, todos. */
    readonly busy?: boolean | number;
    /** Con `fresh`, la historia de las velas sin nada pedido; si no, ya pedida entera. */
    readonly candles?: 'done' | 'fresh';
    /** Con `fresh`, la historia de los horarios sin nada pedido; si no, ya pedida entera. */
    readonly schedules?: 'done' | 'fresh';
    /** Con `fresh`, la historia del horario del 2026-07-14 sin nada pedido; si no, ya pedida. */
    readonly scheduleDay?: 'done' | 'fresh';
    /** Cuántos intentos del bloqueo, por secuencia, fallan como un `28P01`: con `true`, todos. */
    readonly lockFails?: boolean | number;
    /** La única secuencia cuyos intentos fallan, si se da. */
    readonly lockFailsSequence?: string;
    /**
     * Lo que responde `datasets:publish` a una secuencia sin `--skip`, en lugar de publicar; con
     * `times`, solo esas veces.
     */
    readonly failPublication?: {
      readonly reason: string;
      readonly sequence: string;
      readonly times?: number;
    };
    /** Pierde los bloqueos al terminar el primer bloque. */
    readonly loseLock?: boolean;
    /** Las migraciones pendientes de los logs de cada secuencia. */
    readonly pending?: Partial<Record<string, readonly string[]>>;
    /** Si el log siguiente está preparado, en cada momento; por defecto, el de `logs`. */
    readonly readiness?: () => LogReadiness;
    readonly logs?: Partial<Record<string, Partial<LogState> | null>>;
    readonly respond?: Respond;
  } = {},
) {
  const stores = new Map<string, { objects: MemoryObjectStore; store: MemorySourceLogStore }>();
  const storesOf = (log: LogLocation) => {
    let found = stores.get(log.schema);
    if (found === undefined) {
      found = { objects: new MemoryObjectStore(), store: new MemorySourceLogStore() };
      stores.set(log.schema, found);
    }
    return found;
  };
  const stateOf = (sequence: LogSequence): LogState | null => {
    const given = options.logs?.[sequence.name];
    return given === null
      ? null
      : { active: 1, first: null, nextReadiness: 'not_prepared', ...given };
  };
  const clock = new ManualClock(START);
  const sent: { at: string; request: Record<string, unknown> }[] = [];
  const respond = options.respond ?? historyAnswer;
  const lines: Record<string, unknown>[] = [];
  const sleeps: number[] = [];
  const publishes: { args: readonly string[]; env: Readonly<Record<string, string>> }[] = [];
  const published = new Map<string, number>();
  const index = { value: 0 };
  const locks: { held: boolean }[] = [];
  const attempts = new Map<string, number>();
  let failures = 0;
  let id = 0;
  const deps: HistoryDependencies = {
    // Como un `SourceLock`: soltarlo lo pierde.
    acquireLock: (_config, sequence) => {
      const tried = (attempts.get(sequence.name) ?? 0) + 1;
      attempts.set(sequence.name, tried);
      const fails =
        options.lockFailsSequence === undefined || options.lockFailsSequence === sequence.name;
      if (fails && (options.lockFails === true || tried <= Number(options.lockFails ?? 0))) {
        return Promise.reject(Object.assign(new Error('rechazada'), { code: '28P01' }));
      }
      if (options.busy === true || tried <= Number(options.busy ?? 0)) {
        return Promise.resolve(null);
      }
      const lock = {
        held: true,
        release: () => {
          lock.held = false;
          return Promise.resolve();
        },
      };
      locks.push(lock);
      return Promise.resolve(lock);
    },
    connect: (input) =>
      new AnsweringSocket(
        input,
        (request, at) => {
          sent.push({ at: clock.now(), request });
          return respond(request, at);
        },
        index,
      ),
    expected: BATCH_FIXTURE.expected,
    fetch: () => Promise.resolve(new Response(BATCH_FIXTURE.archive, { status: 200 })),
    nextId: () => uuid((id += 1)),
    now: clock.now,
    openLog: async (_config, _lock, log) => {
      const { objects, store } = storesOf(log);
      return {
        close: () => Promise.resolve(),
        log: await SourceEventLog.open({
          objects,
          policy: BATCH_SEGMENT_POLICY,
          source: DERIV_SOURCE,
          store,
          zlibVersion: process.versions.zlib,
        }),
        objects,
      };
    },
    openReads: (_config, sequence) => {
      const state = stateOf(sequence);
      return {
        close: () => Promise.resolve(),
        firstWrite: async (log) => {
          const written = (await storesOf(log).store.readLogState(DERIV_SOURCE)).firstEventTimeUtc;
          return log.number === 1 ? (state?.first ?? written) : written;
        },
        // El activo es el de mayor número con escrituras, como en `findActiveLog`.
        locateLog: async () => {
          if (state === null) {
            return null;
          }
          let number = state.active;
          for (let next = state.active + 1; next <= 5; next += 1) {
            const found = stores.get(logLocation(next, sequence).schema);
            if (
              found !== undefined &&
              (await found.store.readLogState(DERIV_SOURCE)).firstEventTimeUtc !== null
            ) {
              number = next;
            }
          }
          return logLocation(number, sequence);
        },
        logProfile: () => Promise.resolve(derivBatchLogProfileRow(batchProfileKindOf(sequence))),
        pendingMigrations: () => Promise.resolve(options.pending?.[sequence.name] ?? []),
        readiness: () =>
          Promise.resolve(options.readiness?.() ?? state?.nextReadiness ?? 'not_prepared'),
      };
    },
    openSegments: (_config, log) => {
      const { objects, store } = storesOf(log);
      const reader = SourceEventLog.closedSegmentReader({
        objects,
        source: DERIV_SOURCE,
        store,
        zlibVersion: 'solo-lectura',
      });
      return {
        close: () => Promise.resolve(),
        closed: (from) => store.listClosedSegments(DERIV_SOURCE, from, 1_000_000),
        read: async (segment) => (await reader.readClosedSegment(segment)).events,
      };
    },
    runChild: (_child, args, env): Promise<ChildResult> => {
      publishes.push({ args, env });
      // Publica un dataset por cada bloque terminado que todavía no publicó.
      const sequence = args[1] ?? '';
      const fail = options.failPublication;
      if (
        fail?.sequence === sequence &&
        !args.includes('--skip') &&
        (fail.times === undefined || failures < fail.times)
      ) {
        failures += 1;
        return Promise.resolve({
          exitCode: 1,
          stderr: '',
          stdout: `${JSON.stringify({ log: 1, reason: fail.reason, sequence, status: 'failed' })}\n`,
          timedOut: false,
        });
      }
      const done = lines.filter(
        (line) =>
          line['event'] === 'history_block' &&
          line['sequence'] === sequence &&
          line['status'] === 'completed',
      ).length;
      const count = published.get(sequence) ?? 0;
      const status = done > count ? 'published' : 'nothing_due';
      if (status === 'published') {
        published.set(sequence, count + 1);
      }
      return Promise.resolve({
        exitCode: 0,
        stderr: '',
        stdout: `${JSON.stringify({ duration_ms: 1500, log: 1, sequence, status })}\n`,
        timedOut: false,
      });
    },
    scheduler: clock.scheduler,
    sleep: (ms) => {
      sleeps.push(ms);
      return new Promise((resolve) => {
        clock.scheduler.schedule(ms, resolve);
      });
    },
    write: (line) => {
      lines.push(line);
      if (options.loseLock === true && line['event'] === 'history_block') {
        for (const lock of locks) {
          lock.held = false;
        }
      }
    },
  };
  let seeded = options.candles === 'fresh';
  let schedulesSeeded = options.schedules === 'fresh';
  let scheduleDaySeeded = options.scheduleDay === 'fresh';
  const run = async (env: Record<string, string> = ENV) => {
    if (!scheduleDaySeeded) {
      scheduleDaySeeded = true;
      // El horario de la historia del 2026-07-14, de un proceso anterior.
      const last = SCHEDULE_DAY.requests.at(-1);
      if (last?.operation !== 'trading_times') throw new TypeError('no es un horario');
      await writeBatchLog({
        ...storesOf(logLocation(1, HISTORY_SCHEDULE_DAY_SEQUENCE)),
        runs: [{ atUtc: '2027-10-31T14:45:00.000Z', texts: [sessionText(last.date)] }],
      });
    }
    if (!schedulesSeeded) {
      schedulesSeeded = true;
      // El último horario de la historia de los horarios, de un proceso anterior.
      const last = SCHEDULES.requests.at(-1);
      if (last?.operation !== 'trading_times') throw new TypeError('no es un horario');
      await writeBatchLog({
        ...storesOf(logLocation(1, HISTORY_SCHEDULES_SEQUENCE)),
        runs: [{ atUtc: '2027-10-31T14:30:00.000Z', texts: [sessionText(last.date)] }],
      });
    }
    if (!seeded) {
      seeded = true;
      // La última página de la historia de las velas, de un proceso anterior.
      const last = CANDLES.requests.at(-1);
      if (last?.operation !== 'ticks_history') throw new TypeError('no es una página');
      await writeBatchLog({
        ...storesOf(logLocation(1, HISTORY_CANDLES_SEQUENCE)),
        runs: [
          {
            atUtc: '2027-10-31T14:00:00.000Z',
            texts: [candlePageText(last.symbol, last.start, last.end)],
          },
        ],
      });
    }
    const done = { value: false };
    const result = historyCommand([], env, deps).finally(() => {
      done.value = true;
    });
    for (let step = 0; step < 20_000 && !done.value; step += 1) {
      await clock.advance(500);
    }
    return result;
  };
  return { lines, locks, published, publishes, run, sent, sleeps, storesOf };
}

/** Las respuestas de la historia: los horarios, y las páginas de ticks, con un tick en su inicio. */
const historyAnswer: Respond = (request, at) => {
  if (request['style'] === 'ticks') {
    const { req_id: reqId, ...echo } = request;
    const start = Number(request['start']);
    return {
      echo_req: { ...echo, req_id: reqId },
      history: { prices: [1], times: [start] },
      msg_type: 'history',
      pip_size: 2,
      req_id: reqId,
    };
  }
  return answer(request, at);
};

/** El log 1 del oro de un proceso anterior: el horario de su último bloque y sus dos primeros tramos. */
async function seedGold(env: ReturnType<typeof world>): Promise<void> {
  const tranche = (index: number) => {
    const request = GOLD.requests[index];
    if (request?.operation !== 'ticks_history') throw new TypeError('no es un tramo');
    return historyPageText('frxXAUUSD', request.start, request.end, [request.start]);
  };
  const date = GOLD.requests[GOLD_LAST];
  if (date?.operation !== 'trading_times') throw new TypeError('no es un horario');
  await writeBatchLog({
    ...env.storesOf(logLocation(1, HISTORY_GOLD_SEQUENCE)),
    runs: [
      {
        atUtc: '2027-10-31T15:00:00.000Z',
        texts: [sessionText(date.date), tranche(GOLD_LAST + 1), tranche(GOLD_LAST + 2)],
      },
    ],
  });
}

/** Lo que hizo cada bloque de R_100: su estado, su log y su corte. */
const r100Blocks = (lines: readonly Record<string, unknown>[]) =>
  lines
    .filter(
      (line) => line['event'] === 'history_block' && line['sequence'] === 'lotes_historia_r_100',
    )
    .map((line) => [line['status'], line['log'], line['cut']]);

const sequenceOf = (request: Record<string, unknown>) =>
  request['ticks_history'] ?? `trading_times:${String(request['trading_times'])}`;

describe('historyCommand: las historias, bloque a bloque', () => {
  it('sigue cada historia desde su log o desde el borde de Deriv, el bloque más antiguo primero, a una petición cada 2,1 s, y publica cada bloque en cuanto termina', async () => {
    const env = world({
      logs: {
        // El oro pasó su hora de corte y tiene el log 2 preparado; sigue un bloque a medias.
        lotes_historia_frxxauusd: { first: '2026-11-20T00:00:00.000Z', nextReadiness: 'ready' },
      },
    });
    await seedGold(env);

    expect(await env.run()).toEqual({ exitCode: 0, stderr: null });
    expect(env.lines[0]).toEqual({
      event: 'history_started',
      sequences: [
        { next: R_100_PREVIOUS, requests: R_100.requests.length, sequence: 'lotes_historia_r_100' },
        {
          next: GOLD_LAST + 3,
          requests: GOLD.requests.length,
          sequence: 'lotes_historia_frxxauusd',
        },
        CANDLES_DONE,
        SCHEDULES_DONE,
        SCHEDULE_DAY_DONE,
      ],
    });
    // Los dos bloques de R_100, más antiguos, y después lo que le falta al oro, sin su horario.
    expect(env.sent.map(({ request }) => sequenceOf(request))).toEqual([
      'trading_times:2026-10-31',
      ...Array.from({ length: 12 }, () => 'R_100'),
      'trading_times:2026-11-01',
      'R_100',
      ...Array.from({ length: GOLD.requests.length - GOLD_LAST - 3 }, () => 'frxXAUUSD'),
    ]);
    expect(R_100.requests.length - R_100_PREVIOUS).toBe(15);
    expect(R_100_LAST - R_100_PREVIOUS).toBe(13);
    // Una petición cada 2,1 s como poco, también entre bloques y entre historias.
    const times = env.sent.map(({ at }) => Date.parse(at));
    for (let item = 1; item < times.length; item += 1) {
      expect((times[item] ?? 0) - (times[item - 1] ?? 0)).toBeGreaterThanOrEqual(HISTORY_PACING_MS);
    }
    // Un bloque a medias no corta el log: el oro sigue en su log 1.
    const blocks = env.lines.filter((line) => line['event'] === 'history_block');
    expect(
      blocks.map((line) => [line['sequence'], line['status'], line['log'], line['cut']]),
    ).toEqual([
      ['lotes_historia_r_100', 'completed', 1, null],
      ['lotes_historia_r_100', 'completed', 1, null],
      ['lotes_historia_frxxauusd', 'completed', 1, null],
    ]);
    // Una página de ticks responde con `history`: se cuenta y se valida, no es `unexpected`.
    for (const line of blocks) {
      expect(line).toMatchObject({ errors: {}, schema_failures: {}, unexpected: 0 });
    }
    expect(
      (await env.storesOf(logLocation(2, HISTORY_GOLD_SEQUENCE)).store.readLogState(DERIV_SOURCE))
        .totalEventCount,
    ).toBe(0);
    // Cada bloque, publicado con buoh_publicacion y el token operaciones.
    expect(Object.fromEntries(env.published)).toEqual({
      lotes_historia_frxxauusd: 1,
      lotes_historia_r_100: 2,
    });
    for (const { args, env: childEnv } of env.publishes) {
      expect(args.slice(0, 1)).toEqual(['--sequence']);
      expect(childEnv).toMatchObject({
        BUOH_POSTGRES_USER: 'buoh_publicacion',
        BUOH_POSTGRES_PASSWORD: ENV.BUOH_PUBLICACION_POSTGRES_PASSWORD,
        BUOH_S3_ACCESS_KEY_ID: ENV.BUOH_OPERACIONES_S3_ACCESS_KEY_ID,
      });
      expect(Object.values(childEnv)).not.toContain(ENV.BUOH_LOTES_POSTGRES_PASSWORD);
    }
    expect(env.lines.at(-1)).toEqual({ event: 'history_finished', status: 'completed' });
    expect(env.sleeps).toEqual([]);

    // Otro proceso después: nada que pedir ni que publicar.
    const before = env.sent.length;
    expect(await env.run()).toEqual({ exitCode: 0, stderr: null });
    expect(env.sent.length).toBe(before);
    expect(env.lines.findLast((line) => line['event'] === 'history_started')).toMatchObject({
      sequences: [
        { next: R_100.requests.length },
        { next: GOLD.requests.length },
        { next: CANDLES.requests.length },
        SCHEDULES_DONE,
        SCHEDULE_DAY_DONE,
      ],
    });
  });

  it('un bloque que empieza, si Deriv ya no lo guarda, salta al primero que todavía guarda', async () => {
    const env = world();
    await seedGold(env);
    // R_100 terminó un bloque de dos días antes del borde de Deriv.
    const old = R_100.firsts[R_100.firsts.length - 10] ?? 0;
    const last = R_100.requests[old - 1];
    if (last?.operation !== 'ticks_history') throw new TypeError('no es un tramo');
    await writeBatchLog({
      ...env.storesOf(logLocation(1, HISTORY_R_100_SEQUENCE)),
      runs: [
        {
          atUtc: '2027-10-29T00:00:00.000Z',
          texts: [historyPageText('R_100', last.start, last.end, [last.start])],
        },
      ],
    });
    expect(await env.run()).toEqual({ exitCode: 0, stderr: null });
    expect(env.lines[0]).toMatchObject({
      sequences: [
        { next: old },
        { next: GOLD_LAST + 3 },
        CANDLES_DONE,
        SCHEDULES_DONE,
        SCHEDULE_DAY_DONE,
      ],
    });
    expect(sequenceOf(env.sent[0]?.request ?? {})).toBe('trading_times:2026-10-31');
    expect(env.sent.filter(({ request }) => request['ticks_history'] === 'R_100')).toHaveLength(13);
  });

  it('el horario que siguió al último tramo, en otro segmento o en el log siguiente, no se pide otra vez', async () => {
    const last = R_100.requests[R_100_PREVIOUS - 1];
    const date = R_100.requests[R_100_PREVIOUS];
    if (last?.operation !== 'ticks_history' || date?.operation !== 'trading_times') {
      throw new TypeError('no es un tramo y su horario');
    }
    const page = {
      atUtc: '2027-10-31T15:00:00.000Z',
      texts: [historyPageText('R_100', last.start, last.end, [last.start])],
    };
    const schedule = { atUtc: '2027-10-31T15:01:00.000Z', texts: [sessionText(date.date)] };
    for (const where of ['segment', 'log'] as const) {
      const env = world(where === 'log' ? { logs: { lotes_historia_r_100: { active: 2 } } } : {});
      await seedGold(env);
      const r100 = (number: number) => env.storesOf(logLocation(number, HISTORY_R_100_SEQUENCE));
      if (where === 'segment') {
        await writeBatchLog({ ...r100(1), runs: [page, schedule] });
      } else {
        await writeBatchLog({ ...r100(1), runs: [page] });
        await writeBatchLog({ ...r100(2), runs: [schedule] });
      }
      expect(await env.run(), where).toEqual({ exitCode: 0, stderr: null });
      expect(env.lines[0], where).toMatchObject({
        sequences: [
          { next: R_100_PREVIOUS + 1 },
          { next: GOLD_LAST + 3 },
          CANDLES_DONE,
          SCHEDULES_DONE,
          SCHEDULE_DAY_DONE,
        ],
      });
      expect(
        env.sent.filter(({ request }) => request['trading_times'] === date.date),
        where,
      ).toEqual([]);
    }
  });

  it('un RateLimit espera y vuelve a pedir esa página; sin el log de una historia, lo busca otra vez a los 60 s, y a la décima vez el proceso para', async () => {
    let limited = false;
    const env = world({
      respond: (request, at) => {
        if (!limited && request['style'] === 'ticks') {
          limited = true;
          const { req_id: reqId, ...echo } = request;
          return {
            echo_req: { ...echo, req_id: reqId },
            error: { code: 'RateLimit', message: 'x' },
            msg_type: 'ticks_history',
            req_id: reqId,
          };
        }
        return historyAnswer(request, at);
      },
    });
    await seedGold(env);
    expect(await env.run()).toEqual({ exitCode: 0, stderr: null });
    expect(env.sleeps).toEqual([HISTORY_RATE_LIMIT_WAIT_MS]);
    const first = env.sent.findIndex(({ request }) => request['style'] === 'ticks');
    expect(env.sent[first + 1]?.request['start']).toBe(env.sent[first]?.request['start']);

    // Sin el log de la historia del oro, que prepara buoh-operaciones, no sigue.
    const missing = world({ logs: { lotes_historia_frxxauusd: null } });
    expect(await missing.run()).toEqual({ exitCode: 1, stderr: null });
    expect(missing.sleeps).toEqual(
      Array.from({ length: HISTORY_MAX_FAILURES - 1 }, () => HISTORY_RETRY_WAIT_MS),
    );
    expect(missing.lines.at(-1)).toEqual({
      event: 'history_finished',
      reason: 'log_not_prepared',
      sequence: 'lotes_historia_frxxauusd',
      status: 'failed',
    });
    expect(missing.sent).toEqual([]);
  });

  it('un log cuya publicación no cambia al repetirla se deja con --skip, como en el paso 6, y el proceso termina con logs_skipped', async () => {
    const env = world({
      failPublication: {
        reason: 'publication_not_derivable',
        sequence: 'lotes_historia_frxxauusd',
      },
    });
    await seedGold(env);
    expect(await env.run()).toEqual({ exitCode: 1, stderr: null });
    expect(
      env.publishes
        .filter(({ args }) => args[1] === 'lotes_historia_frxxauusd')
        .map(({ args }) => args.slice(2)),
    ).toContainEqual(['--skip', '1']);
    expect(env.lines.at(-1)).toEqual({
      event: 'history_finished',
      reason: 'logs_skipped',
      skipped: [{ log: 1, sequence: 'lotes_historia_frxxauusd' }],
      status: 'failed',
    });
    expect(env.published.get('lotes_historia_r_100')).toBe(2);
  });

  it('con el bloqueo de otro proceso, o sin PostgreSQL, espera unos 20 minutos sin pedir nada, y la configuración no admite variables BUOH_POSTGRES_* ni BUOH_S3_*', async () => {
    const busy = world({ busy: true });
    expect(await busy.run()).toEqual({ exitCode: 1, stderr: null });
    expect(busy.lines.at(-1)).toMatchObject({ reason: 'lock_busy', status: 'failed' });
    expect(busy.lines.filter((line) => line['event'] === 'history_lock_waiting')).toEqual([
      { event: 'history_lock_waiting', reason: 'lock_busy', sequence: 'lotes_historia_r_100' },
    ]);
    expect(busy.sleeps).toEqual(
      Array.from({ length: HISTORY_LOCK_ATTEMPTS - 1 }, () => HISTORY_LOCK_RETRY_MS),
    );
    expect(HISTORY_LOCK_RETRY_MS * HISTORY_LOCK_ATTEMPTS).toBe(1_200_000);
    expect(busy.sent).toEqual([]);

    // Tras rotar la contraseña de buoh_lotes, PostgreSQL la rechaza hasta que buoh-operaciones se
    // la pone al rol: el bloqueo se reintenta igual, y si no llega, termina con su código. Aquí falla
    // el del oro, con el de R_100 ya tomado, que se suelta al terminar.
    const rejected = world({ lockFails: true, lockFailsSequence: 'lotes_historia_frxxauusd' });
    expect(await rejected.run()).toEqual({ exitCode: 1, stderr: null });
    expect(rejected.lines.at(-1)).toEqual({
      detail: '28P01',
      event: 'history_finished',
      reason: 'lock_unavailable',
      sequence: 'lotes_historia_frxxauusd',
      status: 'failed',
    });
    expect(rejected.lines.filter((line) => line['event'] === 'history_lock_waiting')).toEqual([
      {
        detail: '28P01',
        event: 'history_lock_waiting',
        reason: 'lock_unavailable',
        sequence: 'lotes_historia_frxxauusd',
      },
    ]);
    expect(rejected.sleeps).toHaveLength(HISTORY_LOCK_ATTEMPTS - 1);
    expect(rejected.locks.map((lock) => lock.held)).toEqual([false]);
    expect(rejected.sent).toEqual([]);

    // El motivo final es el del último intento: un rechazo anterior no lo cambia.
    const late = world({ busy: true, lockFails: 2 });
    expect(await late.run()).toEqual({ exitCode: 1, stderr: null });
    expect(late.lines.at(-1)).toEqual({
      event: 'history_finished',
      reason: 'lock_busy',
      sequence: 'lotes_historia_r_100',
      status: 'failed',
    });

    // Como en un despliegue de Render: la instancia vieja suelta los bloqueos a los pocos segundos, y
    // la nueva sigue con normalidad.
    // Dos rechazos y un intento ocupado en cada secuencia: el primer bloqueo se conserva mientras se
    // espera el segundo.
    const deploy = world({ busy: 3, lockFails: 2 });
    await seedGold(deploy);
    const old = R_100.firsts[R_100.firsts.length - 10] ?? 0;
    const last = R_100.requests[old - 1];
    if (last?.operation !== 'ticks_history') throw new TypeError('no es un tramo');
    await writeBatchLog({
      ...deploy.storesOf(logLocation(1, HISTORY_R_100_SEQUENCE)),
      runs: [
        {
          atUtc: '2027-10-29T00:00:00.000Z',
          texts: [historyPageText('R_100', last.start, last.end, [last.start])],
        },
      ],
    });
    expect(await deploy.run()).toEqual({ exitCode: 0, stderr: null });
    // Tres esperas en cada una de las cinco secuencias.
    expect(deploy.sleeps.slice(0, 15)).toEqual(
      Array.from({ length: 15 }, () => HISTORY_LOCK_RETRY_MS),
    );
    expect(deploy.sleeps[15]).not.toBe(HISTORY_LOCK_RETRY_MS);
    // Una línea al empezar a esperar y otra cuando cambia el motivo, en cada secuencia.
    expect(deploy.lines.filter((line) => line['event'] === 'history_lock_waiting')).toEqual(
      [
        'lotes_historia_r_100',
        'lotes_historia_frxxauusd',
        'lotes_historia_velas',
        'lotes_historia_horarios',
        'lotes_historia_horarios_b',
      ].flatMap((sequence) => [
        { detail: '28P01', event: 'history_lock_waiting', reason: 'lock_unavailable', sequence },
        { event: 'history_lock_waiting', reason: 'lock_busy', sequence },
      ]),
    );
    expect(deploy.lines.at(-1)).toMatchObject({ event: 'history_finished', status: 'completed' });

    const env = world();
    const rest = Object.fromEntries(
      Object.entries(ENV).filter(([name]) => name !== 'BUOH_LOTES_POSTGRES_PASSWORD'),
    );
    const result = await env.run({ ...rest, BUOH_POSTGRES_USER: 'buoh_lotes' });
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stderr ?? '{}')).toMatchObject({ code: 'ConfigError' });
    expect(result.stderr).toContain('BUOH_LOTES_POSTGRES_PASSWORD');
    expect(result.stderr).toContain('BUOH_POSTGRES_USER');
    expect(result.stderr).not.toContain(ENV.BUOH_PUBLICACION_POSTGRES_PASSWORD);
    expect(HISTORY_BLOCK_DEADLINE_MS).toBeGreaterThan(17 * HISTORY_PACING_MS + 15_000);
  });
});

describe('historyCommand: la historia de las velas (precisión del PR 6d de ADR-0021 §9)', () => {
  it('pide cada día desde el primero que Deriv guarda, con su horario y sus 14 páginas, entre los bloques de ticks por antigüedad, y publica cada día', async () => {
    const env = world({ candles: 'fresh' });
    await seedGold(env);
    expect(await env.run()).toEqual({ exitCode: 0, stderr: null });
    // A las 16:00 del 2027-10-31, el primer día que empieza una hora después del borde de los 365
    // días es el 2026-11-01, y el último es el 2026-11-25: 25 días.
    const firstDay = CANDLES.blocks.findIndex(
      (block) => block.start === Date.UTC(2026, 10, 1) / 1000,
    );
    expect(CANDLES.blocks.length - firstDay).toBe(25);
    expect(env.lines[0]).toMatchObject({
      sequences: [
        { next: R_100_PREVIOUS },
        { next: GOLD_LAST + 3 },
        {
          next: CANDLES.firsts[firstDay],
          requests: CANDLES.requests.length,
          sequence: 'lotes_historia_velas',
        },
        SCHEDULES_DONE,
        SCHEDULE_DAY_DONE,
      ],
    });
    const markets = [
      'cryBTCUSD',
      'cryETHUSD',
      'frxEURUSD',
      'frxGBPUSD',
      'frxUSDJPY',
      'frxXAGUSD',
      'frxXAUUSD',
    ];
    const days = Array.from({ length: 25 }, (_, day) =>
      new Date(Date.UTC(2026, 10, 1 + day)).toISOString().slice(0, 10),
    );
    // Los dos bloques de R_100, del 2026-10-31 a las 18:00 y del 2026-11-01 a las 00:00, que empata
    // con el primer día de velas y va antes por el orden de las secuencias; los 25 días de velas, y
    // el último bloque del oro, del 2026-11-25 a las 04:00.
    expect(env.sent.map(({ request }) => sequenceOf(request))).toEqual([
      'trading_times:2026-10-31',
      ...Array.from({ length: 12 }, () => 'R_100'),
      'trading_times:2026-11-01',
      'R_100',
      ...days.flatMap((day) => [
        `trading_times:${day}`,
        ...markets.flatMap((symbol) => [symbol, symbol]),
      ]),
      ...Array.from({ length: GOLD.requests.length - GOLD_LAST - 3 }, () => 'frxXAUUSD'),
    ]);
    // Cada página de velas pide 12 horas de velas de 1 minuto, con `style: candles`.
    const pages = env.sent
      .map(({ request }) => request)
      .filter((request) => request['style'] === 'candles');
    expect(pages).toHaveLength(25 * 14);
    expect(pages[0]).toMatchObject({
      count: 1000,
      end: String(Date.UTC(2026, 10, 1, 12) / 1000 - 1),
      granularity: 60,
      start: Date.UTC(2026, 10, 1) / 1000,
      ticks_history: 'cryBTCUSD',
    });
    // Un bloque terminado por día, en el log 1, y un dataset por cada uno.
    const candleBlocks = env.lines.filter(
      (line) => line['event'] === 'history_block' && line['sequence'] === 'lotes_historia_velas',
    );
    expect(candleBlocks.map((line) => [line['status'], line['log'], line['round']])).toEqual(
      days.map((day) => ['completed', 1, `${day}T00:00:00.000Z`]),
    );
    for (const line of candleBlocks) {
      expect(line).toMatchObject({ errors: {}, schema_failures: {}, unexpected: 0 });
    }
    expect(Object.fromEntries(env.published)).toEqual({
      lotes_historia_frxxauusd: 1,
      lotes_historia_r_100: 2,
      lotes_historia_velas: 25,
    });
    expect(env.lines.at(-1)).toEqual({ event: 'history_finished', status: 'completed' });

    // Otro proceso después sigue desde el log: nada que pedir.
    const before = env.sent.length;
    expect(await env.run()).toEqual({ exitCode: 0, stderr: null });
    expect(env.sent.length).toBe(before);
    expect(env.lines.findLast((line) => line['event'] === 'history_started')).toMatchObject({
      sequences: [{}, {}, CANDLES_DONE, SCHEDULES_DONE, SCHEDULE_DAY_DONE],
    });
  });

  it('sigue un día a medias después de su última página respondida, sin pedir otra vez su horario', async () => {
    const env = world({ candles: 'fresh' });
    await seedGold(env);
    const day = CANDLES.blocks.length - 1;
    const first = CANDLES.firsts[day] ?? 0;
    const texts = [0, 1, 2, 3].map((offset) => {
      const request = CANDLES.requests[first + offset];
      if (request?.operation === 'trading_times') {
        return sessionText(request.date, ['cryBTCUSD', 'cryETHUSD']);
      }
      if (request?.operation !== 'ticks_history') throw new TypeError('no es una página');
      return candlePageText(request.symbol, request.start, request.end);
    });
    await writeBatchLog({
      ...env.storesOf(logLocation(1, HISTORY_CANDLES_SEQUENCE)),
      runs: [{ atUtc: '2027-10-31T15:00:00.000Z', texts }],
    });
    expect(await env.run()).toEqual({ exitCode: 0, stderr: null });
    expect(env.lines[0]).toMatchObject({
      sequences: [{}, {}, { next: first + 4 }, SCHEDULES_DONE, SCHEDULE_DAY_DONE],
    });
    const candles = env.sent.filter(
      ({ request }) => request['style'] === 'candles' || request['trading_times'] === '2026-11-25',
    );
    expect(candles).toHaveLength(11);
    expect(candles[0]?.request).toMatchObject({ ticks_history: 'cryETHUSD' });
  });
});

describe('historyCommand: lo que para, lo que se repite y el corte', () => {
  it('las esperas y los límites son los medidos y los de la precisión del PR 6c', () => {
    expect(HISTORY_PACING_MS).toBe(2_100);
    expect(HISTORY_RATE_LIMIT_WAIT_MS).toBe(60_000);
    expect(HISTORY_RETRY_WAIT_MS).toBe(60_000);
    expect(HISTORY_MAX_FAILURES).toBe(10);
  });

  it('un proceso que murió con un segmento abierto: lo cierra antes de leerlo y sigue sin pedir otra vez sus páginas', async () => {
    const env = world();
    const page = (index: number) => {
      const request = GOLD.requests[index];
      if (request?.operation !== 'ticks_history') throw new TypeError('no es un tramo');
      return historyPageText('frxXAUUSD', request.start, request.end, [request.start]);
    };
    const date = GOLD.requests[GOLD_LAST];
    if (date?.operation !== 'trading_times') throw new TypeError('no es un horario');
    await writeBatchLog({
      ...env.storesOf(logLocation(1, HISTORY_GOLD_SEQUENCE)),
      leaveOpen: true,
      runs: [
        {
          atUtc: '2027-10-31T15:00:00.000Z',
          texts: [sessionText(date.date), page(GOLD_LAST + 1), page(GOLD_LAST + 2)],
        },
      ],
    });
    expect(await env.run()).toEqual({ exitCode: 0, stderr: null });
    expect(env.lines[0]).toMatchObject({
      sequences: [{}, { next: GOLD_LAST + 3 }, CANDLES_DONE, SCHEDULES_DONE, SCHEDULE_DAY_DONE],
    });
    expect(env.sent.filter(({ request }) => request['ticks_history'] === 'frxXAUUSD')).toHaveLength(
      GOLD.requests.length - GOLD_LAST - 3,
    );
  });

  it('un bloque que falla espera 60 s y se repite, y a los diez fallos seguidos el proceso para', async () => {
    const env = world({ pending: { lotes_historia_r_100: ['0003_pendiente'] } });
    await seedGold(env);
    expect(await env.run()).toEqual({ exitCode: 1, stderr: null });
    const blocks = env.lines.filter((line) => line['event'] === 'history_block');
    expect(blocks).toHaveLength(HISTORY_MAX_FAILURES);
    for (const line of blocks) {
      expect(line).toMatchObject({ reason: 'migrations_pending', status: 'failed' });
    }
    expect(env.sleeps).toEqual(
      Array.from({ length: HISTORY_MAX_FAILURES - 1 }, () => HISTORY_RETRY_WAIT_MS),
    );
    expect(env.lines.at(-1)).toEqual({
      event: 'history_finished',
      reason: 'migrations_pending',
      sequence: 'lotes_historia_r_100',
      status: 'failed',
    });
  });

  it('sin el bloqueo, otro proceso pudo escribir: para antes del bloque siguiente', async () => {
    const env = world({ loseLock: true });
    await seedGold(env);
    expect(await env.run()).toEqual({ exitCode: 1, stderr: null });
    expect(env.lines.filter((line) => line['event'] === 'history_block')).toHaveLength(1);
    expect(env.lines.at(-1)).toEqual({
      event: 'history_finished',
      reason: 'source_lock_lost',
      sequence: 'lotes_historia_r_100',
      status: 'failed',
    });
  });

  it('una publicación que falla se repite; un log que repetir no cambia se deja, por cualquiera de sus cuatro motivos', async () => {
    const env = world({
      failPublication: {
        reason: 'storage_unavailable',
        sequence: 'lotes_historia_r_100',
        times: 3,
      },
    });
    await seedGold(env);
    expect(await env.run()).toEqual({ exitCode: 0, stderr: null });
    expect(env.published.get('lotes_historia_r_100')).toBe(2);
    expect(
      env.lines.filter(
        (line) => line['event'] === 'history_publication' && line['status'] === 'failed',
      ),
    ).toHaveLength(3);
    // El proceso de publicación recibe solo buoh_publicacion y el token operaciones.
    expect(env.publishes[0]?.env).toEqual({
      BUOH_DEPLOYMENT_ENVIRONMENT: 'production',
      BUOH_POSTGRES_DB: 'buoh',
      BUOH_POSTGRES_HOST: 'pg-sintetico.invalid',
      BUOH_POSTGRES_PASSWORD: ENV.BUOH_PUBLICACION_POSTGRES_PASSWORD,
      BUOH_POSTGRES_PORT: '5432',
      BUOH_POSTGRES_SSLMODE: 'verify-full',
      BUOH_POSTGRES_USER: 'buoh_publicacion',
      BUOH_S3_ACCESS_KEY_ID: ENV.BUOH_OPERACIONES_S3_ACCESS_KEY_ID,
      BUOH_S3_BUCKET: ENV.BUOH_OPERACIONES_S3_BUCKET,
      BUOH_S3_ENDPOINT: ENV.BUOH_OPERACIONES_S3_ENDPOINT,
      BUOH_S3_REGION: ENV.BUOH_OPERACIONES_S3_REGION,
      BUOH_S3_SECRET_ACCESS_KEY: ENV.BUOH_OPERACIONES_S3_SECRET_ACCESS_KEY,
    });

    // Una que falla siempre: a los diez fallos seguidos, después de pedirlo todo, el proceso para.
    const failing = world({
      failPublication: { reason: 'storage_unavailable', sequence: 'lotes_historia_r_100' },
    });
    await seedGold(failing);
    expect(await failing.run()).toEqual({ exitCode: 1, stderr: null });
    expect(failing.lines.at(-1)).toEqual({
      event: 'history_finished',
      reason: 'publication_failed',
      status: 'failed',
    });

    for (const reason of [
      'publication_conflict',
      'publication_limit_exceeded',
      'publication_not_derivable',
      'publication_segment_too_large',
    ]) {
      const stopped = world({ failPublication: { reason, sequence: 'lotes_historia_r_100' } });
      await seedGold(stopped);
      expect(await stopped.run(), reason).toEqual({ exitCode: 1, stderr: null });
      expect(stopped.lines.at(-1), reason).toMatchObject({
        reason: 'logs_skipped',
        skipped: [{ log: 1, sequence: 'lotes_historia_r_100' }],
      });
    }
  });

  it('un bloque que empieza después de la hora de corte pasa al log siguiente, salvo si el log no termina con un bloque', async () => {
    const due = { first: '2027-10-20T00:00:00.000Z', nextReadiness: 'ready' as const };
    const env = world({ logs: { lotes_historia_r_100: due } });
    await seedGold(env);
    expect(await env.run()).toEqual({ exitCode: 0, stderr: null });
    const r100 = (lines: readonly Record<string, unknown>[]) =>
      lines
        .filter(
          (line) =>
            line['event'] === 'history_block' && line['sequence'] === 'lotes_historia_r_100',
        )
        .map((line) => [line['log'], line['cut']]);
    expect(r100(env.lines)).toEqual([
      [2, { from: 1, to: 2 }],
      [2, null],
    ]);

    // El log 1 termina con una conexión sin respuestas, de un intento que no terminó: el bloque
    // sigue en él, y el siguiente ya pasa al log 2.
    const junk = world({ logs: { lotes_historia_r_100: due } });
    await seedGold(junk);
    await writeBatchLog({
      ...junk.storesOf(logLocation(1, HISTORY_R_100_SEQUENCE)),
      runs: [{ atUtc: '2027-10-31T15:00:00.000Z', texts: [] }],
    });
    expect(await junk.run()).toEqual({ exitCode: 0, stderr: null });
    expect(r100(junk.lines)).toEqual([
      [1, null],
      [2, { from: 1, to: 2 }],
    ]);
  });

  it('un intento que dejó un RateLimit al empezar un bloque no corta al repetirse: el bloque sigue en ese log, y el siguiente corta', async () => {
    let limited = false;
    let ready = false;
    const env = world({
      logs: { lotes_historia_r_100: { first: '2027-10-20T00:00:00.000Z' } },
      // El log 2 queda preparado mientras tanto.
      readiness: () => (ready ? 'ready' : 'not_prepared'),
      respond: (request, at) => {
        if (!limited && request['trading_times'] !== undefined) {
          limited = true;
          ready = true;
          const { req_id: reqId, ...echo } = request;
          return {
            echo_req: { ...echo, req_id: reqId },
            error: { code: 'RateLimit', message: 'x' },
            msg_type: 'trading_times',
            req_id: reqId,
          };
        }
        return historyAnswer(request, at);
      },
    });
    await seedGold(env);
    expect(await env.run()).toEqual({ exitCode: 0, stderr: null });
    expect(r100Blocks(env.lines)).toEqual([
      ['stopped', 1, null],
      ['completed', 1, null],
      ['completed', 2, { from: 1, to: 2 }],
    ]);
  });

  it('al seguir, corta en el bloque siguiente solo si el último segmento con eventos termina con un bloque', async () => {
    const last = R_100.requests[R_100_PREVIOUS - 1];
    if (last?.operation !== 'ticks_history') throw new TypeError('no es un tramo');
    const page = {
      atUtc: '2027-10-31T15:00:00.000Z',
      texts: [historyPageText('R_100', last.start, last.end, [last.start])],
    };
    const due = { first: '2027-10-20T00:00:00.000Z', nextReadiness: 'ready' as const };
    for (const [runs, expected] of [
      [
        [page],
        [
          ['completed', 2, { from: 1, to: 2 }],
          ['completed', 2, null],
        ],
      ],
      // Después del bloque, una conexión sin respuestas.
      [
        [page, { atUtc: '2027-10-31T15:01:00.000Z', texts: [] }],
        [
          ['completed', 1, null],
          ['completed', 2, { from: 1, to: 2 }],
        ],
      ],
    ] as const) {
      const env = world({ logs: { lotes_historia_r_100: due } });
      await seedGold(env);
      await writeBatchLog({ ...env.storesOf(logLocation(1, HISTORY_R_100_SEQUENCE)), runs });
      expect(await env.run()).toEqual({ exitCode: 0, stderr: null });
      expect(r100Blocks(env.lines), String(runs.length)).toEqual(expected);
    }
  });

  it('la configuración no admite la credencial dueña', async () => {
    const env = world();
    const result = await env.run({ ...ENV, BUOH_DUENO_POSTGRES_PASSWORD: 'duena-sintetica-01234' });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('BUOH_DUENO_POSTGRES_PASSWORD');
    expect(result.stderr).not.toContain('duena-sintetica-01234');
  });
});

describe('historyCommand: la historia de los horarios (precisión del PR de los horarios que faltan de ADR-0021 §9)', () => {
  const days = Array.from({ length: 25 }, (_, offset) =>
    new Date(Date.UTC(2026, 10, 2 + offset)).toISOString().slice(0, 10),
  );

  it('pide el trading_times de cada día del 2026-11-02 al 2026-11-26, uno por bloque, publica cada día y no vuelve a pedir nada', async () => {
    const env = world({ schedules: 'fresh' });
    await seedGold(env);
    expect(SCHEDULES.requests).toEqual(days.map((date) => ({ date, operation: 'trading_times' })));
    expect(await env.run()).toEqual({ exitCode: 0, stderr: null });
    expect(env.lines[0]).toMatchObject({
      sequences: [{}, {}, CANDLES_DONE, { next: 0, requests: 25 }, SCHEDULE_DAY_DONE],
    });
    const blocks = env.lines.filter(
      (line) => line['event'] === 'history_block' && line['sequence'] === 'lotes_historia_horarios',
    );
    expect(blocks.map((line) => [line['status'], line['log'], line['round']])).toEqual(
      days.map((day) => ['completed', 1, `${day}T00:00:00.000Z`]),
    );
    const asked = env.sent
      .map(({ request }) => request['trading_times'])
      .filter((date) => typeof date === 'string' && date >= '2026-11-02' && date <= '2026-11-26');
    expect(asked).toEqual(days);
    expect(env.published.get('lotes_historia_horarios')).toBe(25);
    expect(env.lines.at(-1)).toEqual({ event: 'history_finished', status: 'completed' });

    const before = env.sent.length;
    expect(await env.run()).toEqual({ exitCode: 0, stderr: null });
    expect(env.sent.length).toBe(before);
    expect(env.lines.findLast((line) => line['event'] === 'history_started')).toMatchObject({
      sequences: [{}, {}, {}, SCHEDULES_DONE, SCHEDULE_DAY_DONE],
    });
  });

  it('sigue desde el último horario de su log, sin pedirlo otra vez', async () => {
    const env = world({ schedules: 'fresh' });
    await seedGold(env);
    await writeBatchLog({
      ...env.storesOf(logLocation(1, HISTORY_SCHEDULES_SEQUENCE)),
      runs: [
        { atUtc: '2027-10-31T15:00:00.000Z', texts: [sessionText('2026-11-02')] },
        { atUtc: '2027-10-31T15:01:00.000Z', texts: [sessionText('2026-11-03')] },
      ],
    });
    expect(await env.run()).toEqual({ exitCode: 0, stderr: null });
    expect(env.lines[0]).toMatchObject({ sequences: [{}, {}, {}, { next: 2, requests: 25 }, {}] });
    const asked = env.sent
      .map(({ request }) => request['trading_times'])
      .filter((date) => typeof date === 'string' && date >= '2026-11-02' && date <= '2026-11-26');
    expect(asked).toEqual(days.slice(2));
  });
});
