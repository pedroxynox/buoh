import type { SignalsEngineEvents, StrategyVersions } from '@buoh/contracts';
import { Callout, Card } from '@buoh/design-system/react';
import Link from 'next/link';
import { definitionsOf, RegistroTable } from '../senales/Registro';
import { SIGNALS_ENGINE_EVENTS_MAX } from '../senales/respuesta';

/**
 * Lo que se sabe de los eventos del motor de señales: leyendo, un fallo con su texto fijo, o la
 * respuesta con las versiones de la cuenta, para nombrarlas (`null` si su lista no se pudo leer).
 */
export type EngineEventsState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string; readonly unauthenticated: boolean }
  | {
      readonly kind: 'ready';
      readonly data: SignalsEngineEvents;
      readonly versions: StrategyVersions | null;
    };

/**
 * Los eventos del motor de señales en la Auditoría (`F2-AUDIT-001`; ADR-0026 §4; concepto de
 * interfaz §12 y §19): las activaciones, las detenciones, las vueltas, los incidentes de integridad,
 * las faltas del motor y las retiradas que registró para las versiones de la cuenta, del más nuevo al
 * más viejo, sin controles. Las pausas, las reanudaciones y las retiradas del propietario están en
 * los eventos de la cuenta, de arriba. Recibe el estado y no pide nada.
 */
export function EventosDelMotorView({ state }: { readonly state: EngineEventsState }) {
  return (
    <Card
      title="Eventos del motor de señales"
      subtitle="Su registro de cada versión en shadow"
      headingLevel={2}
    >
      {state.kind === 'loading' ? (
        <p className="b-secondary">Cargando los eventos del motor de señales…</p>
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
      ) : state.data.events.length === 0 ? (
        <p className="b-secondary">
          Todavía no hay eventos: el motor de señales los registra cuando sigue una versión que
          aprobaste para shadow.
        </p>
      ) : (
        <RegistroTable
          rows={state.data.events}
          definitions={definitionsOf(state.versions?.versions ?? [])}
          caption="Las horas son las del instante de cada fila, en UTC."
        />
      )}
      {state.kind === 'ready' && state.data.truncated ? (
        <p className="b-secondary w-small">
          {`Se muestran los ${String(SIGNALS_ENGINE_EVENTS_MAX)} más recientes: hay otros más viejos.`}
        </p>
      ) : null}
      <p className="b-secondary w-small">
        Las detenciones y las vueltas solas las registra el motor, no la cuenta: aquí están sus
        activaciones, detenciones, vueltas, incidentes de integridad, faltas del motor y retiradas.
        Tus pausas, reanudaciones y retiradas están en los eventos de la cuenta. El registro del
        motor no vence y no se cambia.
      </p>
    </Card>
  );
}
