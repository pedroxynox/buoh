import type { AuditEvent } from '@buoh/contracts';

import type { Queryable } from '../accounts/store.js';
import { insertAuditEvent } from '../audit.js';
import { lockAccountResearch } from '../research/store.js';
import type { ReviewInput, ReviewOutcome, ReviewRepetition } from '../research/review.js';

/**
 * Las consultas de la cola sobre las tablas de la migración `0011_revisiones.sql` (ADR-0025 §6 y
 * §10; PR 5a de su §15): los intentos de la réplica de cada versión congelada y su revisión técnica,
 * con el cambio de su ciclo de vida y su entrada de auditoría. Solo leen e insertan.
 */

/** Una versión congelada sin revisión técnica, con sus intentos, que no terminaron. */
export interface PendingReviewRow {
  readonly accountId: string;
  readonly versionId: string;
  readonly freezeId: string;
  readonly preRegistrationId: string;
  readonly frozenAtUtc: string;
  readonly attempts: number;
  /** La hora del tercer intento, o `null` con menos. */
  readonly thirdAttemptAtUtc: string | null;
}

/**
 * Las versiones congeladas que todavía no tienen su revisión técnica, de todas las cuentas, por la
 * hora de su congelación y, con la misma hora, por su identidad (ADR-0025 §10).
 */
export async function listPendingReviews(client: Queryable): Promise<readonly PendingReviewRow[]> {
  const { rows } = await client.query<{
    account_id: string;
    version_id: string;
    freeze_id: string;
    pre_registration_id: string;
    frozen_at_utc: string;
    attempts: number;
    third: string | null;
  }>(
    `SELECT f.account_id, f.version_id, f.freeze_id, f.pre_registration_id, f.frozen_at_utc,
            count(a.attempt_id)::int AS attempts,
            (array_agg(a.started_at_utc ORDER BY a.started_at_utc, a.attempt_id)
               FILTER (WHERE a.attempt_id IS NOT NULL))[3] AS third
       FROM buoh_api.research_freezes f
       LEFT JOIN buoh_api.strategy_replica_attempts a
         ON a.account_id = f.account_id AND a.version_id = f.version_id
      WHERE NOT EXISTS (SELECT 1 FROM buoh_api.strategy_reviews r
                         WHERE r.account_id = f.account_id AND r.version_id = f.version_id)
      GROUP BY f.account_id, f.version_id, f.freeze_id, f.pre_registration_id, f.frozen_at_utc
      ORDER BY f.frozen_at_utc, f.freeze_id`,
  );
  return rows.map((row) => ({
    accountId: row.account_id,
    versionId: row.version_id,
    freezeId: row.freeze_id,
    preRegistrationId: row.pre_registration_id,
    frozenAtUtc: row.frozen_at_utc,
    attempts: row.attempts,
    thirdAttemptAtUtc: row.third,
  }));
}

export async function insertReplicaAttempt(
  client: Queryable,
  attempt: {
    readonly attemptId: string;
    readonly accountId: string;
    readonly versionId: string;
    readonly startedAtUtc: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO buoh_api.strategy_replica_attempts
       (attempt_id, account_id, version_id, started_at_utc)
     VALUES ($1, $2, $3, $4)`,
    [attempt.attemptId, attempt.accountId, attempt.versionId, attempt.startedAtUtc],
  );
}

/**
 * Lo registrado de una versión congelada para su revisión: su congelación, su definición y su
 * registro previo, y las repeticiones del VPS que cita, por su identidad, con su hash lógico y su
 * paridad. `null` si la congelación no existe.
 */
export async function readReviewInput(
  client: Queryable,
  accountId: string,
  versionId: string,
): Promise<{
  readonly input: ReviewInput;
  readonly repetitions: ReadonlyMap<string, ReviewRepetition>;
} | null> {
  const { rows } = await client.query<{
    freeze_id: string;
    freeze_jcs: string;
    definition_jcs: string;
    pre_registration_id: string;
    pre_registration_jcs: string;
  }>(
    `SELECT f.freeze_id, f.freeze_jcs, v.definition_jcs, f.pre_registration_id,
            f.pre_registration_jcs
       FROM buoh_api.research_freezes f
       JOIN buoh_api.strategy_versions v
         ON v.account_id = f.account_id AND v.version_id = f.version_id
      WHERE f.account_id = $1 AND f.version_id = $2`,
    [accountId, versionId],
  );
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  const { rows: repetitions } = await client.query<{
    backtest_id: string;
    result_logical_sha256: string;
    parity: ReviewRepetition['parity'];
  }>(
    `SELECT b.backtest_id, b.result_logical_sha256, b.parity
       FROM buoh_api.research_backtests b
      WHERE b.account_id = $1
        AND b.backtest_id IN (SELECT value FROM jsonb_each_text(($2::jsonb) -> 'backtests'))`,
    [accountId, row.freeze_jcs],
  );
  return {
    input: {
      versionId,
      freezeId: row.freeze_id,
      freezeJcs: row.freeze_jcs,
      definitionJcs: row.definition_jcs,
      preRegistrationId: row.pre_registration_id,
      preRegistrationJcs: row.pre_registration_jcs,
    },
    repetitions: new Map(
      repetitions.map((item) => [
        item.backtest_id,
        { logicalSha256: item.result_logical_sha256, parity: item.parity },
      ]),
    ),
  };
}

/**
 * Guarda la revisión técnica de una versión, una sola vez, con el bloqueo de la investigación de su
 * cuenta (`lockAccountResearch`), como la congelación: su entrada `strategy_reviewed`, el cambio de
 * su ciclo de vida, de `draft` a `reviewed` si pasa o a `retired` si falla, con el sistema como
 * autor y su motivo, `passed` o el código; la revisión, con su réplica; y los `BacktestResult` de la
 * réplica. `false` si ya tenía la suya, sin cambiar nada (dos procesos de la API en el mismo
 * trabajo, como en un despliegue que los solapa). Va dentro de una transacción.
 */
export async function insertReview(
  client: Queryable,
  review: {
    readonly accountId: string;
    readonly versionId: string;
    readonly outcome: ReviewOutcome;
    readonly replicaId: string | null;
    readonly replicaJcs: string | null;
    readonly audit: AuditEvent;
    readonly lifecycleEventId: string;
  },
): Promise<boolean> {
  await lockAccountResearch(client, review.accountId);
  const { rows } = await client.query<{ found: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM buoh_api.strategy_reviews
                     WHERE account_id = $1 AND version_id = $2) AS found`,
    [review.accountId, review.versionId],
  );
  if (rows[0]?.found === true) {
    return false;
  }
  const { outcome } = review;
  const nowUtc = review.audit.occurred_at_utc;
  await insertAuditEvent(client, review.audit);
  await client.query(
    `INSERT INTO buoh_api.strategy_lifecycle_events
       (event_id, account_id, version_id, state, actor, reason, recorded_at_utc, audit_event_id)
     VALUES ($1, $2, $3, $4, 'system', $5, $6, $7)`,
    [
      review.lifecycleEventId,
      review.accountId,
      review.versionId,
      outcome.outcome === 'passed' ? 'reviewed' : 'retired',
      outcome.code ?? 'passed',
      nowUtc,
      review.audit.audit_event_id,
    ],
  );
  await client.query(
    `INSERT INTO buoh_api.strategy_reviews
       (account_id, version_id, outcome, code, replica_id, replica_jcs, reviewed_at_utc,
        audit_event_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      review.accountId,
      review.versionId,
      outcome.outcome,
      outcome.code,
      review.replicaId,
      review.replicaJcs,
      nowUtc,
      review.audit.audit_event_id,
    ],
  );
  for (const result of outcome.results) {
    await client.query(
      `INSERT INTO buoh_api.strategy_replica_results
         (account_id, version_id, result_sha256, result_jcs)
       VALUES ($1, $2, $3, $4)`,
      [review.accountId, review.versionId, result.sha256, result.jcs],
    );
  }
  return true;
}
