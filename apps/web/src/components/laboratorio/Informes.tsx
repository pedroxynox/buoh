import type { LaboratoryReport, LaboratoryReports } from '@buoh/contracts';
import { Callout, Card } from '@buoh/design-system/react';
import { formatUtc } from '@buoh/prototype-data';
import Link from 'next/link';
import { DataMeta } from '../Pieces';
import { HelpLink } from './Ayuda';
import { reportSentences, stoppedSince } from './palabras-motor';
import { decimalText, spanishList, SYMBOL_NAMES } from './reglas';
import { LABORATORY_REPORTS_MAX, parityMismatchVersions } from './respuesta-motor';
import {
  CONTROL_RESULT_NAMES,
  dataText,
  FILTER_NAMES,
  intervalText,
  marketText,
  PATTERN_NAMES,
  REPORT_SEARCH_STATUS_NAMES,
  ROLE_NAMES,
  shortHex,
  shortId,
} from './textos-motor';

/** Lo que se sabe de la lista de informes. */
export type ReportsState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string; readonly unauthenticated: boolean }
  | { readonly kind: 'ready'; readonly data: LaboratoryReports; readonly readAtUtc: string };

/** Lo que se sabe del informe elegido. */
export type ReportState =
  | { readonly kind: 'none' }
  | { readonly kind: 'loading'; readonly reportId: string }
  | {
      readonly kind: 'error';
      readonly reportId: string;
      readonly message: string;
      readonly unauthenticated: boolean;
    }
  | { readonly kind: 'ready'; readonly data: LaboratoryReport; readonly readAtUtc: string };

/** El `id` de la tarjeta del informe elegido, que controla el botón de cada fila. */
export const REPORT_CARD_ID = 'laboratorio-informe';

type Report = NonNullable<LaboratoryReport['report']>;
type Candidate = Report['proposals'][number] | Report['not_live_findings'][number];
type MarketFilters = Extract<
  Report,
  { schema_version: '1.1.0' }
>['searches'][number]['market_filters'];

/** Los filtros de la serie del mercado de una búsqueda, en palabras cortas, para su fila. */
export function marketFiltersText(filters: MarketFilters): string {
  if (filters === null) {
    return 'Sin calcular';
  }
  const counts = filters.filters
    .map((item) => `${FILTER_NAMES[item.filter]}, ${String(item.passed)}`)
    .join('; ');
  return `${String(filters.measured)} con sus filtros: ${counts}`;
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
 * Los informes semanales del motor (ADR-0023 §10; concepto de interfaz §16): uno por semana, del más
 * nuevo al más viejo, por la hora en que se guardó. El botón de cada fila elige el informe que se
 * muestra debajo; no cambia nada. Recibe el estado y no pide nada.
 */
export function InformesView({
  state,
  selectedId = null,
  onSelect,
}: {
  readonly state: ReportsState;
  readonly selectedId?: string | null;
  readonly onSelect?: (reportId: string) => void;
}) {
  return (
    <Card
      title="Informes semanales"
      subtitle="Cada lunes a las 00:00 UTC"
      headingLevel={2}
      actions={<HelpLink topic="controles" />}
    >
      {state.kind === 'loading' ? (
        <p className="b-secondary">Cargando los informes…</p>
      ) : state.kind === 'error' ? (
        <Callout tone="rojo" icon="alertTriangle" title="No se pudieron cargar los informes">
          {state.message}
          <SessionLink show={state.unauthenticated} />
        </Callout>
      ) : state.data.too_many_objects ? (
        <Callout tone="rojo" icon="alertTriangle" title="Demasiados informes guardados">
          El prefijo de los informes tiene más objetos de los que buoh lee, y solo un motor que
          escribe de más llega ahí. Pide al VPS un diagnóstico (runbook del motor, «El
          diagnóstico»).
        </Callout>
      ) : state.data.reports.length === 0 ? (
        <p className="b-secondary">
          Todavía no hay informes: el motor escribe uno cada lunes a las 00:00 UTC, con la semana
          que termina. Vuelve a abrir la página después.
        </p>
      ) : (
        <div className="w-table-wrap">
          <table className="b-table">
            <thead>
              <tr>
                <th scope="col">Guardado</th>
                <th scope="col">Nombre</th>
                <th scope="col">Detalle</th>
              </tr>
            </thead>
            <tbody>
              {state.data.reports.map((report) => (
                <tr key={report.object_sha256}>
                  <td className="b-num w-small">{formatUtc(report.stored_at_utc)}</td>
                  <td className="b-num w-small">{shortHex(report.object_sha256)}</td>
                  <td>
                    <button
                      type="button"
                      className="b-button b-button--secondary"
                      aria-controls={REPORT_CARD_ID}
                      aria-pressed={selectedId === report.object_sha256}
                      onClick={() => onSelect?.(report.object_sha256)}
                    >
                      Ver informe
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
          {`Se muestran los ${String(LABORATORY_REPORTS_MAX)} más recientes: hay otros más viejos.`}
        </p>
      ) : null}
      <p className="b-secondary w-small">
        {`Un informe no se reescribe ni se borra. Cuenta lo que el motor probó, lo que propone y lo que no encontró, también cuando no encontró nada. Las horas son UTC.${state.kind === 'ready' ? ` Leído el ${formatUtc(state.readAtUtc)}; se vuelve a pedir cuando cambia la búsqueda en curso del motor.` : ''}`}
      </p>
    </Card>
  );
}

function ProposalsTable({
  items,
  empty,
}: {
  readonly items: readonly Candidate[];
  readonly empty: string;
}) {
  const frozen = items.some((item) => 'frozen_at_utc' in item);
  if (items.length === 0) {
    return <p className="b-secondary">{empty}</p>;
  }
  return (
    <div className="w-table-wrap">
      <table className="b-table">
        <thead>
          <tr>
            <th scope="col">Búsqueda</th>
            <th scope="col">Candidata</th>
            <th scope="col">Versión de estrategia</th>
            {frozen ? (
              <>
                <th scope="col">Congelada</th>
                <th scope="col">Tipo</th>
              </>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <tr key={`${item.search_id}:${String(item.candidate_number)}`}>
              <td className="b-num w-small">{shortId(item.search_id)}</td>
              <td className="b-num w-small">{String(item.candidate_number)}</td>
              <td className="b-num w-small">{item.strategy_version_id}</td>
              {'frozen_at_utc' in item ? (
                <>
                  <td className="b-num w-small">{formatUtc(item.frozen_at_utc)}</td>
                  <td className="w-small">
                    {item.demonstration
                      ? 'Candidata de demostración, sin ventaja demostrada'
                      : 'Pasó todos los filtros'}
                  </td>
                </>
              ) : null}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ReportDetail({
  report,
  readAtUtc,
}: {
  readonly report: Report;
  readonly readAtUtc: string;
}) {
  const { controls } = report;
  const stopped = stoppedSince(report);
  const mismatch = parityMismatchVersions(report);
  return (
    <div className="w-stack">
      <h3>{`Semana ${intervalText(report.week)}`}</h3>
      <h4>En palabras</h4>
      <ul className="w-small w-stack">
        {reportSentences(report).map((sentence, index) => (
          <li key={index}>{sentence}</li>
        ))}
      </ul>
      {controls.failing ? (
        <Callout tone="rojo" icon="alertTriangle" title="Los controles fallan">
          {`En la versión ${controls.engine_version}, ${String(controls.approved)} de sus últimos ${String(controls.considered)} controles aprobaron alguna candidata sobre datos sin patrón, y con 4 o más fallan: el motor no congela nada, de ningún mercado, hasta una versión nueva.`}
        </Callout>
      ) : stopped !== null ? (
        <Callout tone="rojo" icon="alertTriangle" title="La versión sigue detenida">
          {`Los controles de la versión ${controls.engine_version} fallaron, y desde el ${formatUtc(stopped)} el motor no congela nada, de ningún mercado, hasta una versión nueva, aunque los aprobados ya hayan salido de sus últimos 20.`}
        </Callout>
      ) : null}
      <DataMeta
        items={[
          ['Versiones del motor', spanishList(report.engine_versions)],
          ['Candidatas evaluadas', String(report.candidates_evaluated)],
          [
            'Controles',
            `de los últimos ${String(controls.considered)} de la versión ${controls.engine_version}, ${String(controls.approved)} ${controls.approved === 1 ? 'aprobó' : 'aprobaron'} alguna candidata sobre datos sin patrón; fallan si lo hacen 4 o más de los últimos 20, o de los que haya`,
          ],
          [
            'Diferencias de paridad',
            mismatch.length === 0
              ? 'Ninguna'
              : report.schema_version === '1.0.0'
                ? `en las versiones ${spanishList(mismatch)}: no se congela nada de ellas`
                : `${spanishList(report.parity_mismatches.map((item) => `en la versión ${item.engine_version}, desde el ${formatUtc(item.found_at_utc)}`))}: no se congela nada de ellas desde entonces`,
          ],
          [
            'Búsquedas inconsistentes',
            report.inconsistent_searches.length === 0
              ? 'Ninguna'
              : spanishList(report.inconsistent_searches.map(shortId)),
          ],
        ]}
      />
      <h3>Búsquedas de la semana</h3>
      {report.searches.length === 0 ? (
        <p className="b-secondary">Ninguna: el motor no corrió ninguna búsqueda esa semana.</p>
      ) : (
        <div className="w-table-wrap">
          <table className="b-table">
            <thead>
              <tr>
                <th scope="col">Búsqueda</th>
                <th scope="col">Mercado</th>
                <th scope="col">Versión</th>
                <th scope="col">Estado</th>
                <th scope="col">Candidatas</th>
                <th scope="col">Finalistas</th>
                <th scope="col">Controles</th>
                {report.schema_version === '1.1.0' ? (
                  <th scope="col">Filtros del mercado</th>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {report.searches.map((search) => (
                <tr key={search.search_id}>
                  <td className="b-num w-small">{shortId(search.search_id)}</td>
                  <td className="w-small">{marketText(search)}</td>
                  <td className="b-num w-small">{search.engine_version}</td>
                  <td className="w-small">{REPORT_SEARCH_STATUS_NAMES[search.status]}</td>
                  <td className="b-num w-small">{String(search.candidates_evaluated)}</td>
                  <td className="b-num w-small">{String(search.finalists)}</td>
                  <td className="w-small">
                    {search.controls.length === 0
                      ? 'Ninguno'
                      : search.controls
                          .map(
                            (item) =>
                              `${ROLE_NAMES[item.role]}: ${CONTROL_RESULT_NAMES[item.result]}`,
                          )
                          .join('; ')}
                  </td>
                  {'market_filters' in search ? (
                    <td className="w-small">{marketFiltersText(search.market_filters)}</td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <h3>Lo que propone</h3>
      <ProposalsTable items={report.proposals} empty="Nada esta semana." />
      {report.schema_version === '1.1.0' ? (
        <p className="b-secondary w-small">
          Son las congelaciones que registró la API esa semana, por la hora del motor. Una
          congelación no es evidencia ni una aprobación: falta la prueba fuera de muestra y tu
          decisión.
        </p>
      ) : null}
      <h3>Lo que encontró en otros mercados o en velas</h3>
      <ProposalsTable items={report.not_live_findings} empty="Nada esta semana." />
      <p className="b-secondary w-small">
        Lo que encuentre ahí no se congela: solo se proponen para congelar estrategias sobre los
        ticks de R_100 y del oro, lo que buoh captura en vivo. Un hallazgo es una finalista que el
        motor habría congelado allí: pasó todos sus filtros, y nada de su búsqueda ni de la versión
        del motor lo impedía.
      </p>
      <h3>Lo que no encontró</h3>
      {report.not_found.length === 0 ? (
        <p className="b-secondary">
          {report.searches.length === 0
            ? 'Nada que contar: no hubo búsquedas.'
            : report.searches.every((search) => search.status === 'running')
              ? 'Nada que contar todavía: ninguna búsqueda terminó esa semana.'
              : 'Ningún mercado terminó la semana sin finalistas.'}
        </p>
      ) : (
        <p className="w-small">
          {`Sin ninguna finalista: ${spanishList(report.not_found.map((item) => `${SYMBOL_NAMES[item.symbol]} con ${dataText(item.data)}`))}.`}
        </p>
      )}
      <h3>Patrones del estudio</h3>
      {report.patterns.length === 0 ? (
        <p className="b-secondary">Ninguno medido esa semana.</p>
      ) : (
        <div className="w-table-wrap">
          <table className="b-table">
            <thead>
              <tr>
                <th scope="col">Patrón</th>
                <th scope="col">Mercado</th>
                <th scope="col">Con</th>
                <th scope="col">Tramo</th>
                <th scope="col">Ventana</th>
                <th scope="col">Valor</th>
                <th scope="col">Muestra</th>
              </tr>
            </thead>
            <tbody>
              {report.patterns.map((pattern, index) => (
                <tr key={index}>
                  <td className="w-small">{PATTERN_NAMES[pattern.pattern]}</td>
                  <td className="w-small">{SYMBOL_NAMES[pattern.symbol]}</td>
                  <td className="w-small">
                    {pattern.other_symbol === null ? '—' : SYMBOL_NAMES[pattern.other_symbol]}
                  </td>
                  <td className="b-num w-small">
                    {pattern.bucket === null ? '—' : String(pattern.bucket)}
                  </td>
                  <td className="b-num w-small">{intervalText(pattern.window)}</td>
                  <td className="b-num w-small">{decimalText(pattern.value)}</td>
                  <td className="b-num w-small">{String(pattern.sample)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="b-secondary w-small">
        {`Los patrones se miden en la ventana de entrenamiento y describen los datos: no son evidencia ni una señal. Una propuesta tampoco: pasa por la congelación, la prueba fuera de muestra y la aprobación del propietario. Las horas son UTC. Leído el ${formatUtc(readAtUtc)}; este detalle no se actualiza solo.`}
      </p>
    </div>
  );
}

/**
 * La tarjeta del informe elegido (ADR-0023 §10; concepto de interfaz §16): la semana entera, con lo
 * que propone y lo que no encontró, sin controles para cambiar nada. Recibe el estado y no pide nada.
 */
export function InformeView({ state }: { readonly state: ReportState }) {
  return (
    <Card
      title="Informe de la semana"
      subtitle="Un resultado negativo se muestra entero"
      headingLevel={2}
      actions={<HelpLink topic="controles" />}
    >
      <div id={REPORT_CARD_ID} aria-live="polite">
        {state.kind === 'none' ? (
          <p className="b-secondary">Elige un informe de la lista para verlo entero.</p>
        ) : state.kind === 'loading' ? (
          <p className="b-secondary">Cargando el informe…</p>
        ) : state.kind === 'error' ? (
          <Callout tone="rojo" icon="alertTriangle" title="No se pudo cargar el informe">
            {state.message}
            <SessionLink show={state.unauthenticated} />
          </Callout>
        ) : state.data.report === null ? (
          <Callout tone="rojo" icon="alertTriangle" title="Este informe no es válido">
            {`El objeto ${shortHex(state.data.object_sha256)} no cumple su contrato o su nombre no es el hash de su contenido, así que buoh no lo muestra.`}
          </Callout>
        ) : (
          <ReportDetail report={state.data.report} readAtUtc={state.readAtUtc} />
        )}
      </div>
    </Card>
  );
}
