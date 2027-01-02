import type { LaboratorySearchConfirmation } from '@buoh/contracts';
import { Badge, Callout } from '@buoh/design-system/react';
import { formatUtc } from '@buoh/prototype-data';
import Link from 'next/link';
import { DataMeta } from '../Pieces';
import { BacktestsView, type BacktestsPageState } from './Backtests';
import { fixed6Text } from './textos-backtests';
import { shortHex, shortId } from './textos-motor';

type Confirmation = NonNullable<LaboratorySearchConfirmation['confirmation']>;
type Row = NonNullable<Confirmation['summary']>['summary']['finalists'][number];

/** El resultado de una confirmación, con su tope de 12 horas (ADR-0033 §4). */
export const CONFIRMATION_OUTCOME_NAMES: Readonly<
  Record<NonNullable<Confirmation['summary']>['summary']['outcome'], string>
> = {
  completed: 'Completa',
  interrupted: 'Interrumpida en el tope de 12 h',
};

/** Lo que se sabe de la confirmación en ticks de la búsqueda abierta. */
export type ConfirmationState =
  | { readonly kind: 'none' }
  | { readonly kind: 'loading'; readonly searchId: string }
  | {
      readonly kind: 'error';
      readonly searchId: string;
      readonly message: string;
      readonly unauthenticated: boolean;
    }
  | {
      readonly kind: 'ready';
      readonly data: LaboratorySearchConfirmation;
      readonly readAtUtc: string;
    };

/**
 * Una cifra en millonésimas como su decimal, sin los ceros del final, con coma y el signo menos
 * tipográfico: `-1234567` es «−1,234567» y `500000` es «0,5».
 */
export function microsText(micros: number): string {
  const sign = micros < 0 ? '-' : '';
  const absolute = Math.abs(micros);
  const fraction = String(absolute % 1_000_000).padStart(6, '0');
  return fixed6Text(`${sign}${String(Math.floor(absolute / 1_000_000))}.${fraction}`);
}

/** Una medición de una finalista en palabras: su métrica principal y sus operaciones, o que falta. */
export function measurementText(measurement: Row['train'] | Row['validation']): string {
  if (measurement === null) {
    return 'Sin medir';
  }
  const trades = measurement.trade_count;
  return `Sharpe diario ${microsText(measurement.metric_micros)}; ${String(trades)} ${trades === 1 ? 'operación' : 'operaciones'}`;
}

function SessionLink({ show }: { readonly show: boolean }) {
  return show ? (
    <p className="w-small">
      <Link href="/entrar/">Inicia sesión</Link> para ver la confirmación.
    </p>
  ) : null;
}

function SummaryDetail({ summary }: { readonly summary: NonNullable<Confirmation['summary']> }) {
  const { summary: document } = summary;
  const { environment } = document;
  return (
    <>
      {summary.statistics === 'inconsistent' ? (
        <Callout tone="rojo" icon="alertTriangle" title="Sus estadísticos no cuadran">
          Los estadísticos de su resumen no son los que la API calculó con sus filas, así que la
          confirmación queda inconsistente: ninguna de sus finalistas se puede congelar, y bloquea
          la familia de las búsquedas del oro en ticks cuya validación se solapa con la suya
          (ADR-0033 §4 y §5).
        </Callout>
      ) : null}
      <DataMeta
        items={[
          ['Resultado', CONFIRMATION_OUTCOME_NAMES[document.outcome]],
          ['Empezó', formatUtc(document.started_at_utc)],
          ['Terminó', formatUtc(document.finished_at_utc)],
          ['Resumen registrado', formatUtc(summary.summarized_at_utc)],
          [
            'Estadísticos',
            summary.statistics === 'consistent'
              ? 'Cuadran con sus filas'
              : 'No cuadran con sus filas',
          ],
          [
            'Entorno',
            `Python ${environment.python_version}, motor ${environment.engine_version}, ${environment.cpu_model}; ${environment.packages.map((item) => `${item.name} ${item.version}`).join(', ')}`,
          ],
        ]}
      />
      {document.outcome === 'interrupted' ? (
        <p className="b-secondary w-small">
          Llegó a su tope de 12 horas: de una confirmación interrumpida no se congela nada, y las
          finalistas que no midió salen «Sin medir».
        </p>
      ) : null}
      <div className="w-table-wrap">
        <table className="b-table">
          <thead>
            <tr>
              <th scope="col">Candidata</th>
              <th scope="col">Versión en ticks</th>
              <th scope="col">Entrenamiento</th>
              <th scope="col">Validación</th>
            </tr>
          </thead>
          <tbody>
            {document.finalists.map((row) => (
              <tr key={row.candidate_number}>
                <td className="b-num w-small">{String(row.candidate_number)}</td>
                <td className="b-num w-small">{shortId(row.strategy_version_id)}</td>
                <td className="b-num w-small">{measurementText(row.train)}</td>
                <td className="b-num w-small">{measurementText(row.validation)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function ConfirmationDetail({ confirmation }: { readonly confirmation: Confirmation }) {
  const { spec, summary } = confirmation;
  return (
    <>
      <p>
        <Badge tone="naranja" icon="alertTriangle">
          No es evidencia
        </Badge>
      </p>
      <DataMeta
        items={[
          [
            'Identificador',
            <span key="id" className="b-num">
              {confirmation.confirmation_id}
            </span>,
          ],
          ['Registrada', formatUtc(confirmation.registered_at_utc)],
          ['Finalistas', String(spec.candidate_numbers.length)],
          ['Serie de ticks', spec.series.sequences.join(', ')],
          [
            'Listas de la búsqueda',
            `En ${spec.lists.location}/: ${spec.lists.manifests.map((item) => `${item.role === 'market' ? 'mercado' : 'barajada'} ${shortHex(item.manifest_sha256)}`).join(', ')}`,
          ],
          [
            'Motor',
            `${spec.versions.engine}, evaluador ${spec.versions.evaluator}, commit ${spec.engine_commit.slice(0, 7)}`,
          ],
        ]}
      />
      {summary === null ? (
        <p className="b-secondary">
          Todavía no tiene resumen: el motor mide sus finalistas en ticks, como mucho 12 horas, y
          después registra lo que midió. Vuelve a abrir la página más tarde.
        </p>
      ) : (
        <SummaryDetail summary={summary} />
      )}
    </>
  );
}

/**
 * La confirmación en ticks de una búsqueda del oro en velas (ADR-0033 §1 a §4; PR 3d2 de su §9;
 * concepto de interfaz §17), en su fila abierta: su registro, sus finalistas medidas en ticks, una
 * fila por cada una, con su versión en ticks y su Sharpe diario y sus operaciones en entrenamiento y
 * en validación, y debajo sus repeticiones de 10 en 10, aparte de las de la búsqueda. Sus cifras son
 * del VPS: no son evidencia. Recibe el estado y no pide nada.
 */
export function ConfirmacionView({
  state,
  backtests,
  selectedBacktestId = null,
  onOpenBacktest,
  onPage,
}: {
  readonly state: ConfirmationState;
  readonly backtests: BacktestsPageState;
  readonly selectedBacktestId?: string | null;
  readonly onOpenBacktest?: (backtestId: string) => void;
  readonly onPage?: (page: number) => void;
}) {
  const confirmation = state.kind === 'ready' ? state.data.confirmation : null;
  return (
    <div className="w-stack">
      <h4>Confirmación en ticks</h4>
      {state.kind === 'none' ? null : state.kind === 'loading' ? (
        <p className="b-secondary" aria-live="polite">
          Cargando la confirmación…
        </p>
      ) : state.kind === 'error' ? (
        <Callout tone="rojo" icon="alertTriangle" title="No se pudo cargar la confirmación">
          {state.message}
          <SessionLink show={state.unauthenticated} />
        </Callout>
      ) : confirmation === null ? (
        <p className="b-secondary">
          Esta búsqueda no tiene confirmación en ticks. Sin ella, ninguna de sus finalistas se puede
          congelar, tampoco como la de demostración: la confirmación mide otra vez en ticks del oro
          las finalistas de una búsqueda del oro en velas que podría congelar.
        </p>
      ) : (
        <>
          <ConfirmationDetail confirmation={confirmation} />
          <BacktestsView
            state={backtests}
            confirmation
            selectedId={selectedBacktestId}
            {...(onOpenBacktest === undefined ? {} : { onSelect: onOpenBacktest })}
            {...(onPage === undefined ? {} : { onPage })}
          />
        </>
      )}
      <p className="b-secondary w-small">
        {`La confirmación registra en la API, antes de medir, todas las finalistas de la búsqueda en su orden, y mide cada una en ticks del oro con su versión en ticks: las mismas reglas con los ticks en lugar de las velas de Deriv. Sus cifras son del motor en el VPS, no son evidencia: la evidencia es la prueba fuera de muestra de una versión congelada. Las horas son UTC.${state.kind === 'ready' ? ` Leído el ${formatUtc(state.readAtUtc)}; no se actualiza solo.` : ''}`}
      </p>
    </div>
  );
}
