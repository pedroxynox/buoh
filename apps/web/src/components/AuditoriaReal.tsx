'use client';

import type { AuditActor, AuditEvent } from '@buoh/contracts';
import { Callout, Card, PhaseLock } from '@buoh/design-system/react';
import { formatUtc } from '@buoh/prototype-data';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { PageHeader } from './AppShell';
import { EventosDeDatosView, type DataEventsState } from './auditoria/EventosDeDatos';
import { EventosDelMotorView, type EngineEventsState } from './auditoria/EventosDelMotor';
import { api, ApiCallError, describeFailure } from './auth/api';

type State =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string; readonly unauthenticated: boolean }
  | { readonly kind: 'ready'; readonly events: readonly AuditEvent[] };

export const ACTOR: Readonly<Record<AuditActor, string>> = {
  account: 'Propietario',
  operator: 'Consola (operador)',
  system: 'Sistema',
  anonymous: 'Sin sesión',
  research_engine: 'Motor de investigación',
};

/** Por qué se rechazaron peticiones del motor de investigación (ADR-0023 §5). */
const RESEARCH_REJECTION: Readonly<
  Record<Extract<AuditEvent, { action: 'research_requests_rejected' }>['reason'], string>
> = {
  address_not_allowed: 'Peticiones del motor desde una dirección que no es la del VPS',
  limit_reached: 'Peticiones del motor sobre su límite diario o semanal',
  rate_limited: 'Peticiones del motor sobre su límite por minuto',
  revoked_credential: 'Peticiones con una credencial del motor anulada',
  unknown_credential: 'Peticiones con una credencial del motor que no existe',
};

/** Por qué la API rechazó una congelación del motor, en lo que se audita (ADR-0025 §12). */
const FREEZE_REJECTION: Readonly<
  Record<Extract<AuditEvent, { action: 'research_freeze_rejected' }>['reason'], string>
> = {
  already_frozen: 'Congelación rechazada: esas reglas ya se congelaron',
  demonstration_pending: 'Congelación rechazada: ya hay otra de demostración esperando su prueba',
  family_pending: 'Congelación rechazada: la familia todavía calcula sus estadísticos',
  too_many_open: 'Congelación rechazada: el mercado ya tiene 10 versiones con su prueba abierta',
};

/** Cómo terminó la prueba fuera de muestra de una versión (ADR-0025 §7 y §12). */
const OOS_RESULT: Readonly<
  Record<Extract<AuditEvent, { action: 'oos_test_completed' }>['reason'], string>
> = {
  demonstration: 'Prueba fuera de muestra de una candidata de demostración terminada',
  failed: 'Prueba fuera de muestra terminada: no superó el criterio',
  not_validated: 'Prueba fuera de muestra terminada: no validada',
  passed: 'Prueba fuera de muestra superada',
};

/** El código de un fallo, tal cual, entre paréntesis, si lo hay. */
const withCode = (label: string, code: string | null): string =>
  code === null ? label : `${label} (${code})`;

/** El texto del propietario, entre comillas, si lo escribió. */
const withText = (label: string, text: string | null): string =>
  text === null ? label : `${label}: «${text}»`;

/**
 * Una frase en español para cada acción y su motivo (ADR-0019 §5; ADR-0023 §5; ADR-0024 §10;
 * ADR-0025 §9 y §12; ADR-0026 §4 y §7; ADR-0033 §3 y §4).
 */
export function eventLabel(event: AuditEvent): string {
  switch (event.action) {
    case 'account_enrolled':
      return 'Cuenta dada de alta';
    case 'credential_disabled':
      return 'Credencial deshabilitada por demasiados fallos';
    case 'credential_reset':
      return 'Credencial restablecida';
    case 'link_created':
      return event.reason === 'reset'
        ? 'Enlace de restablecimiento creado'
        : 'Enlace de alta creado';
    case 'link_used':
      return event.reason === 'reset' ? 'Enlace de restablecimiento usado' : 'Enlace de alta usado';
    case 'login_failed':
      return 'Intento de inicio fallido';
    case 'login_failures': {
      const base =
        event.reason === 'unknown_username'
          ? 'Intentos con un usuario inexistente'
          : event.reason === 'disabled_credential'
            ? 'Intentos con una credencial deshabilitada'
            : 'Intentos rechazados por el límite';
      return `${base} (${String(event.failure_count)})`;
    }
    case 'oos_test_completed':
      return withCode(OOS_RESULT[event.reason], event.code);
    case 'research_candidate_frozen':
      return event.reason === 'demonstration'
        ? 'Candidata de demostración congelada, sin ventaja demostrada'
        : 'Candidata congelada; empieza su prueba fuera de muestra';
    case 'research_family_computed':
      return event.reason === 'failed'
        ? withCode('Falló el cálculo de los estadísticos de una búsqueda', event.code)
        : event.reason === 'inconsistent'
          ? 'Estadísticos de una búsqueda inconsistentes con su resumen'
          : 'Estadísticos de una búsqueda comprobados';
    case 'research_freeze_rejected':
      return FREEZE_REJECTION[event.reason];
    case 'strategy_promoted':
      return withText('Versión aprobada para shadow', event.text);
    case 'strategy_rejected':
      return withText('Versión rechazada', event.text);
    case 'strategy_drift_detected':
      return event.reason === 'frequency'
        ? 'Versión de shadow pausada por deriva: opera con otra frecuencia que en sus pruebas'
        : 'Versión de shadow pausada por deriva: gana menos que en sus pruebas';
    case 'strategy_paused':
      return withText('Versión de shadow pausada', event.text);
    case 'strategy_resumed':
      return withText('Versión de shadow reanudada', event.text);
    case 'strategy_retired':
      return withText('Versión de shadow retirada', event.text);
    case 'strategy_reviewed':
      return event.reason === 'failed'
        ? withCode('Revisión técnica fallida; la versión queda retirada', event.code)
        : 'Revisión técnica superada';
    case 'research_backtest_registered':
      return event.reason === 'failed'
        ? 'Repetición fallida de una finalista registrada'
        : 'Repetición de una finalista registrada';
    case 'research_confirmation_registered':
      return 'Confirmación en ticks de una búsqueda en velas registrada';
    case 'research_confirmation_summarized':
      return event.reason === 'interrupted'
        ? 'Resumen de una confirmación en ticks interrumpida a las 12 horas'
        : 'Resumen de una confirmación en ticks terminada';
    case 'research_credential_created':
      return event.reason === 'replaced'
        ? 'Credencial del motor creada; la anterior quedó anulada'
        : 'Credencial del motor creada';
    case 'research_credential_revoked':
      return 'Credencial del motor anulada';
    case 'research_requests_rejected':
      return `${RESEARCH_REJECTION[event.reason]} (${String(event.failure_count)})`;
    case 'research_search_registered':
      return 'Búsqueda del motor registrada';
    case 'research_search_summarized':
      return event.reason === 'interrupted'
        ? 'Resumen de una búsqueda interrumpida a las 48 horas'
        : 'Resumen de una búsqueda terminada';
    case 'session_started':
      return 'Sesión iniciada';
    case 'session_closed':
      return event.reason === 'session_limit'
        ? 'Sesión cerrada por el límite de 10'
        : 'Sesión cerrada';
    case 'sessions_closed':
      return event.reason === 'operator_command'
        ? 'Sesiones cerradas desde la consola'
        : event.reason === 'credential_reset'
          ? 'Sesiones cerradas por un restablecimiento'
          : 'Otras sesiones cerradas';
  }
}

/** Un fallo de la API como estado de error, con su texto fijo y si falta la sesión. */
function failureOf(caught: unknown, fallback: string) {
  return {
    kind: 'error',
    message: caught instanceof ApiCallError ? describeFailure(caught.failure) : fallback,
    unauthenticated: caught instanceof ApiCallError && caught.failure.code === 'unauthenticated',
  } as const;
}

/**
 * Auditoría de la web servida por la API (ADR-0019 §5 y §9): pide al abrir la página las entradas
 * reales de la cuenta, los eventos del motor de señales de sus versiones (ADR-0026 §4; PR 5 de su
 * §13), con los nombres de sus versiones, y los eventos de datos de los logs, cada lista de la más
 * nueva a la más vieja. Las órdenes llegan en Fase 4, con su candado. Sin sesión, invita a
 * iniciarla.
 */
export function AuditoriaReal() {
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [dataState, setDataState] = useState<DataEventsState>({ kind: 'loading' });
  const [engineState, setEngineState] = useState<EngineEventsState>({ kind: 'loading' });

  useEffect(() => {
    let active = true;
    api
      .audit()
      .then((events) => {
        if (active) setState({ kind: 'ready', events });
      })
      .catch((caught: unknown) => {
        if (active) setState(failureOf(caught, 'No se pudo cargar la auditoría.'));
      });
    // Los nombres de las versiones son una ayuda: sin ellos, cada evento lleva su identificador.
    Promise.all([api.signalsEngineEvents(), api.strategyVersions().catch(() => null)])
      .then(([data, versions]) => {
        if (active) setEngineState({ kind: 'ready', data, versions });
      })
      .catch((caught: unknown) => {
        if (active) {
          setEngineState(
            failureOf(caught, 'No se pudieron cargar los eventos del motor de señales.'),
          );
        }
      });
    api
      .dataEvents()
      .then((data) => {
        if (active) setDataState({ kind: 'ready', data });
      })
      .catch((caught: unknown) => {
        if (active) setDataState(failureOf(caught, 'No se pudieron cargar los eventos de datos.'));
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <>
      <PageHeader
        eyebrow="Auditoría"
        title="¿Qué pasó, cuándo y quién lo hizo?"
        summary="Registros que solo crecen: nada se edita. Los eventos de la cuenta, los del motor de señales y las publicaciones de los datasets se guardan siempre, y los demás de datos, 30 días con su log."
      />

      <Card title="Eventos de la cuenta" subtitle="Registro inmutable" headingLevel={2}>
        {state.kind === 'loading' ? (
          <p className="b-secondary">Cargando la auditoría…</p>
        ) : state.kind === 'error' ? (
          <Callout tone="rojo" icon="alertTriangle" title="No se pudo cargar">
            {state.message}
            {state.unauthenticated ? (
              <p>
                <Link className="w-link" href="/acceso">
                  Iniciar sesión
                </Link>
              </p>
            ) : null}
          </Callout>
        ) : state.events.length === 0 ? (
          <p className="b-secondary">Todavía no hay eventos.</p>
        ) : (
          <div className="w-table-wrap">
            <table className="b-table">
              <thead>
                <tr>
                  <th scope="col">Cuándo</th>
                  <th scope="col">Quién</th>
                  <th scope="col">Evento</th>
                  <th scope="col">Petición</th>
                </tr>
              </thead>
              <tbody>
                {state.events.map((event) => (
                  <tr key={event.audit_event_id}>
                    <td className="b-num w-small">{formatUtc(event.occurred_at_utc)}</td>
                    <td>{ACTOR[event.actor]}</td>
                    <td>{eventLabel(event)}</td>
                    <td className="b-num w-small">
                      {event.request_id === null ? '—' : event.request_id.slice(0, 8)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <EventosDelMotorView state={engineState} />
      <EventosDeDatosView state={dataState} />

      <PhaseLock
        phase="4"
        title="Órdenes, respuestas y reconciliaciones"
        description="Cada intento se registrará antes de enviarse, con su clave de idempotencia y su resultado."
      />
    </>
  );
}
