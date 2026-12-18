import type {
  DataDataset,
  DataDatasetSequenceSummary,
  DataDatasetSummaries,
} from '@buoh/contracts';
import { Badge, Callout, Card } from '@buoh/design-system/react';
import type { IconName, Tone } from '@buoh/design-system';
import { formatUtc } from '@buoh/prototype-data';
import Link from 'next/link';
import { focusOpener } from '../Ventana';
import { Paginas } from '../Paginas';
import {
  datasetEnd,
  datasetOrigin,
  datasetPeriod,
  datasetRecords,
  incidentBadgeText,
  sequenceInterval,
  sequenceTitle,
  summaryText,
  verificationText,
} from './datasets';
import { CLOSED, pageNote, shownPage, type SequencePages } from './paginas';

/**
 * Lo que se sabe del resumen de las secuencias: leyendo, un fallo con su texto fijo, o la respuesta,
 * con la hora UTC en que llegó.
 */
export type DatasetsState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string; readonly unauthenticated: boolean }
  | { readonly kind: 'ready'; readonly data: DataDatasetSummaries; readonly readAtUtc: string };

type Verification = DataDataset['verifications']['verify_only'];

/** El tono y el icono de cada resultado de la verificación: siempre con su texto. */
function verificationLook(verification: Verification): { tone: Tone; icon: IconName } {
  if (verification === null) {
    return { tone: 'niebla', icon: 'clock' };
  }
  switch (verification.status) {
    case 'passed':
      return { tone: 'aurora', icon: 'check' };
    case 'failed':
      return { tone: 'rojo', icon: 'xOctagon' };
    case 'incomplete':
      return { tone: 'naranja', icon: 'alertTriangle' };
  }
}

/** El último resultado de un modo y, si lo hay, su hora, en texto a la vista. */
function VerificationResult({
  label,
  verification,
}: {
  readonly label: string;
  readonly verification: Verification;
}) {
  const { icon, tone } = verificationLook(verification);
  return (
    <div>
      <Badge tone={tone} icon={icon}>
        {`${label}: ${verificationText(verification)}`}
      </Badge>
      {verification === null ? null : (
        <div className="b-secondary b-num w-small">{formatUtc(verification.verified_at_utc)}</div>
      )}
    </div>
  );
}

/** El `id` del cuerpo de la tarjeta de una secuencia, que abre y cierra su botón. */
export function sequenceFoldId(sequence: string): string {
  return `datos-secuencia-${sequence}`;
}

/**
 * Los metadatos de la lista (concepto de interfaz §1): la fuente, cuánto se guardan, la hora de la
 * lectura del resumen, sin refresco, y que las horas son UTC. Los símbolos y las reglas de cada
 * dataset están en su detalle.
 */
function metadataNote(readAtUtc: string | null): string {
  const base =
    'Deriv: la captura en vivo y las peticiones por lotes, cada una en su secuencia. Las horas son UTC.';
  const kept = ' Los datasets no vencen: siguen aunque su log ya no exista.';
  const read =
    readAtUtc === null
      ? ''
      : ` Resumen leído el ${formatUtc(readAtUtc)}; la página no se actualiza sola.`;
  return `${base}${kept}${read}`;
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

/** La tabla de una página de una secuencia, del más nuevo al más viejo, con el botón del detalle. */
function PageTable({
  datasets,
  openId,
  onOpen,
}: {
  readonly datasets: readonly DataDataset[];
  readonly openId: string | null;
  readonly onOpen?: ((dataset: DataDataset) => void) | undefined;
}) {
  return (
    <div className="w-table-wrap">
      <table className="b-table">
        <thead>
          <tr>
            <th scope="col">Publicado</th>
            <th scope="col">Período</th>
            <th scope="col">Origen</th>
            <th scope="col">Registros</th>
            <th scope="col">Final</th>
            <th scope="col">Verificación</th>
            <th scope="col">Detalle</th>
          </tr>
        </thead>
        <tbody>
          {datasets.map((dataset) => {
            const badge = incidentBadgeText(dataset);
            return (
              <tr key={dataset.dataset_id}>
                <td className="b-num w-small">{formatUtc(dataset.published_at_utc)}</td>
                <td className="b-num w-small">{datasetPeriod(dataset)}</td>
                <td className="w-small">{datasetOrigin(dataset)}</td>
                <td className="b-num w-small">{datasetRecords(dataset)}</td>
                <td>
                  <Badge
                    tone={dataset.clean ? 'aurora' : 'naranja'}
                    icon={dataset.clean ? 'check' : 'alertTriangle'}
                  >
                    {datasetEnd(dataset)}
                  </Badge>
                </td>
                <td>
                  <div className="w-stack">
                    <VerificationResult
                      label="Comprobación"
                      verification={dataset.verifications.verify_only}
                    />
                    <VerificationResult
                      label="Recálculo"
                      verification={dataset.verifications.recompute}
                    />
                  </div>
                </td>
                <td>
                  <div className="w-stack">
                    <button
                      type="button"
                      className="b-button b-button--secondary"
                      aria-haspopup="dialog"
                      aria-current={dataset.dataset_id === openId ? 'true' : undefined}
                      onClick={(event) => {
                        focusOpener(event);
                        onOpen?.(dataset);
                      }}
                    >
                      Ver detalle
                      <span className="b-visually-hidden">
                        {` del dataset publicado el ${formatUtc(dataset.published_at_utc)}`}
                      </span>
                    </button>
                    {badge === null ? null : (
                      <Badge tone="naranja" icon="alertTriangle">
                        {badge}
                      </Badge>
                    )}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Lo de dentro de la tarjeta abierta: la página que se ve, la que se pide y su fallo. */
function SequenceBody({
  summary,
  pages,
  openId,
  onOpen,
  onPage,
}: {
  readonly summary: DataDatasetSequenceSummary;
  readonly pages: SequencePages;
  readonly openId: string | null;
  readonly onOpen?: ((dataset: DataDataset) => void) | undefined;
  readonly onPage?: ((page: number) => void) | undefined;
}) {
  const shown = shownPage(pages);
  const title = sequenceTitle(summary.sequence);
  return (
    <>
      {shown === null ? null : (
        <PageTable datasets={shown.page.datasets} openId={openId} onOpen={onOpen} />
      )}
      <div aria-live="polite">
        {pages.loading !== null ? (
          <p className="b-secondary w-small">{`Cargando la página ${String(pages.loading)}…`}</p>
        ) : pages.error !== null ? (
          <Callout tone="rojo" icon="alertTriangle" title="No se pudo cargar la página">
            {pages.error.message}
            <SessionLink show={pages.error.unauthenticated} />
          </Callout>
        ) : shown === null ? null : (
          <p className="b-secondary w-small">{pageNote(shown, formatUtc)}</p>
        )}
      </div>
      {shown === null ? null : (
        <Paginas
          label={`Páginas de ${title}`}
          current={shown.page.page}
          count={shown.page.page_count}
          {...(onPage === undefined ? {} : { onPage })}
        />
      )}
    </>
  );
}

/**
 * Los datasets publicados en la sección Datos (concepto de interfaz §14; ADR-0020 §10; ADR-0032 §2):
 * una tarjeta cerrada por secuencia, para que los de los lotes no tapen los de la captura en vivo,
 * con su nombre, su resumen en una línea y su intervalo. La abierta muestra una página de 20 datasets, del más
 * nuevo al más viejo, con su publicación, su período, su log y sus segmentos, sus registros, cómo
 * terminó, la última verificación de cada modo y el botón de su detalle, con una insignia si tiene
 * incidencias, y debajo sus páginas. Los botones solo eligen qué se ve; no cambian nada. Recibe el
 * estado, las páginas de cada secuencia (sin ellas, cerrada) y qué hacer con cada botón, y no pide
 * nada.
 */
export function DatasetsPublicadosView({
  state,
  pages,
  openId = null,
  onToggle,
  onPage,
  onOpen,
}: {
  readonly state: DatasetsState;
  readonly pages?: ReadonlyMap<string, SequencePages> | undefined;
  readonly openId?: string | null;
  readonly onToggle?: ((sequence: string) => void) | undefined;
  readonly onPage?: ((sequence: string, page: number) => void) | undefined;
  readonly onOpen?: ((sequence: string, dataset: DataDataset) => void) | undefined;
}) {
  return (
    <Card title="Datasets publicados" subtitle="Inmutables y reproducibles" headingLevel={2}>
      {state.kind === 'loading' ? (
        <p className="b-secondary">Cargando los datasets publicados…</p>
      ) : state.kind === 'error' ? (
        <Callout tone="rojo" icon="alertTriangle" title="No se pudieron cargar">
          {state.message}
          <SessionLink show={state.unauthenticated} />
        </Callout>
      ) : state.data.sequences.length === 0 ? (
        <p className="b-secondary">
          Todavía no hay datasets publicados: buoh publica uno con cada 6 horas de captura. Vuelve a
          abrir la página más tarde.
        </p>
      ) : (
        <div>
          {state.data.sequences.map((summary) => {
            const { sequence } = summary;
            const own = pages?.get(sequence) ?? CLOSED;
            const foldId = sequenceFoldId(sequence);
            const interval = sequenceInterval(sequence);
            return (
              <section key={sequence} className="w-fold">
                <div className="w-fold__head">
                  <h3 className="w-fold__title">{sequenceTitle(sequence)}</h3>
                  <button
                    type="button"
                    className="b-button b-button--secondary"
                    aria-expanded={own.open}
                    aria-controls={foldId}
                    onClick={() => onToggle?.(sequence)}
                  >
                    {own.open ? 'Cerrar' : 'Abrir'}
                    <span className="b-visually-hidden"> sus datasets</span>
                  </button>
                </div>
                <p className="w-small">{summaryText(summary)}</p>
                {interval === null ? null : <p className="b-secondary w-small">{interval}</p>}
                <div id={foldId} hidden={!own.open} className="w-stack">
                  {own.open ? (
                    <SequenceBody
                      summary={summary}
                      pages={own}
                      openId={openId}
                      onOpen={
                        onOpen === undefined
                          ? undefined
                          : (dataset) => {
                              onOpen(sequence, dataset);
                            }
                      }
                      onPage={
                        onPage === undefined
                          ? undefined
                          : (page) => {
                              onPage(sequence, page);
                            }
                      }
                    />
                  ) : null}
                </div>
              </section>
            );
          })}
        </div>
      )}
      <p className="b-secondary w-small">
        {metadataNote(state.kind === 'ready' ? state.readAtUtc : null)}
      </p>
    </Card>
  );
}
