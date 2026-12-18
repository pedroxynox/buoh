/**
 * Pide la página `page` de una lista con `load` y, si pasa de la última, como una pedida con una
 * lista de antes, pide la última (ADR-0032 §2, que §5 aplica a las repeticiones).
 */
export async function loadPageOrLast<
  T extends { readonly page: number; readonly page_count: number },
>(load: (id: string, page: number) => Promise<T>, id: string, page: number): Promise<T> {
  const found = await load(id, page);
  return found.page > found.page_count ? load(id, found.page_count) : found;
}

/** Un número de página que se muestra, o un hueco entre dos que no son seguidos. */
export type PageItem = number | 'gap';

/**
 * Los números que se muestran debajo de una lista de `count` páginas con `current` a la vista
 * (ADR-0032 §2 y §5): todos si son 7 o menos; si son más, la primera, la última y las de al lado de
 * la actual, con un hueco donde faltan otras. Una página actual fuera de la lista no añade nada.
 */
export function pageItems(current: number, count: number): readonly PageItem[] {
  if (count <= 7) {
    return Array.from({ length: Math.max(count, 0) }, (_, index) => index + 1);
  }
  const shown = new Set([1, count, current - 1, current, current + 1]);
  const pages = [...shown].filter((page) => page >= 1 && page <= count).sort((a, b) => a - b);
  const items: PageItem[] = [];
  pages.forEach((page, index) => {
    const before = pages[index - 1];
    if (before !== undefined && page - before > 1) {
      // Un solo número que falta se muestra, en lugar de un hueco que ocupa lo mismo.
      items.push(page - before === 2 ? before + 1 : 'gap');
    }
    items.push(page);
  });
  return items;
}

/**
 * Las páginas de una lista (ADR-0032 §2 y §5): «Anterior», los números y «Siguiente», con la que se ve
 * marcada (`aria-current`). «Anterior» en la primera y «Siguiente» en la última van desactivados con
 * `aria-disabled`, no con `disabled`, para que el botón que se acaba de pulsar no pierda el foco del
 * teclado (concepto de interfaz §14). Recibe la página y no pide nada: `onPage` pide otra.
 */
export function Paginas({
  label,
  current,
  count,
  onPage,
}: {
  readonly label: string;
  readonly current: number;
  readonly count: number;
  readonly onPage?: (page: number) => void;
}) {
  if (count <= 1) {
    return null;
  }
  return (
    <nav className="w-pages" aria-label={label}>
      <button
        type="button"
        className="b-button b-button--secondary"
        aria-disabled={current <= 1}
        onClick={() => {
          if (current > 1) onPage?.(current - 1);
        }}
      >
        Anterior
      </button>
      {pageItems(current, count).map((item, index) =>
        item === 'gap' ? (
          <span key={`gap-${String(index)}`} className="b-secondary" aria-hidden="true">
            …
          </span>
        ) : (
          <button
            key={item}
            type="button"
            className={`b-button ${item === current ? 'b-button--primary' : 'b-button--secondary'}`}
            aria-current={item === current ? 'page' : undefined}
            onClick={() => onPage?.(item)}
          >
            <span className="b-visually-hidden">Página </span>
            {String(item)}
          </button>
        ),
      )}
      <button
        type="button"
        className="b-button b-button--secondary"
        aria-disabled={current >= count}
        onClick={() => {
          if (current < count) onPage?.(current + 1);
        }}
      >
        Siguiente
      </button>
    </nav>
  );
}
