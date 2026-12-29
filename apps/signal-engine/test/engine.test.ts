import { sha256Hex, type ShadowDecision, type SourceEvent } from '@buoh/contracts';
import { describe, expect, it } from 'vitest';

import { liveProfile } from '../../backtest/test/support/datasets.js';
import { halfEvenMean } from '../src/engine.js';
import { isSignalCurrent, ShadowEngine, type ShadowBatchRecord } from '../src/index.js';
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
  PROVENANCE,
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
    // El cierre abre connection_lost; la reconexión, sin ella, deja la continuidad pendiente hasta
    // el primer tick, que la demuestra por la separación (ADR-0024 §2).
    expect(kinds(since(written.decisions(id), 20)).slice(0, 3)).toEqual([
      'detener:connection_lost',
      'detener:pending_continuity',
      'reanudar:data_policy_met',
    ]);
  });

  it('una salud distinta de healthy: un cierre pedido la detiene y la reconexión la reanuda', () => {
    const { feeder, id, written } = engineWith();
    const log = newLog();
    ticks(log, A, 1, 20);
    log.closed(A, at(20, 500), true);
    log.opened(B, A, at(20, 800));
    ticks(log, B, 21, 30);
    feeder.feed(log.events);
    expect(kinds(since(written.decisions(id), 20)).slice(0, 2)).toEqual([
      'detener:health_not_healthy',
      'reanudar:data_policy_met',
    ]);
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
    // El hueco sigue abierto hasta el corte del log: en el log siguiente vuelve sola.
    const next = new Feeder(feeder.engine, written, { log_number: 2 });
    const log2 = new Log('019b76da-a800-7000-8000-7', 'R_100');
    log2.opened(A, null, at(60, 500));
    ticks(log2, A, 61, 70);
    next.feed(log2.events);
    expect(kinds(since(written.decisions(id), 60))).toContain('reanudar:data_policy_met');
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

describe('la vuelta a mano de cada causa (ADR-0026 §4)', () => {
  const resume = (core: ShadowEngine, id: string, second: number) => {
    core.applyAction(
      id,
      {
        api_recorded_at_utc: at(second, 200),
        kind: 'resume',
        lifecycle_event_id: '019b76da-a800-7000-8000-0000000a0009',
      },
      Date.parse(at(second, 300)),
    );
  };
  const afterResume = (written: Written, id: string) => {
    const row = must(written.inputs(id).find((item) => item.input === 'resume'));
    return written.decisions(id).filter((item) => item.chain_number > row.chain_number);
  };

  it('la deriva vuelve con la reanudación', () => {
    const { engine: core, feeder, id, written } = engineWith();
    const log = newLog();
    zigzag(log, 1, 30);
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
    feeder.feed(log.events.slice(10, 20));
    resume(core, id, 20);
    feeder.feed(log.events.slice(20));
    written.take(core);
    const after = kinds(afterResume(written, id));
    expect(after[0]).toBe('reanudar:owner_resume');
    expect(after).toContain('entrar:entry_rule');
  });

  it('con otro esquema, la reanudación no la deja decidir en ese log', () => {
    const {
      engine: core,
      feeder,
      id,
      written,
    } = engineWith(definition(), {
      schema: 'f'.repeat(64),
    });
    const log = newLog();
    zigzag(log, 1, 30);
    feeder.feed(log.events.slice(0, 10));
    resume(core, id, 10);
    feeder.feed(log.events.slice(10));
    written.take(core);
    const after = kinds(afterResume(written, id));
    expect(after.slice(0, 2)).toEqual(['reanudar:owner_resume', 'detener:schema_incompatible']);
    expect(after).not.toContain('entrar:entry_rule');
  });

  it('con otro esquema, la salud que recibe conserva las condiciones de la vista', () => {
    const { engine: core, feeder, id } = engineWith(definition(), { schema: 'f'.repeat(64) });
    const log = newLog();
    zigzag(log, 1, 10);
    log.closed(A, at(10, 500));
    feeder.feed(log.events);
    resume(core, id, 11);
    expect(core.status(Date.parse(at(60)), Date.parse(at(120))).versions[0]?.stop_causes).toEqual([
      'connection_lost',
      'schema_incompatible',
    ]);
  });

  it('con otro esquema al activarse, conserva las condiciones del arranque', () => {
    const prefix = newLog();
    prefix.opened(A, null, at(0, 500));
    zigzag(prefix, 1, 5);
    prefix.closed(A, at(5, 500));
    const { engine: core, id } = engineWith(definition(), {
      apiAt: at(6),
      prefix: prefix.events,
      schema: 'f'.repeat(64),
    });
    resume(core, id, 7);
    expect(core.status(Date.parse(at(60)), Date.parse(at(120))).versions[0]?.stop_causes).toEqual([
      'connection_lost',
      'schema_incompatible',
    ]);
  });

  it('con otro perfil, la reanudación vuelve a detenerla en el tick siguiente', () => {
    const other = liveProfile('synthetic-other-3.0.0', 'R_100');
    const {
      engine: core,
      feeder,
      id,
      written,
    } = engineWith(definition(), {
      profile: other,
      schema: other.source_schema_sha256,
    });
    const log = newLog();
    zigzag(log, 1, 30);
    feeder.feed(log.events.slice(0, 10));
    resume(core, id, 10);
    feeder.feed(log.events.slice(10));
    written.take(core);
    const after = kinds(afterResume(written, id));
    expect(after).toContain('detener:profile_mismatch');
    expect(after).not.toContain('entrar:entry_rule');
  });

  it('tras un objeto alterado que vuelve a leerse bien, la reanudación la deja seguir', () => {
    const { engine: core, feeder, id, written } = engineWith();
    const log = newLog();
    zigzag(log, 1, 30);
    feeder.feed(log.events.slice(0, 10));
    const tenth = must(log.events[10]);
    const short = (event: SourceEvent, place: Parameters<typeof readOf>[1]) => {
      const read = readOf(event, place);
      return { ...read, bytes: read.bytes.subarray(1) };
    };
    expect(feeder.one(tenth, Date.parse(at(11, 200)), short)).toBe('halted');
    feeder.feed(log.events.slice(10, 15));
    resume(core, id, 15);
    feeder.feed(log.events.slice(15));
    written.take(core);
    const after = kinds(afterResume(written, id));
    expect(after[0]).toBe('reanudar:owner_resume');
    expect(after).toContain('entrar:entry_rule');
    expect(core.status(Date.parse(at(60)), Date.parse(at(120))).versions[0]).toMatchObject({
      integrity_checks: [],
      running: true,
    });
  });

  it('con un objeto que todavía no vuelve a pasar, la reanudación la deja detenida con integrity_incident', () => {
    // La ventana que quedaba al reanudar (precisión del PR 7a de ADR-0026 §13): la API admitió la
    // reanudación, y el motor registró un incidente antes de aplicarla.
    const { engine: core, feeder, id, written } = engineWith();
    const log = newLog();
    zigzag(log, 1, 30);
    feeder.feed(log.events.slice(0, 10));
    const tenth = must(log.events[10]);
    const short = (event: SourceEvent, place: Parameters<typeof readOf>[1]) => {
      const read = readOf(event, place);
      return { ...read, bytes: read.bytes.subarray(1) };
    };
    expect(feeder.one(tenth, Date.parse(at(11, 200)), short)).toBe('halted');
    resume(core, id, 12);
    written.take(core);
    const resumed = must(written.inputs(id).find((item) => item.input === 'resume'));
    const later = written.of(id).filter((row) => row.chain_number > resumed.chain_number);
    expect(
      later.map((row) => ('input' in row ? `input:${row.input}` : `${row.decision}:${row.cause}`)),
    ).toEqual(['reanudar:owner_resume', 'input:integrity', 'detener:integrity_incident']);
    expect(later[1]).toMatchObject({
      cause: 'integrity_incident',
      failed_check: 'event_object_size',
      instant_utc: resumed.instant_utc,
      log_position: resumed.log_position,
    });
    expect(core.status(Date.parse(at(60)), Date.parse(at(120))).versions[0]).toMatchObject({
      integrity_checks: [{ check: 'event_object_size', passes_again: false }],
      running: false,
      stop_causes: ['integrity_incident'],
    });
    // Leído bien, la comprobación vuelve a pasar, y la versión sigue detenida hasta otra reanudación.
    expect(feeder.one(tenth, Date.parse(at(13)))).toBe('applied');
    feeder.feed(log.events.slice(11, 20));
    written.take(core);
    expect(
      kinds(written.decisions(id).filter((row) => row.chain_number > resumed.chain_number)),
    ).not.toContain('entrar:entry_rule');
    expect(core.status(Date.parse(at(120)), Date.parse(at(180))).versions[0]).toMatchObject({
      integrity_checks: [{ check: 'event_object_size', passes_again: true }],
      stop_causes: ['integrity_incident'],
    });
    core.applyAction(
      id,
      {
        api_recorded_at_utc: at(20, 200),
        kind: 'resume',
        lifecycle_event_id: '019b76da-a800-7000-8000-0000000a0010',
      },
      Date.parse(at(20, 300)),
    );
    feeder.feed(log.events.slice(20));
    written.take(core);
    const second = must(
      written
        .inputs(id)
        .filter((item) => item.input === 'resume')
        .at(-1),
    );
    const after = written.of(id).filter((row) => row.chain_number > second.chain_number);
    expect(after.some((row) => 'input' in row && row.input === 'integrity')).toBe(false);
    expect(kinds(after.filter((row): row is ShadowDecision => 'decision' in row))[0]).toBe(
      'reanudar:owner_resume',
    );
    expect(kinds(after.filter((row): row is ShadowDecision => 'decision' in row))).toContain(
      'entrar:entry_rule',
    );
  });

  it('un segmento cuyo hash no es el aplicado no vuelve a pasar: la reanudación la deja detenida', () => {
    const { engine: core, feeder, id, written } = engineWith();
    const log = newLog();
    zigzag(log, 1, 30);
    feeder.feed(log.events.slice(0, 10));
    feeder.close(Date.parse(at(10, 600)), { logical_content_sha256: sha256Hex('otro') });
    resume(core, id, 11);
    written.take(core);
    const resumed = must(written.inputs(id).find((item) => item.input === 'resume'));
    expect(
      written
        .of(id)
        .filter((row) => row.chain_number > resumed.chain_number)
        .map((row) =>
          'input' in row
            ? row.input === 'integrity'
              ? `integrity:${String(row.failed_check)}`
              : row.input
            : row.decision,
        ),
    ).toEqual(['reanudar', 'integrity:segment_logical_sha256', 'detener']);
    expect(core.status(Date.parse(at(60)), Date.parse(at(120))).versions[0]).toMatchObject({
      integrity_checks: [{ check: 'segment_logical_sha256', passes_again: false }],
      stop_causes: ['integrity_incident'],
    });
  });

  it('con dos comprobaciones que no vuelven a pasar, la reanudación guarda las dos, en orden de su nombre', () => {
    const { engine: core, feeder, id, written } = engineWith();
    const log = newLog();
    zigzag(log, 1, 30);
    feeder.feed(log.events.slice(0, 10));
    feeder.close(Date.parse(at(10, 600)), { logical_content_sha256: sha256Hex('otro') });
    const short = (event: SourceEvent, place: Parameters<typeof readOf>[1]) => {
      const read = readOf(event, place);
      return { ...read, bytes: read.bytes.subarray(1) };
    };
    expect(feeder.one(must(log.events[10]), Date.parse(at(11, 200)), short)).toBe('halted');
    resume(core, id, 12);
    written.take(core);
    const resumed = must(written.inputs(id).find((item) => item.input === 'resume'));
    expect(
      written
        .inputs(id)
        .filter((row) => row.chain_number > resumed.chain_number)
        .map((row) => (row.input === 'integrity' ? row.failed_check : row.input)),
    ).toEqual(['event_object_size', 'segment_logical_sha256']);
    expect(
      core.status(Date.parse(at(60)), Date.parse(at(120))).versions[0]?.integrity_checks,
    ).toEqual([
      { check: 'event_object_size', passes_again: false },
      { check: 'segment_logical_sha256', passes_again: false },
    ]);
  });

  it('tras un log que no se deriva, vuelve con la reanudación y decide en el log siguiente', () => {
    const { engine: core, feeder, id, written } = engineWith();
    const log = newLog();
    zigzag(log, 1, 12);
    feeder.feed(log.events.slice(0, 10));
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
    feeder.one(must(log.events[10]), Date.parse(at(11)), broken);
    resume(core, id, 12);
    const next = new Feeder(core, written, { log_number: 2 });
    const log2 = new Log('019b76da-a800-7000-8000-7', 'R_100');
    log2.opened(A, null, at(20, 500));
    zigzag(log2, 21, 40);
    next.feed(log2.events);
    written.take(core);
    const after = kinds(afterResume(written, id));
    expect(after[0]).toBe('reanudar:owner_resume');
    expect(after).toContain('entrar:entry_rule');
  });

  it('con otro esquema en el primer evento de un log nuevo, se detiene con schema_incompatible', () => {
    const { engine: core, id, written } = engineWith();
    const changed = { ...PROFILE, source_schema_sha256: 'f'.repeat(64) };
    const next = new Feeder(core, written, { log_number: 2, profile: changed });
    const log2 = new Log('019b76da-a800-7000-8000-7', 'R_100');
    log2.opened(A, null, at(20, 500));
    zigzag(log2, 21, 30);
    next.feed(log2.events);
    expect(kinds(since(written.decisions(id), 20))).toContain('detener:schema_incompatible');
    expect(kinds(since(written.decisions(id), 20))).not.toContain('entrar:entry_rule');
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
      { check: 'event_object_sha256', passes_again: true },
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

describe('un dato tardío (ADR-0026 §12)', () => {
  it('no cambia las filas anteriores', () => {
    const run = (late: boolean) => {
      const { feeder, id, written } = engineWith();
      const log = newLog();
      zigzag(log, 1, 30);
      // Un tick de la hora 15 s que llega a los 31 s: repite una hora ya vista.
      if (late) {
        log.tick(A, 15, '1000.250', 16_000);
      }
      feeder.feed(log.events);
      return written.of(id).map((row) => row.row_sha256);
    };
    const before = run(false);
    const after = run(true);
    expect(after.slice(0, before.length)).toEqual(before);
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
    // A los 121 s, un tick que sube da una señal que sigue pendiente al caerse el motor.
    const run = before(50, 121);
    const rows = run.written.of(run.id).slice(run.saved);
    expect(rows.some((row) => 'input' in row && row.input === 'batch_record')).toBe(true);
    const pendingEntry = must(
      rows.filter((row) => 'decision' in row && row.decision === 'entrar').at(-1),
    );
    const { core, feeder, written } = restart(run, rows, 121);
    feeder.feed(run.log.events.slice(50, 121));
    core.endRestart(Date.parse(at(122)), Date.parse(at(160)));
    written.take(core);
    const fresh = written.of(run.id);
    expect(fresh[0]).toMatchObject({
      chain_number: must(rows.at(-1)).chain_number + 1,
      input: 'engine_unavailable',
      unavailable_from_utc: at(122),
      unavailable_until_utc: at(160),
    });
    expect(fresh.some((row) => 'input' in row && row.input === 'integrity')).toBe(false);
    // Mientras faltó no decide: la señal pendiente y las entradas hasta su vuelta, a las 160 s, se
    // omiten con engine_unavailable, sin ninguna detención (ADR-0026 §5).
    feeder.feed(run.log.events.slice(121, 200));
    core.stop();
    written.take(core);
    const after = written.decisions(run.id);
    expect(
      after.filter(
        (row) => row.decision === 'entrar' && Date.parse(row.instant_utc) < Date.parse(at(160)),
      ),
    ).toEqual([]);
    expect(
      after.filter((row) => row.decision === 'omitir' && row.cause === 'engine_unavailable').length,
    ).toBeGreaterThanOrEqual(2);
    expect(
      written.signals.find(
        (signal) => signal.omit_cause === 'engine_unavailable' && signal.entry !== null,
      ),
    ).toMatchObject({ entry: { chain_number: pendingEntry.chain_number } });
    expect(after.some((row) => row.decision === 'detener')).toBe(false);
  });

  it('la posición de un liquidar registrado no se vuelve a guardar al volver a aplicarlo', () => {
    const run = before(50, 121);
    const rows = run.written.of(run.id).slice(run.saved);
    const settled = rows.filter((row) => 'decision' in row && row.decision === 'liquidar');
    expect(settled.length).toBeGreaterThan(0);
    expect(
      run.written.positions
        .filter((item) => item.close_decision_number > must(rows[0]).chain_number - 1)
        .map((item) => item.close_decision_number),
    ).toEqual(settled.map((row) => row.chain_number));
    const { core, feeder, written } = restart(run, rows, 121);
    feeder.feed(run.log.events.slice(50, 121));
    core.endRestart(Date.parse(at(122)), Date.parse(at(160)));
    written.take(core);
    expect(written.positions).toEqual([]);
    expect(written.of(run.id).map((row) => ('input' in row ? row.input : row.decision))).toEqual([
      'engine_unavailable',
    ]);
  });

  it('tras una fila registrada distinta, la versión no guarda más posiciones', () => {
    // La cadena registrada se separa de la que sale desde su tercera fila: desde entonces el estado
    // de la versión sale de lo que volvió a aplicar, y la versión no guarda más posiciones, aunque
    // alguna, como la de aquí, citara filas que la base tiene.
    const run = before(50, 102);
    const rows = run.written.of(run.id).slice(run.saved);
    const altered = rows.map((row, index) =>
      index === 2 ? { ...row, row_sha256: 'f'.repeat(64) } : row,
    );
    const { core, feeder, written } = restart(run, altered, 102);
    feeder.feed(run.log.events.slice(50, 102));
    core.endRestart(Date.parse(at(103)), Date.parse(at(160)));
    feeder.feed(run.log.events.slice(102));
    written.take(core);
    const fresh = written.of(run.id);
    expect(fresh[0]).toMatchObject({ failed_check: 'replayed_row', input: 'integrity' });
    expect(core.snapshot().versions[0]?.replay_diverged).toBe(true);
    expect(
      fresh.filter((row) => 'decision' in row && row.decision === 'liquidar').length,
    ).toBeGreaterThan(0);
    expect(written.positions).toEqual([]);
  });

  it('una reanudación con una comprobación que no vuelve a pasar sale igual tras un reinicio', () => {
    const { engine: core, feeder, id, written } = engineWith();
    const log = newLog();
    zigzag(log, 1, 20);
    feeder.feed(log.events.slice(0, 8));
    const snapshot = JSON.parse(JSON.stringify(core.snapshot())) as ReturnType<
      ShadowEngine['snapshot']
    >;
    const where = feeder.where();
    const saved = written.of(id).length;
    feeder.feed(log.events.slice(8, 10));
    const tenth = must(log.events[10]);
    const short = (event: SourceEvent, place: Parameters<typeof readOf>[1]) => {
      const read = readOf(event, place);
      return { ...read, bytes: read.bytes.subarray(1) };
    };
    expect(feeder.one(tenth, Date.parse(at(11, 200)), short)).toBe('halted');
    core.applyAction(
      id,
      {
        api_recorded_at_utc: at(12, 200),
        kind: 'resume',
        lifecycle_event_id: '019b76da-a800-7000-8000-0000000a0009',
      },
      Date.parse(at(12, 300)),
    );
    written.take(core);
    const rows = written.of(id).slice(saved);
    expect(
      rows
        .filter((row) => 'input' in row && row.input === 'integrity')
        .map((row) => row.chain_number),
    ).toHaveLength(2);
    const last = must(rows.at(-1));
    const restored = ShadowEngine.restore(snapshot, new Map([['R_100', PROFILE]]));
    restored.beginRestart(
      new Map([
        [
          id,
          {
            head: { last_row_sha256: last.row_sha256, next_number: last.chain_number + 1 },
            payloads: new Map(),
            rows,
          },
        ],
      ]),
      Date.parse(at(30)),
    );
    const again = new Written();
    const next = new Feeder(restored, again, { from: where });
    next.feed(log.events.slice(8, 10));
    expect(next.one(tenth, Date.parse(at(31)), short)).toBe('halted');
    restored.endRestart(Date.parse(at(13)), Date.parse(at(32)));
    again.take(restored);
    expect(again.of(id).map((row) => ('input' in row ? row.input : row.decision))).toEqual([
      'engine_unavailable',
    ]);
    expect(restored.status(Date.parse(at(60)), Date.parse(at(120))).versions[0]).toMatchObject({
      integrity_checks: [{ check: 'event_object_size', passes_again: false }],
      stop_causes: ['integrity_incident'],
    });
  });

  it('una fila registrada que no sale también es un incidente', () => {
    const run = before(50, 120);
    const rows = run.written.of(run.id).slice(run.saved);
    const last = must(rows.at(-1));
    // Una fila más, registrada después de la última que sale: no vuelve a salir.
    const extra = {
      ...last,
      chain_number: last.chain_number + 1,
      previous_row_sha256: last.row_sha256,
      row_sha256: 'e'.repeat(64),
    };
    const registered = [...rows, extra];
    const core = ShadowEngine.restore(run.snapshot, new Map([['R_100', PROFILE]]));
    const written = new Written();
    core.beginRestart(
      new Map([
        [
          run.id,
          {
            head: { last_row_sha256: extra.row_sha256, next_number: extra.chain_number + 1 },
            payloads: new Map(
              registered
                .filter((row) => 'input' in row && row.input === 'batch_record')
                .map((row) => [row.chain_number, run.quote]),
            ),
            rows: registered,
          },
        ],
      ]),
      Date.parse(at(200)),
    );
    new Feeder(core, written, { from: run.where, segmentEvents: 50 }).feed(
      run.log.events.slice(50, 120),
    );
    core.endRestart(Date.parse(at(121)), Date.parse(at(160)));
    written.take(core);
    expect(written.of(run.id)[0]).toMatchObject({
      chain_number: extra.chain_number + 1,
      failed_check: 'replayed_row',
      input: 'integrity',
      previous_row_sha256: extra.row_sha256,
    });
  });

  it('un estado guardado con la fila de omisiones abierta da las mismas filas', () => {
    const { engine: core, feeder, id, written } = engineWith();
    const log = newLog();
    zigzag(log, 1, 60);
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
    feeder.feed(log.events.slice(4, 20));
    const snapshot = JSON.parse(JSON.stringify(core.snapshot())) as ReturnType<
      ShadowEngine['snapshot']
    >;
    expect(snapshot.versions[0]?.group).not.toBeNull();
    const saved = written.of(id).length;
    const where = feeder.where();
    feeder.feed(log.events.slice(20, 40));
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
    const rows = written.of(id).slice(saved);
    expect(
      rows.some((row) => 'decision' in row && row.decision === 'omitir' && row.count > 1),
    ).toBe(true);
    const restored = ShadowEngine.restore(snapshot, new Map([['R_100', PROFILE]]));
    const again = new Written();
    const last = must(rows.at(-1));
    restored.beginRestart(
      new Map([
        [
          id,
          {
            head: { last_row_sha256: last.row_sha256, next_number: last.chain_number + 1 },
            payloads: new Map(),
            rows,
          },
        ],
      ]),
      Date.parse(at(100)),
    );
    new Feeder(restored, again, { from: where }).feed(log.events.slice(20, 40));
    restored.endRestart(Date.parse(at(41)), Date.parse(at(100)));
    again.take(restored);
    expect(again.of(id).map((row) => ('input' in row ? row.input : row.decision))).toEqual([
      'engine_unavailable',
    ]);
  });

  it('tras una caída con el estado de antes del objeto alterado, al leerlo bien vuelve a pasar', () => {
    const { engine: core, feeder, id, written } = engineWith();
    const log = newLog();
    zigzag(log, 1, 20);
    feeder.feed(log.events.slice(0, 8));
    const snapshot = JSON.parse(JSON.stringify(core.snapshot())) as ReturnType<
      ShadowEngine['snapshot']
    >;
    const where = feeder.where();
    const saved = written.of(id).length;
    feeder.feed(log.events.slice(8, 10));
    const tenth = must(log.events[10]);
    const altered = (event: SourceEvent, place: Parameters<typeof readOf>[1]) => {
      const read = readOf(event, place);
      return { ...read, bytes: read.bytes.subarray(1) };
    };
    expect(feeder.one(tenth, Date.parse(at(11, 200)), altered)).toBe('halted');
    written.take(core);
    // La caída, sin SIGTERM: el estado guardado es el de antes.
    const rows = written.of(id).slice(saved);
    const last = must(rows.at(-1));
    const run = (read: typeof altered | undefined) => {
      const restored = ShadowEngine.restore(snapshot, new Map([['R_100', PROFILE]]));
      restored.beginRestart(
        new Map([
          [
            id,
            {
              head: { last_row_sha256: last.row_sha256, next_number: last.chain_number + 1 },
              payloads: new Map(),
              rows,
            },
          ],
        ]),
        Date.parse(at(30)),
      );
      const again = new Written();
      const next = new Feeder(restored, again, { from: where });
      next.feed(log.events.slice(8, 10));
      const result = next.one(tenth, Date.parse(at(31)), read);
      restored.endRestart(Date.parse(at(12)), Date.parse(at(32)));
      again.take(restored);
      return { again, restored, result };
    };
    const good = run(undefined);
    expect(good.result).toBe('applied');
    expect(good.again.of(id).some((row) => 'input' in row && row.input === 'integrity')).toBe(
      false,
    );
    expect(
      good.restored.status(Date.parse(at(60)), Date.parse(at(120))).versions[0]?.integrity_checks,
    ).toEqual([{ check: 'event_object_size', passes_again: true }]);
    const bad = run(altered);
    expect(bad.result).toBe('halted');
    expect(
      bad.restored.status(Date.parse(at(60)), Date.parse(at(120))).versions[0]?.integrity_checks,
    ).toEqual([{ check: 'event_object_size', passes_again: false }]);
  });

  it('tras una caída, con un evento sin datos antes del objeto, solo vuelve a pasar al leerlo bien', () => {
    const { engine: core, feeder, id, written } = engineWith();
    const log = newLog();
    zigzag(log, 1, 9);
    // Un `ping`, que no da nada a la vista, entre el último tick y el objeto alterado.
    log.raw(A, '{"msg_type":"ping","ping":"pong"}', at(9, 500));
    zigzag(log, 10, 12);
    feeder.feed(log.events.slice(0, 5));
    const snapshot = JSON.parse(JSON.stringify(core.snapshot())) as ReturnType<
      ShadowEngine['snapshot']
    >;
    const where = feeder.where();
    const saved = written.of(id).length;
    feeder.feed(log.events.slice(5, 10));
    const target = must(log.events[10]);
    const altered = (event: SourceEvent, place: Parameters<typeof readOf>[1]) => {
      const read = readOf(event, place);
      return { ...read, bytes: read.bytes.subarray(1) };
    };
    expect(feeder.one(target, Date.parse(at(10, 200)), altered)).toBe('halted');
    written.take(core);
    const rows = written.of(id).slice(saved);
    const last = must(rows.at(-1));
    const restored = ShadowEngine.restore(snapshot, new Map([['R_100', PROFILE]]));
    restored.beginRestart(
      new Map([
        [
          id,
          {
            head: { last_row_sha256: last.row_sha256, next_number: last.chain_number + 1 },
            payloads: new Map(),
            rows,
          },
        ],
      ]),
      Date.parse(at(30)),
    );
    const next = new Feeder(restored, new Written(), { from: where });
    next.feed(log.events.slice(5, 10));
    // Leído el `ping`, el objeto todavía no volvió a leerse: la comprobación sigue sin pasar.
    expect(
      restored.status(Date.parse(at(60)), Date.parse(at(120))).versions[0]?.integrity_checks,
    ).toEqual([{ check: 'event_object_size', passes_again: false }]);
    expect(next.one(target, Date.parse(at(31)), altered)).toBe('halted');
    expect(
      restored.status(Date.parse(at(120)), Date.parse(at(180))).versions[0]?.integrity_checks,
    ).toEqual([{ check: 'event_object_size', passes_again: false }]);
    // Leído bien, vuelve a pasar.
    expect(next.one(target, Date.parse(at(32)))).toBe('applied');
    restored.endRestart(Date.parse(at(12)), Date.parse(at(33)));
    expect(
      restored.status(Date.parse(at(180)), Date.parse(at(240))).versions[0]?.integrity_checks,
    ).toEqual([{ check: 'event_object_size', passes_again: true }]);
  });

  it('parada en un objeto alterado, la secuencia no acepta otro evento que ese', () => {
    const { feeder } = engineWith();
    const log = newLog();
    zigzag(log, 1, 20);
    feeder.feed(log.events.slice(0, 10));
    const altered = (event: SourceEvent, place: Parameters<typeof readOf>[1]) => {
      const read = readOf(event, place);
      return { ...read, bytes: read.bytes.subarray(1) };
    };
    expect(feeder.one(must(log.events[10]), Date.parse(at(11, 200)), altered)).toBe('halted');
    const other = new Feeder(feeder.engine, feeder.written, { log_number: 2 });
    const log2 = new Log('019b76da-a800-7000-8000-7', 'R_100');
    log2.opened(A, null, at(20, 500));
    expect(() => other.one(must(log2.events[0]), Date.parse(at(21)))).toThrow(/vuelve a leer/u);
  });

  it('un objeto que vuelve a leerse bien tras un reinicio vuelve a pasar', () => {
    const { engine: core, feeder, written } = engineWith();
    const log = newLog();
    zigzag(log, 1, 20);
    feeder.feed(log.events.slice(0, 10));
    const tenth = must(log.events[10]);
    const altered = (event: SourceEvent, place: Parameters<typeof readOf>[1]) => {
      const read = readOf(event, place);
      return { ...read, bytes: read.bytes.subarray(1) };
    };
    expect(feeder.one(tenth, Date.parse(at(11, 200)), altered)).toBe('halted');
    core.stop();
    written.take(core);
    const restored = ShadowEngine.restore(
      JSON.parse(JSON.stringify(core.snapshot())) as ReturnType<ShadowEngine['snapshot']>,
      new Map([['R_100', PROFILE]]),
    );
    restored.beginRestart(new Map(), Date.parse(at(30)));
    restored.endRestart(Date.parse(at(12)), Date.parse(at(30)));
    const again = new Written();
    again.take(restored);
    expect(
      new Feeder(restored, again, { from: feeder.where() }).one(tenth, Date.parse(at(31))),
    ).toBe('applied');
    expect(restored.status(Date.parse(at(60)), Date.parse(at(120))).versions[0]).toMatchObject({
      integrity_checks: [{ check: 'event_object_size', passes_again: true }],
      stop_causes: ['integrity_incident'],
    });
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

describe('las posiciones (ADR-0026 §7; precisión del PR 7a)', () => {
  it('cada liquidar guarda su posición, con su entrar y la señal emitida de ese entrar', () => {
    const { engine: core, feeder, id, written } = engineWith();
    const log = newLog();
    zigzag(log, 1, 30);
    feeder.feed(log.events);
    written.take(core);
    const decisions = written.decisions(id);
    const settled = decisions.filter((row) => row.decision === 'liquidar');
    expect(settled.length).toBeGreaterThanOrEqual(10);
    expect(written.positions.map((item) => item.close_decision_number)).toEqual(
      settled.map((row) => row.chain_number),
    );
    for (const position of written.positions) {
      const close = must(
        settled.find((row) => row.chain_number === position.close_decision_number),
      );
      const entry = must(
        decisions.find((row) => row.chain_number === position.entry_decision_number),
      );
      if (entry.decision !== 'entrar') {
        throw new TypeError('La posición no cita un entrar.');
      }
      expect(position).toMatchObject({
        close_row_sha256: close.row_sha256,
        contract: close.contract,
        entry_row_sha256: entry.row_sha256,
        exit: { cause: close.cause },
        liquidated_at_window_close: false,
        position_number: close.position_number,
        purchase_utc: entry.purchase_utc,
        result_cents: close.result_cents,
        stake: entry.stake,
        strategy_version_id: id,
      });
      expect(
        must(written.signals.find((item) => item.signal_id === position.signal_id)),
      ).toMatchObject({
        decision: { chain_number: entry.chain_number, row_sha256: entry.row_sha256 },
        emission: 'emitted',
      });
    }
    // La de la última entrada sigue abierta, sin posición todavía.
    expect(core.snapshot().versions[0]?.open_position).toMatchObject({
      position_number: written.positions.length,
    });
  });

  it('una posición abierta en el estado guardado sale igual al liquidarse después de abrirlo', () => {
    const run = () => {
      const { engine: core, feeder, id, written } = engineWith();
      const log = newLog();
      zigzag(log, 1, 60);
      feeder.feed(log.events.slice(0, 30));
      return { core, feeder, id, log, written };
    };
    const a = run();
    a.feeder.feed(a.log.events.slice(30));
    a.written.take(a.core);
    const b = run();
    const snapshot = JSON.parse(JSON.stringify(b.core.snapshot())) as ReturnType<
      ShadowEngine['snapshot']
    >;
    const open = must(snapshot.versions[0]?.open_position);
    const restored = ShadowEngine.restore(snapshot, new Map([['R_100', PROFILE]]));
    new Feeder(restored, b.written, { from: b.feeder.where() }).feed(b.log.events.slice(30));
    b.written.take(restored);
    expect(b.written.positions).toEqual(a.written.positions);
    expect(
      b.written.positions.find((item) => item.position_number === open.position_number),
    ).toMatchObject({ entry_decision_number: open.chain_number, signal_id: open.signal_id });
  });

  it('una posición que se abre y se liquida en el mismo tick sale con su entrar', () => {
    // Una cotización con más comisión entre la decisión y la compra: el stop loss salta en el tick
    // de la compra, en el mismo paso del anfitrión en que se abre la posición.
    const base = definition();
    if (!('multiplier' in base.contract)) {
      throw new TypeError('La definición de las pruebas es un multiplicador.');
    }
    const {
      engine: core,
      feeder,
      id,
      written,
    } = engineWith(definition({ contract: { ...base.contract, stop_loss: '1' } }));
    const log = newLog();
    zigzag(log, 1, 10);
    feeder.feed(log.events.slice(0, 3));
    const entry = must(written.decisions(id).find((row) => row.decision === 'entrar'));
    core.applyBatch(
      quoteRecord('R_100', at(3, 200), '2', '019b76da-a800-7000-8000-0000000b0021'),
      Date.parse(at(3, 300)),
    );
    feeder.feed(log.events.slice(3, 4));
    written.take(core);
    const close = must(written.decisions(id).find((row) => row.decision === 'liquidar'));
    expect(close).toMatchObject({ cause: 'stop_loss' });
    expect(written.positions).toHaveLength(1);
    const position = must(written.positions[0]);
    expect(position).toMatchObject({
      close_decision_number: close.chain_number,
      entry_decision_number: entry.chain_number,
      entry_row_sha256: entry.row_sha256,
      exit: { cause: 'stop_loss' },
    });
    expect(position.entry.place).toEqual(position.exit.place);
    expect(position.entry.place.source_time_utc).toBe(entry.purchase_utc);
  });

  it('una posición de sube/baja sale con el pago de su cotización, su vencimiento y si ganó', () => {
    const strategy = definition({
      contract: { contract_type: 'CALL', duration: { duration: 15, duration_unit: 's' } },
      exit: null,
    });
    const received = at(-3600);
    const records = [
      sessionRecord('R_100', received),
      {
        log_number: 1,
        record: {
          ...PROVENANCE,
          observation_id: '019b76da-a800-7000-8000-0000000b0002',
          offers: [
            {
              contract_category: 'callput',
              contract_type: 'CALL',
              expiry_type: 'intraday',
              max_contract_duration: { duration: 1, duration_unit: 'd' },
              min_contract_duration: { duration: 15, duration_unit: 's' },
            },
          ],
          received_at_utc: received,
          symbol: 'R_100',
        },
        record_class: 'contract_offer',
        sequence: 'lotes_horarios',
      },
      {
        log_number: 1,
        record: {
          ...PROVENANCE,
          ask_price_decimal: '10',
          contract_category: 'callput',
          contract_type: 'CALL',
          currency: 'USD',
          duration: { duration: 15, duration_unit: 's' },
          observation_id: '019b76da-a800-7000-8000-0000000b0003',
          payout_decimal: '19.5',
          quoted_at_utc: received,
          received_at_utc: received,
          stake_decimal: '10',
          symbol: 'R_100',
        },
        record_class: 'contract_quote',
        sequence: 'lotes_cotizaciones',
      },
    ] as const satisfies readonly ShadowBatchRecord[];
    const { engine: core, feeder, id, written } = engineWith(strategy, { records });
    // El precio sube 20 s y después baja: la primera compra gana a su vencimiento, y la segunda,
    // que vence mientras baja, pierde.
    const log = newLog();
    for (let second = 1; second <= 60; second += 1) {
      log.tick(A, second, (1000 + 0.1 * (second <= 20 ? second : 40 - second)).toFixed(3));
    }
    feeder.feed(log.events);
    written.take(core);
    const settled = written.decisions(id).filter((row) => row.decision === 'liquidar');
    expect(settled.length).toBeGreaterThan(0);
    expect(written.positions.map((item) => item.close_decision_number)).toEqual(
      settled.map((row) => row.chain_number),
    );
    for (const position of written.positions) {
      expect(position).toMatchObject({
        costs: { applied: '19.5', basis: 'quote', kind: 'payout', quoted: '19.5' },
        exit: { cause: 'expiry' },
      });
      expect(position.won).not.toBeNull();
      expect(position.result_cents).toBe(position.won === true ? 950 : -1000);
    }
    expect(written.positions.map((item) => [item.won, item.result_cents])).toEqual([
      [true, 950],
      [false, -1000],
    ]);
  });

  it('un estado de antes del PR 7a, sin la señal de su entrar o sin su posición abierta, no se abre', () => {
    const at30 = engineWith();
    const log = newLog();
    zigzag(log, 1, 40);
    at30.feeder.feed(log.events.slice(0, 30));
    const snapshot = JSON.parse(JSON.stringify(at30.engine.snapshot())) as ReturnType<
      ShadowEngine['snapshot']
    >;
    type Version = (typeof snapshot.versions)[number];
    const withoutOpen: Record<string, unknown> = { ...must(snapshot.versions[0]) };
    delete withoutOpen['open_position'];
    const old = { ...snapshot, versions: [withoutOpen as unknown as Version] };
    expect(() => ShadowEngine.restore(old, new Map([['R_100', PROFILE]]))).toThrow(
      /posición abierta/u,
    );
    at30.feeder.feed(log.events.slice(30, 31));
    const pending = JSON.parse(JSON.stringify(at30.engine.snapshot())) as ReturnType<
      ShadowEngine['snapshot']
    >;
    const entry: Record<string, unknown> = { ...must(pending.versions[0]?.pending_entry) };
    delete entry['signal_id'];
    const older = {
      ...pending,
      versions: [
        {
          ...must(pending.versions[0]),
          pending_entry: entry as unknown as Version['pending_entry'],
        },
      ],
    };
    expect(() => ShadowEngine.restore(older, new Map([['R_100', PROFILE]]))).toThrow(
      /señal de su entrar/u,
    );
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
    // La antigüedad, la del instante de la omisión: el último dato es de los 3 s.
    expect(pending.instant_utc).toBe(at(3, 500));
    expect(pending.quality.data_age_ms).toBe(500);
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

  it('una fila de omisiones cuenta en el minuto de su primera omisión, aunque se escriba después', () => {
    const { engine: core, feeder, id, written } = engineWith();
    const log = newLog();
    zigzag(log, 1, 50);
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
    written.take(core);
    // La fila de omisiones sigue abierta: ninguna está escrita todavía.
    const writtenDecisions = written.decisions(id).length;
    expect(written.decisions(id).some((row) => row.decision === 'omitir')).toBe(false);
    const status = core.status(Date.parse(at(0)), Date.parse(at(60)));
    expect(status.delay_ms?.decisions).toBe(writtenDecisions + 1);
    // Al escribirse, no vuelve a contar.
    core.stop();
    written.take(core);
    expect(written.decisions(id).some((row) => row.decision === 'omitir')).toBe(true);
    expect(core.status(Date.parse(at(0)), Date.parse(at(120))).delay_ms).toBeNull();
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
