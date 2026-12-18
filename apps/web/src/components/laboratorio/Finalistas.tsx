import type { LaboratorySearchFinalists } from '@buoh/contracts';
import { Badge, Callout, Card, MetricWithContext } from '@buoh/design-system/react';
import { formatUtc } from '@buoh/prototype-data';
import Link from 'next/link';
import { DataMeta } from '../Pieces';
import { HelpLink } from './Ayuda';
import { strategyRules, versionTitle } from './reglas';
import {
  backtestContext,
  drawdownText,
  excludedRows,
  finalistsCountText,
  fixed6PercentText,
  netResultText,
} from './textos-backtests';

/** Lo que se sabe de las finalistas de la búsqueda elegida. */
export type FinalistsState =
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
      readonly data: LaboratorySearchFinalists;
      readonly readAtUtc: string;
    };

type Finalist = LaboratorySearchFinalists['shown'][number];

function SessionLink({ show }: { readonly show: boolean }) {
  return show ? (
    <p>
      <Link className="w-link" href="/acceso">
        Iniciar sesión
      </Link>
    </p>
  ) : null;
}

function FinalistDetail({
  finalist,
  place,
  onOpen,
}: {
  readonly finalist: Finalist;
  readonly place: number;
  readonly onOpen?: (backtestId: string) => void;
}) {
  const { backtest, result, spec, definition } = finalist;
  const { metrics } = result;
  return (
    <li className="w-stack">
      <h3>
        {`${String(place)}. Candidata ${String(finalist.candidate_number)}`}
        {definition === null ? '' : ` · ${versionTitle(definition)}`}
      </h3>
      <h4>Sus reglas</h4>
      {definition === null ? (
        <p className="b-secondary">
          Sus reglas no están guardadas, o la definición guardada no vale. El motor guarda la de
          cada finalista antes de registrar sus repeticiones, y las búsquedas que repitió una
          versión del motor anterior a la que lo hace no la tienen.
        </p>
      ) : (
        <div className="w-table-wrap">
          <table className="b-table">
            <tbody>
              {strategyRules(definition).map(([name, text]) => (
                <tr key={name}>
                  <th scope="row">{name}</th>
                  <td className="w-small">{text}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <h4>Su repetición sobre validación</h4>
      {metrics === null ? null : spec === null ? (
        <p className="b-secondary">
          Sin su BacktestSpec, buoh no muestra ninguna cifra de esta finalista: le faltarían su
          período, sus costos y sus versiones, y una cifra nunca va sin su contexto.
        </p>
      ) : (
        <>
          <DataMeta
            items={[
              ['Peor caída', drawdownText(metrics.max_drawdown)],
              ['Resultado después de costos', netResultText(metrics)],
              ['Operaciones', String(metrics.trade_count)],
              [
                'Tasa de acierto',
                metrics.hit_rate_percent === null
                  ? 'Sin operaciones'
                  : fixed6PercentText(metrics.hit_rate_percent),
              ],
              ['Días con datos', String(metrics.sample.days_with_data)],
            ]}
          />
          {metrics.estimated_positions > 0 ? (
            <p>
              <Badge tone="naranja" icon="alertTriangle">
                {`Incluye ${String(metrics.estimated_positions)} ${metrics.estimated_positions === 1 ? 'resultado estimado' : 'resultados estimados'}`}
              </Badge>
            </p>
          ) : null}
          <MetricWithContext
            label="Resultado neto, después de costos"
            value={netResultText(metrics)}
            context={backtestContext(backtest, spec, result, metrics)}
          />
        </>
      )}
      <p>
        <button
          type="button"
          className="b-button b-button--secondary"
          aria-haspopup="dialog"
          onClick={() => onOpen?.(backtest.backtest_id)}
        >
          Ver su repetición
        </button>
      </p>
    </li>
  );
}

function FinalistsDetail({
  data,
  readAtUtc,
  onOpen,
}: {
  readonly data: LaboratorySearchFinalists;
  readonly readAtUtc: string;
  readonly onOpen?: (backtestId: string) => void;
}) {
  return (
    <div className="w-stack">
      <p>{finalistsCountText(data)}</p>
      {data.finalists === 0 ? null : <DataMeta items={excludedRows(data.excluded)} />}
      {data.shown.length === 0 ? null : (
        <ol className="w-stack">
          {data.shown.map((finalist, index) => (
            <FinalistDetail
              key={finalist.candidate_number}
              finalist={finalist}
              place={index + 1}
              {...(onOpen === undefined ? {} : { onOpen })}
            />
          ))}
        </ol>
      )}
      <p className="b-secondary w-small">
        {`Los mercados son de Deriv, y las horas, UTC. Leído el ${formatUtc(readAtUtc)}; esta tarjeta no se actualiza sola.`}
      </p>
    </div>
  );
}

/**
 * La tarjeta de las 5 finalistas con menor caída de la búsqueda elegida (ADR-0027 §6, «Las 5
 * finalistas»; concepto de interfaz §16), marcada «No es evidencia»: sus reglas en palabras y las
 * cifras de su repetición sobre validación con su contexto, y un botón que la abre en el detalle de
 * las repeticiones. No cambia nada del motor. Recibe el estado y no pide nada.
 */
export function FinalistasView({
  state,
  onOpen,
  headingLevel = 2,
}: {
  readonly state: FinalistsState;
  readonly onOpen?: (backtestId: string) => void;
  readonly headingLevel?: 2 | 3 | 4;
}) {
  return (
    <Card
      title="Las 5 finalistas con menor caída"
      subtitle="Solo para mirar: no es evidencia"
      headingLevel={headingLevel}
      actions={<HelpLink topic="busquedas" />}
    >
      <div className="w-stack" aria-live="polite">
        <p>
          <Badge tone="naranja" icon="alertTriangle">
            No es evidencia
          </Badge>
        </p>
        <p className="b-secondary w-small">
          Entran las finalistas cuya repetición sobre validación, sin variante, terminó, coincide
          con el motor y tiene al menos 30 operaciones, de la menor peor caída a la mayor; con la
          misma caída, primero la de mayor resultado después de costos. Sus cifras son de la
          repetición en el VPS del motor, no de la réplica de buoh, así que son investigación: una
          finalista no es una estrategia aprobada, y un resultado del pasado no promete nada.
        </p>
        {state.kind === 'none' ? null : state.kind === 'loading' ? (
          <p className="b-secondary">Cargando las finalistas…</p>
        ) : state.kind === 'error' ? (
          <Callout tone="rojo" icon="alertTriangle" title="No se pudieron cargar las finalistas">
            {state.message}
            <SessionLink show={state.unauthenticated} />
          </Callout>
        ) : (
          <FinalistsDetail
            data={state.data}
            readAtUtc={state.readAtUtc}
            {...(onOpen === undefined ? {} : { onOpen })}
          />
        )}
      </div>
    </Card>
  );
}
