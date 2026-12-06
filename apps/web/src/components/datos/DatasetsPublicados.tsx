import type { DataDataset, DataDatasets } from '@buoh/contracts';
import { Badge, Callout, Card } from '@buoh/design-system/react';
import type { IconName, Tone } from '@buoh/design-system';
import { formatUtc } from '@buoh/prototype-data';
import Link from 'next/link';
import {
  datasetEnd,
  datasetIncidents,
  datasetPeriod,
  datasetRecords,
  sequenceInterval,
  sequenceTitle,
  verificationText,
} from './datasets';
import {
  canShowNewer,
  canShowOlder,
  currentPage,
  firstPage,
  pageNote,
  type SequencePages,
} from './paginas';

/**
 * Lo que se sabe de los datasets: leyendo, un fallo con su texto fijo, o la respuesta, con la hora
 * UTC en que llegó.
 */
export type DatasetsState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string; readonly unauthenticated: boolean }
  | { readonly kind: 'ready'; readonly data: DataDatasets; readonly readAtUtc: string };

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

/**
 * Los metadatos de la lista (concepto de interfaz §1): la fuente, los símbolos, las reglas, cuánto
 * se guardan y la frescura, la fecha y la hora de la lectura, sin refresco. El intervalo y el corte
 * van debajo de la tabla de cada secuencia.
 */
function metadataNote(data: DataDatasets, readAtUtc: string | null): string {
  // Los de las páginas que se ven.
  const datasets = data.sequences.flatMap((group) => group.datasets);
  const symbols = [...new Set(datasets.flatMap((dataset) => dataset.symbols))].sort();
  const rules = [...new Set(datasets.map((dataset) => dataset.quality_rule_version))].sort();
  const base =
    'Deriv: la captura en vivo y las peticiones por lotes, cada una en su secuencia. Las horas son UTC.';
  const of =
    datasets.length === 0 ? '' : ` Símbolos: ${symbols.join(', ')}; reglas ${rules.join(', ')}.`;
  const kept = ' Los datasets no vencen: siguen aunque su log ya no exista.';
  const read =
    readAtUtc === null ? '' : ` Leído el ${formatUtc(readAtUtc)}; la página no se actualiza sola.`;
  return `${base}${of}${kept}${read}`;
}

/** Debajo de la tabla de una secuencia: cuánto cubre cada dataset y qué página se ve. */
function sequenceNote(pages: SequencePages): string {
  const interval = sequenceInterval(currentPage(pages).group.sequence) ?? '';
  return `${interval} ${pageNote(pages, formatUtc)}`.trim();
}

/** Lo que pasa con la página siguiente, en texto a la vista y anunciado al cambiar. */
function NextPageStatus({ pages }: { readonly pages: SequencePages }) {
  const { next } = pages;
  return (
    <div aria-live="polite">
      {next.kind === 'loading' ? (
        <p className="b-secondary w-small">Cargando los datasets más viejos…</p>
      ) : next.kind === 'error' ? (
        <Callout tone="rojo" icon="alertTriangle" title="No se pudieron cargar los más viejos">
          {next.message}
          {next.unauthenticated ? (
            <p>
              <Link className="w-link" href="/acceso">
                Iniciar sesión
              </Link>
            </p>
          ) : null}
        </Callout>
      ) : null}
    </div>
  );
}

/**
 * Los botones de las páginas de una secuencia, si tiene más de una. Uno sin a dónde ir lleva
 * `aria-disabled` en lugar de `disabled`, para que el que se acaba de pulsar no pierda el foco del
 * teclado; pulsarlo no hace nada.
 */
function PageButtons({
  pages,
  onNewer,
  onOlder,
}: {
  readonly pages: SequencePages;
  readonly onNewer?: (() => void) | undefined;
  readonly onOlder?: (() => void) | undefined;
}) {
  const title = sequenceTitle(currentPage(pages).group.sequence);
  return (
    <div className="w-row" role="group" aria-label={`Páginas de ${title}`}>
      <button
        type="button"
        className="b-button b-button--secondary"
        aria-disabled={!canShowNewer(pages)}
        onClick={canShowNewer(pages) ? onNewer : undefined}
      >
        Más recientes
      </button>
      <button
        type="button"
        className="b-button b-button--secondary"
        aria-disabled={!canShowOlder(pages)}
        onClick={canShowOlder(pages) ? onOlder : undefined}
      >
        Más viejos
      </button>
    </div>
  );
}

/** La tabla de los datasets de la página que se ve de una secuencia, del más nuevo al más viejo. */
function SequenceTable({
  pages,
  onNewer,
  onOlder,
}: {
  readonly pages: SequencePages;
  readonly onNewer?: (() => void) | undefined;
  readonly onOlder?: (() => void) | undefined;
}) {
  const { group } = currentPage(pages);
  const note = sequenceNote(pages);
  const paged = pages.pages.length > 1 || group.truncated;
  return (
    <section className="w-stack">
      <h3>{sequenceTitle(group.sequence)}</h3>
      <div className="w-table-wrap">
        <table className="b-table">
          <thead>
            <tr>
              <th scope="col">Publicado</th>
              <th scope="col">Período</th>
              <th scope="col">Origen</th>
              <th scope="col">Registros</th>
              <th scope="col">Incidencias</th>
              <th scope="col">Final</th>
              <th scope="col">Verificación</th>
              <th scope="col">Identificador</th>
            </tr>
          </thead>
          <tbody>
            {group.datasets.map((dataset) => (
              <tr key={dataset.dataset_id}>
                <td className="b-num w-small">{formatUtc(dataset.published_at_utc)}</td>
                <td className="b-num w-small">{datasetPeriod(dataset)}</td>
                <td className="w-small">
                  {`Log ${String(dataset.log)} · segmentos ${String(dataset.first_segment)}–${String(dataset.last_segment)}`}
                </td>
                <td className="b-num w-small">{datasetRecords(dataset)}</td>
                <td className="w-small">{datasetIncidents(dataset)}</td>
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
                <td className="b-num w-small">{`${dataset.dataset_id.slice(0, 19)}…`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {note === '' ? null : (
        // Con páginas, el cambio de página se anuncia al lector de pantalla.
        <p className="b-secondary w-small" aria-live={paged ? 'polite' : undefined}>
          {note}
        </p>
      )}
      {paged ? <PageButtons pages={pages} onNewer={onNewer} onOlder={onOlder} /> : null}
      {paged ? <NextPageStatus pages={pages} /> : null}
    </section>
  );
}

/**
 * Los datasets publicados en la sección Datos (concepto de interfaz §14; ADR-0020 §10; ADR-0021 §5):
 * una tabla por secuencia, para que los de los lotes no tapen los de la captura en vivo, y en cada
 * una un dataset por fila, del más nuevo al más viejo, con su publicación, su período, su log y sus
 * segmentos, sus registros, sus incidencias, cómo terminó y la última verificación de cada modo, sin
 * controles para cambiar nada. Una secuencia con más de una página tiene sus botones para ir a los
 * más recientes y a los más viejos (ADR-0019 §8). Recibe el estado, las páginas de cada secuencia
 * (sin ellas, la primera) y qué hacer con cada botón, y no pide nada.
 */
export function DatasetsPublicadosView({
  state,
  pages,
  onNewer,
  onOlder,
}: {
  readonly state: DatasetsState;
  readonly pages?: ReadonlyMap<string, SequencePages> | undefined;
  readonly onNewer?: ((sequence: string) => void) | undefined;
  readonly onOlder?: ((sequence: string) => void) | undefined;
}) {
  const shown =
    state.kind === 'ready'
      ? state.data.sequences.map(
          (group) => pages?.get(group.sequence) ?? firstPage(group, state.readAtUtc),
        )
      : [];
  return (
    <Card title="Datasets publicados" subtitle="Inmutables y reproducibles" headingLevel={2}>
      {state.kind === 'loading' ? (
        <p className="b-secondary">Cargando los datasets publicados…</p>
      ) : state.kind === 'error' ? (
        <Callout tone="rojo" icon="alertTriangle" title="No se pudieron cargar">
          {state.message}
          {state.unauthenticated ? (
            <p>
              <Link className="w-link" href="/acceso">
                Iniciar sesión
              </Link>
            </p>
          ) : null}
        </Callout>
      ) : state.data.sequences.length === 0 ? (
        <p className="b-secondary">
          Todavía no hay datasets publicados: buoh publica uno con cada 6 horas de captura. Vuelve a
          abrir la página más tarde.
        </p>
      ) : (
        shown.map((sequencePages) => {
          const { sequence } = currentPage(sequencePages).group;
          return (
            <SequenceTable
              key={sequence}
              pages={sequencePages}
              onNewer={
                onNewer === undefined
                  ? undefined
                  : () => {
                      onNewer(sequence);
                    }
              }
              onOlder={
                onOlder === undefined
                  ? undefined
                  : () => {
                      onOlder(sequence);
                    }
              }
            />
          );
        })
      )}
      <p className="b-secondary w-small">
        {state.kind === 'ready'
          ? metadataNote(
              { sequences: shown.map((sequencePages) => currentPage(sequencePages).group) },
              state.readAtUtc,
            )
          : metadataNote({ sequences: [] }, null)}
      </p>
    </Card>
  );
}
