import type { AuditEvent, EvaluationOutcome, NotValidatedCode } from '@buoh/contracts';

import type { Queryable } from '../accounts/store.js';
import { insertAuditEvent } from '../audit.js';
import type { FrozenVersionInput } from '../research/evidence.js';
import type { OutOfSampleInput } from '../research/oos-plan.js';
import { validationOverlaps } from '../research/oos-plan.js';
import { lockAccountResearch } from '../research/store.js';

/**
 * Las consultas de la cola sobre las tablas de la migración `0012_pruebas.sql` (ADR-0025 §7, §10 y
 * §11; PR 5b de su §15): los intentos de la prueba fuera de muestra de cada versión que pasó su
 * revisión técnica, su resultado con sus partes y su informe, con su entrada de auditoría. Solo leen
 * e insertan.
 */

/** Una versión revisada sin prueba fuera de muestra, con sus intentos, que no terminaron. */
export interface PendingOutOfSampleRow {
  readonly accountId: string;
  readonly versionId: string;
  readonly frozenAtUtc: string;
  readonly outOfSampleToUtc: string;
  readonly attempts: number;
  /** La hora del tercer intento, o `null` con menos. */
  readonly thirdAttemptAtUtc: string | null;
}

/**
 * Las versiones congeladas que pasaron su revisión técnica y todavía no tienen su prueba fuera de
 * muestra, de todas las cuentas, por la hora de su congelación y, con la misma hora, por la
 * identidad de su congelación (ADR-0025 §10). Una retirada en su revisión no se prueba (§7).
 */
export async function listPendingOutOfSample(
  client: Queryable,
): Promise<readonly PendingOutOfSampleRow[]> {
  const { rows } = await client.query<{
    account_id: string;
    version_id: string;
    frozen_at_utc: string;
    out_of_sample_to_utc: string;
    attempts: number;
    third: string | null;
  }>(
    `SELECT f.account_id, f.version_id, f.frozen_at_utc, f.out_of_sample_to_utc,
            count(a.attempt_id)::int AS attempts,
            (array_agg(a.started_at_utc ORDER BY a.started_at_utc, a.attempt_id)
               FILTER (WHERE a.attempt_id IS NOT NULL))[3] AS third
       FROM buoh_api.research_freezes f
       JOIN buoh_api.strategy_reviews r
         ON r.account_id = f.account_id AND r.version_id = f.version_id AND r.outcome = 'passed'
       LEFT JOIN buoh_api.strategy_oos_attempts a
         ON a.account_id = f.account_id AND a.version_id = f.version_id
      WHERE NOT EXISTS (SELECT 1 FROM buoh_api.strategy_oos_tests t
                         WHERE t.account_id = f.account_id AND t.version_id = f.version_id)
      GROUP BY f.account_id, f.version_id, f.freeze_id, f.frozen_at_utc, f.out_of_sample_to_utc
      ORDER BY f.frozen_at_utc, f.freeze_id`,
  );
  return rows.map((row) => ({
    accountId: row.account_id,
    versionId: row.version_id,
    frozenAtUtc: row.frozen_at_utc,
    outOfSampleToUtc: row.out_of_sample_to_utc,
    attempts: row.attempts,
    thirdAttemptAtUtc: row.third,
  }));
}

export async function insertOutOfSampleAttempt(
  client: Queryable,
  attempt: {
    readonly attemptId: string;
    readonly accountId: string;
    readonly versionId: string;
    readonly startedAtUtc: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO buoh_api.strategy_oos_attempts (attempt_id, account_id, version_id, started_at_utc)
     VALUES ($1, $2, $3, $4)`,
    [attempt.attemptId, attempt.accountId, attempt.versionId, attempt.startedAtUtc],
  );
}

/**
 * Lo registrado de una versión revisada para su prueba: su congelación, su definición, su registro
 * previo, la especificación de su búsqueda, la confirmación de su búsqueda si la tiene (ADR-0033 §3,
 * como mucho una), su réplica y los `BacktestResult` de su réplica. `null` si no tiene una revisión
 * `passed`.
 */
export async function readOutOfSampleInput(
  client: Queryable,
  accountId: string,
  versionId: string,
): Promise<OutOfSampleInput | null> {
  const { rows } = await client.query<{
    freeze_id: string;
    freeze_jcs: string;
    definition_jcs: string;
    pre_registration_id: string;
    pre_registration_jcs: string;
    spec_jcs: string;
    confirmation_id: string | null;
    confirmation_spec_jcs: string | null;
    replica_jcs: string | null;
  }>(
    `SELECT f.freeze_id, f.freeze_jcs, v.definition_jcs, f.pre_registration_id,
            f.pre_registration_jcs, s.spec_jcs, c.confirmation_id,
            c.spec_jcs AS confirmation_spec_jcs, r.replica_jcs
       FROM buoh_api.research_freezes f
       JOIN buoh_api.strategy_versions v
         ON v.account_id = f.account_id AND v.version_id = f.version_id
       JOIN buoh_api.research_searches s
         ON s.account_id = f.account_id AND s.search_id = f.search_id
       LEFT JOIN buoh_api.research_confirmations c
         ON c.account_id = f.account_id AND c.search_id = f.search_id
       JOIN buoh_api.strategy_reviews r
         ON r.account_id = f.account_id AND r.version_id = f.version_id AND r.outcome = 'passed'
      WHERE f.account_id = $1 AND f.version_id = $2`,
    [accountId, versionId],
  );
  const row = rows[0];
  if (row?.replica_jcs == null) {
    return null;
  }
  const { rows: results } = await client.query<{ result_jcs: string }>(
    `SELECT result_jcs FROM buoh_api.strategy_replica_results
      WHERE account_id = $1 AND version_id = $2
      ORDER BY result_sha256`,
    [accountId, versionId],
  );
  return {
    versionId,
    freezeId: row.freeze_id,
    freezeJcs: row.freeze_jcs,
    definitionJcs: row.definition_jcs,
    preRegistrationId: row.pre_registration_id,
    preRegistrationJcs: row.pre_registration_jcs,
    searchSpecJcs: row.spec_jcs,
    confirmation:
      row.confirmation_id === null || row.confirmation_spec_jcs === null
        ? null
        : { confirmationId: row.confirmation_id, specJcs: row.confirmation_spec_jcs },
    replicaJcs: row.replica_jcs,
    replicaResults: results.map((item) => item.result_jcs),
  };
}

/**
 * Las demás versiones congeladas de la cuenta con el mismo símbolo (ADR-0025 §11), de la más vieja
 * a la más nueva, cada una con cómo terminó su evaluación: la de su prueba fuera de muestra; la de
 * su revisión técnica, «no validada» con su código, si falló; o `null` si todavía la espera. Son de
 * su familia si son de su clase de datos y su ventana de validación se solapa con `validation` (§3).
 */
export async function listSymbolFreezes(
  client: Queryable,
  input: {
    readonly accountId: string;
    readonly symbol: string;
    readonly versionId: string;
    /** La clase de los datos de la versión (`ticks`, la única que se congela). */
    readonly data: string;
    readonly validation: { readonly from_utc: string; readonly to_utc: string };
  },
): Promise<readonly FrozenVersionInput[]> {
  const { rows } = await client.query<{
    version_id: string;
    frozen_at_utc: string;
    validation_from: string;
    validation_to: string;
    data: string;
    review_outcome: string | null;
    review_code: NotValidatedCode | null;
    oos_outcome: EvaluationOutcome | null;
    oos_code: NotValidatedCode | null;
  }>(
    `SELECT f.version_id, f.frozen_at_utc,
            f.pre_registration_jcs::jsonb #>> '{windows,validation,from_utc}' AS validation_from,
            f.pre_registration_jcs::jsonb #>> '{windows,validation,to_utc}' AS validation_to,
            f.pre_registration_jcs::jsonb #>> '{universe,data}' AS data,
            r.outcome AS review_outcome, r.code AS review_code,
            t.outcome AS oos_outcome, t.code AS oos_code
       FROM buoh_api.research_freezes f
       LEFT JOIN buoh_api.strategy_reviews r
         ON r.account_id = f.account_id AND r.version_id = f.version_id
       LEFT JOIN buoh_api.strategy_oos_tests t
         ON t.account_id = f.account_id AND t.version_id = f.version_id
      WHERE f.account_id = $1 AND f.symbol = $2 AND f.version_id <> $3
      ORDER BY f.frozen_at_utc, f.freeze_id`,
    [input.accountId, input.symbol, input.versionId],
  );
  return rows.map((row) => {
    const reviewFailed = row.review_outcome === 'failed';
    return {
      version_id: row.version_id,
      frozen_at_utc: row.frozen_at_utc,
      same_family:
        row.data === input.data &&
        validationOverlaps(input.validation, {
          from_utc: row.validation_from,
          to_utc: row.validation_to,
        }),
      outcome: row.oos_outcome ?? (reviewFailed ? 'not_validated' : null),
      code: row.oos_outcome === null ? (reviewFailed ? row.review_code : null) : row.oos_code,
    };
  });
}

/**
 * Guarda la prueba fuera de muestra de una versión, una sola vez, con el bloqueo de la investigación
 * de su cuenta (`lockAccountResearch`), como la congelación: su entrada `oos_test_completed`, su
 * resultado con su informe y sus partes y, desde el PR 7b de ADR-0026 §13, las horas de su ventana en
 * que la estrategia podía decidir (`strategy_oos_decidable`, migración `0013_deriva.sql`). No cambia
 * su ciclo de vida: sigue en `reviewed` hasta que el propietario la apruebe o la rechace (ADR-0025
 * §11). `false` si ya tenía la suya, sin cambiar nada. Va dentro de una transacción.
 */
export async function insertOutOfSample(
  client: Queryable,
  test: {
    readonly accountId: string;
    readonly versionId: string;
    readonly outcome: EvaluationOutcome;
    readonly code: NotValidatedCode | null;
    readonly resultSha256: string | null;
    readonly resultJcs: string | null;
    readonly reportId: string;
    readonly reportJcs: string;
    readonly parts: readonly { readonly objectSha256: string; readonly bytes: Uint8Array }[];
    /** Las horas de su ventana en que podía decidir, solo con resultado (PR 7b de ADR-0026 §13). */
    readonly decidableMs: number | null;
    readonly audit: AuditEvent;
  },
): Promise<boolean> {
  await lockAccountResearch(client, test.accountId);
  const { rows } = await client.query<{ found: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM buoh_api.strategy_oos_tests
                     WHERE account_id = $1 AND version_id = $2) AS found`,
    [test.accountId, test.versionId],
  );
  if (rows[0]?.found === true) {
    return false;
  }
  await insertAuditEvent(client, test.audit);
  await client.query(
    `INSERT INTO buoh_api.strategy_oos_tests
       (account_id, version_id, outcome, code, result_sha256, result_jcs, report_id, report_jcs,
        completed_at_utc, audit_event_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      test.accountId,
      test.versionId,
      test.outcome,
      test.code,
      test.resultSha256,
      test.resultJcs,
      test.reportId,
      test.reportJcs,
      test.audit.occurred_at_utc,
      test.audit.audit_event_id,
    ],
  );
  for (const part of test.parts) {
    await client.query(
      `INSERT INTO buoh_api.strategy_oos_parts (account_id, version_id, object_sha256, object_bytes)
       VALUES ($1, $2, $3, $4)`,
      [test.accountId, test.versionId, part.objectSha256, Buffer.from(part.bytes)],
    );
  }
  if (test.decidableMs !== null) {
    await client.query(
      `INSERT INTO buoh_api.strategy_oos_decidable (account_id, version_id, decidable_ms)
       VALUES ($1, $2, $3)`,
      [test.accountId, test.versionId, test.decidableMs],
    );
  }
  return true;
}
