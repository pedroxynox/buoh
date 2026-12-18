/**
 * La lectura de Mercados con datos reales (concepto de interfaz §11): el gráfico de R_100 o del oro
 * en la ventana elegida, `GET /api/v1/datos/grafico?hours=<n>&symbol=<s>`, y el catálogo de Deriv, `GET
 * /api/v2/datos/catalogo` (ADR-0019 §8), que solo se pide con su tarjeta abierta (ADR-0032 §1).
 * Como la salud, las lecturas van sin el token CSRF, así que no
 * renuevan la inactividad de la sesión (ADR-0019 §2), y con la pestaña oculta no lee. Solo lo importan
 * componentes de `out-api` (`F2-UI-001`).
 */
import { useSyncExternalStore } from 'react';
import type { DataCatalog, DataChart, DataChartSymbol } from '@buoh/contracts';
import { api, ApiCallError, type ApiFailure } from '../auth/api';

/** Los símbolos del gráfico, en el orden en que se eligen (`DATA_CHART_SYMBOLS`). */
export const CHART_SYMBOLS = ['R_100', 'frxXAUUSD'] as const satisfies readonly DataChartSymbol[];

/** El símbolo al abrir la página. */
export const DEFAULT_SYMBOL: DataChartSymbol = 'R_100';

/** Las ventanas que se pueden elegir, en horas. */
export type ChartHours = 1 | 6 | 12 | 24;

/**
 * Las ventanas de cada símbolo: la más larga es la del símbolo en los contratos
 * (`DATA_CHART_SYMBOL_MAX_HOURS`), 24 horas en R_100 y 12 en el oro.
 */
export const CHART_HOURS: Readonly<Record<DataChartSymbol, readonly ChartHours[]>> = {
  R_100: [1, 6, 24],
  frxXAUUSD: [1, 6, 12],
};

/** La ventana al abrir la página. */
export const DEFAULT_HOURS: ChartHours = 1;

/** La ventana de `symbol` al elegirlo: la de antes si la tiene, o si no su más larga. */
export function hoursFor(symbol: DataChartSymbol, hours: ChartHours): ChartHours {
  const options = CHART_HOURS[symbol];
  return options.includes(hours) ? hours : (options.at(-1) ?? DEFAULT_HOURS);
}

/**
 * Cada cuánto se vuelve a leer el gráfico, según la ventana: la respuesta de 1 hora de R_100 pesa
 * unos 32 KB, y la de 24, unos 0,8 MB, sin comprimir (evidencia de F2.4). Las 12 horas del oro traen
 * como mucho los ticks de las 24 de R_100.
 */
export const CHART_REFRESH_MS: Readonly<Record<ChartHours, number>> = {
  1: 60_000,
  6: 5 * 60_000,
  12: 5 * 60_000,
  24: 5 * 60_000,
};

/**
 * Cada cuánto se vuelve a leer el catálogo con su tarjeta abierta, que solo cambia cuando Deriv cambia
 * sus instrumentos.
 */
export const CATALOG_REFRESH_MS = 30 * 60_000;

/** Una lectura: cargando, fallida sin datos, o lista, con lo último que llegó. */
export type Load<T> =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly failure: ApiFailure }
  | {
      readonly kind: 'ready';
      readonly data: T;
      /** Cuándo llegó lo que se muestra, en milisegundos del navegador. */
      readonly receivedAtMs: number;
      /** Cuándo se intentó la última lectura, buena o fallida. */
      readonly checkedAtMs: number;
      /** El fallo de la última lectura, si falló después de una buena; si no, `null`. */
      readonly refreshFailure: ApiFailure | null;
    };

export const LOADING = { kind: 'loading' } as const;

export interface MercadosState {
  readonly symbol: DataChartSymbol;
  readonly hours: ChartHours;
  readonly chart: Load<DataChart>;
  readonly catalog: Load<DataCatalog>;
  /** Si la tarjeta del catálogo está abierta: cerrada, el catálogo no se pide (ADR-0032 §1). */
  readonly catalogOpen: boolean;
}

const INITIAL_STATE: MercadosState = {
  catalog: LOADING,
  catalogOpen: false,
  chart: LOADING,
  hours: DEFAULT_HOURS,
  symbol: DEFAULT_SYMBOL,
};

export interface MercadosStoreDeps {
  readonly fetchChart: (hours: ChartHours, symbol: DataChartSymbol) => Promise<DataChart>;
  readonly fetchCatalog: () => Promise<DataCatalog>;
  /** Milisegundos de pared del navegador. */
  readonly now: () => number;
  readonly setTimer: (callback: () => void, ms: number) => number;
  readonly clearTimer: (handle: number) => void;
  /** Si la pestaña está a la vista. */
  readonly visible: () => boolean;
  /** Avisa cuando la pestaña vuelve a estar a la vista; devuelve cómo dejar de avisar. */
  readonly watchVisibility: (listener: () => void) => () => void;
}

export interface MercadosStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly snapshot: () => MercadosState;
  /** Cambia la ventana: la de antes deja de mostrarse y se lee la nueva en el acto. */
  readonly setHours: (hours: ChartHours) => void;
  /**
   * Cambia el símbolo, con la misma ventana si la tiene, o si no con su más larga (`hoursFor`): el
   * gráfico de antes deja de mostrarse y se lee el nuevo en el acto.
   */
  readonly setSymbol: (symbol: DataChartSymbol) => void;
  /**
   * Abre o cierra la tarjeta del catálogo. Al abrirla, lo lee en el acto si nunca llegó, si falló, si
   * pasaron `CATALOG_REFRESH_MS` desde la última lectura buena o si después de ella llegó un gráfico
   * de R_100 de otro log.
   */
  readonly setCatalogOpen: (open: boolean) => void;
}

function failureOf(caught: unknown): ApiFailure {
  return caught instanceof ApiCallError ? caught.failure : { code: 'unexpected' };
}

/**
 * El estado y sus suscriptores. Al llegar el primero, la ventana vuelve a la de abrir la página, con
 * el catálogo cerrado, y lee el gráfico; después lo vuelve a leer `CHART_REFRESH_MS` después de
 * terminar cada lectura, y al volver a la pestaña; con ella oculta, o sin suscriptores, no lee. El
 * catálogo no se pide hasta que se abre su tarjeta (ADR-0032 §1). Abierta, se vuelve a leer con el
 * gráfico cuando pasaron `CATALOG_REFRESH_MS`, cuando falló o cuando el gráfico de R_100 llega de otro
 * log, como tras el corte semanal: el catálogo es el del log activo de R_100, y el oro cuenta sus logs
 * aparte; cerrada, no se lee. Un fallo después de una lectura buena la conserva y lo
 * anota, salvo sin sesión, que la quita, también la del catálogo. Una respuesta de una ventana o de un
 * símbolo que ya no está elegido no se muestra.
 */
export function createMercadosStore(deps: MercadosStoreDeps): MercadosStore {
  let state: MercadosState = INITIAL_STATE;
  const listeners = new Set<() => void>();
  let timer: number | null = null;
  /** La lectura del gráfico en curso, o 0 si no hay ninguna. */
  let reading = 0;
  let lastId = 0;
  let catalogReading = false;
  /**
   * Si un gráfico de R_100 llegó de otro log que el catálogo que se muestra: se vuelve a leer con la
   * tarjeta abierta, o al abrirla. Lo borra la lectura buena siguiente del catálogo.
   */
  let catalogStale = false;
  let stopWatching: (() => void) | null = null;

  function publish(next: MercadosState) {
    state = next;
    for (const listener of listeners) {
      listener();
    }
  }

  function afterFailure<T>(load: Load<T>, failure: ApiFailure): Load<T> {
    return load.kind === 'ready' && failure.code !== 'unauthenticated'
      ? { ...load, checkedAtMs: deps.now(), refreshFailure: failure }
      : { kind: 'failed', failure };
  }

  function schedule() {
    if (listeners.size === 0 || timer !== null || reading !== 0) {
      return;
    }
    timer = deps.setTimer(() => {
      timer = null;
      if (deps.visible()) {
        void refresh();
      }
    }, CHART_REFRESH_MS[state.hours]);
  }

  function catalogDue(): boolean {
    const { catalog } = state;
    if (!state.catalogOpen || catalogReading) {
      return false;
    }
    return (
      catalog.kind !== 'ready' ||
      catalog.refreshFailure !== null ||
      deps.now() - catalog.receivedAtMs >= CATALOG_REFRESH_MS ||
      catalogStale
    );
  }

  async function refreshCatalog() {
    catalogReading = true;
    try {
      const data = await deps.fetchCatalog();
      const now = deps.now();
      catalogStale = false;
      publish({
        ...state,
        catalog: { checkedAtMs: now, data, kind: 'ready', receivedAtMs: now, refreshFailure: null },
      });
    } catch (caught) {
      publish({ ...state, catalog: afterFailure(state.catalog, failureOf(caught)) });
    } finally {
      catalogReading = false;
    }
  }

  async function refresh() {
    if (reading !== 0) {
      return;
    }
    if (catalogDue()) {
      void refreshCatalog();
    }
    lastId += 1;
    const id = lastId;
    reading = id;
    const { hours, symbol } = state;
    try {
      const data = await deps.fetchChart(hours, symbol);
      if (reading === id) {
        const now = deps.now();
        publish({
          ...state,
          chart: { checkedAtMs: now, data, kind: 'ready', receivedAtMs: now, refreshFailure: null },
        });
        // El catálogo es el del log activo de R_100: si su gráfico ya es de otro log, se vuelve a leer
        // con la tarjeta abierta, o al abrirla.
        const { catalog } = state;
        if (data.symbol === 'R_100' && catalog.kind === 'ready' && catalog.data.log !== data.log) {
          catalogStale = true;
          if (state.catalogOpen && !catalogReading) {
            void refreshCatalog();
          }
        }
      }
    } catch (caught) {
      if (reading === id) {
        const failure = failureOf(caught);
        publish({
          ...state,
          chart: afterFailure(state.chart, failure),
          // Sin sesión no se muestra nada, tampoco el catálogo que llegó con ella.
          catalog: failure.code === 'unauthenticated' ? { failure, kind: 'failed' } : state.catalog,
        });
      }
    } finally {
      if (reading === id) {
        reading = 0;
        schedule();
      }
    }
  }

  function onVisible() {
    // Al volver a la pestaña, lee en el acto si no hay una lectura en curso ni otra programada.
    if (reading === 0 && timer === null) {
      void refresh();
    }
  }

  function choose(symbol: DataChartSymbol, hours: ChartHours) {
    if (timer !== null) {
      deps.clearTimer(timer);
      timer = null;
    }
    // La lectura del gráfico anterior, si sigue en curso, ya no se muestra.
    reading = 0;
    publish({ ...state, chart: LOADING, hours, symbol });
    if (listeners.size > 0 && deps.visible()) {
      void refresh();
    }
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) {
        // Al volver a la página sin recargar, se abre otra vez con R_100, la última hora y el catálogo
        // cerrado.
        if (state.hours !== DEFAULT_HOURS || state.symbol !== DEFAULT_SYMBOL) {
          reading = 0;
          state = { ...state, chart: LOADING, hours: DEFAULT_HOURS, symbol: DEFAULT_SYMBOL };
        }
        if (state.catalogOpen) {
          state = { ...state, catalogOpen: false };
        }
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
    setHours(hours) {
      if (hours !== state.hours && CHART_HOURS[state.symbol].includes(hours)) {
        choose(state.symbol, hours);
      }
    },
    setSymbol(symbol) {
      if (symbol !== state.symbol) {
        choose(symbol, hoursFor(symbol, state.hours));
      }
    },
    setCatalogOpen(open) {
      if (open === state.catalogOpen) {
        return;
      }
      publish({ ...state, catalogOpen: open });
      if (open && listeners.size > 0 && deps.visible() && catalogDue()) {
        void refreshCatalog();
      }
    },
  };
}

let shared: MercadosStore | null = null;

/** El almacén del navegador, creado al primer uso: en la exportación estática no se crea. */
function sharedStore(): MercadosStore {
  shared ??= createMercadosStore({
    fetchChart: api.dataChart,
    fetchCatalog: api.dataCatalog,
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
const serverSnapshot = () => INITIAL_STATE;
const setHoursShared = (hours: ChartHours) => {
  sharedStore().setHours(hours);
};
const setSymbolShared = (symbol: DataChartSymbol) => {
  sharedStore().setSymbol(symbol);
};
const setCatalogOpenShared = (open: boolean) => {
  sharedStore().setCatalogOpen(open);
};

/**
 * Mercados para un componente de `out-api`, y cómo cambiar la ventana y el símbolo y abrir o cerrar
 * el catálogo. En la exportación, leyendo.
 */
export function useMercados(): readonly [
  MercadosState,
  (hours: ChartHours) => void,
  (symbol: DataChartSymbol) => void,
  (open: boolean) => void,
] {
  return [
    useSyncExternalStore(subscribeShared, snapshotShared, serverSnapshot),
    setHoursShared,
    setSymbolShared,
    setCatalogOpenShared,
  ];
}
