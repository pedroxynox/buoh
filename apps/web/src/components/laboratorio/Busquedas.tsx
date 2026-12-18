import type { LaboratorySearch, LaboratorySearches } from '@buoh/contracts';
import { Callout, Card } from '@buoh/design-system/react';
import { formatUtc } from '@buoh/prototype-data';
import Link from 'next/link';
import { DataMeta } from '../Pieces';
import { HelpLink } from './Ayuda';
import { searchResultText, summarySentences } from './palabras-motor';
import { SYMBOL_NAMES } from './reglas';
import { LABORATORY_SEARCHES_MAX } from './respuesta-motor';
import {
  CONTROL_RESULT_NAMES,
  FILTER_NAMES,
  intervalText,
  marketText,
  OUTCOME_NAMES,
  percentText,
  ROLE_NAMES,
  shortHex,
  shortId,
  specRows,
} from './textos-motor';

/** Lo que se sabe de la lista de búsquedas. */
export type SearchesState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string; readonly unauthenticated: boolean }
  | { readonly kind: 'ready'; readonly data: LaboratorySearches; readonly readAtUtc: string };

/** Lo que se sabe de la búsqueda elegida. */
export type SearchState =
  | { readonly kind: 'none' }
  | { readonly kind: 'loading'; readonly searchId: string }
  | {
      readonly kind: 'error';
      readonly searchId: string;
      readonly message: string;
      readonly unauthenticated: boolean;
    }
  | { readonly kind: 'ready'; readonly data: LaboratorySearch; readonly readAtUtc: string };

/** El `id` de la tarjeta de la búsqueda elegida, que controla el botón de cada fila. */
export const SEARCH_CARD_ID = 'laboratorio-busqueda';

type Summary = NonNullable<LaboratorySearch['summary']>['summary'];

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
 * Las búsquedas del motor (ADR-0023 §6 y §10; concepto de interfaz §16): una fila por búsqueda, de la
 * más nueva a la más vieja, con su mercado, sus ventanas y lo esencial de su resumen. El botón de cada
 * fila elige la búsqueda que se muestra debajo; no cambia nada. El resultado de cada una va en
 * palabras (ADR-0027 §1, punto 8), que dice si el motor la tiene en curso con `currentSearchId`, la
 * de lo más nuevo que entrega la API del motor si es una nota o un estado válidos (`knownSearchId`
 * de `store-motor.ts`). Recibe el estado y no pide nada.
 */
export function BusquedasView({
  state,
  selectedId = null,
  onSelect,
  currentSearchId,
}: {
  readonly state: SearchesState;
  readonly selectedId?: string | null;
  readonly onSelect?: (searchId: string) => void;
  readonly currentSearchId?: string | null | undefined;
}) {
  return (
    <Card
      title="Búsquedas del motor"
      subtitle="Registradas antes de mirar ningún resultado"
      headingLevel={2}
      actions={<HelpLink topic="busquedas" />}
    >
      {state.kind === 'loading' ? (
        <p className="b-secondary">Cargando las búsquedas…</p>
      ) : state.kind === 'error' ? (
        <Callout tone="rojo" icon="alertTriangle" title="No se pudieron cargar las búsquedas">
          {state.message}
          <SessionLink show={state.unauthenticated} />
        </Callout>
      ) : state.data.searches.length === 0 ? (
        <p className="b-secondary">
          Todavía no hay búsquedas: el motor registra aquí cada una antes de empezarla, cuando la
          API acepta sus datasets. Vuelve a abrir la página más tarde.
        </p>
      ) : (
        <div className="w-table-wrap">
          <table className="b-table">
            <thead>
              <tr>
                <th scope="col">Registrada</th>
                <th scope="col">Mercado</th>
                <th scope="col">Entrenamiento</th>
                <th scope="col">Validación</th>
                <th scope="col">Resultado</th>
                <th scope="col">Identificador</th>
                <th scope="col">Detalle</th>
              </tr>
            </thead>
            <tbody>
              {state.data.searches.map((search) => (
                <tr key={search.search_id}>
                  <td className="b-num w-small">{formatUtc(search.registered_at_utc)}</td>
                  <td className="w-small">{marketText(search.market)}</td>
                  <td className="b-num w-small">{intervalText(search.windows.train)}</td>
                  <td className="b-num w-small">{intervalText(search.windows.validation)}</td>
                  <td className="w-small">{searchResultText(search, currentSearchId)}</td>
                  <td className="b-num w-small">{shortId(search.search_id)}</td>
                  <td>
                    <button
                      type="button"
                      className="b-button b-button--secondary"
                      aria-controls={SEARCH_CARD_ID}
                      aria-pressed={selectedId === search.search_id}
                      onClick={() => onSelect?.(search.search_id)}
                    >
                      Ver especificación y resumen
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {state.kind === 'ready' && state.data.truncated ? (
        <p className="b-secondary w-small">
          {`Se muestran las ${String(LABORATORY_SEARCHES_MAX)} más recientes: hay otras más viejas.`}
        </p>
      ) : null}
      <p className="b-secondary w-small">
        {`Las búsquedas que registró la credencial del motor de tu cuenta, de la más nueva a la más vieja. Los mercados son de Deriv, y las horas, UTC. Una búsqueda registrada no cambia: cambiar lo que puede probar es otra búsqueda. Una finalista es una candidata medida en validación, no una estrategia que funcione: lo que pasa sus filtros lo dice su resumen.${state.kind === 'ready' ? ` Leído el ${formatUtc(state.readAtUtc)}; se vuelve a pedir cuando cambia la búsqueda en curso del motor.` : ''}`}
      </p>
    </Card>
  );
}

function SummaryDetail({
  summary,
  summarizedAtUtc,
}: {
  readonly summary: Summary;
  readonly summarizedAtUtc: string;
}) {
  return (
    <div className="w-stack">
      <h4>En palabras</h4>
      <ul className="w-small w-stack">
        {summarySentences(summary).map((sentence, index) => (
          <li key={index}>{sentence}</li>
        ))}
      </ul>
      <DataMeta
        items={[
          ['Resultado', OUTCOME_NAMES[summary.outcome]],
          ['Empezó', formatUtc(summary.started_at_utc)],
          ['Terminó', formatUtc(summary.finished_at_utc)],
          ['Resumen registrado', formatUtc(summarizedAtUtc)],
          [
            'Probabilidad de sobreajuste (PBO)',
            summary.pbo === null ? 'Sin calcular' : percentText(summary.pbo),
          ],
          [
            'Entorno',
            `Python ${summary.environment.python_version}, motor ${summary.environment.engine_version}, ${summary.environment.cpu_model}; ${summary.environment.packages.map((item) => `${item.name} ${item.version}`).join(', ')}`,
          ],
        ]}
      />
      <div className="w-table-wrap">
        <table className="b-table">
          <thead>
            <tr>
              <th scope="col">Serie</th>
              <th scope="col">Evaluadas</th>
              <th scope="col">Repetidas</th>
              <th scope="col">Medidas en validación</th>
              <th scope="col">Filtros</th>
              <th scope="col">Control</th>
              <th scope="col">Lista</th>
            </tr>
          </thead>
          <tbody>
            {summary.series.map((series) => (
              <tr key={series.role}>
                <th scope="row" className="w-small">
                  {`${ROLE_NAMES[series.role]} (${SYMBOL_NAMES[series.symbol]})`}
                </th>
                <td className="b-num w-small">
                  {`${String(series.evaluated.random + series.evaluated.evolutionary + series.evaluated.optuna)}: ${String(series.evaluated.random)} al azar, ${String(series.evaluated.evolutionary)} evolutivas y ${String(series.evaluated.optuna)} de Optuna`}
                </td>
                <td className="b-num w-small">{String(series.duplicates)}</td>
                <td className="b-num w-small">{String(series.validation_measurements)}</td>
                <td className="w-small">
                  {series.filters.length === 0
                    ? 'Sin calcular'
                    : series.filters
                        .map((item) => `${FILTER_NAMES[item.filter]}: ${String(item.passed)}`)
                        .join('; ')}
                </td>
                <td className="w-small">
                  {series.control === null ? '—' : CONTROL_RESULT_NAMES[series.control]}
                </td>
                <td className="b-num w-small">
                  {`${String(series.list.row_count)} filas en ${series.list.location}/ (${shortHex(series.list.manifest_sha256)})`}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <h3>Finalistas</h3>
      {summary.finalists.length === 0 ? (
        <p className="b-secondary">Ninguna: la búsqueda no dejó ninguna finalista.</p>
      ) : (
        <div className="w-table-wrap">
          <table className="b-table">
            <thead>
              <tr>
                <th scope="col">Candidata</th>
                <th scope="col">Versión de estrategia</th>
              </tr>
            </thead>
            <tbody>
              {summary.finalists.map((item) => (
                <tr key={item.candidate_number}>
                  <td className="b-num w-small">{String(item.candidate_number)}</td>
                  <td className="b-num w-small">{item.strategy_version_id}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="b-secondary w-small">
        Una finalista no es una estrategia aprobada ni una promesa: buoh la vuelve a evaluar con su
        propio evaluador, y solo con la prueba fuera de muestra y el informe de la evaluación (F2.8)
        puede proponerse para shadow. Los filtros cuentan las finalistas medidas que pasó cada uno.
        En un control, aprobar alguna es una mala señal, y los controles fallan cuando 4 o más de
        los últimos 20 de la versión aprueban alguna.
      </p>
    </div>
  );
}

function SearchDetail({
  search,
  readAtUtc,
}: {
  readonly search: LaboratorySearch;
  readonly readAtUtc: string;
}) {
  return (
    <div className="w-stack">
      <h3>{marketText(search.spec.market)}</h3>
      <DataMeta
        items={[
          [
            'Identificador',
            <span key="id" className="b-num">
              {search.search_id}
            </span>,
          ],
          ['Registrada', formatUtc(search.registered_at_utc)],
        ]}
      />
      <h3>Lo que puede probar</h3>
      <div className="w-table-wrap">
        <table className="b-table">
          <tbody>
            {specRows(search.spec).map(([name, text]) => (
              <tr key={name}>
                <th scope="row">{name}</th>
                <td className="w-small">{text}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <h3>Resumen</h3>
      {search.summary === null ? (
        <p className="b-secondary">
          Todavía no tiene resumen: el motor lo registra al terminar la búsqueda, que dura como
          mucho 48 horas. Si ya pasaron, mira el estado del motor.
        </p>
      ) : (
        <SummaryDetail
          summary={search.summary.summary}
          summarizedAtUtc={search.summary.summarized_at_utc}
        />
      )}
      <p className="b-secondary w-small">
        {`Las horas son UTC. Leído el ${formatUtc(readAtUtc)}; este detalle no se actualiza solo.`}
      </p>
    </div>
  );
}

/**
 * La tarjeta de la búsqueda elegida (ADR-0023 §6 y §10; concepto de interfaz §16): su especificación
 * en palabras, sus controles y su resumen, sin controles para cambiar nada. Recibe el estado y no pide
 * nada.
 */
export function BusquedaView({ state }: { readonly state: SearchState }) {
  return (
    <Card
      title="Especificación y resumen"
      subtitle="Lo que podía probar y lo que dejó"
      headingLevel={2}
      actions={<HelpLink topic="busquedas" />}
    >
      <div id={SEARCH_CARD_ID} aria-live="polite">
        {state.kind === 'none' ? (
          <p className="b-secondary">
            Elige una búsqueda de la lista para ver su especificación en palabras y su resumen.
          </p>
        ) : state.kind === 'loading' ? (
          <p className="b-secondary">Cargando la búsqueda…</p>
        ) : state.kind === 'error' ? (
          <Callout tone="rojo" icon="alertTriangle" title="No se pudo cargar la búsqueda">
            {state.message}
            <SessionLink show={state.unauthenticated} />
          </Callout>
        ) : (
          <SearchDetail search={state.data} readAtUtc={state.readAtUtc} />
        )}
      </div>
    </Card>
  );
}
