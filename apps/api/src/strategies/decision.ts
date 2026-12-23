import {
  canonicalJson,
  deriveStrategyVersionId,
  SHADOW_VERSIONS_MAX,
  strategyDefinitionSchema,
  type AuditEvent,
  type EvaluationOutcome,
  type EvidenceReport,
  type StrategyDecision,
  type StrategyDecisionRejection,
  type StrategyDecisionRequest,
  type StrategyDefinition,
  type StrategyEvidence,
} from '@buoh/contracts';
import type { Pool } from 'pg';

import { auditObjects } from '../accounts/audit-helpers.js';
import type { AuthenticatedSession } from '../accounts/sessions.js';
import type { Queryable } from '../accounts/store.js';
import { insertAuditEvent } from '../audit.js';
import { withTransaction } from '../postgres/transaction.js';
import { lockAccountResearch } from '../research/store.js';

/**
 * El informe de evidencia de una versión y la decisión del propietario sobre ella (ADR-0025 §11;
 * ADR-0022 §10; PR 7 de ADR-0025 §15): `GET /api/v1/estrategias/{id}/informe` lo lee, y
 * `POST /api/v1/estrategias/{id}/decision` aprueba o rechaza la versión. No hay tabla nueva: el
 * informe está en `strategy_oos_tests` (migración `0012_pruebas.sql`), la aprobación es la versión
 * de `shadow` que sale de la congelada, con su primer estado, `active`, y el rechazo, el evento
 * `retired` de la congelada, los dos de la cuenta (migración `0007_estrategias.sql`), cada uno con
 * su entrada de auditoría.
 */

/** La decisión no se aplica, con su motivo (`STRATEGY_DECISION_REJECTIONS`). */
export class StrategyDecisionRejectedError extends Error {
  readonly reason: StrategyDecisionRejection;

  constructor(reason: StrategyDecisionRejection) {
    super(`La API no aplica la decisión: ${reason}.`);
    this.name = 'StrategyDecisionRejectedError';
    this.reason = reason;
  }
}

/** Lo que decide si se aplica una decisión, leído con el bloqueo de la investigación de la cuenta. */
export interface DecisionContext {
  /** El modo de la versión pedida. */
  readonly mode: 'disabled' | 'shadow';
  /** Su último estado. */
  readonly state: string;
  /** Si ya tiene una versión de `shadow` que sale de ella. */
  readonly promoted: boolean;
  /** Cómo terminó su evaluación, o `null` si todavía no tiene su informe. */
  readonly outcome: EvaluationOutcome | null;
  /** Las versiones de `shadow` de la cuenta sin retirar. */
  readonly openShadow: number;
}

/** Las evaluaciones que se pueden aprobar: con su criterio de promoción, o una de demostración. */
const PROMOTABLE: ReadonlySet<EvaluationOutcome> = new Set(['passed', 'demonstration']);

/**
 * Por qué no se aplica la decisión, o `null` si se aplica, en este orden: una versión de `shadow`,
 * una retirada, en su revisión técnica o por el propietario, y una congelada que ya tiene su versión
 * de `shadow` ya están decididas (`already_decided`); una sin su informe lo espera
 * (`evidence_pending`); y aprobar pide una evaluación `passed` o `demonstration`
 * (`not_promotable`) y menos de 10 versiones de `shadow` sin retirar (`shadow_limit`).
 */
export function decisionRejection(
  context: DecisionContext,
  decision: StrategyDecisionRequest['decision'],
): StrategyDecisionRejection | null {
  if (context.mode === 'shadow' || context.state === 'retired' || context.promoted) {
    return 'already_decided';
  }
  if (context.outcome === null) {
    return 'evidence_pending';
  }
  if (decision === 'approve') {
    if (!PROMOTABLE.has(context.outcome)) {
      return 'not_promotable';
    }
    if (context.openShadow >= SHADOW_VERSIONS_MAX) {
      return 'shadow_limit';
    }
  }
  return null;
}

/**
 * La versión de `shadow` de una aprobación (ADR-0022 §10): igual a la congelada, también en su
 * versión semántica, salvo `execution_mode` y la referencia a la congelada y a su evaluación.
 */
export function shadowDefinitionOf(
  frozen: StrategyDefinition,
  frozenVersionId: string,
  evaluationId: string,
): StrategyDefinition {
  return strategyDefinitionSchema.parse({
    ...frozen,
    execution_mode: 'shadow',
    promoted_from: { version_id: frozenVersionId, evaluation_id: evaluationId },
  });
}

interface VersionRow {
  readonly execution_mode: 'disabled' | 'shadow';
  readonly definition_jcs: string;
  readonly state: string;
  readonly promoted: boolean;
}

async function versionRow(
  client: Queryable,
  accountId: string,
  versionId: string,
): Promise<VersionRow | null> {
  const { rows } = await client.query<VersionRow>(
    `SELECT v.execution_mode, v.definition_jcs,
            (SELECT e.state FROM buoh_api.strategy_lifecycle_events e
              WHERE e.account_id = v.account_id AND e.version_id = v.version_id
              ORDER BY e.write_order DESC LIMIT 1) AS state,
            EXISTS (SELECT 1 FROM buoh_api.strategy_versions s
                     WHERE s.account_id = v.account_id
                       AND s.promoted_from_version_id = v.version_id) AS promoted
       FROM buoh_api.strategy_versions v
      WHERE v.account_id = $1 AND v.version_id = $2`,
    [accountId, versionId],
  );
  return rows[0] ?? null;
}

interface EvidenceRow {
  readonly report_id: string;
  readonly report_jcs: string;
  readonly completed_at_utc: string;
}

async function evidenceRow(
  client: Queryable,
  accountId: string,
  versionId: string,
): Promise<EvidenceRow | null> {
  const { rows } = await client.query<EvidenceRow>(
    `SELECT report_id, report_jcs, completed_at_utc FROM buoh_api.strategy_oos_tests
      WHERE account_id = $1 AND version_id = $2`,
    [accountId, versionId],
  );
  return rows[0] ?? null;
}

/**
 * La decisión registrada sobre una versión congelada, o `null`: la aprobación es su versión de
 * `shadow`, con la hora y la entrada de su primer evento; el rechazo, su evento `retired` de la
 * cuenta.
 */
async function decisionOf(
  client: Queryable,
  accountId: string,
  versionId: string,
): Promise<StrategyDecision | null> {
  const { rows: promoted } = await client.query<{
    version_id: string;
    recorded_at_utc: string;
    audit_event_id: string;
  }>(
    `SELECT s.version_id, e.recorded_at_utc, e.audit_event_id
       FROM buoh_api.strategy_versions s
       JOIN LATERAL (
         SELECT recorded_at_utc, audit_event_id FROM buoh_api.strategy_lifecycle_events
          WHERE account_id = s.account_id AND version_id = s.version_id
          ORDER BY write_order LIMIT 1
       ) e ON true
      WHERE s.account_id = $1 AND s.promoted_from_version_id = $2
      ORDER BY s.write_order LIMIT 1`,
    [accountId, versionId],
  );
  const approval = promoted[0];
  if (approval !== undefined) {
    return {
      version_id: versionId,
      decision: 'approve',
      shadow_version_id: approval.version_id,
      decided_at_utc: approval.recorded_at_utc,
      audit_event_id: approval.audit_event_id,
    };
  }
  const { rows: rejected } = await client.query<{
    recorded_at_utc: string;
    audit_event_id: string;
  }>(
    `SELECT recorded_at_utc, audit_event_id FROM buoh_api.strategy_lifecycle_events
      WHERE account_id = $1 AND version_id = $2 AND state = 'retired' AND actor = 'account'
      ORDER BY write_order DESC LIMIT 1`,
    [accountId, versionId],
  );
  const rejection = rejected[0];
  return rejection === undefined
    ? null
    : {
        version_id: versionId,
        decision: 'reject',
        shadow_version_id: null,
        decided_at_utc: rejection.recorded_at_utc,
        audit_event_id: rejection.audit_event_id,
      };
}

/** El informe de una versión de la cuenta y su decisión, o `null` si la cuenta no la tiene. */
export async function readStrategyEvidence(
  client: Queryable,
  accountId: string,
  versionId: string,
): Promise<StrategyEvidence | null> {
  const version = await versionRow(client, accountId, versionId);
  if (version === null) {
    return null;
  }
  const evidence = await evidenceRow(client, accountId, versionId);
  return {
    version_id: versionId,
    evidence:
      evidence === null
        ? null
        : {
            report_id: evidence.report_id,
            completed_at_utc: evidence.completed_at_utc,
            report: JSON.parse(evidence.report_jcs) as EvidenceReport,
          },
    decision: evidence === null ? null : await decisionOf(client, accountId, versionId),
  };
}

/** Cuántas versiones de `shadow` de la cuenta no están retiradas: el tope de la aprobación. */
export async function openShadowVersions(client: Queryable, accountId: string): Promise<number> {
  const { rows } = await client.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM buoh_api.strategy_versions v
      WHERE v.account_id = $1 AND v.execution_mode = 'shadow'
        AND (SELECT e.state FROM buoh_api.strategy_lifecycle_events e
              WHERE e.account_id = v.account_id AND e.version_id = v.version_id
              ORDER BY e.write_order DESC LIMIT 1) IS DISTINCT FROM 'retired'`,
    [accountId],
  );
  return rows[0]?.count ?? 0;
}

export interface DecisionDeps {
  readonly pool: Pick<Pool, 'connect'>;
  readonly clock: () => number;
  readonly newId: () => string;
}

/**
 * Aplica la decisión del propietario sobre una versión de su cuenta (ADR-0025 §11), o devuelve
 * `null` si la cuenta no la tiene, en una transacción, con el bloqueo de la investigación de la
 * cuenta, el de la congelación y de la cola, así que dos decisiones no se cruzan y una congelación
 * no ve la mitad de una. Lanza `StrategyDecisionRejectedError` si no se aplica.
 * - Aprobar registra la versión de `shadow` (`shadowDefinitionOf`) con su primer estado, `active`,
 *   de la cuenta, con el motivo `approved`, y la entrada `strategy_promoted`, con el texto del
 *   propietario si lo escribe y como objetos la cuenta, la versión congelada, la de `shadow` y el
 *   informe.
 * - Rechazar pasa la versión congelada a `retired`, de la cuenta, con el motivo `rejected`, y deja
 *   `strategy_rejected`, con su texto y como objetos la cuenta, la versión y el informe. Retirada,
 *   deja de contar en los topes de la congelación: una de demostración ya no impide congelar otra
 *   (`demonstration_pending`), ni ocupa uno de los 10 sitios de su símbolo (`too_many_open`).
 */
export async function decideStrategy(
  deps: DecisionDeps,
  input: {
    readonly session: AuthenticatedSession;
    readonly versionId: string;
    readonly request: StrategyDecisionRequest;
    readonly requestId: string;
  },
): Promise<StrategyDecision | null> {
  const { accountId } = input.session;
  const { versionId, request } = input;
  return withTransaction(deps.pool, async (client) => {
    await lockAccountResearch(client, accountId);
    const version = await versionRow(client, accountId, versionId);
    if (version === null) {
      return null;
    }
    const evidence = await evidenceRow(client, accountId, versionId);
    const report = evidence === null ? null : (JSON.parse(evidence.report_jcs) as EvidenceReport);
    const rejection = decisionRejection(
      {
        mode: version.execution_mode,
        state: version.state,
        promoted: version.promoted,
        outcome: report?.outcome ?? null,
        openShadow:
          request.decision === 'approve' ? await openShadowVersions(client, accountId) : 0,
      },
      request.decision,
    );
    if (rejection !== null || evidence === null || report === null) {
      throw new StrategyDecisionRejectedError(rejection ?? 'evidence_pending');
    }
    const nowUtc = new Date(deps.clock()).toISOString();
    const base = {
      schema_version: '1.3.0' as const,
      audit_event_id: deps.newId(),
      occurred_at_utc: nowUtc,
      account_id: accountId,
      actor: 'account' as const,
      request_id: input.requestId,
    };
    if (request.decision === 'reject') {
      if (request.text === null) {
        throw new TypeError('El contrato de la petición exige el motivo al rechazar.');
      }
      const audit: AuditEvent = {
        ...base,
        action: 'strategy_rejected',
        reason: 'rejected',
        text: request.text,
        objects: auditObjects(
          { kind: 'account', id: accountId },
          { kind: 'evidence_report', id: evidence.report_id },
          { kind: 'strategy_version', id: versionId },
        ),
      };
      await insertAuditEvent(client, audit);
      await client.query(
        `INSERT INTO buoh_api.strategy_lifecycle_events
           (event_id, account_id, version_id, state, actor, reason, recorded_at_utc, audit_event_id)
         VALUES ($1, $2, $3, 'retired', 'account', 'rejected', $4, $5)`,
        [deps.newId(), accountId, versionId, nowUtc, audit.audit_event_id],
      );
      return {
        version_id: versionId,
        decision: 'reject',
        shadow_version_id: null,
        decided_at_utc: nowUtc,
        audit_event_id: audit.audit_event_id,
      };
    }
    const frozen = JSON.parse(version.definition_jcs) as StrategyDefinition;
    const shadow = shadowDefinitionOf(frozen, versionId, report.evaluation_id);
    const shadowJcs = canonicalJson(shadow);
    const shadowVersionId = deriveStrategyVersionId(shadow);
    const audit: AuditEvent = {
      ...base,
      action: 'strategy_promoted',
      reason: 'approved',
      text: request.text,
      objects: auditObjects(
        { kind: 'account', id: accountId },
        { kind: 'evidence_report', id: evidence.report_id },
        { kind: 'strategy_version', id: versionId },
        { kind: 'strategy_version', id: shadowVersionId },
      ),
    };
    await insertAuditEvent(client, audit);
    await client.query(
      `INSERT INTO buoh_api.strategy_versions
         (account_id, version_id, strategy_id, semantic_version, execution_mode,
          promoted_from_version_id, definition_jcs, registered_at_utc)
       VALUES ($1, $2, $3, $4, 'shadow', $5, $6, $7)`,
      [
        accountId,
        shadowVersionId,
        shadow.strategy_id,
        shadow.semantic_version,
        versionId,
        shadowJcs,
        nowUtc,
      ],
    );
    await client.query(
      `INSERT INTO buoh_api.strategy_lifecycle_events
         (event_id, account_id, version_id, state, actor, reason, recorded_at_utc, audit_event_id)
       VALUES ($1, $2, $3, 'active', 'account', 'approved', $4, $5)`,
      [deps.newId(), accountId, shadowVersionId, nowUtc, audit.audit_event_id],
    );
    return {
      version_id: versionId,
      decision: 'approve',
      shadow_version_id: shadowVersionId,
      decided_at_utc: nowUtc,
      audit_event_id: audit.audit_event_id,
    };
  });
}
