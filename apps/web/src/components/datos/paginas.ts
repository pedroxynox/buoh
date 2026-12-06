import type { DataDataset, DataDatasetsSequence } from '@buoh/contracts';

/**
 * Las páginas de la lista de una secuencia en la sección Datos (concepto de interfaz §14; ADR-0019
 * §8): la primera, la de la lectura al abrir la página, y las que se pidieron después con
 * `GET /api/v2/datos/datasets?before=`, cada una con su hora de lectura, la que se ve y lo que pasa
 * con la siguiente. Las páginas leídas se guardan, así que volver a las más recientes no pide nada.
 * Funciones puras: `DatosReal` guarda el estado y pide a la API.
 */
export interface DatasetsPage {
  readonly group: DataDatasetsSequence;
  readonly readAtUtc: string;
}

/** Lo que pasa con la página siguiente: nada, leyendo, un fallo con su texto fijo, o no hay. */
export type NextPage =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string; readonly unauthenticated: boolean }
  | { readonly kind: 'end' };

export interface SequencePages {
  /** Nunca vacía: la primera es la de la lectura al abrir la página. */
  readonly pages: readonly DatasetsPage[];
  /** La que se ve, desde 0. */
  readonly current: number;
  readonly next: NextPage;
}

const IDLE: NextPage = { kind: 'idle' };

/** Las páginas de una secuencia recién leída: solo la primera. */
export function firstPage(group: DataDatasetsSequence, readAtUtc: string): SequencePages {
  return { pages: [{ group, readAtUtc }], current: 0, next: IDLE };
}

/** La página que se ve. */
export function currentPage(state: SequencePages): DatasetsPage {
  const page = state.pages[state.current];
  // `pages` nunca está vacía y `current` está dentro: otra cosa es un error de programación.
  if (page === undefined) {
    throw new RangeError('La página que se ve no existe.');
  }
  return page;
}

/** Si se puede ir a las más recientes: no en la primera, ni mientras se lee otra. */
export function canShowNewer(state: SequencePages): boolean {
  return state.current > 0 && state.next.kind !== 'loading';
}

/**
 * Si se puede ir a las más viejas: la que se ve está cortada, ya se leyó la siguiente o se puede
 * pedir, y no se está leyendo otra.
 */
export function canShowOlder(state: SequencePages): boolean {
  if (state.next.kind === 'loading') {
    return false;
  }
  if (state.current + 1 < state.pages.length) {
    return true;
  }
  return currentPage(state).group.truncated && state.next.kind !== 'end';
}

/** Va a la página anterior, la de los más recientes, sin pedir nada. */
export function showNewer(state: SequencePages): SequencePages {
  return canShowNewer(state) ? { ...state, current: state.current - 1, next: IDLE } : state;
}

/**
 * Va a la página siguiente: si ya se leyó, sin pedir nada (`before: null`); si no, queda leyendo,
 * con el dataset desde el que se pide, el último de la que se ve. Sin otra, nada cambia.
 */
export function showOlder(state: SequencePages): {
  readonly state: SequencePages;
  readonly before: DataDataset | null;
} {
  if (!canShowOlder(state)) {
    return { state, before: null };
  }
  if (state.current + 1 < state.pages.length) {
    return { state: { ...state, current: state.current + 1, next: IDLE }, before: null };
  }
  const datasets = currentPage(state).group.datasets;
  return {
    state: { ...state, next: { kind: 'loading' } },
    before: datasets[datasets.length - 1] ?? null,
  };
}

/**
 * Llegó la página siguiente, o ninguna (`null`): la API no tiene otros más viejos, y se dice así en
 * lugar de una página vacía. Solo cuenta si se estaba leyendo.
 */
export function olderReceived(
  state: SequencePages,
  group: DataDatasetsSequence | null,
  readAtUtc: string,
): SequencePages {
  if (state.next.kind !== 'loading') {
    return state;
  }
  if (group === null) {
    return { ...state, next: { kind: 'end' } };
  }
  return {
    pages: [...state.pages, { group, readAtUtc }],
    current: state.pages.length,
    next: IDLE,
  };
}

/** No llegó la página siguiente: se sigue viendo la misma, con el fallo. */
export function olderFailed(
  state: SequencePages,
  message: string,
  unauthenticated: boolean,
): SequencePages {
  return state.next.kind === 'loading'
    ? { ...state, next: { kind: 'error', message, unauthenticated } }
    : state;
}

/**
 * Debajo de la tabla, cuál es la página: su número y qué puestos de la lista tiene, del más nuevo
 * al más viejo, si hay otros más viejos y, desde la segunda, cuándo se leyó. Una lista entera en una
 * página no dice nada.
 */
export function pageNote(state: SequencePages, formatUtc: (iso: string) => string): string {
  const { group, readAtUtc } = currentPage(state);
  const single = state.pages.length === 1 && !group.truncated;
  if (single) {
    return '';
  }
  const before = state.pages
    .slice(0, state.current)
    .reduce((sum, page) => sum + page.group.datasets.length, 0);
  const from = before + 1;
  const to = before + group.datasets.length;
  const which = state.current === 0 ? ', los más recientes' : '';
  const more =
    group.truncated && state.next.kind !== 'end'
      ? ' Hay otros más viejos.'
      : ' No hay otros más viejos.';
  const read = state.current === 0 ? '' : ` Leída el ${formatUtc(readAtUtc)}.`;
  return `Página ${String(state.current + 1)}: del ${String(from)} al ${String(to)}${which}.${more}${read}`;
}
