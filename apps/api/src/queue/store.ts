import type { Queryable } from '../accounts/store.js';

/**
 * Las consultas de la cola sobre las tablas de la migración `0009_familias.sql` (ADR-0025 §3 y §10):
 * los intentos de los estadísticos de cada búsqueda y su resultado. Solo leen e insertan.
 */

/** Una búsqueda con resumen y sin estadísticos, con sus intentos, que no terminaron. */
export interface PendingStatisticsRow {
  readonly accountId: string;
  readonly searchId: string;
  readonly summaryJcs: string;
  readonly summarizedAtUtc: string;
  readonly attempts: number;
  /** La hora del tercer intento, o `null` con menos. */
  readonly thirdAttemptAtUtc: string | null;
}

/**
 * Las búsquedas con resumen que todavía no tienen estadísticos, de todas las cuentas, por la hora
 * de su resumen y, con la misma hora, por su identidad (ADR-0025 §10).
 */
export async function listPendingStatistics(
  client: Queryable,
): Promise<readonly PendingStatisticsRow[]> {
  const { rows } = await client.query<{
    account_id: string;
    search_id: string;
    summary_jcs: string;
    summarized_at_utc: string;
    attempts: number;
    third: string | null;
  }>(
    `SELECT m.account_id, m.search_id, m.summary_jcs, m.summarized_at_utc,
            count(a.attempt_id)::int AS attempts,
            (array_agg(a.started_at_utc ORDER BY a.started_at_utc, a.attempt_id)
               FILTER (WHERE a.attempt_id IS NOT NULL))[3] AS third
       FROM buoh_api.research_search_summaries m
       LEFT JOIN buoh_api.research_statistics_attempts a
         ON a.account_id = m.account_id AND a.search_id = m.search_id
      WHERE NOT EXISTS (SELECT 1 FROM buoh_api.research_search_statistics s
                         WHERE s.account_id = m.account_id AND s.search_id = m.search_id)
      GROUP BY m.account_id, m.search_id, m.summary_jcs, m.summarized_at_utc
      ORDER BY m.summarized_at_utc, m.search_id`,
  );
  return rows.map((row) => ({
    accountId: row.account_id,
    searchId: row.search_id,
    summaryJcs: row.summary_jcs,
    summarizedAtUtc: row.summarized_at_utc,
    attempts: row.attempts,
    thirdAttemptAtUtc: row.third,
  }));
}

export async function insertStatisticsAttempt(
  client: Queryable,
  attempt: {
    readonly attemptId: string;
    readonly accountId: string;
    readonly searchId: string;
    readonly startedAtUtc: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO buoh_api.research_statistics_attempts
       (attempt_id, account_id, search_id, started_at_utc)
     VALUES ($1, $2, $3, $4)`,
    [attempt.attemptId, attempt.accountId, attempt.searchId, attempt.startedAtUtc],
  );
}

export type StatisticsOutcomeColumn = 'asserted' | 'consistent' | 'failed' | 'inconsistent';

/** El resultado de los estadísticos de una búsqueda, como lo guarda la base. */
export interface SearchStatisticsRow {
  readonly outcome: StatisticsOutcomeColumn;
  readonly code: string | null;
  readonly statisticsId: string | null;
  readonly statisticsJcs: string | null;
  readonly computedAtUtc: string;
}

/**
 * Guarda el resultado, una sola vez: `false` si la búsqueda ya tenía el suyo, sin cambiarlo (dos
 * procesos de la API en el mismo trabajo, como en un despliegue que los solapa).
 */
export async function insertSearchStatistics(
  client: Queryable,
  row: SearchStatisticsRow & { readonly accountId: string; readonly searchId: string },
): Promise<boolean> {
  const result = await client.query(
    `INSERT INTO buoh_api.research_search_statistics
       (account_id, search_id, outcome, code, statistics_id, statistics_jcs, computed_at_utc)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (account_id, search_id) DO NOTHING`,
    [
      row.accountId,
      row.searchId,
      row.outcome,
      row.code,
      row.statisticsId,
      row.statisticsJcs,
      row.computedAtUtc,
    ],
  );
  return result.rowCount === 1;
}

/** Una búsqueda de la familia de otra, con su resumen y sus estadísticos si los tiene. */
export interface FamilyCandidateRow {
  readonly searchId: string;
  readonly specJcs: string;
  readonly summarized: boolean;
  readonly outcome: StatisticsOutcomeColumn | null;
  readonly statisticsJcs: string | null;
}

/**
 * Las búsquedas de la cuenta con datos de la clase `data` cuya ventana de validación se solapa con
 * `[fromUtc, toUtc)` (ADR-0025 §3), por su identidad. Las horas son UTC con milisegundos en el mismo
 * formato, así que se comparan como texto, en el orden de sus bytes (`COLLATE "C"`). Filtrar por
 * serie y por símbolo es de quien las usa.
 */
export async function listFamilyCandidates(
  client: Queryable,
  input: {
    readonly accountId: string;
    readonly data: string;
    readonly fromUtc: string;
    readonly toUtc: string;
  },
): Promise<readonly FamilyCandidateRow[]> {
  const { rows } = await client.query<{
    search_id: string;
    spec_jcs: string;
    summarized: boolean;
    outcome: StatisticsOutcomeColumn | null;
    statistics_jcs: string | null;
  }>(
    `SELECT s.search_id, s.spec_jcs, (m.search_id IS NOT NULL) AS summarized,
            t.outcome, t.statistics_jcs
       FROM buoh_api.research_searches s
       LEFT JOIN buoh_api.research_search_summaries m
         ON m.account_id = s.account_id AND m.search_id = s.search_id
       LEFT JOIN buoh_api.research_search_statistics t
         ON t.account_id = s.account_id AND t.search_id = s.search_id
      WHERE s.account_id = $1
        AND (s.spec_jcs::jsonb #>> '{market,data}') = $2
        AND (s.spec_jcs::jsonb #>> '{windows,validation,from_utc}') COLLATE "C" < $4 COLLATE "C"
        AND (s.spec_jcs::jsonb #>> '{windows,validation,to_utc}') COLLATE "C" > $3 COLLATE "C"
      ORDER BY s.search_id COLLATE "C"`,
    [input.accountId, input.data, input.fromUtc, input.toUtc],
  );
  return rows.map((row) => ({
    searchId: row.search_id,
    specJcs: row.spec_jcs,
    summarized: row.summarized,
    outcome: row.outcome,
    statisticsJcs: row.statistics_jcs,
  }));
}
