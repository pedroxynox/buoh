/**
 * Las repeticiones de cada búsqueda en el Laboratorio y la ventana flotante (ADR-0032 §3 y §5;
 * concepto de interfaz §16 y §17): los números de las páginas, el clic fuera de la ventana, y la
 * tarjeta con una fila cerrada por búsqueda con resumen, que al abrirla muestra sus finalistas y su
 * página de repeticiones. `apps/web` prueba sin DOM, así que abrir y cerrar se prueba en sus pasos
 * puros y en el marcado de cada estado.
 */
import { readFileSync } from 'node:fs';

import type { LaboratorySearchBacktests, LaboratorySearches } from '@buoh/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { pageItems, Paginas } from '../src/components/Paginas';
import {
  loadPageOrLast,
  RepeticionesView,
  searchFoldId,
  summarizedSearches,
} from '../src/components/laboratorio/Repeticiones';
import { isBackdropClick, Ventana } from '../src/components/Ventana';

const FIXTURE = JSON.parse(
  readFileSync(
    new URL('../../../packages/contracts/test/fixtures/research-contracts.json', import.meta.url),
    'utf8',
  ),
) as { spec: { market: unknown; windows: unknown } };

const SEARCH_ID = `sha256:${'9'.repeat(64)}`;
const OTHER_ID = `sha256:${'7'.repeat(64)}`;
const READ_AT = '2026-11-24T13:00:00.000Z';
const ENTRY = {
  search_id: SEARCH_ID,
  registered_at_utc: '2026-11-23T00:59:00.000Z',
  market: FIXTURE.spec.market,
  windows: FIXTURE.spec.windows,
  summary: {
    summary_id: `sha256:${'5'.repeat(64)}`,
    summarized_at_utc: '2026-11-24T20:31:00.000Z',
    outcome: 'completed',
    finalists: 1,
  },
};
const UNSUMMARIZED = { ...ENTRY, search_id: OTHER_ID, summary: null };
const SEARCHES = {
  searches: [ENTRY, UNSUMMARIZED],
  truncated: false,
} as unknown as LaboratorySearches;

describe('los números de las páginas (ADR-0032 §2 y §5)', () => {
  it('todos con 7 o menos; con más, la primera, la última y las de al lado de la actual', () => {
    expect(pageItems(1, 1)).toEqual([1]);
    expect(pageItems(3, 7)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(pageItems(1, 30)).toEqual([1, 2, 'gap', 30]);
    expect(pageItems(15, 30)).toEqual([1, 'gap', 14, 15, 16, 'gap', 30]);
    expect(pageItems(30, 30)).toEqual([1, 'gap', 29, 30]);
    // Un solo número que falta se muestra en lugar del hueco.
    expect(pageItems(4, 30)).toEqual([1, 2, 3, 4, 5, 'gap', 30]);
    expect(pageItems(27, 30)).toEqual([1, 'gap', 26, 27, 28, 29, 30]);
    // Una actual fuera de la lista no añade nada.
    expect(pageItems(40, 30)).toEqual([1, 'gap', 30]);
  });

  it('una sola página no lleva botones; con varias, la actual va marcada y los extremos se deshabilitan', () => {
    expect(renderToStaticMarkup(<Paginas label="Páginas" current={1} count={1} />)).toBe('');
    const first = renderToStaticMarkup(<Paginas label="Páginas" current={1} count={3} />);
    expect(first).toContain('aria-label="Páginas"');
    // Desactivados con aria-disabled, que no quita el foco al botón pulsado.
    expect(first).toMatch(/<button[^>]*aria-disabled="true"[^>]*>Anterior<\/button>/u);
    expect(first).toMatch(/<button[^>]*aria-disabled="false"[^>]*>Siguiente<\/button>/u);
    expect(first).not.toContain('disabled=""');
    expect(first.match(/aria-current="page"/gu)).toHaveLength(1);
    const last = renderToStaticMarkup(<Paginas label="Páginas" current={3} count={3} />);
    expect(last).toMatch(/aria-disabled="true"[^>]*>Siguiente/u);
    expect(renderToStaticMarkup(<Paginas label="Páginas" current={15} count={30} />)).toContain(
      '…',
    );
  });
});

describe('la ventana flotante (ADR-0032 §3)', () => {
  it('un clic es de fuera solo si empieza y termina en la propia ventana, no en su panel', () => {
    const dialog = {} as EventTarget;
    const panel = {} as EventTarget;
    expect(isBackdropClick(dialog, dialog, dialog)).toBe(true);
    expect(isBackdropClick(panel, panel, dialog)).toBe(false);
    // Un arrastre que empieza dentro, como al seleccionar un identificador, y suelta fuera.
    expect(isBackdropClick(panel, dialog, dialog)).toBe(false);
    expect(isBackdropClick(dialog, panel, dialog)).toBe(false);
    expect(isBackdropClick(null, dialog, dialog)).toBe(false);
  });

  it('cerrada no existe; abierta es una dialog con su título, su ✕ con texto y el contenido', () => {
    const close = () => undefined;
    expect(
      renderToStaticMarkup(
        <Ventana open={false} title="Detalle" onClose={close}>
          <p>Contenido</p>
        </Ventana>,
      ),
    ).toBe('');
    const html = renderToStaticMarkup(
      <Ventana open title="Detalle" onClose={close}>
        <p>Contenido</p>
      </Ventana>,
    );
    expect(html).toMatch(/^<dialog class="w-dialog" aria-labelledby="([^"]+)">/u);
    const labelledBy = /aria-labelledby="([^"]+)"/u.exec(html)?.[1];
    expect(html).toContain(`<h2 id="${String(labelledBy)}" class="w-dialog__title">Detalle</h2>`);
    expect(html).toContain('<span aria-hidden="true">✕</span>');
    expect(html).toContain('Cerrar la ventana');
    expect(html).toContain('<p>Contenido</p>');
  });
});

describe('las repeticiones y las finalistas de cada búsqueda (ADR-0032 §5)', () => {
  const render = (openId: string | null) =>
    renderToStaticMarkup(
      <RepeticionesView
        searches={{ kind: 'ready', data: SEARCHES, readAtUtc: READ_AT }}
        openId={openId}
        finalists={{ kind: 'loading', searchId: SEARCH_ID }}
        backtests={{ kind: 'loading', page: 1 }}
      />,
    );

  it('una fila por búsqueda con resumen, las únicas con finalistas', () => {
    expect(summarizedSearches(SEARCHES.searches).map((item) => item.search_id)).toEqual([
      SEARCH_ID,
    ]);
    const html = render(null);
    expect(html.match(/class="w-fold"/gu)).toHaveLength(1);
    expect(html).toContain('Oro (frxXAUUSD) · ticks de buoh · registrada el 23 nov 2026');
    expect(html).toContain('Terminó con 1 finalista medida en validación.');
  });

  it('cerrada no muestra nada de dentro; abierta, la tarjeta de sus finalistas y su página', () => {
    const closed = render(null);
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).toContain(`aria-controls="${searchFoldId(SEARCH_ID)}"`);
    expect(closed).toContain(`id="${searchFoldId(SEARCH_ID)}" hidden=""`);
    expect(closed).not.toContain('Las 5 finalistas con menor caída');
    expect(closed).not.toContain('Cargando la página');
    const open = render(SEARCH_ID);
    expect(open).toContain('aria-expanded="true"');
    expect(open).toContain('Las 5 finalistas con menor caída</h4>');
    expect(open).toContain('<h4>Sus repeticiones</h4>');
    expect(open).toContain('Cargando las finalistas…');
    expect(open).toContain('Cargando la página 1 de las repeticiones…');
    expect(open).not.toMatch(/<input|<form|Aprobar|Rechazar/u);
  });

  it('una página después de la última pide la última; las demás, una vez', async () => {
    const asked: number[] = [];
    const load = (searchId: string, page: number) => {
      asked.push(page);
      return Promise.resolve({
        search_id: searchId,
        page,
        page_count: 3,
        backtest_count: 25,
        backtests: [],
      } as unknown as LaboratorySearchBacktests);
    };
    expect(await loadPageOrLast(load, SEARCH_ID, 5)).toMatchObject({ page: 3 });
    expect(asked).toEqual([5, 3]);
    asked.length = 0;
    expect(await loadPageOrLast(load, SEARCH_ID, 2)).toMatchObject({ page: 2 });
    expect(asked).toEqual([2]);
  });

  it('con la lista de búsquedas cortada, dice que las más viejas no tienen fila', () => {
    const html = renderToStaticMarkup(
      <RepeticionesView
        searches={{ kind: 'ready', data: { ...SEARCHES, truncated: true }, readAtUtc: READ_AT }}
        openId={null}
        finalists={{ kind: 'none' }}
        backtests={{ kind: 'none' }}
      />,
    );
    expect(html).toContain(
      'Son las de las 100 búsquedas más recientes: las más viejas no tienen fila.',
    );
    expect(render(null)).not.toContain('las más viejas no tienen fila');
  });

  it('cargando, error y sin búsquedas con resumen', () => {
    const base = {
      openId: null,
      finalists: { kind: 'none' },
      backtests: { kind: 'none' },
    } as const;
    expect(
      renderToStaticMarkup(<RepeticionesView {...base} searches={{ kind: 'loading' }} />),
    ).toContain('Cargando las búsquedas…');
    const failed = renderToStaticMarkup(
      <RepeticionesView
        {...base}
        searches={{ kind: 'error', message: 'Tu sesión no es válida.', unauthenticated: true }}
      />,
    );
    expect(failed).toContain('No se pudieron cargar las búsquedas');
    expect(failed).toContain('href="/acceso"');
    expect(
      renderToStaticMarkup(
        <RepeticionesView
          {...base}
          searches={{
            kind: 'ready',
            data: { searches: [UNSUMMARIZED], truncated: false } as unknown as LaboratorySearches,
            readAtUtc: READ_AT,
          }}
        />,
      ),
    ).toContain('Todavía no hay búsquedas con resumen');
  });
});
