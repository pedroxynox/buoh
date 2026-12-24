import { sha256Hex, type ShadowDecision, type SourceEvent } from '@buoh/contracts';
import { describe, expect, it } from 'vitest';

import { liveProfile } from '../../backtest/test/support/datasets.js';
import { halfEvenMean } from '../src/engine.js';
import { isSignalCurrent, ShadowEngine } from '../src/index.js';
import {
  A,
  activationOf,
  at,
  B,
  dayRecords,
  definition,
  engineWith,
  Feeder,
  Log,
  must,
  PROFILE,
  quoteRecord,
  readOf,
  sessionRecord,
  ticks,
  warmupOf,
  Written,
} from './support/engine.js';

// El motor sin red, con log, reloj y temporizador falsos (ADR-0026 §12): cada causa de §4 con su
// vuelta sola o a mano, la que no vuelve con una causa a mano abierta, la reapertura, el plazo del
// reloj y un tick tardío anterior a él, el reinicio con filas iguales y distintas, un objeto, un
// segmento o un estado vivo alterados y las omisiones agrupadas. El reloj es la hora que recibe
// cada llamada: la recepción de cada evento más 50 ms, salvo donde la prueba lo mueve.

const newLog = () => new Log('019b76da-a800-7000-8000-0', 'R_100');

/** Ticks que suben en los segundos impares y bajan en los pares: entra, sale y vuelve a entrar. */
function zigzag(log: Log, from: number, to: number): void {
  for (let second = from; second <= to; second += 1) {
    log.tick(A, second, (1000 + (second % 2 === 1 ? 0.5 : 0)).toFixed(3));
  }
}

function kinds(rows: readonly ShadowDecision[]): string[] {
  return rows.map((row) => `${row.decision}:${row.cause}`);
}

/** Las decisiones desde el instante `from`, en segundos desde T0. */
function since(rows: readonly ShadowDecision[], from: number): ShadowDecision[] {
  return rows.filter((row) => Date.parse(row.instant_utc) >= Date.parse(at(from)));
}

describe('las causas de datos degradados vuelven solas (ADR-0026 §4)', () => {
  it('los datos viejos: el reloj pasa el plazo 1000 ms después y el tick siguiente la reanuda', () => {
    const { engine: core, feeder, id, written } = engineWith();
    const log = newLog();
    ticks(log, A, 1, 20);
    ticks(log, A, 30, 31);
    feeder.feed(log.events.slice(0, 20));
    // El último tick tiene la hora de la fuente 20 s: el plazo es 25,001 s.
    core.clock(Date.parse(at(25, 1)) + 999);
    written.take(core);
    expect(written.inputs(id).filter((row) => row.input === 'time')).toEqual([]);
    core.clock(Date.parse(at(25, 1)) + 1000);
    written.take(core);
    const time = written.inputs(id).filter((row) => row.input === 'time');
    expect(time).toHaveLength(1);
    expect(time[0]).toMatchObject({ deadlines: ['data_age'], instant_utc: at(25, 1) });
    expect(kinds(since(written.decisions(id), 25))).toEqual(['detener:data_stale']);
    feeder.feed(log.events.slice(20));
    expect(kinds(since(written.decisions(id), 30))[0]).toBe('reanudar:data_policy_met');
  });

  it('un corte de la conexión: se detiene y vuelve sola al demostrarse la continuidad', () => {
    const { feeder, id, written } = engineWith();
    const log = newLog();
    ticks(log, A, 1, 20);
    log.closed(A, at(20, 500));
    log.opened(B, A, at(20, 800));
    ticks(log, B, 21, 30);
    feeder.feed(log.events);
    const after = kinds(since(written.decisions(id), 20));
    expect(after[0]).toMatch(/^detener:(connection_lost|pending_continuity|health_not_healthy)$/u);
    expect(after).toContain('reanudar:data_policy_met');
  });

  it('un hueco que la historia no recupera la detiene, y sigue detenida', () => {
    const { feeder, id, written } = engineWith();
    const log = newLog();
    ticks(log, A, 1, 20);
    log.closed(A, at(20, 500));
    log.opened(B, A, at(30, 0));
    ticks(log, B, 31, 40);
    log.unavailable(B, 20, 31, at(41, 0));
    ticks(log, B, 42, 50);
    feeder.feed(log.events);
    const decisions = written.decisions(id);
    const after = kinds(since(decisions, 20));
    expect(after.some((item) => item.startsWith('detener:'))).toBe(true);
    expect(since(decisions, 41).map((row) => `${row.decision}:${row.cause}`)).not.toContain(
      'reanudar:data_policy_met',
    );
    expect(
      feeder.engine.status(Date.parse(at(60)), Date.parse(at(120))).versions[0]?.stop_causes,
    ).toContain('event_gap_unresolved');
  });
});

describe('las causas a mano solo vuelven con el propietario (ADR-0026 §4)', () => {
  it('la pausa del propietario: sigue detenida con datos buenos, agrupa sus omisiones y vuelve con su reanudación', () => {
    const { engine: core, feeder, id, written } = engineWith();
    const log = newLog();
    zigzag(log, 1, 40);
    feeder.feed(log.events.slice(0, 10));
    core.applyAction(
      id,
      {
        api_recorded_at_utc: at(10, 200),
        cause: 'owner_pause',
        kind: 'pause',
        lifecycle_event_id: '019b76da-a800-7000-8000-0000000a0002',
      },
      Date.parse(at(10, 300)),
    );
    written.take(core);
    const pauseRow = must(written.inputs(id).find((row) => row.input === 'pause'));
    feeder.feed(log.events.slice(10));
    const after = (rows: readonly ShadowDecision[]) =>
      rows.filter((row) => row.chain_number > pauseRow.chain_number);
    const paused = after(written.decisions(id));
    expect(kinds(paused)[0]).toBe('detener:owner_pause');
    expect(kinds(paused)).not.toContain('reanudar:data_policy_met');
    const omitted = paused.filter((row) => row.decision === 'omitir');
    core.stop();
    written.take(core);
    const groups = after(written.decisions(id)).filter(
      (row): row is Extract<ShadowDecision, { decision: 'omitir' }> => row.decision === 'omitir',
    );
    expect(groups.length).toBeGreaterThanOrEqual(omitted.length);
    const group = groups.find((row) => row.cause === 'owner_pause' && row.count > 1);
    expect(group).toBeDefined();
    const signal = written.signals.find(
      (item) => item.decision.chain_number === group?.chain_number,
    );
    expect(signal).toMatchObject({
      count: group?.count,
      emission: 'omitted',
      entry: null,
      instant_utc: group?.instant_utc,
      last_instant_utc: group?.last_instant_utc,
      omit_cause: 'owner_pause',
    });
    core.applyAction(
      id,
      {
        api_recorded_at_utc: at(40, 200),
        kind: 'resume',
        lifecycle_event_id: '019b76da-a800-7000-8000-0000000a0003',
      },
      Date.parse(at(40, 300)),
    );
    written.take(core);
    expect(kinds(since(written.decisions(id), 40))).toContain('reanudar:owner_resume');
  });

  it('una entrada cierra la fila de omisiones abierta, que va antes que ella en la cadena', () => {
    const { engine: core, feeder, id, written } = engineWith();
    const log = newLog();
    zigzag(log, 1, 20);
    feeder.feed(log.events.slice(0, 4));
    core.applyAction(
      id,
      {
        api_recorded_at_utc: at(4, 500),
        cause: 'owner_pause',
        kind: 'pause',
        lifecycle_event_id: '019b76da-a800-7000-8000-0000000a0002',
      },
      Date.parse(at(4, 600)),
    );
    feeder.feed(log.events.slice(4));
    // Sin datos desde los 20 s: el reloj pasa el plazo de los datos viejos.
    core.clock(Date.parse(at(27)));
    written.take(core);
    const time = must(written.inputs(id).find((row) => row.input === 'time'));
    const group = must(
      written
        .decisions(id)
        .find(
          (row): row is Extract<ShadowDecision, { decision: 'omitir' }> =>
            row.decision === 'omitir' && row.count > 1,
        ),
    );
    expect(group.chain_number).toBeLessThan(time.chain_number);
    expect(Date.parse(group.last_instant_utc)).toBeLessThan(Date.parse(time.instant_utc));
  });

  it('con la pausa abierta, los datos que vuelven a estar bien no la reanudan', () => {
    const { engine: core, feeder, id, written } = engineWith();
    const log = newLog();
    ticks(log, A, 1, 10);
    ticks(log, A, 20, 30);
    feeder.feed(log.events.slice(0, 10));
    core.applyAction(
      id,
      {
        api_recorded_at_utc: at(10, 200),
        cause: 'drift',
        kind: 'pause',
        lifecycle_event_id: '019b76da-a800-7000-8000-0000000a0002',
      },
      Date.parse(at(10, 300)),
    );
    core.clock(Date.parse(at(17)));
    written.take(core);
    feeder.feed(log.events.slice(10));
    const after = kinds(since(written.decisions(id), 10));
    expect(after[0]).toBe('detener:drift');
    expect(after).not.toContain('reanudar:data_policy_met');
    expect(core.status(Date.parse(at(60)), Date.parse(at(120))).versions[0]).toMatchObject({
      running: false,
      stop_causes: ['drift'],
    });
  });

  it('un esquema de fuente distinto del de su evaluación la detiene con schema_incompatible', () => {
    const { feeder, id, written } = engineWith(definition(), { schema: 'f'.repeat(64) });
    const log = newLog();
    ticks(log, A, 1, 10);
    feeder.feed(log.events);
    const decisions = kinds(written.decisions(id));
    expect(decisions).toContain('detener:schema_incompatible');
    expect(decisions).not.toContain('reanudar:data_policy_met');
  });

  it('un perfil distinto del declarado la detiene con profile_mismatch', () => {
    const other = liveProfile('synthetic-other-3.0.0', 'R_100');
    const { feeder, id, written } = engineWith(definition(), {
      profile: other,
      schema: other.source_schema_sha256,
    });
    const log = newLog();
    ticks(log, A, 1, 10);
    feeder.feed(log.events);
    expect(kinds(written.decisions(id))).toContain('detener:profile_mismatch');
    expect(kinds(written.decisions(id))).not.toContain('reanudar:data_policy_met');
  });

  it('la caída máxima la detiene hasta la reanudación, y después se cuenta otra vez', () => {
    const strategy = definition({
      position: { ...definition().position, max_drawdown_percent: '0.1' },
    });
    const { engine: core, feeder, id, written } = engineWith(strategy);
    const log = newLog();
    // Precios que bajan, con una subida cada 3 s: cada multiplicador sale con pérdida.
    for (let second = 1; second <= 60; second += 1) {
      log.tick(A, second, (1000 - second * 0.3 + (second % 3 === 0 ? 1 : 0)).toFixed(3));
    }
    feeder.feed(log.events);
    const decisions = written.decisions(id);
    const stop = decisions.findIndex(
      (row) => row.decision === 'detener' && row.cause === 'max_drawdown',
    );
    expect(stop).toBeGreaterThan(-1);
    expect(kinds(decisions.slice(stop))).not.toContain('reanudar:data_policy_met');
    core.applyAction(
      id,
      {
        api_recorded_at_utc: at(60, 500),
        kind: 'resume',
        lifecycle_event_id: '019b76da-a800-7000-8000-0000000a0003',
      },
      Date.parse(at(60, 600)),
    );
    written.take(core);
    expect(kinds(written.decisions(id)).at(-1)).toBe('reanudar:owner_resume');
  });
});

describe('la integridad (ADR-0026 §2 y §4)', () => {
  it('un objeto alterado no se aplica, la detiene y, cuando vuelve a pasar, lo dice', () => {
    const { engine: core, feeder, id, written } = engineWith();
    const log = newLog();
    ticks(log, A, 1, 12);
    feeder.feed(log.events.slice(0, 10));
    const altered = (event: SourceEvent, place: Parameters<typeof readOf>[1]) => {
      const read = readOf(event, place);
      const bytes = Buffer.from(read.bytes);
      bytes[bytes.length - 2] = 0x20;
      return { ...read, bytes };
    };
    const tenth = must(log.events[10]);
    expect(feeder.one(tenth, Date.parse(at(11, 200)), altered)).toBe('halted');
    expect(feeder.one(tenth, Date.parse(at(11, 700)), altered)).toBe('halted');
    const integrity = written.inputs(id).filter((row) => row.input === 'integrity');
    expect(integrity).toEqual([
      expect.objectContaining({ cause: 'integrity_incident', failed_check: 'event_object_sha256' }),
    ]);
    expect(kinds(written.decisions(id)).at(-1)).toBe('detener:integrity_incident');
    expect(
      core.status(Date.parse(at(60)), Date.parse(at(120))).versions[0]?.integrity_checks,
    ).toEqual([{ check: 'event_object_sha256', passes_again: false }]);
    const short = (event: SourceEvent, place: Parameters<typeof readOf>[1]) => {
      const read = readOf(event, place);
      return { ...read, bytes: read.bytes.subarray(0, read.bytes.length - 1) };
    };
    expect(feeder.one(tenth, Date.parse(at(12)), short)).toBe('halted');
    expect(
      written
        .inputs(id)
        .filter((row) => row.input === 'integrity')
        .at(-1),
    ).toMatchObject({
      failed_check: 'event_object_size',
    });
    expect(feeder.one(tenth, Date.parse(at(12, 500)))).toBe('applied');
    expect(
      core.status(Date.parse(at(120)), Date.parse(at(180))).versions[0]?.integrity_checks,
    ).toEqual([
      { check: 'event_object_sha256', passes_again: false },
      { check: 'event_object_size', passes_again: true },
    ]);
    feeder.feed(log.events.slice(11));
    const stop = must(
      written
        .decisions(id)
        .find((row) => row.decision === 'detener' && row.cause === 'integrity_incident'),
    );
    expect(
      kinds(written.decisions(id).filter((row) => row.chain_number > stop.chain_number)),
    ).not.toContain('reanudar:data_policy_met');
  });

  it('un segmento cuyo hash lógico o cuyo estado vivo no es el aplicado es un incidente', () => {
    const { engine: core, feeder, id, written } = engineWith();
    const log = newLog();
    ticks(log, A, 1, 10);
    feeder.feed(log.events);
    const state = core.snapshot().sequences[0]?.view?.live;
    feeder.close(Date.parse(at(11)), {
      checkpoint: {
        state: { ...must(state), connected_in_log: !must(state).connected_in_log },
        versions_match: true,
      },
      logical_content_sha256: sha256Hex('otro'),
    });
    expect(
      written.inputs(id).flatMap((row) => (row.input === 'integrity' ? [row.failed_check] : [])),
    ).toEqual(['live_checkpoint', 'segment_logical_sha256']);
  });

  it('un segmento igual, con el estado vivo de su punto de control, pasa', () => {
    const { engine: core, feeder, id, written } = engineWith();
    const log = newLog();
    ticks(log, A, 1, 10);
    feeder.feed(log.events);
    const state = must(core.snapshot().sequences[0]?.view?.live);
    feeder.close(Date.parse(at(11)), { checkpoint: { state, versions_match: true } });
    expect(written.inputs(id).filter((row) => row.input === 'integrity')).toEqual([]);
  });

  it('un log que no se deriva la detiene, y sus eventos siguientes no se aplican', () => {
    const { feeder, id, written } = engineWith();
    const log = newLog();
    ticks(log, A, 1, 20);
    feeder.feed(log.events.slice(0, 10));
    // Una línea con el hash de su fila que no es un source event: el log no se deriva.
    const broken = (_event: SourceEvent, place: Parameters<typeof readOf>[1]) => {
      const bytes = Buffer.from('{"kind":"otro"}', 'utf8');
      return {
        ...place,
        byte_length: bytes.byteLength,
        bytes,
        event_id: '019b76da-a800-7000-8000-000000000011',
        object_sha256: sha256Hex(bytes),
      };
    };
    expect(feeder.one(must(log.events[10]), Date.parse(at(11)), broken)).toBe('applied');
    const before = written.decisions(id).length;
    feeder.feed(log.events.slice(11));
    const integrity = written.inputs(id).filter((row) => row.input === 'integrity');
    expect(integrity).toEqual([
      expect.objectContaining({ cause: 'log_not_derivable', failed_check: null }),
    ]);
    expect(kinds(written.decisions(id)).slice(before - 1)).toEqual(['detener:log_not_derivable']);
  });
});

describe('el reloj y el horario (ADR-0026 §2 y §4)', () => {
  it('un plazo que el reloj pasó antes de verse un tick anterior a él: el tick llega con el instante del plazo', () => {
    const { engine: core, feeder, id, written } = engineWith();
    const log = newLog();
    ticks(log, A, 1, 24);
    feeder.feed(log.events.slice(0, 20));
    core.clock(Date.parse(at(26, 1)));
    written.take(core);
    expect(kinds(since(written.decisions(id), 25))).toEqual(['detener:data_stale']);
    // El tick de 21 s se recibió a las 21,1 s, pero se ve después del plazo.
    feeder.one(must(log.events[20]), Date.parse(at(26, 500)));
    const resumed = since(written.decisions(id), 25).find((row) => row.decision === 'reanudar');
    expect(resumed?.instant_utc).toBe(at(25, 1));
    expect(resumed?.log_position).toMatchObject({ position: 21 });
  });

  it('fuera del horario no decide ni se detiene, y al reabrir cuenta la antigüedad desde la apertura', () => {
    const records = [
      sessionRecord('R_100', at(-3600), [
        [0, 100],
        [130, 86_400],
      ]),
      ...dayRecords().slice(1),
    ];
    const { engine: core, feeder, id, written } = engineWith(definition(), { records });
    const log = newLog();
    ticks(log, A, 1, 99);
    ticks(log, A, 131, 140);
    feeder.feed(log.events.slice(0, 99));
    core.clock(Date.parse(at(129)));
    written.take(core);
    const closed = written
      .decisions(id)
      .filter(
        (row) =>
          Date.parse(row.instant_utc) > Date.parse(at(100)) &&
          Date.parse(row.instant_utc) < Date.parse(at(130)),
      );
    expect(closed).toEqual([]);
    feeder.feed(log.events.slice(99));
    expect(
      kinds(since(written.decisions(id), 100)).some((item) => item.startsWith('detener:')),
    ).toBe(false);
  });

  it('si el primer tick tras la reapertura llega tarde, se detiene en su plazo', () => {
    const records = [
      sessionRecord('R_100', at(-3600), [
        [0, 100],
        [130, 86_400],
      ]),
      ...dayRecords().slice(1),
    ];
    const { engine: core, feeder, id, written } = engineWith(definition(), { records });
    const log = newLog();
    ticks(log, A, 1, 99);
    ticks(log, A, 140, 145);
    feeder.feed(log.events.slice(0, 99));
    core.clock(Date.parse(at(137)));
    written.take(core);
    const stop = since(written.decisions(id), 130).find((row) => row.decision === 'detener');
    expect(stop).toMatchObject({ cause: 'data_stale', instant_utc: at(135, 1) });
    feeder.feed(log.events.slice(99));
    expect(kinds(since(written.decisions(id), 140))).toContain('reanudar:data_policy_met');
  });
});

describe('los registros de los lotes y las acciones (ADR-0026 §3)', () => {
  it('un registro que le toca se guarda antes de aplicarse; uno de otro símbolo no se guarda', () => {
    const { engine: core, feeder, id, written } = engineWith();
    const log = newLog();
    ticks(log, A, 1, 10);
    feeder.feed(log.events);
    core.applyBatch(
      quoteRecord('R_100', at(9), '0.40', '019b76da-a800-7000-8000-0000000b0009'),
      Date.parse(at(11)),
    );
    core.applyBatch(
      quoteRecord('frxXAUUSD', at(9), '0.40', '019b76da-a800-7000-8000-0000000b0010'),
      Date.parse(at(11)),
    );
    written.take(core);
    const batch = written.inputs(id).filter((row) => row.input === 'batch_record');
    expect(batch).toHaveLength(1);
    expect(batch[0]).toMatchObject({
      instant_utc: at(10, 100),
      record: {
        received_at_utc: at(9),
        record_class: 'contract_quote',
        sequence: 'lotes_cotizaciones',
      },
    });
  });

  it('la retirada es su última fila', () => {
    const { engine: core, feeder, id, written } = engineWith();
    const log = newLog();
    ticks(log, A, 1, 20);
    feeder.feed(log.events.slice(0, 10));
    core.applyAction(
      id,
      {
        api_recorded_at_utc: at(10, 200),
        kind: 'retirement',
        lifecycle_event_id: '019b76da-a800-7000-8000-0000000a0004',
      },
      Date.parse(at(10, 300)),
    );
    written.take(core);
    const count = written.of(id).length;
    feeder.feed(log.events.slice(10));
    expect(written.of(id)).toHaveLength(count);
    expect(written.of(id).at(-1)).toMatchObject({ input: 'retirement' });
    expect(core.status(Date.parse(at(60)), Date.parse(at(120))).versions).toEqual([]);
  });
});

describe('cuándo se guarda el estado (ADR-0026 §5)', () => {
  it('cada 72 segmentos cerrados, en cada corte de log y al activar una versión', () => {
    const { engine: core, feeder } = engineWith(definition(), { segmentEvents: 2 });
    expect(core.takeSaveDue()).toBe(true);
    const log = newLog();
    ticks(log, A, 1, 200);
    let saves = 0;
    for (const event of log.events.slice(0, 2 * 72 - 1)) {
      feeder.one(
        event,
        Date.parse(event.kind === 'raw_source_frame' ? event.received_at_utc : at(0)) + 50,
      );
      saves += core.takeSaveDue() ? 1 : 0;
    }
    expect(saves).toBe(0);
    feeder.one(must(log.events[2 * 72 - 1]), Date.parse(at(200)));
    expect(core.takeSaveDue()).toBe(true);
    // El log 2: su primer evento corta el log 1.
    const next = new Feeder(core, feeder.written, { log_number: 2 });
    next.one(
      must(new Log('019b76da-a800-7000-8000-5', 'R_100').opened(B, null, at(300)).events[0]),
      Date.parse(at(300, 50)),
    );
    expect(core.takeSaveDue()).toBe(true);
  });
});

describe('el reinicio (ADR-0026 §5)', () => {
  /** Corre el log hasta `cut`, guarda el estado y sigue hasta `end`, como antes de una caída. */
  function before(cut: number, end: number) {
    const { engine: core, feeder, id, written } = engineWith(definition(), { segmentEvents: 50 });
    const log = newLog();
    zigzag(log, 1, 300);
    feeder.feed(log.events.slice(0, cut));
    const where = feeder.where();
    const snapshot = JSON.parse(JSON.stringify(core.snapshot())) as ReturnType<
      ShadowEngine['snapshot']
    >;
    const saved = written.of(id).length;
    const quote = quoteRecord(
      'R_100',
      at(cut, 300),
      '0.38',
      '019b76da-a800-7000-8000-0000000b0011',
    );
    core.applyBatch(quote, Date.parse(at(cut, 400)));
    written.take(core);
    feeder.feed(log.events.slice(cut, end));
    return { feeder, id, log, quote, saved, snapshot, where, written };
  }

  function restart(run: ReturnType<typeof before>, rows: ReturnType<Written['of']>, end: number) {
    const core = ShadowEngine.restore(run.snapshot, new Map([['R_100', PROFILE]]));
    const written = new Written();
    const registered = run.written.of(run.id);
    const last = must(registered.at(-1));
    const batchRow = rows.find((row) => 'input' in row && row.input === 'batch_record');
    core.beginRestart(
      new Map([
        [
          run.id,
          {
            head: { last_row_sha256: last.row_sha256, next_number: last.chain_number + 1 },
            payloads: new Map(batchRow === undefined ? [] : [[batchRow.chain_number, run.quote]]),
            rows,
          },
        ],
      ]),
      Date.parse(at(200)),
    );
    const feeder = new Feeder(core, written, { from: run.where, segmentEvents: 50 });
    return { core, feeder, written, end };
  }

  it('las filas registradas salen iguales y después guarda la falta del motor', () => {
    const run = before(50, 120);
    const rows = run.written.of(run.id).slice(run.saved);
    expect(rows.some((row) => 'input' in row && row.input === 'batch_record')).toBe(true);
    const { core, feeder, written } = restart(run, rows, 120);
    feeder.feed(run.log.events.slice(50, 120));
    core.endRestart(Date.parse(at(121)), Date.parse(at(160)));
    written.take(core);
    const fresh = written.of(run.id);
    expect(fresh[0]).toMatchObject({
      chain_number: must(rows.at(-1)).chain_number + 1,
      input: 'engine_unavailable',
      unavailable_from_utc: at(121),
      unavailable_until_utc: at(160),
    });
    expect(fresh.some((row) => 'input' in row && row.input === 'integrity')).toBe(false);
    // Mientras faltó no decide: ninguna entrada antes de su vuelta, a las 160 s, y la venta que
    // esperaba sale después de ella, con su latencia (ADR-0026 §5).
    feeder.feed(run.log.events.slice(120, 200));
    core.stop();
    written.take(core);
    const after = written.decisions(run.id);
    expect(
      after.filter(
        (row) => row.decision === 'entrar' && Date.parse(row.instant_utc) < Date.parse(at(160)),
      ),
    ).toEqual([]);
    expect(
      after.some(
        (row) =>
          (row.decision === 'omitir' && row.cause === 'engine_unavailable') ||
          (row.decision === 'liquidar' && Date.parse(row.instant_utc) >= Date.parse(at(161))),
      ),
    ).toBe(true);
    expect(after.some((row) => row.decision === 'detener')).toBe(false);
  });

  it('una fila registrada distinta es un incidente de integridad', () => {
    const run = before(50, 120);
    const rows = run.written.of(run.id).slice(run.saved);
    const altered = rows.map((row, index) =>
      index === 2 ? { ...row, row_sha256: 'f'.repeat(64) } : row,
    );
    const { core, feeder, written } = restart(run, altered, 120);
    feeder.feed(run.log.events.slice(50, 120));
    core.endRestart(Date.parse(at(121)), Date.parse(at(160)));
    written.take(core);
    const fresh = written.of(run.id);
    expect(fresh[0]).toMatchObject({
      chain_number: must(rows.at(-1)).chain_number + 1,
      failed_check: 'replayed_row',
      input: 'integrity',
      previous_row_sha256: must(rows.at(-1)).row_sha256,
    });
    expect(
      fresh.some(
        (row) =>
          'decision' in row && row.decision === 'detener' && row.cause === 'integrity_incident',
      ),
    ).toBe(true);
  });
});

describe('las señales (F2-SIGNAL-001)', () => {
  it('una señal pendiente que se omite por una pausa cita su entrar, en su propia fila', () => {
    const { engine: core, feeder, id, written } = engineWith();
    const log = newLog();
    zigzag(log, 1, 20);
    // El tick de 3 s sube: la señal se da a las 3,1 s y entraría con el tick de 4 s.
    feeder.feed(log.events.slice(0, 3));
    const entry = must(written.decisions(id).find((row) => row.decision === 'entrar'));
    core.applyAction(
      id,
      {
        api_recorded_at_utc: at(3, 500),
        cause: 'owner_pause',
        kind: 'pause',
        lifecycle_event_id: '019b76da-a800-7000-8000-0000000a0002',
      },
      Date.parse(at(3, 600)),
    );
    feeder.feed(log.events.slice(3));
    core.stop();
    written.take(core);
    const pending = must(written.signals.find((signal) => signal.entry !== null));
    expect(pending).toMatchObject({
      count: 1,
      emission: 'omitted',
      entry: { chain_number: entry.chain_number, row_sha256: entry.row_sha256 },
      omit_cause: 'owner_pause',
      purchase_utc: entry.purchase_utc,
      tick: entry.place,
    });
    // Las entradas omitidas después por la pausa van en otra fila, sin citar ningún entrar.
    const later = written.signals.filter(
      (signal) => signal.emission === 'omitted' && signal.entry === null,
    );
    expect(later.length).toBeGreaterThan(0);
    expect(later.every((signal) => signal.omit_cause === 'owner_pause')).toBe(true);
  });

  it('una señal vencida nunca es vigente', () => {
    const { feeder, written } = engineWith();
    const log = newLog();
    ticks(log, A, 1, 30);
    feeder.feed(log.events);
    const signal = must(written.signals.find((item) => item.emission === 'emitted'));
    const expires = Date.parse(signal.expires_utc);
    expect(isSignalCurrent(signal, expires - 1, false)).toBe(true);
    expect(isSignalCurrent(signal, expires, false)).toBe(false);
    expect(isSignalCurrent(signal, expires + 60_000, false)).toBe(false);
    expect(isSignalCurrent(signal, expires - 1, true)).toBe(false);
  });
});

describe('la activación sobre lo ya aplicado (precisión del PR 3a)', () => {
  it('lo aplicado hasta el instante de la activación queda fuera de su ventana', () => {
    const prefix = newLog();
    prefix.opened(A, null, at(0, 500));
    zigzag(prefix, 1, 5);
    // La activación llega a la API antes que el último tick aplicado: su instante es el de ese tick.
    const { feeder, id, written } = engineWith(definition(), {
      apiAt: at(0, 700),
      prefix: prefix.events,
    });
    const activation = must(written.inputs(id)[0]);
    expect(activation).toMatchObject({ input: 'activation', instant_utc: at(5, 100) });
    expect(
      written.decisions(id).every((row) => Date.parse(row.instant_utc) > Date.parse(at(5, 100))),
    ).toBe(true);
    const log = new Log('019b76da-a800-7000-8000-6', 'R_100');
    zigzag(log, 6, 30);
    feeder.feed(log.events);
    expect(written.decisions(id).some((row) => row.decision === 'entrar')).toBe(true);
  });

  it('una entrada que ya entró no se cita en las omisiones de después', () => {
    const { engine: core, feeder, id, written } = engineWith();
    const log = newLog();
    zigzag(log, 1, 30);
    // La señal de 3 s entra con el tick de 4 s; después, la pausa.
    feeder.feed(log.events.slice(0, 4));
    core.applyAction(
      id,
      {
        api_recorded_at_utc: at(4, 500),
        cause: 'owner_pause',
        kind: 'pause',
        lifecycle_event_id: '019b76da-a800-7000-8000-0000000a0002',
      },
      Date.parse(at(4, 600)),
    );
    feeder.feed(log.events.slice(4));
    core.stop();
    written.take(core);
    const omitted = written.signals.filter((signal) => signal.emission === 'omitted');
    expect(omitted.length).toBeGreaterThan(0);
    expect(omitted.every((signal) => signal.entry === null)).toBe(true);
  });
});

describe('el estado del servicio (ADR-0026 §6)', () => {
  it('el retraso medio se redondea al milisegundo, al par', () => {
    expect([
      halfEvenMean(5, 2),
      halfEvenMean(7, 2),
      halfEvenMean(10, 4),
      halfEvenMean(7, 3),
    ]).toEqual([2, 4, 2, 2]);
  });

  it('da el retraso de las decisiones del minuto, cada secuencia y cada versión en marcha', () => {
    const { engine: core, feeder } = engineWith();
    const log = newLog();
    ticks(log, A, 1, 50);
    feeder.feed(log.events);
    const status = core.status(Date.parse(at(0)), Date.parse(at(60)));
    expect(status.delay_ms?.decisions).toBeGreaterThan(0);
    expect(status.delay_ms?.max).toBe(50);
    expect(status.delay_ms?.mean).toBeLessThanOrEqual(50);
    expect(status.delay_ms?.mean).toBeGreaterThan(0);
    expect(status.sequences).toEqual([
      { last_applied: { log_number: 1, position: 50, segment_index: 0 }, sequence: 'R_100' },
    ]);
    expect(status.versions[0]).toMatchObject({
      integrity_checks: [],
      running: true,
      stop_causes: [],
    });
    expect(core.status(Date.parse(at(0)), Date.parse(at(60))).delay_ms).toBeNull();
  });

  it('el estado guardado vuelve a abrirse y sigue igual', () => {
    const run = () => {
      const { engine: core, feeder, id, written } = engineWith();
      const log = newLog();
      ticks(log, A, 1, 60);
      feeder.feed(log.events.slice(0, 30));
      return { core, feeder, id, log, written };
    };
    const a = run();
    a.feeder.feed(a.log.events.slice(30));
    const b = run();
    const restored = ShadowEngine.restore(
      JSON.parse(JSON.stringify(b.core.snapshot())) as ReturnType<ShadowEngine['snapshot']>,
      new Map([['R_100', PROFILE]]),
    );
    const feeder = new Feeder(restored, b.written, { from: b.feeder.where() });
    feeder.feed(b.log.events.slice(30));
    expect(b.written.of(b.id).map((row) => row.row_sha256)).toEqual(
      a.written.of(a.id).map((row) => row.row_sha256),
    );
  });
});

describe('la activación (ADR-0026 §1 y §2)', () => {
  it('no sigue más de 10 versiones, y una versión de velas no va a shadow', () => {
    const core = new ShadowEngine();
    core.follow('R_100');
    const written = new Written();
    new Feeder(core, written).feed([must(newLog().opened(A, null, at(0, 500)).events[0])]);
    for (let index = 0; index < 10; index += 1) {
      const strategy = definition({ strategy_id: `vector-${String(index)}-x` });
      core.activate(
        activationOf(strategy, { apiAt: at(1) }),
        warmupOf(dayRecords()),
        Date.parse(at(1)),
      );
    }
    expect(() =>
      core.activate(
        activationOf(definition({ strategy_id: 'vector-10-x' }), { apiAt: at(1) }),
        [],
        Date.parse(at(1)),
      ),
    ).toThrow(/10 versiones/u);
  });
});
