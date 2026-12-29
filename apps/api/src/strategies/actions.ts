import {
  SHADOW_MANUAL_STOP_CAUSES,
  SIGNALS_ENGINE_STATUS_FRESH_MS,
  STRATEGY_ACTION_EVENTS,
  type AuditEvent,
  type ShadowEngineStatus,
  type StrategyAction,
  type StrategyActionName,
  type StrategyActionRejection,
  type StrategyActionRequest,
} from '@buoh/contracts';
import type { Pool } from 'pg';

import { auditObjects } from '../accounts/audit-helpers.js';
import type { AuthenticatedSession } from '../accounts/sessions.js';
import type { Queryable } from '../accounts/store.js';
import { insertAuditEvent } from '../audit.js';
import { withTransaction } from '../postgres/transaction.js';
import { lockAccountResearch } from '../research/store.js';
import type { SignalsReader } from '../signals/reader.js';

/**
 * Las acciones del propietario sobre una versión en `shadow` (ADR-0026 §4; ADR-0022 §10; PR 5 de
 * ADR-0026 §13): `POST /api/v1/estrategias/{id}/accion` la pausa, la reanuda o la retira. No hay
 * tabla nueva: cada acción es un evento del ciclo de vida de la versión, de la cuenta, en
 * `strategy_lifecycle_events` (migración `0007_estrategias.sql`, que ya admite esos cambios), con su
 * entrada de auditoría, y el motor de señales la aplica como una entrada cuando lee el registro, cada
 * 10 s. Al reanudar, el evaluador vacía todas las causas que vuelven solo a mano (`manualCauses`), y
 * desde el PR 7a de ADR-0026 §13 el motor vuelve a abrir `integrity_incident` por cada comprobación
 * que no vuelve a pasar. La API solo admite la reanudación con el último estado del motor a la vista
 * (ADR-0026 §4): reciente, con la versión, sin un incidente de integridad cuya comprobación no
 * vuelve a pasar ni uno que el motor registró desde el principio de ese minuto, que el estado puede
 * no haber visto, y, si la versión sigue `active`, con alguna de esas causas abiertas.
 */

/** La acción no se aplica, con su motivo (`STRATEGY_ACTION_REJECTIONS`). */
export class StrategyActionRejectedError extends Error {
  readonly reason: StrategyActionRejection;

  constructor(reason: StrategyActionRejection) {
    super(`La API no aplica la acción: ${reason}.`);
    this.name = 'StrategyActionRejectedError';
    this.reason = reason;
  }
}

/** Lo que decide si se aplica una acción. */
export interface ActionContext {
  /** El modo de la versión pedida. */
  readonly mode: 'disabled' | 'shadow';
  /** Su último estado. */
  readonly state: string;
  /**
   * Lo que dice de ella el último estado del motor, si es reciente y la nombra; `null` si no. Solo
   * cuenta al reanudar.
   */
  readonly engine: ShadowEngineStatus['versions'][number] | null;
  /**
   * Si el motor registró un incidente de integridad de la versión desde el principio del minuto de
   * ese estado, que entonces puede no haberlo visto, como el de una fila que sale distinta justo
   * tras un reinicio. Solo cuenta al reanudar.
   */
  readonly incidentAfterStatus: boolean;
}

const MANUAL: ReadonlySet<string> = new Set(SHADOW_MANUAL_STOP_CAUSES);

/**
 * Por qué no se aplica la acción, o `null` si se aplica, en el orden de `STRATEGY_ACTION_REJECTIONS`:
 * una versión que no está en `shadow` (`not_shadow`) o ya retirada (`retired`) no admite ninguna;
 * pausar pide una versión `active` (`already_paused`); y reanudar pide el estado del motor con la
 * versión (`engine_status_unavailable`), que un incidente de integridad abierto tenga cada
 * comprobación que falló pasando otra vez y que el estado sea posterior al último incidente
 * (`integrity_pending`) y, en una versión `active`, alguna causa que vuelve solo a mano
 * (`not_stopped`): las de datos degradados vuelven solas.
 */
export function actionRejection(
  context: ActionContext,
  action: StrategyActionName,
): StrategyActionRejection | null {
  if (context.mode !== 'shadow') {
    return 'not_shadow';
  }
  if (context.state === 'retired') {
    return 'retired';
  }
  if (action === 'pause' && context.state !== 'active') {
    return 'already_paused';
  }
  if (action !== 'resume') {
    return null;
  }
  const engine = context.engine;
  if (engine === null) {
    return 'engine_status_unavailable';
  }
  if (
    context.incidentAfterStatus ||
    (engine.stop_causes.includes('integrity_incident') &&
      engine.integrity_checks.some((check) => !check.passes_again))
  ) {
    return 'integrity_pending';
  }
  if (context.state === 'active' && !engine.stop_causes.some((cause) => MANUAL.has(cause))) {
    return 'not_stopped';
  }
  return null;
}

/**
 * Si un incidente de integridad escrito a `incidentAtUtc` puede no estar en el estado: lo escribió
 * desde el principio del minuto que describe el estado, con el mismo reloj del motor. Sin estado o
 * sin incidente, no.
 */
export function incidentAfterStatus(
  status: ShadowEngineStatus | null,
  incidentAtUtc: string | null,
): boolean {
  return status !== null && incidentAtUtc !== null && incidentAtUtc >= status.minute_utc;
}

/**
 * Lo que el último estado del motor dice de una versión, si lo guardó hace como mucho
 * `SIGNALS_ENGINE_STATUS_FRESH_MS` y la nombra; `null` si no.
 */
export function engineVersionOf(
  status: ShadowEngineStatus | null,
  versionId: string,
  nowMs: number,
): ActionContext['engine'] {
  if (
    status === null ||
    nowMs - Date.parse(status.recorded_at_utc) > SIGNALS_ENGINE_STATUS_FRESH_MS
  ) {
    return null;
  }
  return status.versions.find((version) => version.strategy_version_id === versionId) ?? null;
}

interface VersionRow {
  readonly execution_mode: 'disabled' | 'shadow';
  readonly state: string;
}

async function versionRow(
  client: Queryable,
  accountId: string,
  versionId: string,
): Promise<VersionRow | null> {
  const { rows } = await client.query<VersionRow>(
    `SELECT v.execution_mode,
            (SELECT e.state FROM buoh_api.strategy_lifecycle_events e
              WHERE e.account_id = v.account_id AND e.version_id = v.version_id
              ORDER BY e.write_order DESC LIMIT 1) AS state
       FROM buoh_api.strategy_versions v
      WHERE v.account_id = $1 AND v.version_id = $2`,
    [accountId, versionId],
  );
  return rows[0] ?? null;
}

/** La acción de auditoría de cada acción del propietario. */
const AUDIT_ACTION = {
  pause: 'strategy_paused',
  resume: 'strategy_resumed',
  retire: 'strategy_retired',
} as const satisfies Record<StrategyActionName, AuditEvent['action']>;

export interface ActionDeps {
  readonly pool: Pick<Pool, 'connect'>;
  readonly clock: () => number;
  readonly newId: () => string;
  /**
   * Las lecturas del motor de señales que mira la reanudación, con `buoh_api_lectura`, o `null` sin
   * esa credencial: entonces reanudar responde `not_ready`, y pausar y retirar se aplican igual.
   */
  readonly engine: Pick<SignalsReader, 'latestIntegrityIncidentAt' | 'latestStatus'> | null;
}

/** Reanudar sin la credencial de lectura: la ruta responde `not_ready`. */
export class EngineStatusUnreadableError extends Error {
  constructor() {
    super('La API no puede leer el estado del motor de señales sin buoh_api_lectura.');
    this.name = 'EngineStatusUnreadableError';
  }
}

/**
 * Aplica la acción del propietario sobre una versión de su cuenta, o devuelve `null` si la cuenta
 * no la tiene, en una transacción, con el bloqueo de la investigación de la cuenta, como la decisión
 * (`decision.ts`), así que una acción y una decisión no se cruzan. Lanza
 * `StrategyActionRejectedError` si no se aplica. Escribe el evento del ciclo de vida, de la cuenta,
 * con el estado y el motivo de `STRATEGY_ACTION_EVENTS`, y su entrada de auditoría (`AuditEvent`
 * 1.4.0), con el texto del propietario y como objetos la cuenta y la versión. Al reanudar, lee antes
 * el último estado del motor y la hora de su último incidente de integridad, fuera de la
 * transacción, porque están en otro pool. Un incidente que el motor registra después de esas
 * lecturas y antes de aplicar la reanudación, como el de un reinicio que empieza en los 3 minutos de
 * su último estado, no lo ve la API: desde el PR 7a, el motor lo conserva al aplicarla, mientras su
 * comprobación no vuelva a pasar (ADR-0026 §13, precisiones de los PR 5 y 7a).
 */
export async function actOnStrategy(
  deps: ActionDeps,
  input: {
    readonly session: AuthenticatedSession;
    readonly versionId: string;
    readonly request: StrategyActionRequest;
    readonly requestId: string;
  },
): Promise<StrategyAction | null> {
  const { accountId } = input.session;
  const { versionId, request } = input;
  let status: ShadowEngineStatus | null = null;
  let incidentAtUtc: string | null = null;
  if (request.action === 'resume') {
    if (deps.engine === null) {
      throw new EngineStatusUnreadableError();
    }
    // Primero el estado y después el incidente: uno escrito entre las dos lecturas también cuenta.
    status = await deps.engine.latestStatus();
    incidentAtUtc = await deps.engine.latestIntegrityIncidentAt(versionId);
  }
  return withTransaction(deps.pool, async (client) => {
    await lockAccountResearch(client, accountId);
    const version = await versionRow(client, accountId, versionId);
    if (version === null) {
      return null;
    }
    const nowMs = deps.clock();
    const rejection = actionRejection(
      {
        mode: version.execution_mode,
        state: version.state,
        engine: engineVersionOf(status, versionId, nowMs),
        incidentAfterStatus: incidentAfterStatus(status, incidentAtUtc),
      },
      request.action,
    );
    if (rejection !== null) {
      throw new StrategyActionRejectedError(rejection);
    }
    const nowUtc = new Date(nowMs).toISOString();
    const common = {
      schema_version: '1.4.0' as const,
      audit_event_id: deps.newId(),
      occurred_at_utc: nowUtc,
      account_id: accountId,
      actor: 'account' as const,
      objects: auditObjects(
        { kind: 'account', id: accountId },
        { kind: 'strategy_version', id: versionId },
      ),
      request_id: input.requestId,
    };
    const { text } = request;
    let audit: AuditEvent;
    if (request.action === 'pause') {
      audit = { ...common, action: AUDIT_ACTION.pause, reason: 'paused', text };
    } else if (text === null) {
      throw new TypeError('El contrato de la petición exige el texto al reanudar y al retirar.');
    } else if (request.action === 'resume') {
      audit = { ...common, action: AUDIT_ACTION.resume, reason: 'resumed', text };
    } else {
      audit = { ...common, action: AUDIT_ACTION.retire, reason: 'retired', text };
    }
    await insertAuditEvent(client, audit);
    const { state, reason } = STRATEGY_ACTION_EVENTS[request.action];
    const eventId = deps.newId();
    await client.query(
      `INSERT INTO buoh_api.strategy_lifecycle_events
         (event_id, account_id, version_id, state, actor, reason, recorded_at_utc, audit_event_id)
       VALUES ($1, $2, $3, $4, 'account', $5, $6, $7)`,
      [eventId, accountId, versionId, state, reason, nowUtc, audit.audit_event_id],
    );
    return {
      version_id: versionId,
      action: request.action,
      event: {
        event_id: eventId,
        state,
        actor: 'account',
        reason,
        recorded_at_utc: nowUtc,
        audit_event_id: audit.audit_event_id,
      },
    };
  });
}
