/**
 * Las reglas fijas del panel del motor (ADR-0027 §1, puntos 1 a 3 y 5, §4 y §5; PR 3a de su §9):
 * la salud en una frase, el camino de las fases, el avance con su pronóstico y la cola de la agenda.
 * Son funciones puras, sin React ni reloj: reciben la respuesta de la API y su hora de lectura, y
 * dan siempre lo mismo para lo mismo. Nada de esto es evidencia: lo dice el motor (plan de Fase 2,
 * §4, punto 7).
 */
import type { LaboratoryEngine } from '@buoh/contracts';
import { formatUtc } from '@buoh/prototype-data';
import { ageText } from '../salud/salud';
import {
  ENGINE_ERROR_NAMES,
  ENGINE_STALE_MS,
  engineIsFresh,
  engineView,
  PHASE_NAMES,
  ROLE_NAMES,
} from './textos-motor';

type Latest = NonNullable<LaboratoryEngine['latest']>;
type Note = NonNullable<Extract<Latest, { source: 'note' }>['note']>;
type Status = NonNullable<Extract<Latest, { source: 'status' }>['status']>;
type NoteSearch = NonNullable<Note['search']>;
type Phase = NoteSearch['phases'][number]['phase'];
type Role = NoteSearch['series'][number]['role'];
type AgendaItem = Note['agenda'][number];

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** Una nota, o el último aviso del proceso principal, con más de esto ya no da noticias (§5). */
export const NOTE_SILENT_MS = 5 * MINUTE_MS;

/** A partir de esto sin noticias, la frase suma que el agente puede pedir el diagnóstico (§5). */
export const DIAGNOSTIC_AFTER_MS = 2 * HOUR_MS;

/** El tope de una búsqueda desde su hora de inicio (`MAX_SEARCH_MS` del motor; ADR-0023 §6). */
export const SEARCH_CAP_MS = 48 * HOUR_MS;

/**
 * La salud del motor en una frase (§5): qué regla la decide, su frase, su motivo y cómo se marca. El
 * tono y el icono acompañan a la frase, nunca la sustituyen (§6, «El tono»).
 */
export interface EngineHealth {
  readonly rule:
    | 'unreadable'
    | 'silent'
    | 'updater_stopped'
    | 'troubled'
    | 'searching'
    | 'waiting'
    | 'status_running'
    | 'status_silent';
  readonly title: string;
  readonly reasons: readonly string[];
  readonly tone: 'aurora' | 'cielo' | 'naranja' | 'rojo';
  readonly icon: 'alertTriangle' | 'clock' | 'pauseCircle' | 'radar';
}

const DIAGNOSTIC_TEXT =
  'El agente puede pedirte el diagnóstico del VPS (runbook del motor, «El diagnóstico»).';

/** Cuánto tiempo, en minutos y horas, sin bajar de «menos de 1 min». */
const sinceText = (ms: number) => `Sin noticias desde hace ${ageText(ms)}`;

function unreadable(reason: string): EngineHealth {
  return {
    rule: 'unreadable',
    title: 'No puedo leer el estado del motor',
    reasons: [reason],
    tone: 'rojo',
    icon: 'alertTriangle',
  };
}

/** Lo que dice la frase de un estado de cada hora: las reglas de antes de la nota (§5). */
function statusHealth(status: Status, readAtUtc: string): EngineHealth {
  return engineIsFresh(engineView(status), readAtUtc)
    ? {
        rule: 'status_running',
        title: 'En marcha',
        reasons: [
          `Lo más nuevo es su estado de cada hora, del ${formatUtc(status.written_at_utc)}: el motor no deja notas de cada minuto, o la última tiene más de 5 minutos.`,
        ],
        tone: 'aurora',
        icon: 'radar',
      }
    : {
        rule: 'status_silent',
        title: `Sin noticias desde el ${formatUtc(status.written_at_utc)}`,
        reasons: [
          `Lo más nuevo es su estado de cada hora, y tiene más de ${String(ENGINE_STALE_MS / HOUR_MS)} horas. Puede estar parado o sin acceso al almacenamiento.`,
          DIAGNOSTIC_TEXT,
        ],
        tone: 'naranja',
        icon: 'clock',
      };
}

/** La fase actual de la búsqueda en palabras, con su serie si la tiene. */
export function phaseText(phase: { readonly phase: Phase; readonly role: Role | null }): string {
  return phase.role === null
    ? PHASE_NAMES[phase.phase]
    : `${PHASE_NAMES[phase.phase]} · ${ROLE_NAMES[phase.role]}`;
}

/**
 * La salud del motor (ADR-0027 §5): la primera regla que se cumple decide la frase, con su motivo.
 * Las horas son las de la API (`read_at_utc`) frente a las del motor (`written_at_utc` y
 * `main`), como hasta ahora: el reloj del navegador no decide nada.
 *
 * 1. Sin nota ni estado, demasiados objetos, o lo último no vale: «No puedo leer el estado del
 *    motor».
 * 2. La nota tiene más de 5 minutos, o el último aviso del proceso principal tiene más de 5 minutos
 *    y ya pasó el plazo que anunció: «Sin noticias desde hace …», y desde 2 horas, el diagnóstico.
 * 3. El actualizador rechazó un commit: «El actualizador está detenido».
 * 4. Un error se repitió en la última hora, es decir, cuenta 2 o más: «Con problemas».
 * 5. Una búsqueda en curso: «Sano y buscando», con su fase y su avance.
 * 6. Sin búsqueda: «Esperando», con el motivo de la primera entrada de la agenda sin hacer.
 *
 * Si lo más nuevo es un estado de cada hora, «En marcha» hasta 2 horas y, después, «Sin noticias
 * desde» su hora (`statusHealth`).
 */
export function engineHealth(data: LaboratoryEngine): EngineHealth {
  // El motivo es corto: el aviso de debajo de la frase dice qué hacer (`Motor.tsx`).
  if (data.too_many_objects) {
    return unreadable('Hay más notas o estados guardados de los que buoh lee.');
  }
  const { latest } = data;
  if (latest === null) {
    return unreadable('No hay ninguna nota ni ningún estado del motor.');
  }
  if (latest.source === 'status') {
    return latest.status === null
      ? unreadable('El último estado guardado no es válido.')
      : statusHealth(latest.status, data.read_at_utc);
  }
  const readMs = Date.parse(data.read_at_utc);
  const { note } = latest;
  if (note === null) {
    return unreadable('La última nota guardada no es válida.');
  }
  const noteAge = readMs - Date.parse(note.written_at_utc);
  const mainAge = readMs - Date.parse(note.main.last_at_utc);
  // El proceso principal calla en `atMs` si su último aviso tiene más de 5 minutos y ya pasó el
  // plazo que anunció.
  const mainSilentAt = (atMs: number) =>
    atMs - Date.parse(note.main.last_at_utc) > NOTE_SILENT_MS &&
    atMs > Date.parse(note.main.next_by_utc);
  const noteSilent = noteAge > NOTE_SILENT_MS;
  // Con la nota callada, del proceso principal solo se sabe lo que dice ella: se juzga en el último
  // instante en que la nota todavía daba noticias, sus 5 minutos, para que la frase no salte hacia
  // atrás cuando la nota deja de darlas.
  const mainSilent = mainSilentAt(
    noteSilent ? Date.parse(note.written_at_utc) + NOTE_SILENT_MS : readMs,
  );
  if (noteSilent || mainSilent) {
    const age = mainSilent ? mainAge : noteAge;
    const last = formatUtc(note.main.last_at_utc);
    const next = formatUtc(note.main.next_by_utc);
    const reasons = noteSilent
      ? [
          `Su última nota es del ${formatUtc(note.written_at_utc)}, y escribe una cada minuto. Puede estar parado o sin acceso al almacenamiento.`,
          ...(mainSilent
            ? [
                `Esa nota trae el último aviso del proceso principal, del ${last}, que había anunciado el siguiente para el ${next}.`,
              ]
            : []),
        ]
      : [
          `Las notas llegan, pero el proceso principal no avisa desde el ${last}, y había anunciado su siguiente aviso para el ${next}: puede estar colgado.`,
        ];
    return {
      rule: 'silent',
      title: sinceText(age),
      reasons: age >= DIAGNOSTIC_AFTER_MS ? [...reasons, DIAGNOSTIC_TEXT] : reasons,
      tone: 'naranja',
      icon: 'clock',
    };
  }
  if (note.last_update?.result === 'rejected') {
    return {
      rule: 'updater_stopped',
      title: 'El actualizador está detenido',
      reasons: [
        `Rechazó un commit el ${formatUtc(note.last_update.checked_at_utc)}, y el motor sigue con su versión sin actualizarse solo. Hace falta volver a correr preparar.sh con el commit que revises con el agente (runbook del motor, «Parar y volver a arrancar»).`,
      ],
      tone: 'naranja',
      icon: 'alertTriangle',
    };
  }
  const repeated = note.errors.filter((error) => error.count >= 2);
  if (repeated.length > 0) {
    return {
      rule: 'troubled',
      title: 'Con problemas',
      reasons: repeated.map(
        (error) =>
          `${ENGINE_ERROR_NAMES[error.code]}: ${String(error.count)} veces en la última hora, la última el ${formatUtc(error.last_at_utc)}.`,
      ),
      tone: 'naranja',
      icon: 'alertTriangle',
    };
  }
  const { search } = note;
  const current = search?.phases.at(-1);
  if (search !== null && current !== undefined) {
    const progress = engineProgress(search);
    return {
      rule: 'searching',
      title: 'Sano y buscando',
      reasons: [
        `En ${phaseText(current)}, desde el ${formatUtc(current.started_at_utc)}. Lleva ${String(progress.evaluated)} de ${String(progress.budget)} candidatas evaluadas.`,
      ],
      tone: 'aurora',
      icon: 'radar',
    };
  }
  return {
    rule: 'waiting',
    title: 'Esperando',
    reasons: [waitingText(note.agenda)],
    tone: 'cielo',
    icon: 'pauseCircle',
  };
}

/** Por qué espera el motor: la primera entrada de la agenda que no está hecha (§5, regla 6). */
function waitingText(agenda: readonly AgendaItem[]): string {
  if (agenda.length === 0) {
    return 'La agenda no tiene entradas: las búsquedas nuevas llegan con un PR de la agenda, que fusiona el propietario.';
  }
  const first = agenda.find((item) => item.state !== 'done');
  if (first === undefined) {
    return 'Todas las entradas de la agenda tienen su búsqueda hecha: las nuevas llegan con un PR de la agenda, que fusiona el propietario.';
  }
  if (first.reason === null) {
    return `La entrada «${first.name}» es la siguiente.`;
  }
  return `La entrada «${first.name}» espera: ${AGENDA_REASON_NAMES[first.reason]}.`;
}

// --- El avance y el pronóstico (§4) ---

/** Las fases de cada serie, en su orden: las etapas que evalúan candidatas y su validación. */
const SERIES_STEPS = ['random', 'evolutionary', 'optuna', 'validation'] as const;

/**
 * El avance de una búsqueda (§4): lo evaluado y el presupuesto de todas sus series, y lo que falta
 * de las que todavía evalúan candidatas. Una serie deja de evaluar al empezar su validación, una
 * fase de una serie posterior o el resumen: como el motor no evalúa dos veces la misma candidata,
 * su presupuesto es un techo, y lo que no llegó a evaluar ya no falta.
 */
export function engineProgress(search: NoteSearch): {
  readonly evaluated: number;
  readonly budget: number;
  readonly remaining: number;
} {
  const roles = search.series.map((item) => item.role);
  const done = new Set<Role>();
  for (const phase of search.phases) {
    if (phase.role === null) {
      if (phase.phase === 'summary' || phase.phase === 'replay' || phase.phase === 'confirmation') {
        roles.forEach((role) => done.add(role));
      }
      continue;
    }
    // El contrato de la nota no deja una fase de una serie que no es de la búsqueda.
    const position = Math.max(0, roles.indexOf(phase.role));
    roles.slice(0, position).forEach((role) => done.add(role));
    if (phase.phase === 'validation') {
      done.add(phase.role);
    }
  }
  let evaluated = 0;
  let budget = 0;
  let remaining = 0;
  for (const item of search.series) {
    evaluated += item.candidates_evaluated;
    budget += item.budget;
    if (!done.has(item.role)) {
      remaining += Math.max(0, item.budget - item.candidates_evaluated);
    }
  }
  return { evaluated, budget, remaining };
}

/**
 * El pronóstico de las candidatas (§4): sin ritmo medido, ninguno; sin candidatas por evaluar,
 * hecho; y si no, el final al ritmo medio de las últimas horas desde la hora de la nota, que llega
 * si no pasa del tope, la hora de inicio más 48 horas, o no llega.
 */
export type EngineForecast =
  | { readonly kind: 'capped'; readonly capAtUtc: string }
  | { readonly kind: 'done' }
  | { readonly kind: 'no_rate' }
  | { readonly kind: 'in_time'; readonly finishAtUtc: string; readonly capAtUtc: string }
  | { readonly kind: 'late'; readonly finishAtUtc: string; readonly capAtUtc: string };

export function engineForecast(note: Note & { readonly search: NoteSearch }): EngineForecast {
  const capMs = Date.parse(note.search.started_at_utc) + SEARCH_CAP_MS;
  // Un resumen que empieza después del tope puede ser el de una búsqueda cortada por él, que el motor
  // resume interrumpida, o el de una que ya tenía sus series terminadas y resume completa (ADR-0023
  // §14, precisión del PR 4d3a): la nota no lleva el resultado, así que la frase no lo decide.
  const summary = note.search.phases.find((item) => item.phase === 'summary');
  if (summary !== undefined && Date.parse(summary.started_at_utc) > capMs) {
    return { kind: 'capped', capAtUtc: new Date(capMs).toISOString() };
  }
  const { remaining } = engineProgress(note.search);
  if (remaining === 0) {
    return { kind: 'done' };
  }
  if (note.candidates_per_hour === 0) {
    return { kind: 'no_rate' };
  }
  const finishMs =
    Date.parse(note.written_at_utc) + Math.ceil((remaining * HOUR_MS) / note.candidates_per_hour);
  const times = {
    finishAtUtc: new Date(finishMs).toISOString(),
    capAtUtc: new Date(capMs).toISOString(),
  };
  return finishMs <= capMs ? { kind: 'in_time', ...times } : { kind: 'late', ...times };
}

/** El pronóstico en palabras, siempre como una estimación (§4). */
export function forecastText(forecast: EngineForecast): string {
  switch (forecast.kind) {
    case 'capped':
      return `Su resumen empezó después del tope de 48 horas, el ${formatUtc(forecast.capAtUtc)}: el motor resume lo que llegó a evaluar, interrumpida si no había terminado sus series. Su resultado lo dice su resumen, en Búsquedas del motor; si allí sale «En curso», vuelve a abrir la página.`;
    case 'done':
      return 'Ya no le quedan candidatas por evaluar: el pronóstico no cubre lo que queda de la búsqueda.';
    case 'no_rate':
      return 'Todavía no hay un ritmo medido, así que no doy un final.';
    case 'in_time':
      return `A este ritmo, las candidatas terminarían hacia el ${formatUtc(forecast.finishAtUtc)}, sin pasar del tope del ${formatUtc(forecast.capAtUtc)}.`;
    case 'late':
      return `A este ritmo no llega: el tope es el ${formatUtc(forecast.capAtUtc)}, y la búsqueda quedará interrumpida, con su resumen.`;
  }
}

// --- El camino de las fases (§1, punto 2) ---

/** Un paso del camino: hecho, el actual o pendiente, con la hora en que empezó si empezó. */
export interface PathStep {
  readonly phase: Phase;
  readonly role: Role | null;
  readonly state: 'done' | 'current' | 'pending';
  readonly started_at_utc: string | null;
}

/**
 * El camino de una búsqueda: el registro, los datos y el estudio; las etapas y la validación de cada
 * serie, en el orden de sus series; y el resumen y la repetición de las finalistas. La fase actual
 * es la última que empezó; las demás que empezaron están hechas, y las que no, pendientes.
 *
 * La nota no dice si una búsqueda se confirmará en ticks (ADR-0033 §1): la confirmación entra en el
 * camino cuando empieza, en lugar de la repetición si la repetición no empezó, como en una búsqueda
 * del oro en velas desde el PR 4 de ADR-0033 §9, o después de ella, como en una resumida antes de ese
 * PR, que ya repitió en velas (ADR-0033 §8).
 */
export function phasePath(search: NoteSearch): readonly PathStep[] {
  const started = (phase: Phase) => search.phases.some((item) => item.phase === phase);
  const confirming = started('confirmation');
  const expected: { phase: Phase; role: Role | null }[] = [
    { phase: 'registration', role: null },
    { phase: 'data', role: null },
    { phase: 'study', role: null },
    ...search.series.flatMap((item) => SERIES_STEPS.map((phase) => ({ phase, role: item.role }))),
    { phase: 'summary', role: null },
    ...(confirming && !started('replay') ? [] : [{ phase: 'replay' as const, role: null }]),
    ...(confirming ? [{ phase: 'confirmation' as const, role: null }] : []),
  ];
  const current = search.phases.at(-1);
  return expected.map((step) => {
    const started = search.phases.find(
      (item) => item.phase === step.phase && item.role === step.role,
    );
    return {
      ...step,
      state: started === undefined ? 'pending' : started === current ? 'current' : 'done',
      started_at_utc: started?.started_at_utc ?? null,
    };
  });
}

// --- La cola de la agenda (§1, punto 5) ---

export const AGENDA_STATE_NAMES: Readonly<Record<AgendaItem['state'], string>> = {
  running: 'Corriendo',
  next: 'La siguiente',
  waiting: 'Esperando',
  done: 'Hecha',
};

const lower = (text: string) => `${text.charAt(0).toLowerCase()}${text.slice(1)}`;

/**
 * Por qué espera una entrada, en palabras: su turno, sus datos, otra versión del motor, el rechazo
 * de la API con su motivo (contratos de dominio, «Mensajes de la API») o el error que la paró.
 */
export const AGENDA_REASON_NAMES: Readonly<Record<NonNullable<AgendaItem['reason']>, string>> = {
  queued: 'espera su turno',
  not_enough_data: 'los datos publicados todavía no cubren su período',
  other_engine_commit: 'su búsqueda sigue en curso con otra versión del motor',
  datasets_not_covered:
    'la API la rechazó porque sus datos no están publicados y verificados en todo su período, o tienen un hueco',
  sequence_mismatch: 'la API la rechazó porque una de sus series no tiene los datos que pide',
  sequence_unknown: 'la API la rechazó porque pide una secuencia que no conoce',
  too_many_datasets: 'la API la rechazó porque pide más de 10 000 datasets',
  ...(Object.fromEntries(
    Object.entries(ENGINE_ERROR_NAMES).map(([code, name]) => [code, `se paró: ${lower(name)}`]),
  ) as Record<keyof typeof ENGINE_ERROR_NAMES, string>),
};
