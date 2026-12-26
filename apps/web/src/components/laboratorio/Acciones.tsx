import type {
  ShadowEngineStatus,
  StrategyActionName,
  StrategyActionRequest,
  StrategyEngineLog,
  StrategyVersion,
  SignalsEngine,
} from '@buoh/contracts';
import { Badge, Callout, Card } from '@buoh/design-system/react';
import { formatUtc } from '@buoh/prototype-data';
import Link from 'next/link';
import { RegistroTable } from '../senales/Registro';
import { hasManualCause, STRATEGY_ENGINE_LOG_MAX } from '../senales/respuesta';
import { isFresh, statusAgeText, versionStateText } from '../senales/textos';
import { HelpLink } from './Ayuda';
import { isOwnerText } from './respuesta-evidencia';

type StatusVersion = ShadowEngineStatus['versions'][number];

/** Lo que se sabe del estado del motor de señales en el Laboratorio: leyendo, un fallo o la respuesta. */
export type SignalsEngineState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string; readonly unauthenticated: boolean }
  | {
      readonly kind: 'ready';
      readonly data: SignalsEngine;
      readonly readAtUtc: string;
      readonly generation: number;
    };

/** Lo que se sabe del registro del motor de la versión elegida: ninguno, leyendo, un fallo o la respuesta. */
export type EngineLogState =
  | { readonly kind: 'none' }
  | { readonly kind: 'loading'; readonly versionId: string }
  | {
      readonly kind: 'error';
      readonly versionId: string;
      readonly message: string;
      readonly unauthenticated: boolean;
    }
  | { readonly kind: 'ready'; readonly data: StrategyEngineLog; readonly readAtUtc: string };

/**
 * La acción que el propietario está confirmando en la ventana flotante: cuál, sobre qué versión, su
 * texto y si se está enviando o falló, con el texto fijo de su fallo.
 */
export interface ActionDraft {
  readonly versionId: string;
  readonly action: StrategyActionName;
  readonly text: string;
  readonly status: 'editing' | 'sending' | 'error';
  readonly message?: string;
}

export const ACTION_DIALOG_TITLE = 'Confirmar la acción';
/** El `id` de la tarjeta de la versión en el motor de señales. */
export const SIGNALS_VERSION_CARD_ID = 'laboratorio-senales';

/** El cuerpo de la acción: el texto sin espacios de los extremos, o `null` si queda vacío. */
export function actionRequest(draft: ActionDraft): StrategyActionRequest {
  const text = draft.text.trim();
  return { action: draft.action, text: text === '' ? null : text };
}

/** Si se puede confirmar: sin enviarse, y con el texto que pide la acción, que pausar no exige. */
export function canConfirmAction(draft: ActionDraft): boolean {
  const { text } = actionRequest(draft);
  return (
    draft.status !== 'sending' && (text === null ? draft.action === 'pause' : isOwnerText(text))
  );
}

/** Lo que el último estado del motor dice de la versión, o `null` si no la nombra. */
export function engineVersionOf(
  engine: SignalsEngine | null,
  versionId: string,
): StatusVersion | null {
  return engine?.status?.versions.find((item) => item.strategy_version_id === versionId) ?? null;
}

/**
 * Las acciones que ofrece la tarjeta (ADR-0026 §4; ADR-0022 §10), en orden: pausar una versión
 * `active`; reanudar una `paused`, o una `active` que el motor tiene detenida por una causa que vuelve
 * solo a mano; y retirar una `active` o `paused`. Una retirada no tiene ninguna. La API vuelve a
 * comprobar cada una, con el estado del motor de ese momento.
 */
export function availableActions(
  state: StrategyVersion['lifecycle'][number]['state'],
  engine: StatusVersion | null,
): readonly StrategyActionName[] {
  if (state === 'active') {
    const stoppedByHand = engine !== null && hasManualCause(engine.stop_causes);
    return stoppedByHand ? ['pause', 'resume', 'retire'] : ['pause', 'retire'];
  }
  if (state === 'paused') {
    return ['resume', 'retire'];
  }
  return [];
}

const ACTION_BUTTONS: Readonly<Record<StrategyActionName, string>> = {
  pause: 'Pausar…',
  resume: 'Reanudar…',
  retire: 'Retirar…',
};

/**
 * La versión de shadow elegida en el motor de señales (ADR-0026 §4; concepto de interfaz §19): su
 * estado en el último minuto del motor, con sus causas y cómo vuelve, los botones que solo abren la
 * confirmación de cada acción y el registro del motor de esa versión, de la fila más nueva a la más
 * vieja. Para una versión congelada no aparece. Recibe el estado y no pide nada.
 */
export function SenalesVersionView({
  version,
  engine,
  log,
  onAction,
}: {
  /** La versión elegida, ya leída; `null` mientras no llega. */
  readonly version: StrategyVersion | null;
  readonly engine: SignalsEngineState;
  readonly log: EngineLogState;
  readonly onAction?: (action: StrategyActionName) => void;
}) {
  if (version?.definition.execution_mode !== 'shadow') {
    return null;
  }
  const state = version.lifecycle[0]?.state ?? 'retired';
  const data = engine.kind === 'ready' ? engine.data : null;
  const status = data?.status ?? null;
  const readAt = data?.read_at_utc ?? '';
  const inEngine = engineVersionOf(data, version.version_id);
  const actions = availableActions(state, inEngine);
  return (
    <Card
      title="En el motor de señales"
      subtitle="Cómo la sigue el motor shadow, y qué puedes hacer"
      headingLevel={2}
      actions={<HelpLink topic="estrategias" />}
    >
      <div id={SIGNALS_VERSION_CARD_ID} className="w-stack" aria-live="polite">
        {engine.kind === 'loading' ? (
          <p className="b-secondary">Cargando el estado del motor de señales…</p>
        ) : engine.kind === 'error' ? (
          <Callout tone="rojo" icon="alertTriangle" title="No se pudo cargar el estado del motor">
            {engine.message}
          </Callout>
        ) : status === null ? (
          <p className="b-secondary">
            El motor de señales todavía no guardó su estado: aún no está en marcha en producción.
          </p>
        ) : inEngine === null ? (
          <p className="b-secondary">
            {state === 'retired'
              ? 'Está retirada: el motor ya no la sigue.'
              : 'El motor todavía no la sigue: la activa en cuanto puede armar su arranque desde los datos publicados.'}
          </p>
        ) : (
          <div className="w-stack">
            {inEngine.running ? (
              <Badge tone="aurora" icon="check">
                En marcha
              </Badge>
            ) : (
              <Badge tone="naranja" icon="pauseCircle">
                Detenida por el motor
              </Badge>
            )}
            <p>{versionStateText(inEngine)}</p>
            <p className="b-secondary w-small">
              {isFresh(status, readAt)
                ? `Según su último minuto, guardado hace ${statusAgeText(status, readAt)}.`
                : `Su último minuto es de hace ${statusAgeText(status, readAt)}: no se puede reanudar hasta que el motor vuelva a dar su estado.`}
            </p>
          </div>
        )}
        {actions.length === 0 ? null : (
          <div className="w-row">
            {actions.map((action) => (
              <button
                key={action}
                type="button"
                className={action === 'retire' ? 'b-button b-button--secondary' : 'b-button'}
                onClick={() => onAction?.(action)}
              >
                {ACTION_BUTTONS[action]}
              </button>
            ))}
          </div>
        )}
        <EngineLog log={log} />
        <p className="b-secondary w-small">
          {`Pausar, reanudar o retirar no envía ninguna orden ni toca dinero: el motor lo aplica al leer el registro, cada 10 segundos. Una detención por datos degradados vuelve sola; las demás, solo si la reanudas, con un análisis escrito. Las horas son UTC.${engine.kind === 'ready' ? ` Leído el ${formatUtc(engine.readAtUtc)}; esta tarjeta no se actualiza sola.` : ''}`}
        </p>
      </div>
    </Card>
  );
}

function EngineLog({ log }: { readonly log: EngineLogState }) {
  if (log.kind === 'none') {
    return null;
  }
  if (log.kind === 'loading') {
    return <p className="b-secondary">Cargando su registro del motor…</p>;
  }
  if (log.kind === 'error') {
    return (
      <Callout tone="rojo" icon="alertTriangle" title="No se pudo cargar su registro">
        {log.message}
        {log.unauthenticated ? (
          <p>
            <Link className="w-link" href="/acceso">
              Iniciar sesión
            </Link>
          </p>
        ) : null}
      </Callout>
    );
  }
  if (log.data.rows.length === 0) {
    return <p className="b-secondary">El motor todavía no tiene registro de esta versión.</p>;
  }
  return (
    <div className="w-stack">
      <RegistroTable
        rows={log.data.rows}
        caption="Su registro del motor, de la fila más nueva a la más vieja, sin el paso del tiempo ni los registros de los lotes."
      />
      {log.data.truncated ? (
        <p className="b-secondary w-small">
          {`Se muestran las ${String(STRATEGY_ENGINE_LOG_MAX)} filas más recientes: hay otras más viejas.`}
        </p>
      ) : null}
    </div>
  );
}

/** Lo que hace cada acción, para la confirmación. */
const ACTION_EFFECTS: Readonly<Record<StrategyActionName, string>> = {
  pause:
    'El motor deja de decidir por ella hasta que la reanudes, con un análisis escrito. Una posición hipotética abierta sigue, y la cierra su contrato: su stop loss, su take profit, su vencimiento o su duración máxima. No envía ninguna orden ni toca dinero.',
  resume:
    'Levanta las causas que vuelven solo a mano: tu pausa, una deriva, la caída máxima, un perfil o un esquema distintos, un log que no se deriva o un incidente de integridad que ya vuelve a pasar. Si sigue abierta una causa de datos degradados, sigue detenida hasta que los datos cumplan su política. Si estaba detenida por la caída máxima, la caída se vuelve a contar desde ahora.',
  retire:
    'Es su último estado y no se puede deshacer: el motor deja de seguirla. Sus señales y su registro se conservan. Retirada, deja de contar en las 10 versiones de shadow.',
};

const ACTION_QUESTIONS: Readonly<Record<StrategyActionName, string>> = {
  pause: 'Pausar',
  resume: 'Reanudar',
  retire: 'Retirar',
};

const ACTION_LABELS: Readonly<Record<StrategyActionName, string>> = {
  pause: 'Por qué la pausas (opcional, queda en la auditoría)',
  resume: 'Tu análisis: qué pasó y por qué puede seguir (obligatorio, queda en la auditoría)',
  retire: 'Por qué la retiras (obligatorio, queda en la auditoría)',
};

const ACTION_CONFIRMS: Readonly<Record<StrategyActionName, string>> = {
  pause: 'Sí, pausar',
  resume: 'Sí, reanudar',
  retire: 'Sí, retirar',
};

/**
 * La confirmación de una acción, en la ventana flotante (ADR-0026 §4): qué versión, qué hace y el
 * texto del propietario, que reanudar y retirar exigen, con los botones para confirmar o volver.
 * Recibe el borrador y no pide nada.
 */
export function AccionConfirmacionView({
  draft,
  version,
  onText,
  onConfirm,
  onCancel,
}: {
  readonly draft: ActionDraft;
  readonly version: StrategyVersion;
  readonly onText?: (text: string) => void;
  readonly onConfirm?: () => void;
  readonly onCancel?: () => void;
}) {
  const required = draft.action !== 'pause';
  return (
    <div className="w-stack">
      <p>
        <strong>
          {`¿${ACTION_QUESTIONS[draft.action]} ${version.definition.strategy_id} v${version.definition.semantic_version} en shadow?`}
        </strong>
      </p>
      <p className="b-secondary">{ACTION_EFFECTS[draft.action]}</p>
      <div className="b-field">
        <label className="b-field__label" htmlFor="laboratorio-accion-texto">
          {ACTION_LABELS[draft.action]}
        </label>
        <textarea
          id="laboratorio-accion-texto"
          className="b-input"
          rows={3}
          maxLength={1000}
          value={draft.text}
          required={required}
          disabled={draft.status === 'sending'}
          onChange={(event) => onText?.(event.target.value)}
        />
      </div>
      {draft.status === 'error' ? (
        <Callout tone="rojo" icon="alertTriangle" title="No se aplicó">
          {draft.message ?? 'Ocurrió un error inesperado. Inténtalo de nuevo.'}
        </Callout>
      ) : null}
      <div className="w-row">
        <button
          type="button"
          className="b-button"
          disabled={!canConfirmAction(draft)}
          onClick={() => onConfirm?.()}
        >
          {draft.status === 'sending' ? 'Enviando…' : ACTION_CONFIRMS[draft.action]}
        </button>
        <button
          type="button"
          className="b-button b-button--secondary"
          disabled={draft.status === 'sending'}
          onClick={() => onCancel?.()}
        >
          Volver sin cambiar nada
        </button>
      </div>
    </div>
  );
}
