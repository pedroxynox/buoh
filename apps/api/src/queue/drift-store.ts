import type { AuditEvent } from '@buoh/contracts';

import type { Queryable } from '../accounts/store.js';
import { insertAuditEvent } from '../audit.js';
import { lockAccountResearch } from '../research/store.js';

/**
 * Las consultas de la cola sobre las tablas de la migración `0013_deriva.sql` (ADR-0025 §9 y §10;
 * ADR-0026 §7; PR 7b de su §13): las versiones en `shadow` que piden su base o su prueba del día, sus
 * intentos, su base, lo que guardó la prueba fuera de muestra de la versión congelada de la que
 * vienen, y cada prueba diaria, con la pausa por deriva y su entrada de auditoría. Solo leen e
 * insertan.
 */

/** Una versión en `shadow` sin retirar, con lo que decide si pide su base o su prueba del día. */
export interface DriftVersionRow {
  readonly accountId: string;
  readonly versionId: string;
  /** La versión congelada de la que viene (`promoted_from`). */
  readonly frozenVersionId: string;
  /** Su definición, en JCS: sus horas y sus días de entrada. */
  readonly definitionJcs: string;
  /** Su último estado: `active` o `paused`. */
  readonly state: string;
  /** La hora de su primer evento, la aprobación del propietario. */
  readonly activatedAtUtc: string;
  /** La de la reanudación del propietario tras su última pausa por deriva, si la hubo. */
  readonly driftResumedAtUtc: string | null;
  /** Su base: `computed` o `failed`; `null` sin ella. */
  readonly basisOutcome: 'computed' | 'failed' | null;
  readonly basisJcs: string | null;
  readonly basisAttempts: number;
  /** La hora del tercer intento de la base, o `null` con menos. */
  readonly basisThirdAttemptAtUtc: string | null;
  /** Si ya tiene la prueba del día pedido. */
  readonly tested: boolean;
  /** Los intentos de la prueba del día pedido. */
  readonly testAttempts: number;
}

/**
 * Las versiones en `shadow` sin retirar, de todas las cuentas, en el orden de su aprobación, con su
 * base, sus intentos y si ya tienen la prueba de `testDate`.
 */
export async function listDriftVersions(
  client: Queryable,
  testDate: string,
): Promise<readonly DriftVersionRow[]> {
  const { rows } = await client.query<{
    account_id: string;
    version_id: string;
    frozen_version_id: string;
    definition_jcs: string;
    state: string;
    activated_at: string;
    resumed_at: string | null;
    basis_outcome: 'computed' | 'failed' | null;
    basis_jcs: string | null;
    basis_attempts: number;
    basis_third: string | null;
    tested: boolean;
    test_attempts: number;
  }>(
    `SELECT v.account_id, v.version_id, v.promoted_from_version_id AS frozen_version_id,
            v.definition_jcs, last.state, first_event.recorded_at_utc AS activated_at,
            (SELECT r.recorded_at_utc FROM buoh_api.strategy_lifecycle_events r
              WHERE r.account_id = v.account_id AND r.version_id = v.version_id
                AND r.state = 'active'
                AND r.write_order > (SELECT max(p.write_order) FROM buoh_api.strategy_lifecycle_events p
                                      WHERE p.account_id = v.account_id
                                        AND p.version_id = v.version_id
                                        AND p.state = 'paused' AND p.actor = 'system')
              ORDER BY r.write_order LIMIT 1) AS resumed_at,
            b.outcome AS basis_outcome, b.basis_jcs,
            (SELECT count(*)::int FROM buoh_api.strategy_drift_attempts a
              WHERE a.account_id = v.account_id AND a.version_id = v.version_id
                AND a.kind = 'basis') AS basis_attempts,
            (SELECT (array_agg(a.started_at_utc ORDER BY a.started_at_utc, a.attempt_id))[3]
               FROM buoh_api.strategy_drift_attempts a
              WHERE a.account_id = v.account_id AND a.version_id = v.version_id
                AND a.kind = 'basis') AS basis_third,
            EXISTS (SELECT 1 FROM buoh_api.strategy_drift_tests t
                     WHERE t.account_id = v.account_id AND t.version_id = v.version_id
                       AND t.test_date = $1) AS tested,
            (SELECT count(*)::int FROM buoh_api.strategy_drift_attempts a
              WHERE a.account_id = v.account_id AND a.version_id = v.version_id
                AND a.kind = 'test' AND a.test_date = $1) AS test_attempts
       FROM buoh_api.strategy_versions v
       CROSS JOIN LATERAL (
         SELECT e.state FROM buoh_api.strategy_lifecycle_events e
          WHERE e.account_id = v.account_id AND e.version_id = v.version_id
          ORDER BY e.write_order DESC LIMIT 1) last
       CROSS JOIN LATERAL (
         SELECT e.recorded_at_utc, e.write_order FROM buoh_api.strategy_lifecycle_events e
          WHERE e.account_id = v.account_id AND e.version_id = v.version_id
          ORDER BY e.write_order LIMIT 1) first_event
       LEFT JOIN buoh_api.strategy_drift_bases b
         ON b.account_id = v.account_id AND b.version_id = v.version_id
      WHERE v.execution_mode = 'shadow' AND last.state <> 'retired'
      ORDER BY first_event.write_order`,
    [testDate],
  );
  return rows.map((row) => ({
    accountId: row.account_id,
    versionId: row.version_id,
    frozenVersionId: row.frozen_version_id,
    definitionJcs: row.definition_jcs,
    state: row.state,
    activatedAtUtc: row.activated_at,
    driftResumedAtUtc: row.resumed_at,
    basisOutcome: row.basis_outcome,
    basisJcs: row.basis_jcs,
    basisAttempts: row.basis_attempts,
    basisThirdAttemptAtUtc: row.basis_third,
    tested: row.tested,
    testAttempts: row.test_attempts,
  }));
}

export async function insertDriftAttempt(
  client: Queryable,
  attempt: {
    readonly attemptId: string;
    readonly accountId: string;
    readonly versionId: string;
    readonly kind: 'basis' | 'test';
    readonly testDate: string | null;
    readonly startedAtUtc: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO buoh_api.strategy_drift_attempts
       (attempt_id, account_id, version_id, kind, test_date, started_at_utc)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      attempt.attemptId,
      attempt.accountId,
      attempt.versionId,
      attempt.kind,
      attempt.testDate,
      attempt.startedAtUtc,
    ],
  );
}

/**
 * Lo que guardó la prueba fuera de muestra de una versión congelada: su resultado, en JCS, y las
 * horas de su ventana en que podía decidir; `null` si no tiene una prueba con resultado.
 */
export async function readOutOfSampleWindow(
  client: Queryable,
  accountId: string,
  versionId: string,
): Promise<{ readonly resultJcs: string; readonly decidableMs: number | null } | null> {
  const { rows } = await client.query<{ result_jcs: string | null; decidable_ms: string | null }>(
    `SELECT t.result_jcs, d.decidable_ms::text AS decidable_ms
       FROM buoh_api.strategy_oos_tests t
       LEFT JOIN buoh_api.strategy_oos_decidable d
         ON d.account_id = t.account_id AND d.version_id = t.version_id
      WHERE t.account_id = $1 AND t.version_id = $2`,
    [accountId, versionId],
  );
  const row = rows[0];
  if (row?.result_jcs == null) {
    return null;
  }
  return {
    resultJcs: row.result_jcs,
    decidableMs: row.decidable_ms === null ? null : Number(row.decidable_ms),
  };
}

/** Las partes guardadas de la prueba fuera de muestra de una versión con esos SHA-256. */
export async function readOutOfSampleParts(
  client: Queryable,
  accountId: string,
  versionId: string,
  objectSha256s: readonly string[],
): Promise<ReadonlyMap<string, Uint8Array>> {
  const { rows } = await client.query<{ object_sha256: string; object_bytes: Buffer }>(
    `SELECT object_sha256, object_bytes FROM buoh_api.strategy_oos_parts
      WHERE account_id = $1 AND version_id = $2 AND object_sha256 = ANY($3::text[])`,
    [accountId, versionId, [...objectSha256s]],
  );
  return new Map(rows.map((part) => [part.object_sha256, new Uint8Array(part.object_bytes)]));
}

/**
 * Guarda la base de la deriva de una versión, una sola vez, con el bloqueo de la investigación de su
 * cuenta (`lockAccountResearch`). `false` si ya tenía la suya. Va dentro de una transacción.
 */
export async function insertDriftBasis(
  client: Queryable,
  basis: {
    readonly accountId: string;
    readonly versionId: string;
    readonly outcome: 'computed' | 'failed';
    readonly code: string | null;
    readonly basisJcs: string | null;
    readonly computedAtUtc: string;
  },
): Promise<boolean> {
  await lockAccountResearch(client, basis.accountId);
  const { rows } = await client.query<{ found: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM buoh_api.strategy_drift_bases
                     WHERE account_id = $1 AND version_id = $2) AS found`,
    [basis.accountId, basis.versionId],
  );
  if (rows[0]?.found === true) {
    return false;
  }
  await client.query(
    `INSERT INTO buoh_api.strategy_drift_bases
       (account_id, version_id, outcome, code, basis_jcs, computed_at_utc)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      basis.accountId,
      basis.versionId,
      basis.outcome,
      basis.code,
      basis.basisJcs,
      basis.computedAtUtc,
    ],
  );
  return true;
}

/**
 * Guarda la prueba de un día de una versión, una sola vez, con el bloqueo de la investigación de su
 * cuenta, como las acciones del propietario (`actions.ts`), así que una prueba y una acción no se
 * cruzan. Con una deriva y la versión todavía `active`, la pausa: su entrada `strategy_drift_detected`
 * (`pause.audit`) y el evento del ciclo de vida, `paused`, del sistema y con el motivo `drift`, que el
 * motor de señales aplica como la pausa por deriva (ADR-0026 §7). Si ya no estaba `active`, guarda la
 * prueba sin pausarla. Devuelve si la guardó y si la pausó. Va dentro de una transacción.
 */
export async function insertDriftTest(
  client: Queryable,
  test: {
    readonly accountId: string;
    readonly versionId: string;
    readonly testDate: string;
    readonly outcome: 'no_drift' | 'drift' | 'failed';
    readonly reason: 'frequency' | 'result' | null;
    readonly code: 'interrupted' | 'out_of_memory' | 'timeout' | null;
    readonly statisticsJcs: string | null;
    readonly completedAtUtc: string;
    readonly pause: { readonly lifecycleEventId: string; readonly audit: AuditEvent } | null;
  },
): Promise<{ readonly stored: boolean; readonly paused: boolean }> {
  await lockAccountResearch(client, test.accountId);
  const { rows } = await client.query<{ found: boolean; state: string | null }>(
    `SELECT EXISTS (SELECT 1 FROM buoh_api.strategy_drift_tests
                     WHERE account_id = $1 AND version_id = $2 AND test_date = $3) AS found,
            (SELECT e.state FROM buoh_api.strategy_lifecycle_events e
              WHERE e.account_id = $1 AND e.version_id = $2
              ORDER BY e.write_order DESC LIMIT 1) AS state`,
    [test.accountId, test.versionId, test.testDate],
  );
  if (rows[0]?.found === true) {
    return { stored: false, paused: false };
  }
  const pause = test.outcome === 'drift' && rows[0]?.state === 'active' ? test.pause : null;
  if (pause !== null) {
    await insertAuditEvent(client, pause.audit);
    await client.query(
      `INSERT INTO buoh_api.strategy_lifecycle_events
         (event_id, account_id, version_id, state, actor, reason, recorded_at_utc, audit_event_id)
       VALUES ($1, $2, $3, 'paused', 'system', 'drift', $4, $5)`,
      [
        pause.lifecycleEventId,
        test.accountId,
        test.versionId,
        test.completedAtUtc,
        pause.audit.audit_event_id,
      ],
    );
  }
  await client.query(
    `INSERT INTO buoh_api.strategy_drift_tests
       (account_id, version_id, test_date, outcome, reason, code, statistics_jcs,
        lifecycle_event_id, audit_event_id, completed_at_utc)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      test.accountId,
      test.versionId,
      test.testDate,
      test.outcome,
      test.reason,
      test.code,
      test.statisticsJcs,
      pause?.lifecycleEventId ?? null,
      pause?.audit.audit_event_id ?? null,
      test.completedAtUtc,
    ],
  );
  return { stored: true, paused: pause !== null };
}
