import type { DataDatasetsPage } from '@buoh/contracts';
import { DATA_DATASETS_PAGE_SIZE } from './respuesta';

/**
 * Las páginas de una secuencia en la sección Datos (concepto de interfaz §14; ADR-0032 §2): si su
 * tarjeta está abierta, las páginas de 20 que se leyeron, cada una con su hora de lectura, la que se
 * ve y la que se está pidiendo, con su fallo si no llegó. Las leídas se guardan mientras la página
 * sigue abierta, así que volver a una no pide nada. Funciones puras: `DatosReal` guarda el estado y
 * pide a la API; cada una dice qué página pedir, o `null`.
 */
export interface DatasetsPageRead {
  readonly page: DataDatasetsPage;
  readonly readAtUtc: string;
}

export interface SequencePages {
  readonly open: boolean;
  /** Las leídas, por su número. */
  readonly read: ReadonlyMap<number, DatasetsPageRead>;
  /** El número de la que se ve, o `null` antes de la primera. */
  readonly shown: number | null;
  /** El número de la que se pide, o `null` si no hay ninguna en camino. */
  readonly loading: number | null;
  /** El fallo de la última que se pidió, con su texto fijo. */
  readonly error: { readonly message: string; readonly unauthenticated: boolean } | null;
}

/** Lo que cambia y qué página pedir, o `null` si no hay que pedir ninguna. */
export interface PagesStep {
  readonly state: SequencePages;
  readonly request: number | null;
}

/** Una secuencia cerrada, sin páginas leídas. */
export const CLOSED: SequencePages = {
  open: false,
  read: new Map(),
  shown: null,
  loading: null,
  error: null,
};

/** La página que se ve, o `null` antes de la primera. */
export function shownPage(state: SequencePages): DatasetsPageRead | null {
  return state.shown === null ? null : (state.read.get(state.shown) ?? null);
}

/**
 * Va a la página `page`: si ya se leyó, sin pedir nada; si no, queda pidiéndola. Mientras se pide
 * otra, nada cambia, para que la respuesta que llega sea de la última que se pidió.
 */
export function goToPage(state: SequencePages, page: number): PagesStep {
  if (state.loading !== null) {
    return { state, request: null };
  }
  if (state.read.has(page)) {
    return { state: { ...state, shown: page, error: null }, request: null };
  }
  return { state: { ...state, loading: page, error: null }, request: page };
}

/**
 * Abre o cierra la tarjeta. Al abrirla por primera vez pide su página 1; al volver a abrirla, se ve
 * la que se veía, o se vuelve a pedir la 1 si la primera no llegó.
 */
export function toggleSequence(state: SequencePages): PagesStep {
  if (state.open) {
    return { state: { ...state, open: false }, request: null };
  }
  const opened = { ...state, open: true };
  return state.shown === null ? goToPage(opened, 1) : { state: opened, request: null };
}

/**
 * Llegó la página que se pidió como `requested`: se guarda con su número, que puede ser otro si la
 * pedida pasaba de la última y se pidió la última (`loadPageOrLast`), y se ve. Solo cuenta si se
 * estaba pidiendo esa.
 */
export function pageReceived(
  state: SequencePages,
  requested: number,
  page: DataDatasetsPage,
  readAtUtc: string,
): SequencePages {
  if (state.loading !== requested) {
    return state;
  }
  return {
    ...state,
    read: new Map(state.read).set(page.page, { page, readAtUtc }),
    shown: page.page,
    loading: null,
    error: null,
  };
}

/** No llegó la página que se pidió: se sigue viendo la que se veía, con el fallo. */
export function pageFailed(
  state: SequencePages,
  requested: number,
  message: string,
  unauthenticated: boolean,
): SequencePages {
  return state.loading === requested
    ? { ...state, loading: null, error: { message, unauthenticated } }
    : state;
}

/**
 * Debajo de la tabla, cuál es la página: su número, cuántas hay, qué puestos de la lista tiene, del
 * más nuevo al más viejo, y cuándo se leyó. Una página vacía, que solo llega si la secuencia perdió
 * datasets entre dos lecturas, lo dice.
 */
export function pageNote(read: DatasetsPageRead, formatUtc: (iso: string) => string): string {
  const { page, readAtUtc } = read;
  const from = (page.page - 1) * DATA_DATASETS_PAGE_SIZE + 1;
  const to = from + page.datasets.length - 1;
  const which =
    page.datasets.length === 0
      ? 'sin datasets'
      : `del ${String(from)} al ${String(to)} de ${String(page.dataset_count)}`;
  return `Página ${String(page.page)} de ${String(page.page_count)}: ${which}, del más nuevo al más viejo. Leída el ${formatUtc(readAtUtc)}.`;
}
