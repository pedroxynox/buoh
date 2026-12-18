import type { LaboratoryBacktest, LaboratoryBacktests } from '@buoh/contracts';
import { Badge, Callout, Card, MetricWithContext } from '@buoh/design-system/react';
import { formatUtc } from '@buoh/prototype-data';
import Link from 'next/link';
import { DataMeta } from '../Pieces';
import { HelpLink } from './Ayuda';
import { LABORATORY_BACKTESTS_MAX } from './respuesta-backtests';
import {
  apartText,
  backtestContext,
  causesText,
  CLOSE_CAUSE_NAMES,
  fixed6PercentText,
  fixed6Text,
  incidentsText,
  netResultText,
  OMIT_CAUSE_NAMES,
  outcomeText,
  PARITY_NAMES,
  partsText,
  periodText,
  RUNNER_NAMES,
  seriesText,
  statusText,
  stoppedText,
  variantText,
  WINDOW_NAMES,
} from './textos-backtests';
import { shortHex, shortId } from './textos-motor';

/** Lo que se sabe de la lista de repeticiones. */
export type BacktestsState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string; readonly unauthenticated: boolean }
  | { readonly kind: 'ready'; readonly data: LaboratoryBacktests; readonly readAtUtc: string };

/** Lo que se sabe de la repetición elegida. */
export type BacktestState =
  | { readonly kind: 'none' }
  | { readonly kind: 'loading'; readonly backtestId: string }
  | {
      readonly kind: 'error';
      readonly backtestId: string;
      readonly message: string;
      readonly unauthenticated: boolean;
    }
  | { readonly kind: 'ready'; readonly data: LaboratoryBacktest; readonly readAtUtc: string };

/** El `id` de la tarjeta de la repetición elegida, que controla el botón de cada fila. */
export const BACKTEST_CARD_ID = 'laboratorio-backtest';

type Entry = LaboratoryBacktests['backtests'][number];
type Spec = NonNullable<LaboratoryBacktest['spec']>;
type Result = NonNullable<LaboratoryBacktest['result']>;
type Metrics = NonNullable<Result['metrics']>;

function SessionLink({ show }: { readonly show: boolean }) {
  return show ? (
    <p>
      <Link className="w-link" href="/acceso">
        Iniciar sesión
      </Link>
    </p>
  ) : null;
}

function windowCell(entry: Entry): string {
  return entry.variant === null
    ? WINDOW_NAMES[entry.window]
    : `${WINDOW_NAMES[entry.window]} · ${variantText(entry.variant)}`;
}

/** La paridad con su insignia: una diferencia es roja, con su texto y su icono. */
function ParityBadge({ parity }: { readonly parity: Entry['parity'] }) {
  return parity === 'match' ? (
    <Badge tone="aurora" icon="check">
      {PARITY_NAMES.match}
    </Badge>
  ) : parity === 'mismatch' ? (
    <Badge tone="rojo" icon="xOctagon">
      {PARITY_NAMES.mismatch}
    </Badge>
  ) : (
    <Badge tone="niebla" icon="circleDashed">
      {PARITY_NAMES.not_compared}
    </Badge>
  );
}

/**
 * Las repeticiones de las finalistas (ADR-0024 §9 y §10; concepto de interfaz §17): una fila por
 * repetición, de la más nueva a la más vieja, con su ventana y su variante, su estado, su paridad, su
 * búsqueda y su versión de estrategia, sin cifras de desempeño, que van con su contexto en la tarjeta
 * de debajo. El botón de cada fila solo elige cuál se muestra; no cambia nada. Recibe el estado y no
 * pide nada.
 */
export function BacktestsView({
  state,
  selectedId = null,
  onSelect,
}: {
  readonly state: BacktestsState;
  readonly selectedId?: string | null;
  readonly onSelect?: (backtestId: string) => void;
}) {
  return (
    <Card
      title="Repeticiones de las finalistas"
      subtitle="Backtests con el evaluador de buoh, en el VPS"
      headingLevel={2}
      actions={<HelpLink topic="filtros" />}
    >
      {state.kind === 'loading' ? (
        <p className="b-secondary">Cargando las repeticiones…</p>
      ) : state.kind === 'error' ? (
        <Callout tone="rojo" icon="alertTriangle" title="No se pudieron cargar las repeticiones">
          {state.message}
          <SessionLink show={state.unauthenticated} />
        </Callout>
      ) : state.data.backtests.length === 0 ? (
        <p className="b-secondary">
          Todavía no hay repeticiones: al terminar una búsqueda con finalistas, el motor repite cada
          una con el evaluador de buoh, en el entrenamiento, en la validación y en sus variantes, y
          registra aquí cada repetición. Vuelve a abrir la página más tarde.
        </p>
      ) : (
        <div className="w-table-wrap">
          <table className="b-table">
            <thead>
              <tr>
                <th scope="col">Registrada</th>
                <th scope="col">Ventana</th>
                <th scope="col">Estado</th>
                <th scope="col">Paridad</th>
                <th scope="col">Búsqueda</th>
                <th scope="col">Versión de estrategia</th>
                <th scope="col">Identificador</th>
                <th scope="col">Detalle</th>
              </tr>
            </thead>
            <tbody>
              {state.data.backtests.map((entry) => (
                <tr key={entry.backtest_id}>
                  <td className="b-num w-small">{formatUtc(entry.registered_at_utc)}</td>
                  <td className="w-small">{windowCell(entry)}</td>
                  <td className="w-small">{statusText(entry)}</td>
                  <td>
                    <ParityBadge parity={entry.parity} />
                  </td>
                  <td className="b-num w-small">{shortId(entry.search_id)}</td>
                  <td className="b-num w-small">{shortId(entry.strategy_version_id)}</td>
                  <td className="b-num w-small">{shortId(entry.backtest_id)}</td>
                  <td>
                    <button
                      type="button"
                      className="b-button b-button--secondary"
                      aria-controls={BACKTEST_CARD_ID}
                      aria-pressed={selectedId === entry.backtest_id}
                      onClick={() => onSelect?.(entry.backtest_id)}
                    >
                      Ver resultado y contexto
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
          {`Se muestran las ${String(LABORATORY_BACKTESTS_MAX)} más recientes: hay otras más viejas.`}
        </p>
      ) : null}
      <p className="b-secondary w-small">
        {`Las repeticiones que registró la credencial del motor de tu cuenta, de la más nueva a la más vieja. Cada una es un backtest de una finalista, con el evaluador de buoh, que corrió en el VPS: es investigación, no evidencia. La paridad dice si sus decisiones son las que calculó el motor en Python; las variantes y las fallidas no se comparan. Las horas son UTC.${state.kind === 'ready' ? ` Leído el ${formatUtc(state.readAtUtc)}; esta lista no se actualiza sola.` : ''}`}
      </p>
    </Card>
  );
}

/** Lo demás que mide un resultado terminado, junto a su bloque de contexto. */
function MetricsDetail({ metrics }: { readonly metrics: Metrics }) {
  return (
    <DataMeta
      items={[
        ['Ganancias', outcomeText(metrics.wins)],
        [
          'Tasa de acierto',
          metrics.hit_rate_percent === null
            ? 'Sin operaciones'
            : fixed6PercentText(metrics.hit_rate_percent),
        ],
        ['Operaciones por su cierre', causesText(metrics.trades_by_close_cause, CLOSE_CAUSE_NAMES)],
        [
          'Operaciones por día UTC con datos',
          metrics.trades_per_day === null
            ? 'Sin días con datos'
            : fixed6Text(metrics.trades_per_day),
        ],
        [
          'Exposición',
          `${fixed6PercentText(metrics.exposure_percent)} del tiempo de la ventana con una posición abierta`,
        ],
        ['Decisiones omitidas', causesText(metrics.omitted_by_cause, OMIT_CAUSE_NAMES)],
        ['Tiempo detenida', stoppedText(metrics.stopped_ms_by_cause)],
        ['Resultados aparte', apartText(metrics)],
        ['Incidencias de los datasets de la serie', incidentsText(metrics.dataset_incidents)],
      ]}
    />
  );
}

function ResultDetail({
  entry,
  spec,
  result,
}: {
  readonly entry: Entry;
  readonly spec: Spec | null;
  readonly result: Result;
}) {
  const { metrics } = result;
  return (
    <div className="w-stack">
      <DataMeta
        items={[
          ['Dónde corrió', RUNNER_NAMES[result.environment.runner]],
          ['Estado', statusText(result)],
          ['Partes', partsText(result)],
          ['CPU', result.environment.cpu_model],
        ]}
      />
      {metrics === null ? (
        <p className="b-secondary">
          {result.status === 'failed'
            ? 'Falló sin resultado: un backtest que falla no deja métricas, ni decisiones, ni posiciones, así que nada a medias entra en un resultado.'
            : 'El resultado no trae métricas.'}
        </p>
      ) : spec === null ? (
        <p className="b-secondary">
          Sin su BacktestSpec, buoh no muestra ninguna cifra de esta repetición: le faltarían su
          período, sus costos y sus versiones, y una cifra nunca va sin su contexto.
        </p>
      ) : (
        <>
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
            context={backtestContext(entry, spec, result, metrics)}
          />
          <MetricsDetail metrics={metrics} />
        </>
      )}
    </div>
  );
}

function BacktestDetail({
  backtest,
  readAtUtc,
}: {
  readonly backtest: LaboratoryBacktest;
  readonly readAtUtc: string;
}) {
  const { backtest: entry, spec, result } = backtest;
  return (
    <div className="w-stack">
      <h3>{`${windowCell(entry)} · ${statusText(entry)}`}</h3>
      <p>
        <ParityBadge parity={entry.parity} />
      </p>
      {entry.parity === 'mismatch' ? (
        <Callout tone="rojo" icon="alertTriangle" title="Las decisiones no coinciden con el motor">
          El evaluador de buoh no tomó las mismas decisiones que el motor en Python. Esa versión del
          motor eligió sus finalistas con cifras que buoh no repite, así que no puede congelar
          ninguna candidata hasta que una versión nueva lo corrija (ADR-0024 §9).
        </Callout>
      ) : null}
      <DataMeta
        items={[
          [
            'Identificador',
            <span key="id" className="b-num">
              {entry.backtest_id}
            </span>,
          ],
          [
            'Búsqueda',
            <span key="search" className="b-num">
              {entry.search_id}
            </span>,
          ],
          [
            'Versión de estrategia',
            <span key="version" className="b-num">
              {entry.strategy_version_id}
            </span>,
          ],
          ['Variante', variantText(entry.variant)],
          ['Registrada', formatUtc(entry.registered_at_utc)],
          [
            'Resultado en permanente/',
            <span key="r" className="b-num">
              {shortHex(entry.result_sha256)}
            </span>,
          ],
        ]}
      />
      <h3>Lo que probó</h3>
      {spec === null ? (
        <Callout tone="rojo" icon="alertTriangle" title="Su BacktestSpec no es válido">
          El BacktestSpec guardado en permanente/ falta, no cumple su contrato o su nombre no es el
          hash de su contenido. Sin él no se sabe con qué ventana, serie, costos ni latencia corrió,
          así que buoh no muestra ninguna cifra de esta repetición.
        </Callout>
      ) : (
        <DataMeta
          items={[
            ['Período', periodText(spec)],
            ['Serie', seriesText(spec)],
            [
              'Ejecución',
              `latencia de ${String(spec.execution.latency_ms)} ms; costos ×${spec.execution.cost_scale.replace('.', ',')}`,
            ],
          ]}
        />
      )}
      <h3>Resultado</h3>
      {result === null ? (
        <Callout tone="rojo" icon="alertTriangle" title="Su resultado no es válido">
          {`El resultado ${shortHex(entry.result_sha256)} guardado en permanente/ falta, no cumple su contrato o su nombre no es el hash de su contenido. buoh no muestra ninguna cifra de esta repetición.`}
        </Callout>
      ) : (
        <ResultDetail entry={entry} spec={spec} result={result} />
      )}
      <p className="b-secondary w-small">
        {`Los mercados son de Deriv, y las horas, UTC. Leído el ${formatUtc(readAtUtc)}; este detalle no se actualiza solo.`}
      </p>
    </div>
  );
}

/**
 * La tarjeta de la repetición elegida (ADR-0024 §10, «El Laboratorio»; concepto de interfaz §17): su
 * fila, lo que probó y su resultado con su bloque de contexto, sin controles para cambiar nada.
 * Recibe el estado y no pide nada.
 */
export function BacktestView({ state }: { readonly state: BacktestState }) {
  return (
    <Card
      title="Resultado y contexto"
      subtitle="La cifra nunca va sola"
      headingLevel={2}
      actions={<HelpLink topic="filtros" />}
    >
      <div id={BACKTEST_CARD_ID} aria-live="polite">
        {state.kind === 'none' ? (
          <p className="b-secondary">
            Elige una repetición de la lista, o una finalista de la búsqueda elegida, para ver su
            resultado con su contexto.
          </p>
        ) : state.kind === 'loading' ? (
          <p className="b-secondary">Cargando la repetición…</p>
        ) : state.kind === 'error' ? (
          <Callout tone="rojo" icon="alertTriangle" title="No se pudo cargar la repetición">
            {state.message}
            <SessionLink show={state.unauthenticated} />
          </Callout>
        ) : (
          <BacktestDetail backtest={state.data} readAtUtc={state.readAtUtc} />
        )}
      </div>
    </Card>
  );
}
