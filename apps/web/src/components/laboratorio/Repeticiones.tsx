import type { LaboratorySearchEntry } from '@buoh/contracts';
import { Callout, Card } from '@buoh/design-system/react';
import { formatUtc } from '@buoh/prototype-data';
import Link from 'next/link';
import { HelpLink } from './Ayuda';
import { BacktestsView, type BacktestsPageState } from './Backtests';
import { ConfirmacionView, type ConfirmationState } from './Confirmacion';
import { FinalistasView, type FinalistsState } from './Finalistas';
import { searchResultText } from './palabras-motor';
import type { SearchesState } from './Busquedas';
import { LABORATORY_SEARCHES_MAX } from './respuesta-motor';
import { marketText } from './textos-motor';

/** El `id` del cuerpo de la fila de una búsqueda, que abre y cierra su botón. */
export function searchFoldId(searchId: string): string {
  return `laboratorio-repeticiones-${searchId.slice('sha256:'.length, 'sha256:'.length + 16)}`;
}

/**
 * Si una búsqueda puede tener confirmación en ticks: las del oro sobre las velas de Deriv (ADR-0033
 * §1). Las demás no la piden.
 */
export function confirmable(search: Pick<LaboratorySearchEntry, 'market'>): boolean {
  return search.market.symbol === 'frxXAUUSD' && search.market.data === 'deriv_candles';
}

/** Las búsquedas que tienen fila: las que tienen resumen, las únicas con finalistas (ADR-0032 §5). */
export function summarizedSearches(
  searches: readonly LaboratorySearchEntry[],
): readonly LaboratorySearchEntry[] {
  return searches.filter((search) => search.summary !== null);
}

function SessionLink({ show }: { readonly show: boolean }) {
  return show ? (
    <p>
      <Link className="w-link" href="/acceso">
        Iniciar sesión
      </Link>
    </p>
  ) : null;
}

/**
 * Las repeticiones y las finalistas de cada búsqueda (ADR-0032 §5; concepto de interfaz §17): una
 * fila cerrada por búsqueda con resumen, de la más nueva a la más vieja, con su mercado, su registro
 * y su resultado. La abierta (`openId`, una a la vez) muestra la tarjeta de sus 5 finalistas
 * (ADR-0027 §6) y sus repeticiones de 10 en 10 y, en una búsqueda del oro en velas, su confirmación
 * en ticks con sus filas y sus repeticiones, también de 10 en 10 (PR 3d2 de ADR-0033 §9). Los botones
 * de las filas y de las finalistas solo
 * eligen qué se ve; no cambian nada. Recibe el estado y no pide nada.
 */
export function RepeticionesView({
  searches,
  currentSearchId,
  openId,
  onToggle,
  finalists,
  backtests,
  selectedBacktestId = null,
  onOpenBacktest,
  onPage,
  confirmation = { kind: 'none' },
  confirmationBacktests = { kind: 'none' },
  onConfirmationPage,
}: {
  readonly searches: SearchesState;
  readonly currentSearchId?: string | null | undefined;
  readonly openId: string | null;
  readonly onToggle?: (searchId: string) => void;
  readonly finalists: FinalistsState;
  readonly backtests: BacktestsPageState;
  readonly selectedBacktestId?: string | null;
  readonly onOpenBacktest?: (backtestId: string) => void;
  readonly onPage?: (page: number) => void;
  /** La confirmación en ticks de la abierta, si puede tenerla (PR 3d2 de ADR-0033 §9). */
  readonly confirmation?: ConfirmationState;
  readonly confirmationBacktests?: BacktestsPageState;
  readonly onConfirmationPage?: (page: number) => void;
}) {
  const rows = searches.kind === 'ready' ? summarizedSearches(searches.data.searches) : [];
  return (
    <Card
      title="Repeticiones y finalistas"
      subtitle="Backtests con el evaluador de buoh, en el VPS, por búsqueda"
      headingLevel={2}
      actions={<HelpLink topic="filtros" />}
    >
      {searches.kind === 'loading' ? (
        <p className="b-secondary">Cargando las búsquedas…</p>
      ) : searches.kind === 'error' ? (
        <Callout tone="rojo" icon="alertTriangle" title="No se pudieron cargar las búsquedas">
          {searches.message}
          <SessionLink show={searches.unauthenticated} />
        </Callout>
      ) : rows.length === 0 ? (
        <p className="b-secondary">
          Todavía no hay búsquedas con resumen: el motor lo registra al terminar cada una, y después
          repite sus finalistas con el evaluador de buoh. Vuelve a abrir la página más tarde.
        </p>
      ) : (
        <div>
          {rows.map((search) => {
            const open = search.search_id === openId;
            const foldId = searchFoldId(search.search_id);
            return (
              <section key={search.search_id} className="w-fold">
                <div className="w-fold__head">
                  <h3 className="w-fold__title">
                    {`${marketText(search.market)} · registrada el ${formatUtc(search.registered_at_utc)}`}
                  </h3>
                  <button
                    type="button"
                    className="b-button b-button--secondary"
                    aria-expanded={open}
                    aria-controls={foldId}
                    onClick={() => onToggle?.(search.search_id)}
                  >
                    {open ? 'Cerrar' : 'Abrir'}
                    <span className="b-visually-hidden"> sus finalistas y sus repeticiones</span>
                  </button>
                </div>
                <p className="w-small">{searchResultText(search, currentSearchId)}</p>
                <div id={foldId} hidden={!open} className="w-stack">
                  {open ? (
                    <>
                      <FinalistasView
                        state={finalists}
                        headingLevel={4}
                        {...(onOpenBacktest === undefined ? {} : { onOpen: onOpenBacktest })}
                      />
                      <BacktestsView
                        state={backtests}
                        selectedId={selectedBacktestId}
                        {...(onOpenBacktest === undefined ? {} : { onSelect: onOpenBacktest })}
                        {...(onPage === undefined ? {} : { onPage })}
                      />
                      {confirmable(search) ? (
                        <ConfirmacionView
                          state={confirmation}
                          backtests={confirmationBacktests}
                          selectedBacktestId={selectedBacktestId}
                          {...(onOpenBacktest === undefined ? {} : { onOpenBacktest })}
                          {...(onConfirmationPage === undefined
                            ? {}
                            : { onPage: onConfirmationPage })}
                        />
                      ) : null}
                    </>
                  ) : null}
                </div>
              </section>
            );
          })}
        </div>
      )}
      <p className="b-secondary w-small">
        {`Solo tienen fila las búsquedas con resumen, porque solo ellas tienen finalistas.${searches.kind === 'ready' && searches.data.truncated ? ` Son las de las ${String(LABORATORY_SEARCHES_MAX)} búsquedas más recientes: las más viejas no tienen fila.` : ''} Los mercados son de Deriv, y las horas, UTC.`}
      </p>
    </Card>
  );
}
