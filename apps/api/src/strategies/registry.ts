import {
  STRATEGY_LIFECYCLE_EVENTS_MAX,
  STRATEGY_VERSIONS_MAX,
  type StrategyLifecycleEvent,
  type StrategyVersion,
  type StrategyVersions,
} from '@buoh/contracts';
import type { Pool } from 'pg';

import type { AuthenticatedSession } from '../accounts/sessions.js';
import type { Queryable } from '../accounts/store.js';

/**
 * Las lecturas del registro de estrategias (ADR-0022 §9 y §10; PR 4 de su §13), en las tablas
 * append-only `buoh_api.strategy_versions` y `buoh_api.strategy_lifecycle_events` (migración
 * `0007_estrategias.sql`). Cada función recibe la cuenta de la sesión: no hay consulta sin cuenta
 * (ADR-0019 §4). La forma de lo que devuelven la comprueba el esquema de su ruta, así que una fila
 * guardada que no cumple su contrato es `internal`, nunca una respuesta a medias.
 */

interface EventColumns {
  event_id: string;
  state: string;
  actor: string;
  reason: string;
  recorded_at_utc: string;
  audit_event_id: string;
}

function eventOf(row: EventColumns): StrategyLifecycleEvent {
  return {
    event_id: row.event_id,
    state: row.state as StrategyLifecycleEvent['state'],
    actor: row.actor as StrategyLifecycleEvent['actor'],
    reason: row.reason,
    recorded_at_utc: row.recorded_at_utc,
    audit_event_id: row.audit_event_id,
  };
}

/** Las versiones de la cuenta, de la más nueva a la más vieja, con su último estado. */
export async function listStrategyVersions(
  client: Queryable,
  accountId: string,
): Promise<StrategyVersions> {
  const { rows } = await client.query<
    EventColumns & { version_id: string; registered_at_utc: string; definition_jcs: string }
  >(
    `SELECT v.version_id, v.registered_at_utc, v.definition_jcs,
            e.event_id, e.state, e.actor, e.reason, e.recorded_at_utc, e.audit_event_id
       FROM buoh_api.strategy_versions v
       JOIN LATERAL (
         SELECT event_id, state, actor, reason, recorded_at_utc, audit_event_id
           FROM buoh_api.strategy_lifecycle_events
          WHERE account_id = v.account_id AND version_id = v.version_id
          ORDER BY write_order DESC LIMIT 1
       ) e ON true
      WHERE v.account_id = $1
      ORDER BY v.write_order DESC LIMIT $2`,
    [accountId, STRATEGY_VERSIONS_MAX + 1],
  );
  return {
    versions: rows.slice(0, STRATEGY_VERSIONS_MAX).map((row) => ({
      version_id: row.version_id,
      registered_at_utc: row.registered_at_utc,
      definition: JSON.parse(row.definition_jcs) as StrategyVersion['definition'],
      state: eventOf(row),
    })),
    truncated: rows.length > STRATEGY_VERSIONS_MAX,
  };
}

/** Una versión de la cuenta con los eventos de su ciclo de vida, o `null` si no es suya. */
export async function findStrategyVersion(
  client: Queryable,
  accountId: string,
  versionId: string,
): Promise<StrategyVersion | null> {
  const { rows: versions } = await client.query<{
    registered_at_utc: string;
    definition_jcs: string;
  }>(
    `SELECT registered_at_utc, definition_jcs FROM buoh_api.strategy_versions
      WHERE account_id = $1 AND version_id = $2`,
    [accountId, versionId],
  );
  const version = versions[0];
  if (version === undefined) {
    return null;
  }
  const { rows: events } = await client.query<EventColumns>(
    `SELECT event_id, state, actor, reason, recorded_at_utc, audit_event_id
       FROM buoh_api.strategy_lifecycle_events
      WHERE account_id = $1 AND version_id = $2
      ORDER BY write_order DESC LIMIT $3`,
    [accountId, versionId, STRATEGY_LIFECYCLE_EVENTS_MAX + 1],
  );
  return {
    version_id: versionId,
    registered_at_utc: version.registered_at_utc,
    definition: JSON.parse(version.definition_jcs) as StrategyVersion['definition'],
    lifecycle: events.slice(0, STRATEGY_LIFECYCLE_EVENTS_MAX).map(eventOf),
    truncated: events.length > STRATEGY_LIFECYCLE_EVENTS_MAX,
  };
}

export interface StrategyRegistry {
  /** Las versiones de la cuenta de la sesión (`GET /api/v1/estrategias`). */
  list(session: AuthenticatedSession): Promise<StrategyVersions>;
  /** Una versión de la cuenta de la sesión, o `null` (`GET /api/v1/estrategias/{id}`). */
  version(session: AuthenticatedSession, versionId: string): Promise<StrategyVersion | null>;
}

export function createStrategyRegistry(deps: {
  readonly pool: Pick<Pool, 'query'>;
}): StrategyRegistry {
  return {
    list: (session) => listStrategyVersions(deps.pool, session.accountId),
    version: (session, versionId) => findStrategyVersion(deps.pool, session.accountId, versionId),
  };
}
