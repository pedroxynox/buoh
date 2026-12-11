/**
 * La lectura del motor de investigación que se actualiza sola (ADR-0027 §1, punto 4, y §6; PR 3a de
 * su §9): `GET /api/v1/laboratorio/motor` al abrir el Laboratorio y otra vez cada 30 segundos
 * después de terminar la anterior, solo con la pestaña a la vista, como la salud de los datos
 * (`salud/store.ts`) y Mercados. Las lecturas van sin el token CSRF, así que no renuevan la
 * inactividad de la sesión (ADR-0019 §2): con la página abierta sin tocarla, la sesión se cierra a
 * la hora, y entonces deja de pedir hasta que la página se vuelve a abrir. Solo lo importan
 * componentes de `out-api` (`F2-UI-001`).
 */
import { useSyncExternalStore } from 'react';
import type { LaboratoryEngine } from '@buoh/contracts';
import { api, ApiCallError, type ApiFailure } from '../auth/api';

/** Cada cuánto se vuelve a leer: el motor escribe una nota cada minuto (ADR-0027 §6). */
export const ENGINE_REFRESH_MS = 30_000;

/**
 * Lo que se sabe del motor: leyendo; un fallo sin ninguna respuesta buena, o sin sesión; o la última
 * respuesta buena, con la hora del navegador en que llegó, la de la última lectura y, si esa falló,
 * su fallo, que no borra la respuesta.
 */
export type EngineReadState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly failure: ApiFailure }
  | {
      readonly kind: 'ready';
      readonly data: LaboratoryEngine;
      readonly receivedAtMs: number;
      readonly checkedAtMs: number;
      readonly refreshFailure: ApiFailure | null;
    };

export const ENGINE_LOADING: EngineReadState = { kind: 'loading' };

export interface EngineStoreDeps {
  readonly fetchEngine: () => Promise<LaboratoryEngine>;
  /** Milisegundos de pared del navegador. */
  readonly now: () => number;
  readonly setTimer: (callback: () => void, ms: number) => number;
  readonly clearTimer: (handle: number) => void;
  /** Si la pestaña está a la vista. */
  readonly visible: () => boolean;
  /** Avisa cuando la pestaña vuelve a estar a la vista; devuelve cómo dejar de avisar. */
  readonly watchVisibility: (listener: () => void) => () => void;
}

export interface EngineStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly snapshot: () => EngineReadState;
}

/**
 * El estado de la lectura y sus suscriptores. Lee al llegar el primero, cada `ENGINE_REFRESH_MS`
 * después de terminar la lectura anterior y al volver a la pestaña; con ella oculta, sin
 * suscriptores o sin sesión, no lee. Un fallo después de una respuesta buena la conserva y lo anota;
 * sin sesión, la quita y deja de pedir hasta la próxima suscripción, al volver a abrir la página.
 */
export function createEngineStore(deps: EngineStoreDeps): EngineStore {
  let state: EngineReadState = ENGINE_LOADING;
  const listeners = new Set<() => void>();
  let timer: number | null = null;
  let fetching = false;
  let stopped = false;
  let stopWatching: (() => void) | null = null;

  function publish(next: EngineReadState) {
    state = next;
    for (const listener of listeners) {
      listener();
    }
  }

  function schedule() {
    if (listeners.size === 0 || timer !== null || stopped) {
      return;
    }
    timer = deps.setTimer(() => {
      timer = null;
      if (deps.visible()) {
        void refresh();
      }
    }, ENGINE_REFRESH_MS);
  }

  async function refresh() {
    if (fetching || stopped) {
      return;
    }
    fetching = true;
    try {
      const data = await deps.fetchEngine();
      const now = deps.now();
      publish({ kind: 'ready', data, receivedAtMs: now, checkedAtMs: now, refreshFailure: null });
    } catch (caught) {
      const failure: ApiFailure =
        caught instanceof ApiCallError ? caught.failure : { code: 'unexpected' };
      if (failure.code === 'unauthenticated') {
        stopped = true;
      }
      publish(
        state.kind === 'ready' && failure.code !== 'unauthenticated'
          ? { ...state, checkedAtMs: deps.now(), refreshFailure: failure }
          : { kind: 'failed', failure },
      );
    } finally {
      fetching = false;
      schedule();
    }
  }

  function onVisible() {
    // Al volver a la pestaña, lee en el acto si no hay una lectura en curso ni otra programada.
    if (!fetching && timer === null) {
      void refresh();
    }
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) {
        stopped = false;
        stopWatching = deps.watchVisibility(onVisible);
        if (deps.visible()) {
          void refresh();
        }
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) {
          return;
        }
        if (timer !== null) {
          deps.clearTimer(timer);
          timer = null;
        }
        stopWatching?.();
        stopWatching = null;
      };
    },
    snapshot: () => state,
  };
}

let shared: EngineStore | null = null;

/** El almacén del navegador, creado al primer uso: en la exportación estática no se crea. */
function sharedStore(): EngineStore {
  shared ??= createEngineStore({
    fetchEngine: api.laboratoryEngine,
    now: () => Date.now(),
    setTimer: (callback, ms) => window.setTimeout(callback, ms),
    clearTimer: (handle) => {
      window.clearTimeout(handle);
    },
    visible: () => document.visibilityState === 'visible',
    watchVisibility: (listener) => {
      const onChange = () => {
        if (document.visibilityState === 'visible') {
          listener();
        }
      };
      document.addEventListener('visibilitychange', onChange);
      return () => {
        document.removeEventListener('visibilitychange', onChange);
      };
    },
  });
  return shared;
}

// Funciones estables: con otras en cada render, React volvería a suscribirse cada vez.
const subscribeShared = (listener: () => void) => sharedStore().subscribe(listener);
const snapshotShared = () => sharedStore().snapshot();
const serverSnapshot = () => ENGINE_LOADING;

/** El motor para el Laboratorio de `out-api`. En la exportación estática, leyendo. */
export function useLaboratoryEngine(): EngineReadState {
  return useSyncExternalStore(subscribeShared, snapshotShared, serverSnapshot);
}

/**
 * La búsqueda en curso de una lectura: la de la nota o la del estado de cada hora, `null` sin
 * búsqueda o sin un documento válido, y `undefined` sin ninguna respuesta buena.
 */
export function currentSearchId(state: EngineReadState): string | null | undefined {
  if (state.kind !== 'ready') {
    return undefined;
  }
  const { latest } = state.data;
  const document = latest === null ? null : latest.source === 'note' ? latest.note : latest.status;
  return document?.search?.search_id ?? null;
}

/**
 * La búsqueda en curso que dice el motor, para el resultado de cada búsqueda en palabras (ADR-0027
 * §1, punto 8): la de lo más nuevo que entrega la API, si es una nota o un estado válidos; `null` si
 * no tiene ninguna; y `undefined` sin una respuesta buena, sin nota ni estado o con uno que no vale. A diferencia de
 * `currentSearchId`, un motor que no se puede leer no dice que no tenga búsqueda.
 */
export function knownSearchId(state: EngineReadState): string | null | undefined {
  if (state.kind !== 'ready') {
    return undefined;
  }
  const { latest } = state.data;
  const document = latest === null ? null : latest.source === 'note' ? latest.note : latest.status;
  return document === null ? undefined : (document.search?.search_id ?? null);
}

/**
 * Cuántas veces cambió la búsqueda en curso desde la primera respuesta (ADR-0027 §6): las búsquedas
 * y los informes se vuelven a pedir cada vez que cambia, no al llegar la primera, porque ya se
 * pidieron al abrir la página. Sin respuesta (`undefined`), no cambia nada.
 */
export function nextSearchGeneration(
  previous: { readonly id: string | null | undefined; readonly generation: number },
  id: string | null | undefined,
): { readonly id: string | null | undefined; readonly generation: number } {
  if (id === undefined || id === previous.id) {
    return previous;
  }
  return {
    id,
    generation: previous.id === undefined ? previous.generation : previous.generation + 1,
  };
}

/** Hace cuánto llegó la última respuesta, en segundos, minutos y horas, en la hora del navegador. */
export function receivedAgoText(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  if (seconds < 60) {
    return `${String(seconds)} s`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    const rest = seconds % 60;
    return rest === 0 ? `${String(minutes)} min` : `${String(minutes)} min ${String(rest)} s`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${String(hours)} h` : `${String(hours)} h ${String(rest)} min`;
}
