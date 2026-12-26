import type {
  ShadowEngineStatus,
  SignalsEngine,
  StrategyVersion,
  StrategyVersions,
} from '@buoh/contracts';
import { Badge, Callout, Card, ModeBadge } from '@buoh/design-system/react';
import { formatUtc, LIFECYCLE_PRESENTATION } from '@buoh/prototype-data';
import Link from 'next/link';
import { DataMeta } from '../Pieces';
import { causesText, isFresh, statusAgeText } from '../senales/textos';
import { HelpLink } from './Ayuda';
import { EVIDENCE_CARD_ID } from './Evidencia';
import { LIFECYCLE_ACTORS, strategyRules, timeframeText, versionTitle } from './reglas';
import { STRATEGY_LIFECYCLE_EVENTS_MAX, STRATEGY_VERSIONS_MAX } from './respuesta';
import { DEMONSTRATION_MARK } from './textos-evidencia';

/** Lo que se sabe de la lista: leyendo, un fallo con su texto fijo, o la respuesta y su hora UTC. */
export type VersionsState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string; readonly unauthenticated: boolean }
  | { readonly kind: 'ready'; readonly data: StrategyVersions; readonly readAtUtc: string };

/** Lo que se sabe de la versión elegida: ninguna, leyendo, un fallo o la respuesta. */
export type VersionState =
  | { readonly kind: 'none' }
  | { readonly kind: 'loading'; readonly versionId: string }
  | {
      readonly kind: 'error';
      readonly versionId: string;
      readonly message: string;
      readonly unauthenticated: boolean;
    }
  | { readonly kind: 'ready'; readonly data: StrategyVersion; readonly readAtUtc: string };

/** El `id` de la tarjeta de la versión elegida, que controla el botón de cada fila. */
export const VERSION_CARD_ID = 'laboratorio-version';

type Definition = StrategyVersion['definition'];
type Event = StrategyVersion['lifecycle'][number];

/** El principio de un identificador `sha256:`, como en Datos. */
const shortId = (id: string) => `${id.slice(0, 19)}…`;

/** El mercado en la tabla: el símbolo, los datos y el intervalo. */
function marketCell(definition: Definition): string {
  const { data, symbol, timeframe } = definition.market;
  const source = data === 'ticks' ? 'ticks de buoh' : 'velas de Deriv';
  return `${symbol} · ${source} · ${timeframeText(timeframe)}`;
}

/** El contrato en la tabla: su tipo y su multiplicador o su duración. */
function contractCell(definition: Definition): string {
  const { contract } = definition;
  if ('duration' in contract) {
    const { duration, duration_unit: unit } = contract.duration;
    return `${contract.contract_type} · ${String(duration)} ${unit === 't' ? 'ticks' : unit === 's' ? 's' : 'min'}`;
  }
  return `${contract.contract_type} ×${String(contract.multiplier)}`;
}

/**
 * El estado con su insignia, que lleva su texto y su icono, y quién lo puso, cuándo y por qué. Una
 * versión `active` que el motor de señales tiene detenida se muestra en pausa, con sus causas
 * (ADR-0022 §10; ADR-0026 §4): esas detenciones están en el registro del motor, no en el de la API.
 */
function StateCell({
  event,
  engine = null,
  age = null,
}: {
  readonly event: Event;
  readonly engine?: ShadowEngineStatus['versions'][number] | null;
  /** Hace cuánto guardó el motor ese estado, si tiene más de 3 minutos; `null` si está al día. */
  readonly age?: string | null;
}) {
  const held = event.state === 'active' && engine !== null && !engine.running ? engine : null;
  const look = LIFECYCLE_PRESENTATION[held === null ? event.state : 'paused'];
  return (
    <div className="w-stack">
      <Badge tone={look.tone} icon={look.icon}>
        {held === null ? look.label : `${look.label}: detenida por el motor`}
      </Badge>
      {held === null ? null : (
        <span className="b-secondary w-small">
          {`Causas: ${causesText(held.stop_causes)}.${age === null ? '' : ` Según su último estado, de hace ${age}.`}`}
        </span>
      )}
      <div className="b-secondary w-small">
        <span className="b-num">{formatUtc(event.recorded_at_utc)}</span>
        {` · ${LIFECYCLE_ACTORS[event.actor]} · motivo: `}
        <code>{event.reason}</code>
      </div>
    </div>
  );
}

/**
 * La lista de versiones (ADR-0022 §10; concepto de interfaz §15): una fila por versión, de la más
 * nueva a la más vieja, con su estrategia y su versión semántica, la marca de demostración si lo es
 * ella o la congelada de la que viene (ADR-0025 §11), su mercado, su contrato, su modo, su último
 * estado, su registro y su identificador. El botón de cada fila elige la versión cuyas reglas,
 * cuyo ciclo de vida y cuyo informe de evidencia se muestran debajo; no cambia nada. Recibe el estado
 * y no pide nada.
 */
export function VersionesView({
  state,
  selectedId = null,
  onSelect,
  engine = null,
}: {
  readonly state: VersionsState;
  readonly selectedId?: string | null;
  readonly onSelect?: (versionId: string) => void;
  /** El último estado del motor de señales, con las versiones que sigue y la hora de su lectura. */
  readonly engine?: SignalsEngine | null;
}) {
  const status = engine?.status ?? null;
  const age =
    engine === null || status === null || isFresh(status, engine.read_at_utc)
      ? null
      : statusAgeText(status, engine.read_at_utc);
  return (
    <Card
      title="Versiones de estrategia"
      subtitle="Inmutables: un cambio crea otra"
      headingLevel={2}
      actions={<HelpLink topic="estrategias" />}
    >
      {state.kind === 'loading' ? (
        <p className="b-secondary">Cargando las versiones de estrategia…</p>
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
      ) : state.data.versions.length === 0 ? (
        <p className="b-secondary">
          Todavía no hay versiones de estrategia: el motor de investigación registra aquí cada
          candidata que congela. Vuelve a abrir la página más tarde.
        </p>
      ) : (
        <div className="w-table-wrap">
          <table className="b-table">
            <thead>
              <tr>
                <th scope="col">Estrategia</th>
                <th scope="col">Mercado</th>
                <th scope="col">Contrato</th>
                <th scope="col">Modo</th>
                <th scope="col">Estado</th>
                <th scope="col">Registrada</th>
                <th scope="col">Identificador</th>
                <th scope="col">Detalle</th>
              </tr>
            </thead>
            <tbody>
              {state.data.versions.map((version) => (
                <tr key={version.version_id}>
                  <td>
                    <strong>{version.definition.strategy_id}</strong>
                    <div className="b-num w-small">{`v${version.definition.semantic_version}`}</div>
                    {version.demonstration ? (
                      <Badge tone="violeta" icon="flask">
                        {DEMONSTRATION_MARK}
                      </Badge>
                    ) : null}
                  </td>
                  <td className="w-small">{marketCell(version.definition)}</td>
                  <td className="b-num w-small">{contractCell(version.definition)}</td>
                  <td>
                    <ModeBadge mode={version.definition.execution_mode} />
                  </td>
                  <td>
                    <StateCell
                      event={version.state}
                      engine={
                        status?.versions.find(
                          (item) => item.strategy_version_id === version.version_id,
                        ) ?? null
                      }
                      age={age}
                    />
                  </td>
                  <td className="b-num w-small">{formatUtc(version.registered_at_utc)}</td>
                  <td className="b-num w-small">{shortId(version.version_id)}</td>
                  <td>
                    <button
                      type="button"
                      className="b-button b-button--secondary"
                      aria-controls={`${VERSION_CARD_ID} ${EVIDENCE_CARD_ID}`}
                      aria-pressed={selectedId === version.version_id}
                      onClick={() => onSelect?.(version.version_id)}
                    >
                      Ver reglas, ciclo de vida e informe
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
          {`Se muestran las ${String(STRATEGY_VERSIONS_MAX)} más recientes: hay otras más viejas.`}
        </p>
      ) : null}
      <p className="b-secondary w-small">
        {`Las versiones de estrategia de tu cuenta, de la más nueva a la más vieja, con su último estado. Los mercados y los contratos son de Deriv, y las horas, UTC. Una versión no se modifica ni se borra: retirarla es su último estado. Una candidata de demostración, y la versión de shadow que sale de ella, llevan su marca.${state.kind === 'ready' ? ` Leído el ${formatUtc(state.readAtUtc)}; esta lista no se actualiza sola.` : ''}`}
      </p>
    </Card>
  );
}

/** Las reglas en palabras, una por fila. */
function RulesTable({ definition }: { readonly definition: Definition }) {
  return (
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
  );
}

/** Los eventos del ciclo de vida, del más nuevo al más viejo. */
function LifecycleTable({ version }: { readonly version: StrategyVersion }) {
  return (
    <div className="w-table-wrap">
      <table className="b-table">
        <thead>
          <tr>
            <th scope="col">Hora</th>
            <th scope="col">Estado</th>
            <th scope="col">Quién</th>
            <th scope="col">Motivo</th>
            <th scope="col">Entrada de auditoría</th>
          </tr>
        </thead>
        <tbody>
          {version.lifecycle.map((event) => {
            const look = LIFECYCLE_PRESENTATION[event.state];
            return (
              <tr key={event.event_id}>
                <td className="b-num w-small">{formatUtc(event.recorded_at_utc)}</td>
                <td>
                  <Badge tone={look.tone} icon={look.icon}>
                    {look.label}
                  </Badge>
                </td>
                <td className="w-small">{LIFECYCLE_ACTORS[event.actor]}</td>
                <td className="w-small">
                  <code>{event.reason}</code>
                </td>
                <td className="b-num w-small">{event.audit_event_id}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** La versión elegida, con su descripción, su origen, sus reglas y su ciclo de vida. */
function VersionDetail({
  version,
  readAtUtc,
}: {
  readonly version: StrategyVersion;
  readonly readAtUtc: string;
}) {
  const { definition } = version;
  const { origin, promoted_from: promoted } = definition;
  return (
    <div className="w-stack">
      <h3>{versionTitle(definition)}</h3>
      <p className="b-secondary" style={{ whiteSpace: 'pre-line' }}>
        {definition.description}
      </p>
      <DataMeta
        items={[
          ['Modo', <ModeBadge key="modo" mode={definition.execution_mode} />],
          [
            'Identificador',
            <span key="id" className="b-num">
              {version.version_id}
            </span>,
          ],
          ['Registrada', formatUtc(version.registered_at_utc)],
          [
            'Origen',
            `Motor de investigación: candidata ${String(origin.candidate_number)} de la búsqueda ${shortId(origin.search_id)}`,
          ],
          [
            'Viene de',
            promoted === null
              ? 'Ninguna: no es una promoción a shadow'
              : `La versión ${shortId(promoted.version_id)}, con la evaluación ${promoted.evaluation_id}`,
          ],
          [
            'Perfil de calidad',
            `${definition.market.quality_profile_id} (${definition.market.quality_profile_sha256.slice(0, 12)}…)`,
          ],
        ]}
      />
      <h3>Reglas</h3>
      <RulesTable definition={definition} />
      <h3>Ciclo de vida</h3>
      <LifecycleTable version={version} />
      {version.truncated ? (
        <p className="b-secondary w-small">
          {`Se muestran los ${String(STRATEGY_LIFECYCLE_EVENTS_MAX)} eventos más recientes: hay otros más viejos.`}
        </p>
      ) : null}
      <p className="b-secondary w-small">
        {`Un cambio de estado no cambia la versión. Las horas son UTC. Leído el ${formatUtc(readAtUtc)}; este detalle no se actualiza solo.`}
      </p>
    </div>
  );
}

/**
 * La tarjeta de la versión elegida (ADR-0022 §10; concepto de interfaz §15): sus reglas en palabras y
 * los eventos de su ciclo de vida, sin controles para cambiar nada. Recibe el estado y no pide nada.
 */
export function VersionView({ state }: { readonly state: VersionState }) {
  return (
    <Card
      title="Reglas y ciclo de vida"
      subtitle="Lo que hace la versión, en palabras"
      headingLevel={2}
      actions={<HelpLink topic="estrategias" />}
    >
      <div id={VERSION_CARD_ID} aria-live="polite">
        {state.kind === 'none' ? (
          <p className="b-secondary">
            Elige una versión de la lista para ver sus reglas en palabras y su ciclo de vida.
          </p>
        ) : state.kind === 'loading' ? (
          <p className="b-secondary">Cargando la versión…</p>
        ) : state.kind === 'error' ? (
          <Callout tone="rojo" icon="alertTriangle" title="No se pudo cargar la versión">
            {state.message}
            {state.unauthenticated ? (
              <p>
                <Link className="w-link" href="/acceso">
                  Iniciar sesión
                </Link>
              </p>
            ) : null}
          </Callout>
        ) : (
          <VersionDetail version={state.data} readAtUtc={state.readAtUtc} />
        )}
      </div>
    </Card>
  );
}
