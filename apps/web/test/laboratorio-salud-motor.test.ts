/**
 * Las reglas fijas del panel del motor (ADR-0027 §4 y §5; PR 3a de su §9), con vectores escritos
 * desde la ADR y no desde el código: la salud en una frase, regla por regla y con sus bordes (5
 * minutos justos, el plazo que anunció el proceso principal, 2 horas, un estado de cada hora); el
 * avance y el pronóstico, con el tope de 48 horas exacto; el camino de las fases; la agenda; y la
 * lectura que se actualiza cada 30 segundos, que para con la página oculta y sin sesión. La nota es
 * la del ejemplo de packages/contracts, cambiada a mano.
 */
import { readFileSync } from 'node:fs';

import type { LaboratoryEngine } from '@buoh/contracts';
import { describe, expect, it } from 'vitest';

import { ApiCallError } from '../src/components/auth/api';
import {
  AGENDA_REASON_NAMES,
  DIAGNOSTIC_AFTER_MS,
  engineForecast,
  engineHealth,
  engineProgress,
  forecastText,
  NOTE_SILENT_MS,
  phasePath,
  SEARCH_CAP_MS,
} from '../src/components/laboratorio/salud-motor';
import {
  createEngineStore,
  currentSearchId,
  ENGINE_REFRESH_MS,
  type EngineStoreDeps,
  nextSearchGeneration,
  receivedAgoText,
} from '../src/components/laboratorio/store-motor';
import { PHASE_NAMES } from '../src/components/laboratorio/textos-motor';

type Latest = NonNullable<LaboratoryEngine['latest']>;
type Note = NonNullable<Extract<Latest, { source: 'note' }>['note']>;
type Status = NonNullable<Extract<Latest, { source: 'status' }>['status']>;
type NoteSearch = NonNullable<Note['search']>;

const FIXTURE = JSON.parse(
  readFileSync(
    new URL('../../../packages/contracts/test/fixtures/research-contracts.json', import.meta.url),
    'utf8',
  ),
) as { note: Note; status: Status };

/** Un campo del ejemplo que no es `null`. */
function present<T>(value: T | null): T {
  if (value === null) throw new Error('el ejemplo lo trae');
  return value;
}
const FIXTURE_SEARCH = present(FIXTURE.note.search);
const FIXTURE_UPDATE = present(FIXTURE.note.last_update);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** La nota del ejemplo se escribió a las 12:00:00; su proceso principal avisó a las 11:59:30. */
const WRITTEN = Date.parse('2026-11-24T12:00:00.000Z');

/** La nota del ejemplo sin errores, cambiada por `change`. */
function note(change: (copy: Note) => void = () => undefined): Note {
  const copy = structuredClone(FIXTURE.note);
  copy.errors = [];
  change(copy);
  return copy;
}

const iso = (ms: number) => new Date(ms).toISOString();

function engineOf(document: Note | null, readMs: number): LaboratoryEngine {
  return {
    read_at_utc: iso(readMs),
    latest: {
      source: 'note',
      hour: '2026-11-24T12',
      object_sha256: '0'.repeat(64),
      stored_at_utc: iso(WRITTEN),
      note: document,
    },
    too_many_objects: false,
    future_notes: false,
    datasets: null,
  };
}

const health = (document: Note | null, readMs = WRITTEN + 20_000) =>
  engineHealth(engineOf(document, readMs));

describe('la salud en una frase (ADR-0027 §5), regla por regla', () => {
  it('regla 1: sin nota ni estado, demasiados objetos, o lo último no vale', () => {
    const base = engineOf(note(), WRITTEN);
    expect(engineHealth({ ...base, latest: null }).title).toBe('No puedo leer el estado del motor');
    expect(engineHealth({ ...base, latest: null, too_many_objects: true })).toMatchObject({
      rule: 'unreadable',
      tone: 'rojo',
    });
    expect(health(null)).toMatchObject({
      rule: 'unreadable',
      reasons: ['La última nota guardada no es válida.'],
    });
    expect(
      engineHealth({
        ...base,
        latest: {
          source: 'status',
          object_sha256: '0'.repeat(64),
          stored_at_utc: iso(WRITTEN),
          status: null,
        },
      }),
    ).toMatchObject({ rule: 'unreadable', reasons: ['El último estado guardado no es válido.'] });
  });

  it('regla 2: una nota de 5 minutos justos da noticias, y con 1 ms más no', () => {
    // El proceso principal avisa a la vez que la nota, para que solo cuente la nota.
    const sameTime = note((copy) => {
      copy.main = { last_at_utc: copy.written_at_utc, next_by_utc: iso(WRITTEN + MINUTE) };
    });
    expect(health(sameTime, WRITTEN + NOTE_SILENT_MS).rule).toBe('searching');
    const silent = health(sameTime, WRITTEN + NOTE_SILENT_MS + 1);
    expect(silent).toMatchObject({ rule: 'silent', title: 'Sin noticias desde hace 5 min' });
    expect(silent.reasons[0]).toContain('Su última nota es del 24 nov 2026, 12:00:00 UTC');
    expect(NOTE_SILENT_MS).toBe(5 * MINUTE);
  });

  it('regla 2: el proceso principal, con su aviso de hace 5 minutos justos, o pasado su plazo corto', () => {
    // Avisó a las 11:59:30 y anunció el siguiente para las 12:00:30, antes de sus 5 minutos.
    const lastMain = Date.parse(FIXTURE.note.main.last_at_utc);
    const recent = (readMs: number) =>
      note((copy) => {
        copy.written_at_utc = iso(readMs - 20_000);
      });
    const atLimit = lastMain + NOTE_SILENT_MS;
    expect(health(recent(atLimit), atLimit).rule).toBe('searching');
    const late = health(recent(atLimit + 1), atLimit + 1);
    expect(late).toMatchObject({ rule: 'silent', title: 'Sin noticias desde hace 5 min' });
    expect(late.reasons[0]).toContain(
      'el proceso principal no avisa desde el 24 nov 2026, 11:59:30 UTC',
    );
  });

  it('regla 2: con un plazo largo anunciado, espera hasta ese plazo justo, y no más', () => {
    // Antes de medir una candidata, el proceso principal anuncia 1 hora (precisión del PR 1b).
    const lastMain = Date.parse(FIXTURE.note.main.last_at_utc);
    const nextBy = lastMain + HOUR;
    const long = (readMs: number) =>
      note((copy) => {
        copy.written_at_utc = iso(readMs - 20_000);
        copy.main.next_by_utc = iso(nextBy);
      });
    expect(health(long(lastMain + 10 * MINUTE), lastMain + 10 * MINUTE).rule).toBe('searching');
    expect(health(long(nextBy), nextBy).rule).toBe('searching');
    expect(health(long(nextBy + 1), nextBy + 1)).toMatchObject({
      rule: 'silent',
      title: 'Sin noticias desde hace 1 h',
    });
  });

  it('regla 2: con la nota callada, el proceso principal se juzga a los 5 minutos de la nota', () => {
    // En el ejemplo, avisó a las 11:59:30 y anunció el siguiente para las 12:00:30: a las 12:05, ya
    // callaba, así que la frase cuenta desde su aviso, y su motivo dice la hora que trae la nota.
    const silent = health(note(), WRITTEN + DIAGNOSTIC_AFTER_MS - 10 * MINUTE);
    expect(silent.title).toBe('Sin noticias desde hace 1 h 50 min');
    expect(silent.reasons).toHaveLength(2);
    expect(silent.reasons[1]).toBe(
      'Esa nota trae el último aviso del proceso principal, del 24 nov 2026, 11:59:30 UTC, que había anunciado el siguiente para el 24 nov 2026, 12:00:30 UTC.',
    );
    // Con un plazo anunciado más allá de esos 5 minutos, solo cuenta la nota.
    const announced = note((copy) => {
      copy.main = { ...copy.main, next_by_utc: '2026-11-24T12:59:30.000Z' };
    });
    const onlyNote = health(announced, WRITTEN + 10 * MINUTE);
    expect(onlyNote.title).toBe('Sin noticias desde hace 10 min');
    expect(onlyNote.reasons).toHaveLength(1);
    // Si ya callaba al escribirla, la frase cuenta desde su aviso y suma el diagnóstico a las 2 h.
    const already = note((copy) => {
      copy.main = {
        last_at_utc: '2026-11-24T11:50:00.000Z',
        next_by_utc: '2026-11-24T11:51:00.000Z',
      };
    });
    const both = health(already, WRITTEN + DIAGNOSTIC_AFTER_MS - 5 * MINUTE);
    expect(both.title).toBe('Sin noticias desde hace 2 h 5 min');
    expect(both.reasons[0]).toContain('Su última nota es del 24 nov 2026, 12:00:00 UTC');
    expect(both.reasons[1]).toContain('del 24 nov 2026, 11:50:00 UTC');
    expect(both.reasons.at(-1)).toContain('El agente puede pedirte el diagnóstico del VPS');
  });

  it('regla 2: la frase no salta hacia atrás cuando la nota deja de dar noticias', () => {
    // El proceso principal avisó a las 11:50 y anunció el siguiente para las 12:01.
    const quiet = note((copy) => {
      copy.main = {
        last_at_utc: '2026-11-24T11:50:00.000Z',
        next_by_utc: '2026-11-24T12:01:00.000Z',
      };
    });
    const before = health(quiet, WRITTEN + NOTE_SILENT_MS - 1_000);
    expect(before.title).toBe('Sin noticias desde hace 14 min');
    expect(before.reasons[0]).toContain('Las notas llegan, pero el proceso principal no avisa');
    const after = health(quiet, WRITTEN + NOTE_SILENT_MS + 1_000);
    expect(after.title).toBe('Sin noticias desde hace 15 min');
    expect(after.reasons[1]).toContain('Esa nota trae el último aviso del proceso principal');
  });

  it('regla 2: desde 2 horas justas, suma que el agente puede pedir el diagnóstico', () => {
    // El proceso principal avisa a la vez que la nota, para que solo cuente la nota.
    const sameTime = note((copy) => {
      copy.main = { last_at_utc: copy.written_at_utc, next_by_utc: iso(WRITTEN + MINUTE) };
    });
    const before = health(sameTime, WRITTEN + DIAGNOSTIC_AFTER_MS - 1);
    expect(before.title).toBe('Sin noticias desde hace 1 h 59 min');
    expect(before.reasons.join(' ')).not.toContain('diagnóstico');
    const after = health(sameTime, WRITTEN + DIAGNOSTIC_AFTER_MS);
    expect(after.title).toBe('Sin noticias desde hace 2 h');
    expect(after.reasons.at(-1)).toContain('El agente puede pedirte el diagnóstico del VPS');
    expect(DIAGNOSTIC_AFTER_MS).toBe(2 * HOUR);
  });

  it('regla 3: el actualizador detenido, después de las noticias y antes de los errores', () => {
    const rejected = note((copy) => {
      copy.last_update = {
        checked_at_utc: '2026-11-24T11:45:00.000Z',
        commit: null,
        result: 'rejected',
        code: 'checks_not_passed',
      };
      copy.errors = [{ code: 'api_rejected', count: 3, last_at_utc: '2026-11-24T11:50:00.000Z' }];
    });
    const stopped = health(rejected);
    expect(stopped).toMatchObject({
      rule: 'updater_stopped',
      title: 'El actualizador está detenido',
    });
    expect(stopped.reasons[0]).toContain(
      'Hace falta volver a correr preparar.sh con el commit que revises con el agente',
    );
    expect(health(rejected, WRITTEN + NOTE_SILENT_MS + 1).rule).toBe('silent');
    for (const result of ['installed', 'unchanged', 'failed'] as const) {
      const other = note((copy) => {
        copy.last_update = { ...FIXTURE_UPDATE, result };
      });
      expect(health(other).rule).toBe('searching');
    }
  });

  it('regla 4: un error que se repitió en la última hora, con 2 veces o más; una sola vez no basta', () => {
    const twice = health(
      note((copy) => {
        copy.errors = [
          { code: 'api_rejected', count: 2, last_at_utc: '2026-11-24T11:50:00.000Z' },
          { code: 'storage_unavailable', count: 1, last_at_utc: '2026-11-24T11:40:00.000Z' },
        ];
      }),
    );
    expect(twice).toMatchObject({
      rule: 'troubled',
      title: 'Con problemas',
      reasons: [
        'La API rechazó una petición del motor: 2 veces en la última hora, la última el 24 nov 2026, 11:50:00 UTC.',
      ],
    });
    const once = note((copy) => {
      copy.errors = [{ code: 'api_rejected', count: 1, last_at_utc: '2026-11-24T11:50:00.000Z' }];
    });
    expect(health(once).rule).toBe('searching');
  });

  it('regla 5: sano y buscando, con su fase, su serie y su avance', () => {
    expect(health(note())).toEqual({
      rule: 'searching',
      title: 'Sano y buscando',
      reasons: [
        'En Optuna · Mercado, desde el 24 nov 2026, 10:30:00 UTC. Lleva 41000 de 428000 candidatas evaluadas.',
      ],
      tone: 'aurora',
      icon: 'radar',
    });
  });

  it('regla 6: esperando, con el motivo de la primera entrada de la agenda sin hacer', () => {
    const waiting = (agenda: Note['agenda']) =>
      health(
        note((copy) => {
          copy.search = null;
          copy.agenda = agenda;
        }),
      );
    const done = {
      name: 'r-100-final-fijo',
      state: 'done',
      reason: null,
      search_id: `sha256:${'c'.repeat(64)}`,
    } as const;
    const oro = {
      name: 'oro-movil',
      state: 'waiting',
      reason: 'datasets_not_covered',
      search_id: null,
    } as const;
    const r100 = {
      name: 'r-100-movil',
      state: 'waiting',
      reason: 'not_enough_data',
      search_id: null,
    } as const;
    expect(waiting([done, oro, r100])).toMatchObject({
      rule: 'waiting',
      title: 'Esperando',
      reasons: [
        'La entrada «oro-movil» espera: la API la rechazó porque sus datos no están publicados y verificados en todo su período, o tienen un hueco.',
      ],
    });
    expect(waiting([{ ...oro, state: 'next', reason: null }]).reasons).toEqual([
      'La entrada «oro-movil» es la siguiente.',
    ]);
    expect(waiting([done]).reasons[0]).toContain(
      'Todas las entradas de la agenda tienen su búsqueda hecha',
    );
    expect(waiting([]).reasons[0]).toContain('La agenda no tiene entradas');
  });

  it('con un estado de cada hora más nuevo, las reglas de antes: en marcha hasta 2 horas justas', () => {
    const status = (readMs: number) =>
      engineHealth({
        ...engineOf(note(), readMs),
        latest: {
          source: 'status',
          object_sha256: '0'.repeat(64),
          stored_at_utc: iso(WRITTEN),
          status: FIXTURE.status,
        },
      });
    expect(status(WRITTEN + 2 * HOUR)).toMatchObject({
      rule: 'status_running',
      title: 'En marcha',
    });
    expect(status(WRITTEN + 2 * HOUR + 1)).toMatchObject({
      rule: 'status_silent',
      title: 'Sin noticias desde el 24 nov 2026, 12:00:00 UTC',
    });
  });

  it('cada motivo de la agenda tiene su texto, también los errores del motor', () => {
    expect(AGENDA_REASON_NAMES.queued).toBe('espera su turno');
    expect(AGENDA_REASON_NAMES.out_of_memory).toBe('se paró: se quedó sin memoria');
    expect(Object.values(AGENDA_REASON_NAMES).every((text) => text.length > 0)).toBe(true);
  });
});

describe('el avance y el pronóstico (ADR-0027 §4)', () => {
  /** La búsqueda del ejemplo: 214 000 por serie, 41 000 evaluadas del mercado, en Optuna. */
  const search = (change: (copy: NoteSearch) => void = () => undefined) => {
    const copy = structuredClone(FIXTURE_SEARCH);
    change(copy);
    return copy;
  };
  const forecast = (
    change: (copy: NoteSearch) => void = () => undefined,
    perHour = FIXTURE.note.candidates_per_hour,
  ) => engineForecast({ ...note(), candidates_per_hour: perHour, search: search(change) });

  it('el presupuesto es la suma de las series, como el de la primera búsqueda: 428 000 con su control', () => {
    expect(engineProgress(search())).toEqual({
      evaluated: 41_000,
      budget: 428_000,
      remaining: 387_000,
    });
  });

  it('una serie deja de contar lo que falta al empezar su validación, otra serie o el resumen', () => {
    const phase = (
      copy: NoteSearch,
      phase: NoteSearch['phases'][number]['phase'],
      role: 'market' | 'shuffled' | null,
    ) => copy.phases.push({ phase, role, started_at_utc: '2026-11-24T11:00:00.000Z' });
    expect(engineProgress(search((copy) => phase(copy, 'validation', 'market'))).remaining).toBe(
      214_000,
    );
    expect(engineProgress(search((copy) => phase(copy, 'random', 'shuffled'))).remaining).toBe(
      214_000,
    );
    expect(engineProgress(search((copy) => phase(copy, 'summary', null))).remaining).toBe(0);
    // Tras un reinicio, la nota puede empezar en la confirmación en ticks (ADR-0033 §8).
    expect(
      engineProgress(
        search((copy) => {
          copy.phases = [];
          phase(copy, 'confirmation', null);
        }),
      ).remaining,
    ).toBe(0);
    expect(forecast((copy) => phase(copy, 'summary', null))).toEqual({ kind: 'done' });
    expect(forecastText({ kind: 'done' })).toBe(
      'Ya no le quedan candidatas por evaluar: el pronóstico no cubre lo que queda de la búsqueda.',
    );
  });

  it('al ritmo medio de las últimas horas, desde la hora de la nota: el ejemplo llega antes del tope', () => {
    // 387 000 que faltan a 52 000 por hora: 7 h 26 min 32,308 s después de las 12:00:00.
    expect(forecast()).toEqual({
      kind: 'in_time',
      finishAtUtc: '2026-11-24T19:26:32.308Z',
      capAtUtc: '2026-11-25T01:00:00.000Z',
    });
    expect(SEARCH_CAP_MS).toBe(48 * HOUR);
  });

  it('el tope de 48 horas exacto todavía llega, y un milisegundo más ya no', () => {
    // De las 12:00 al tope de las 01:00 hay 13 horas: a 30 000 por hora, 390 000 justas.
    const atCap = forecast((copy) => {
      copy.series[0] = {
        ...FIXTURE_SEARCH.series[0],
        candidates_evaluated: 38_000,
      } as NoteSearch['series'][number];
    }, 30_000);
    expect(atCap).toEqual({
      kind: 'in_time',
      finishAtUtc: '2026-11-25T01:00:00.000Z',
      capAtUtc: '2026-11-25T01:00:00.000Z',
    });
    const late = forecast((copy) => {
      copy.series[0] = {
        ...FIXTURE_SEARCH.series[0],
        candidates_evaluated: 37_999,
      } as NoteSearch['series'][number];
    }, 30_000);
    expect(late).toEqual({
      kind: 'late',
      finishAtUtc: '2026-11-25T01:00:00.120Z',
      capAtUtc: '2026-11-25T01:00:00.000Z',
    });
    expect(forecastText(late)).toBe(
      'A este ritmo no llega: el tope es el 25 nov 2026, 01:00:00 UTC, y la búsqueda quedará interrumpida, con su resumen.',
    );
  });

  it('un resumen que empieza pasado el tope no dice si terminó o quedó interrumpida; en el tope justo, no es ese caso', () => {
    const summaryAt = (at: string) => (copy: NoteSearch) =>
      copy.phases.push({ phase: 'summary', role: null, started_at_utc: at });
    const capped = forecast(summaryAt('2026-11-25T01:00:00.001Z'));
    expect(capped).toEqual({ kind: 'capped', capAtUtc: '2026-11-25T01:00:00.000Z' });
    expect(forecastText(capped)).toBe(
      'Su resumen empezó después del tope de 48 horas, el 25 nov 2026, 01:00:00 UTC: el motor resume lo que llegó a evaluar, interrumpida si no había terminado sus series. Su resultado lo dice su resumen, en Búsquedas del motor; si allí sale «En curso», vuelve a abrir la página.',
    );
    expect(forecast(summaryAt('2026-11-25T01:00:00.000Z'))).toEqual({ kind: 'done' });
  });

  it('sin ritmo medido no da final', () => {
    const none = forecast(undefined, 0);
    expect(none).toEqual({ kind: 'no_rate' });
    expect(forecastText(none)).toContain('no doy un final');
  });
});

describe('el camino de las fases (ADR-0027 §1, punto 2)', () => {
  it('las de la búsqueda, las de cada serie en su orden y el resumen con la repetición; la actual es la última que empezó', () => {
    const path = phasePath(FIXTURE_SEARCH);
    expect(path.map((step) => `${step.phase}:${step.role ?? '-'}:${step.state}`)).toEqual([
      'registration:-:done',
      'data:-:done',
      'study:-:done',
      'random:market:done',
      'evolutionary:market:done',
      'optuna:market:current',
      'validation:market:pending',
      'random:shuffled:pending',
      'evolutionary:shuffled:pending',
      'optuna:shuffled:pending',
      'validation:shuffled:pending',
      'summary:-:pending',
      'replay:-:pending',
    ]);
    expect(path[5]?.started_at_utc).toBe('2026-11-24T10:30:00.000Z');
    expect(path[6]?.started_at_utc).toBeNull();
  });

  it('la confirmación en ticks entra al empezar: en lugar de la repetición, o después de ella en una resumida antes del PR 4 (ADR-0033 §8)', () => {
    const at = '2026-11-24T11:00:00.000Z';
    const tail = (phases: NoteSearch['phases'][number]['phase'][]) => {
      const search = structuredClone(FIXTURE_SEARCH);
      for (const phase of phases) {
        search.phases.push({ phase, role: null, started_at_utc: at });
      }
      return phasePath(search)
        .slice(11)
        .map((step) => `${step.phase}:${step.state}`);
    };
    expect(tail([])).toEqual(['summary:pending', 'replay:pending']);
    expect(tail(['summary', 'replay'])).toEqual(['summary:done', 'replay:current']);
    expect(tail(['summary', 'confirmation'])).toEqual(['summary:done', 'confirmation:current']);
    expect(tail(['summary', 'replay', 'confirmation'])).toEqual([
      'summary:done',
      'replay:done',
      'confirmation:current',
    ]);
    // Tras un reinicio, la nota puede empezar en la confirmación: la repetición no empezó en esa nota.
    const restarted = structuredClone(FIXTURE_SEARCH);
    restarted.phases = [{ phase: 'confirmation', role: null, started_at_utc: at }];
    expect(
      phasePath(restarted)
        .slice(11)
        .map((step) => `${step.phase}:${step.state}`),
    ).toEqual(['summary:pending', 'confirmation:current']);
    expect(PHASE_NAMES.confirmation).toBe('Confirmación en ticks');
  });

  it('con el control de R_100, sus fases van después de la serie barajada', () => {
    const search = structuredClone(FIXTURE_SEARCH);
    search.series.push({ role: 'r_100', budget: 214_000, candidates_evaluated: 0 });
    const roles = phasePath(search).map((step) => step.role);
    expect(roles.slice(11, 15)).toEqual(['r_100', 'r_100', 'r_100', 'r_100']);
    expect(phasePath(search)).toHaveLength(17);
  });
});

/** Un almacén con temporizadores y visibilidad falsos, como el de la salud de los datos. */
function fakeStore(responses: readonly (() => Promise<LaboratoryEngine>)[]) {
  let nowMs = WRITTEN;
  let handle = 0;
  let visible = true;
  let onVisible: (() => void) | null = null;
  let calls = 0;
  const timers = new Map<number, { readonly callback: () => void; readonly ms: number }>();
  const deps: EngineStoreDeps = {
    fetchEngine: () => {
      const respond = responses[Math.min(calls, responses.length - 1)];
      calls += 1;
      if (respond === undefined) throw new Error('sin respuesta');
      return respond();
    },
    now: () => nowMs,
    setTimer: (callback, ms) => {
      handle += 1;
      timers.set(handle, { callback, ms });
      return handle;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
    visible: () => visible,
    watchVisibility: (listener) => {
      onVisible = listener;
      return () => {
        onVisible = null;
      };
    },
  };
  return {
    store: createEngineStore(deps),
    timers,
    calls: () => calls,
    elapse: (ms: number) => {
      nowMs += ms;
      const due = [...timers.values()];
      timers.clear();
      for (const timer of due) timer.callback();
    },
    setVisible: (value: boolean) => {
      visible = value;
      if (value) onVisible?.();
    },
  };
}

const flush = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

describe('la lectura que se actualiza sola (ADR-0027 §6)', () => {
  const answer = () => Promise.resolve(engineOf(note(), WRITTEN + 20_000));
  const fail = (code: 'network' | 'unauthenticated') => () =>
    Promise.reject(new ApiCallError({ code }));

  it('lee al abrir la página y después cada 30 segundos', async () => {
    const fake = fakeStore([answer]);
    fake.store.subscribe(() => undefined);
    expect(fake.calls()).toBe(1);
    await flush();
    expect(fake.store.snapshot()).toMatchObject({ kind: 'ready', receivedAtMs: WRITTEN });
    expect([...fake.timers.values()].map((timer) => timer.ms)).toEqual([ENGINE_REFRESH_MS]);
    expect(ENGINE_REFRESH_MS).toBe(30_000);
    fake.elapse(ENGINE_REFRESH_MS);
    expect(fake.calls()).toBe(2);
  });

  it('con la página oculta no lee; al volver a ella lee en el acto', async () => {
    const fake = fakeStore([answer]);
    fake.store.subscribe(() => undefined);
    await flush();
    fake.setVisible(false);
    fake.elapse(ENGINE_REFRESH_MS);
    await flush();
    expect(fake.calls()).toBe(1);
    expect(fake.timers.size).toBe(0);
    fake.setVisible(true);
    expect(fake.calls()).toBe(2);
  });

  it('un fallo conserva la última respuesta y sigue pidiendo; sin sesión, la quita y deja de pedir', async () => {
    const fake = fakeStore([answer, fail('network'), fail('unauthenticated'), answer]);
    const stop = fake.store.subscribe(() => undefined);
    await flush();
    fake.elapse(ENGINE_REFRESH_MS);
    await flush();
    expect(fake.store.snapshot()).toMatchObject({
      kind: 'ready',
      receivedAtMs: WRITTEN,
      checkedAtMs: WRITTEN + ENGINE_REFRESH_MS,
      refreshFailure: { code: 'network' },
    });
    fake.elapse(ENGINE_REFRESH_MS);
    await flush();
    expect(fake.store.snapshot()).toEqual({ kind: 'failed', failure: { code: 'unauthenticated' } });
    expect(fake.timers.size).toBe(0);
    fake.setVisible(true);
    await flush();
    expect(fake.calls()).toBe(3);
    // Al volver a abrir la página, otra suscripción vuelve a leer.
    stop();
    fake.store.subscribe(() => undefined);
    await flush();
    expect(fake.calls()).toBe(4);
    expect(fake.store.snapshot()).toMatchObject({ kind: 'ready' });
  });

  it('sin suscriptores para: no deja temporizadores ni vuelve a leer', async () => {
    const fake = fakeStore([answer]);
    const stop = fake.store.subscribe(() => undefined);
    await flush();
    stop();
    expect(fake.timers.size).toBe(0);
    fake.setVisible(true);
    expect(fake.calls()).toBe(1);
  });

  it('las búsquedas y los informes se vuelven a pedir cuando cambia la búsqueda en curso, no con la primera respuesta', () => {
    const start = { id: undefined, generation: 0 };
    const first = nextSearchGeneration(start, 'sha256:a');
    expect(first).toEqual({ id: 'sha256:a', generation: 0 });
    expect(nextSearchGeneration(first, 'sha256:a')).toBe(first);
    expect(nextSearchGeneration(first, undefined)).toBe(first);
    const ended = nextSearchGeneration(first, null);
    expect(ended).toEqual({ id: null, generation: 1 });
    expect(nextSearchGeneration(ended, 'sha256:b')).toEqual({ id: 'sha256:b', generation: 2 });
    expect(currentSearchId({ kind: 'loading' })).toBeUndefined();
    expect(
      currentSearchId({
        kind: 'ready',
        data: engineOf(note(), WRITTEN),
        receivedAtMs: 0,
        checkedAtMs: 0,
        refreshFailure: null,
      }),
    ).toBe(FIXTURE_SEARCH.search_id);
    expect(
      currentSearchId({
        kind: 'ready',
        data: engineOf(null, WRITTEN),
        receivedAtMs: 0,
        checkedAtMs: 0,
        refreshFailure: null,
      }),
    ).toBeNull();
  });

  it('hace cuánto llegó, en segundos, minutos y horas', () => {
    expect(receivedAgoText(-5)).toBe('0 s');
    expect(receivedAgoText(59_999)).toBe('59 s');
    expect(receivedAgoText(60_000)).toBe('1 min');
    expect(receivedAgoText(61_000)).toBe('1 min 1 s');
    expect(receivedAgoText(HOUR + 5 * MINUTE)).toBe('1 h 5 min');
  });
});
