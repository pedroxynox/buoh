import type { SignalEvent, Signals, StrategyDefinition } from '@buoh/contracts';
import { SERVICE_HEALTH_PRESENTATION } from '@buoh/design-system';
import { Badge, Callout, Card, ModeBadge } from '@buoh/design-system/react';
import { formatUtc } from '@buoh/prototype-data';
import Link from 'next/link';
import { SIGNALS_MAX } from './respuesta';
import {
  contractText,
  indicatorValuesText,
  serverNowMs,
  SHADOW_OMIT_CAUSE_NAMES,
  signalStatus,
  versionName,
  type SignalStatus,
} from './textos';

/** Lo que se sabe de las señales: leyendo, un fallo con su texto fijo, o la respuesta y cuándo llegó. */
export type SignalsState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string; readonly unauthenticated: boolean }
  | {
      readonly kind: 'ready';
      readonly data: Signals;
      /** La hora del navegador al llegar, para contar desde la de la lectura de la API. */
      readonly receivedAtMs: number;
    };

/** La insignia del estado de una señal: nunca «Vigente» si venció (`F2-SIGNAL-001`). */
function StatusBadge({ status }: { readonly status: SignalStatus }) {
  switch (status.kind) {
    case 'vigente':
      return (
        <Badge tone="aurora" icon="clock">
          Vigente
        </Badge>
      );
    case 'vencida':
      return (
        <Badge tone="niebla" icon="circleSlash">
          Vencida
        </Badge>
      );
    case 'terminada':
      return (
        <Badge tone="niebla" icon="circleSlash">
          {`Terminada: ${SHADOW_OMIT_CAUSE_NAMES[status.cause]}`}
        </Badge>
      );
    case 'retirada':
      return (
        <Badge tone="niebla" icon="circleSlash">
          Terminada: la versión se retiró
        </Badge>
      );
    case 'omitida':
      return (
        <Badge tone="naranja" icon="alertTriangle">
          {`Omitida: ${SHADOW_OMIT_CAUSE_NAMES[status.cause]}`}
        </Badge>
      );
  }
}

/** La calidad de los datos en la decisión: la salud, la antigüedad del último dato y las marcas del tick. */
function qualityText(quality: SignalEvent['quality']): string {
  const health = SERVICE_HEALTH_PRESENTATION[quality.service_health].label;
  const age =
    quality.data_age_ms === null
      ? 'sin datos todavía'
      : `último dato de hace ${String(quality.data_age_ms)} ms`;
  const flags =
    quality.tick_flags.length === 0
      ? ''
      : `; el tick ${quality.tick_flags
          .map((flag) =>
            flag === 'delivery_delayed' ? 'llegó con retraso' : 'llegó después de un hueco',
          )
          .join(' y ')}`;
  return `Salud ${health}, ${age}${flags}.`;
}

/** Una señal, en su tarjeta (concepto de interfaz §4, «Tarjeta de señal»). */
function SenalCard({
  signal,
  status,
  definitions,
}: {
  readonly signal: SignalEvent;
  readonly status: SignalStatus;
  readonly definitions: ReadonlyMap<string, StrategyDefinition>;
}) {
  const id = `senal-${signal.signal_id.slice(7, 19)}`;
  const many = signal.count > 1;
  return (
    <article className="w-signal" aria-labelledby={`${id}-t`}>
      <header className="w-signal__header">
        <div>
          <h3 id={`${id}-t`} className="w-signal__title">
            {versionName(signal.strategy.version_id, definitions)}
          </h3>
          <p className="b-muted w-small">
            <span className="b-num">{signal.symbol}</span>
            {` · ${contractText(signal.contract)}`}
          </p>
        </div>
        <ModeBadge mode={signal.execution_mode} />
      </header>
      <dl className="w-signal__facts">
        <div>
          <dt>{many ? 'Primera' : 'Decidida'}</dt>
          <dd className="b-num">{formatUtc(signal.instant_utc)}</dd>
        </div>
        {many ? (
          <div>
            <dt>{`Última (${String(signal.count)} omitidas)`}</dt>
            <dd className="b-num">{formatUtc(signal.last_instant_utc)}</dd>
          </div>
        ) : null}
        <div>
          <dt>Compra</dt>
          <dd className="b-num">{formatUtc(signal.purchase_utc)}</dd>
        </div>
        <div>
          <dt>Vence</dt>
          <dd className="b-num">{formatUtc(signal.expires_utc)}</dd>
        </div>
        <div>
          <dt>Estado</dt>
          <dd>
            <StatusBadge status={status} />
          </dd>
        </div>
      </dl>
      <p className="b-secondary w-small">
        {`Indicadores, en el orden de su definición: ${indicatorValuesText(signal.condition.indicator_values)}. ${qualityText(signal.quality)}`}
      </p>
      <footer className="w-signal__footer">
        <span className="b-muted w-small">
          {`Una señal no es una orden. Evidencia: el informe ${signal.evidence.report_id.slice(0, 19)}… y su aprobación ${signal.evidence.approval_audit_event_id.slice(0, 8)}.`}
        </span>
        <Link className="w-link" href="/laboratorio">
          Ver la evidencia
        </Link>
      </footer>
    </article>
  );
}

/**
 * Las señales de la sección Señales (`F2-SIGNAL-001`; ADR-0026 §6; concepto de interfaz §19): las de
 * las versiones de la cuenta, emitidas y omitidas, de la más nueva a la más vieja, cada una con su
 * versión, su símbolo, su contrato, su instante, su compra, su vencimiento, su estado, sus
 * indicadores, la calidad de sus datos, su modo y su evidencia. Una señal emitida está vigente solo
 * antes de su vencimiento, contado cada segundo con `nowMs`, sin la omisión que la termina y si su
 * versión no está retirada. Recibe el estado y la hora del navegador, y no pide nada.
 */
export function SenalesView({
  state,
  definitions,
  nowMs,
  retired = new Set(),
}: {
  readonly state: SignalsState;
  readonly definitions: ReadonlyMap<string, StrategyDefinition>;
  /** La hora del navegador, cada segundo; `null` antes del primero. */
  readonly nowMs: number | null;
  /** Las versiones retiradas de la cuenta: sus señales ya no están vigentes. */
  readonly retired?: ReadonlySet<string>;
}) {
  return (
    <Card title="Señales" subtitle="Propuestas del motor, nunca órdenes" headingLevel={2}>
      {state.kind === 'loading' ? (
        <p className="b-secondary">Cargando las señales…</p>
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
      ) : state.data.signals.length === 0 ? (
        <p className="b-secondary">
          Todavía no hay señales: el motor las da cuando una versión que aprobaste cumple su regla
          de entrada, y las que no da por la política de datos o por sus límites quedan como
          omitidas.
        </p>
      ) : (
        <div className="w-grid w-grid--3">
          {state.data.signals.map((signal) => (
            <SenalCard
              key={signal.signal_id}
              signal={signal}
              definitions={definitions}
              status={signalStatus(
                signal,
                state.data.signals,
                serverNowMs(
                  state.data.read_at_utc,
                  state.receivedAtMs,
                  nowMs ?? state.receivedAtMs,
                ),
                retired,
              )}
            />
          ))}
        </div>
      )}
      {state.kind === 'ready' && state.data.truncated ? (
        <p className="b-secondary w-small">
          {`Se muestran las ${String(SIGNALS_MAX)} más recientes: hay otras más viejas.`}
        </p>
      ) : null}
      <p className="b-secondary w-small">
        {`Señales del modo shadow: nada se envía a Deriv ni a ningún bróker. Una señal vigente lo es hasta su vencimiento, y una vencida nunca se muestra como vigente. Los mercados y los contratos son de Deriv, y las horas, UTC.${state.kind === 'ready' ? ` Leído el ${formatUtc(state.data.read_at_utc)}; la lista se vuelve a pedir cada 30 segundos.` : ''}`}
      </p>
    </Card>
  );
}
