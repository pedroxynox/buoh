import type { ResearchBacktestVariant } from '@buoh/contracts';
import type { PoolClient } from 'pg';

import type { Queryable } from '../accounts/store.js';

/**
 * Las consultas de la credencial del motor, de sus búsquedas, de sus resúmenes y de las
 * repeticiones de sus finalistas sobre las tablas de las migraciones `0005_investigacion.sql`,
 * `0006_resumenes.sql` y `0008_repeticiones.sql` (ADR-0023 §5 y §6; ADR-0024 §10). Solo leen e
 * insertan: anular una credencial es una fila nueva.
 */

/**
 * El bloqueo de la investigación de una cuenta, de la transacción: lo toman la orden `cuenta motor`
 * y cada registro de una búsqueda, para que dos no se crucen en el tope diario ni en la credencial
 * vigente. La segunda clave es el hash de la cuenta, como en las sesiones (una colisión solo las
 * serializaría).
 */
const RESEARCH_LOCK_KEY1 = 4_100_023;

export async function lockAccountResearch(
  client: Pick<PoolClient, 'query'>,
  accountId: string,
): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [
    RESEARCH_LOCK_KEY1,
    accountId,
  ]);
}

/** La credencial vigente de una cuenta, sin anular, o `null`. */
export async function activeResearchCredential(
  client: Queryable,
  accountId: string,
): Promise<string | null> {
  const { rows } = await client.query<{ credential_id: string }>(
    `SELECT c.credential_id FROM buoh_api.research_credentials c
      WHERE c.account_id = $1
        AND NOT EXISTS (SELECT 1 FROM buoh_api.research_credential_revocations r
                         WHERE r.credential_id = c.credential_id)
      ORDER BY c.write_order DESC`,
    [accountId],
  );
  return rows[0]?.credential_id ?? null;
}

export async function insertResearchCredential(
  client: Queryable,
  credential: {
    readonly credentialId: string;
    readonly accountId: string;
    readonly tokenHmac: Buffer;
    readonly createdAtUtc: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO buoh_api.research_credentials (credential_id, account_id, token_hmac, created_at_utc)
     VALUES ($1, $2, $3, $4)`,
    [credential.credentialId, credential.accountId, credential.tokenHmac, credential.createdAtUtc],
  );
}

export async function insertResearchCredentialRevocation(
  client: Queryable,
  revocation: {
    readonly credentialId: string;
    readonly reason: 'revoked' | 'replaced';
    readonly revokedAtUtc: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO buoh_api.research_credential_revocations (credential_id, reason, revoked_at_utc)
     VALUES ($1, $2, $3)`,
    [revocation.credentialId, revocation.reason, revocation.revokedAtUtc],
  );
}

/** La credencial de un token, por su HMAC, también anulada, o `null` si no existe. */
export interface ResearchCredentialRow {
  readonly credentialId: string;
  readonly accountId: string;
  readonly revoked: boolean;
}

export async function findResearchCredentialByDigest(
  client: Queryable,
  tokenHmac: Buffer,
): Promise<ResearchCredentialRow | null> {
  const { rows } = await client.query<{
    credential_id: string;
    account_id: string;
    revoked: boolean;
  }>(
    `SELECT c.credential_id, c.account_id,
            EXISTS (SELECT 1 FROM buoh_api.research_credential_revocations r
                     WHERE r.credential_id = c.credential_id) AS revoked
       FROM buoh_api.research_credentials c
      WHERE c.token_hmac = $1`,
    [tokenHmac],
  );
  const row = rows[0];
  return row === undefined
    ? null
    : { credentialId: row.credential_id, accountId: row.account_id, revoked: row.revoked };
}

/** Una búsqueda registrada de una cuenta, con sus documentos en JCS. */
export interface ResearchSearchRow {
  readonly searchId: string;
  readonly specJcs: string;
  readonly datasetSetId: string;
  readonly setJcs: string;
  readonly manifestsJcs: string;
  readonly registeredAtUtc: string;
}

export async function findResearchSearch(
  client: Queryable,
  accountId: string,
  searchId: string,
): Promise<ResearchSearchRow | null> {
  const { rows } = await client.query<{
    search_id: string;
    spec_jcs: string;
    dataset_set_id: string;
    set_jcs: string;
    manifests_jcs: string;
    registered_at_utc: string;
  }>(
    `SELECT s.search_id, s.spec_jcs, s.dataset_set_id, d.set_jcs, s.manifests_jcs,
            s.registered_at_utc
       FROM buoh_api.research_searches s
       JOIN buoh_api.research_dataset_sets d USING (dataset_set_id)
      WHERE s.account_id = $1 AND s.search_id = $2`,
    [accountId, searchId],
  );
  const row = rows[0];
  return row === undefined
    ? null
    : {
        searchId: row.search_id,
        specJcs: row.spec_jcs,
        datasetSetId: row.dataset_set_id,
        setJcs: row.set_jcs,
        manifestsJcs: row.manifests_jcs,
        registeredAtUtc: row.registered_at_utc,
      };
}

/** Si la cuenta tuvo alguna vez una credencial del motor, vigente o anulada. */
export async function hasResearchCredential(
  client: Queryable,
  accountId: string,
): Promise<boolean> {
  const { rows } = await client.query<{ found: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM buoh_api.research_credentials WHERE account_id = $1) AS found`,
    [accountId],
  );
  return rows[0]?.found === true;
}

/** Una búsqueda de la lista del Laboratorio, con su resumen si lo tiene, en JCS. */
export interface ResearchSearchListRow {
  readonly searchId: string;
  readonly specJcs: string;
  readonly registeredAtUtc: string;
  readonly summaryId: string | null;
  readonly summaryJcs: string | null;
  readonly summarizedAtUtc: string | null;
}

/**
 * Las búsquedas de la cuenta, de la más nueva a la más vieja por su hora de registro y, con la
 * misma hora, por su identidad, como mucho `limit`, cada una con su resumen si lo tiene (PR 6a de
 * ADR-0023 §14).
 */
export async function listResearchSearches(
  client: Queryable,
  accountId: string,
  limit: number,
): Promise<readonly ResearchSearchListRow[]> {
  const { rows } = await client.query<{
    search_id: string;
    spec_jcs: string;
    registered_at_utc: string;
    summary_id: string | null;
    summary_jcs: string | null;
    summarized_at_utc: string | null;
  }>(
    `SELECT s.search_id, s.spec_jcs, s.registered_at_utc,
            m.summary_id, m.summary_jcs, m.summarized_at_utc
       FROM buoh_api.research_searches s
       LEFT JOIN buoh_api.research_search_summaries m
         ON m.account_id = s.account_id AND m.search_id = s.search_id
      WHERE s.account_id = $1
      ORDER BY s.registered_at_utc DESC, s.search_id DESC
      LIMIT $2`,
    [accountId, limit],
  );
  return rows.map((row) => ({
    searchId: row.search_id,
    specJcs: row.spec_jcs,
    registeredAtUtc: row.registered_at_utc,
    summaryId: row.summary_id,
    summaryJcs: row.summary_jcs,
    summarizedAtUtc: row.summarized_at_utc,
  }));
}

/** Cuántas búsquedas registró la cuenta desde `fromUtc`, incluida. */
export async function countResearchSearchesSince(
  client: Queryable,
  accountId: string,
  fromUtc: string,
): Promise<number> {
  const { rows } = await client.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM buoh_api.research_searches
      WHERE account_id = $1 AND registered_at_utc >= $2`,
    [accountId, fromUtc],
  );
  return rows[0]?.count ?? 0;
}

/** Guarda un conjunto de datasets, si no estaba: los conjuntos se comparten por su identidad. */
export async function insertResearchDatasetSet(
  client: Queryable,
  set: { readonly datasetSetId: string; readonly setJcs: string },
): Promise<void> {
  await client.query(
    `INSERT INTO buoh_api.research_dataset_sets (dataset_set_id, set_jcs) VALUES ($1, $2)
     ON CONFLICT (dataset_set_id) DO NOTHING`,
    [set.datasetSetId, set.setJcs],
  );
}

export async function insertResearchSearch(
  client: Queryable,
  search: {
    readonly accountId: string;
    readonly searchId: string;
    readonly credentialId: string;
    readonly specJcs: string;
    readonly datasetSetId: string;
    readonly manifestsJcs: string;
    readonly registeredAtUtc: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO buoh_api.research_searches
       (account_id, search_id, credential_id, spec_jcs, dataset_set_id, manifests_jcs,
        registered_at_utc)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      search.accountId,
      search.searchId,
      search.credentialId,
      search.specJcs,
      search.datasetSetId,
      search.manifestsJcs,
      search.registeredAtUtc,
    ],
  );
}

/** El resumen registrado de una búsqueda de una cuenta (migración `0006_resumenes.sql`). */
export interface ResearchSummaryRow {
  readonly summaryId: string;
  readonly summaryJcs: string;
  readonly summarizedAtUtc: string;
}

export async function findResearchSearchSummary(
  client: Queryable,
  accountId: string,
  searchId: string,
): Promise<ResearchSummaryRow | null> {
  const { rows } = await client.query<{
    summary_id: string;
    summary_jcs: string;
    summarized_at_utc: string;
  }>(
    `SELECT summary_id, summary_jcs, summarized_at_utc FROM buoh_api.research_search_summaries
      WHERE account_id = $1 AND search_id = $2`,
    [accountId, searchId],
  );
  const row = rows[0];
  return row === undefined
    ? null
    : {
        summaryId: row.summary_id,
        summaryJcs: row.summary_jcs,
        summarizedAtUtc: row.summarized_at_utc,
      };
}

export async function insertResearchSearchSummary(
  client: Queryable,
  summary: {
    readonly accountId: string;
    readonly searchId: string;
    readonly credentialId: string;
    readonly summaryId: string;
    readonly summaryJcs: string;
    readonly summarizedAtUtc: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO buoh_api.research_search_summaries
       (account_id, search_id, credential_id, summary_id, summary_jcs, summarized_at_utc)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      summary.accountId,
      summary.searchId,
      summary.credentialId,
      summary.summaryId,
      summary.summaryJcs,
      summary.summarizedAtUtc,
    ],
  );
}

/** Una repetición registrada de una cuenta (migración `0008_repeticiones.sql`). */
export interface ResearchBacktestRow {
  readonly backtestId: string;
  readonly searchId: string;
  readonly strategyVersionId: string;
  readonly window: 'train' | 'validation';
  readonly variant: ResearchBacktestVariant | null;
  readonly resultSha256: string;
  readonly resultLogicalSha256: string;
  readonly status: 'completed' | 'failed';
  readonly errorCode: string | null;
  readonly parity: 'match' | 'mismatch' | 'not_compared';
  readonly registeredAtUtc: string;
}

interface ResearchBacktestColumns {
  backtest_id: string;
  search_id: string;
  strategy_version_id: string;
  window_role: ResearchBacktestRow['window'];
  variant: ResearchBacktestVariant | null;
  result_sha256: string;
  result_logical_sha256: string;
  status: ResearchBacktestRow['status'];
  error_code: string | null;
  parity: ResearchBacktestRow['parity'];
  registered_at_utc: string;
}

const RESEARCH_BACKTEST_COLUMNS = `backtest_id, search_id, strategy_version_id, window_role, variant,
            result_sha256, result_logical_sha256, status, error_code, parity, registered_at_utc`;

function researchBacktestOf(row: ResearchBacktestColumns): ResearchBacktestRow {
  return {
    backtestId: row.backtest_id,
    searchId: row.search_id,
    strategyVersionId: row.strategy_version_id,
    window: row.window_role,
    variant: row.variant,
    resultSha256: row.result_sha256,
    resultLogicalSha256: row.result_logical_sha256,
    status: row.status,
    errorCode: row.error_code,
    parity: row.parity,
    registeredAtUtc: row.registered_at_utc,
  };
}

export async function findResearchBacktest(
  client: Queryable,
  accountId: string,
  backtestId: string,
): Promise<ResearchBacktestRow | null> {
  const { rows } = await client.query<ResearchBacktestColumns>(
    `SELECT ${RESEARCH_BACKTEST_COLUMNS}
       FROM buoh_api.research_backtests
      WHERE account_id = $1 AND backtest_id = $2`,
    [accountId, backtestId],
  );
  const row = rows[0];
  return row === undefined ? null : researchBacktestOf(row);
}

/** Una página de las repeticiones de una búsqueda: si la búsqueda es de la cuenta, cuántas tiene y sus filas. */
export interface ResearchSearchBacktestsPage {
  readonly found: boolean;
  readonly count: number;
  readonly rows: readonly ResearchBacktestRow[];
}

/**
 * Una página de las repeticiones de una búsqueda de la cuenta para la sección Laboratorio (ADR-0032
 * §5): `limit` como mucho, después de saltar `offset`, de la más nueva a la más vieja por su hora de
 * registro y, con la misma hora, por su identidad. En la misma consulta, para que cuadren, si la
 * búsqueda es de la cuenta y cuántas repeticiones tiene. Sin un índice por búsqueda (ADR-0028 §12 no
 * admite migraciones antes del día 8): recorre las repeticiones de la cuenta, unas 300 por búsqueda.
 */
export async function pageResearchSearchBacktests(
  client: Queryable,
  accountId: string,
  searchId: string,
  limit: number,
  offset: number,
): Promise<ResearchSearchBacktestsPage> {
  const { rows } = await client.query<
    { found: boolean; count: number } & {
      [Key in keyof ResearchBacktestColumns]: ResearchBacktestColumns[Key] | null;
    }
  >(
    `SELECT c.found, c.count, p.*
       FROM (SELECT EXISTS (SELECT 1 FROM buoh_api.research_searches
                             WHERE account_id = $1 AND search_id = $2) AS found,
                    (SELECT count(*)::int FROM buoh_api.research_backtests
                      WHERE account_id = $1 AND search_id = $2) AS count) c
       LEFT JOIN LATERAL (
         SELECT ${RESEARCH_BACKTEST_COLUMNS}
           FROM buoh_api.research_backtests
          WHERE account_id = $1 AND search_id = $2
          ORDER BY registered_at_utc DESC, backtest_id DESC
          LIMIT $3 OFFSET $4) p ON true
      ORDER BY p.registered_at_utc DESC, p.backtest_id DESC`,
    [accountId, searchId, limit, offset],
  );
  const first = rows[0];
  return {
    found: first?.found ?? false,
    count: first?.count ?? 0,
    rows: rows
      .filter((row): row is typeof row & ResearchBacktestColumns => row.backtest_id !== null)
      .map(researchBacktestOf),
  };
}

/**
 * Las repeticiones sobre validación, sin variante, de una búsqueda de la cuenta, las de sus
 * finalistas (ADR-0027 §6, «Las 5 finalistas»), de la más nueva a la más vieja por su hora de
 * registro y, con la misma hora, por su identidad, `limit` como mucho. Sin un índice por búsqueda:
 * recorre las repeticiones de la cuenta, unas 300 por búsqueda.
 */
export async function listResearchSearchValidations(
  client: Queryable,
  accountId: string,
  searchId: string,
  limit: number,
): Promise<readonly ResearchBacktestRow[]> {
  const { rows } = await client.query<ResearchBacktestColumns>(
    `SELECT ${RESEARCH_BACKTEST_COLUMNS}
       FROM buoh_api.research_backtests
      WHERE account_id = $1 AND search_id = $2 AND window_role = 'validation' AND variant IS NULL
      ORDER BY registered_at_utc DESC, backtest_id DESC
      LIMIT $3`,
    [accountId, searchId, limit],
  );
  return rows.map(researchBacktestOf);
}

/** Cuántas repeticiones registró la cuenta desde `fromUtc`: el límite diario (ADR-0024 §10). */
export async function countResearchBacktestsSince(
  client: Queryable,
  accountId: string,
  fromUtc: string,
): Promise<number> {
  const { rows } = await client.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM buoh_api.research_backtests
      WHERE account_id = $1 AND registered_at_utc >= $2`,
    [accountId, fromUtc],
  );
  return rows[0]?.count ?? 0;
}

export async function insertResearchBacktest(
  client: Queryable,
  backtest: ResearchBacktestRow & {
    readonly accountId: string;
    readonly credentialId: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO buoh_api.research_backtests
       (account_id, backtest_id, search_id, credential_id, strategy_version_id, window_role,
        variant, result_sha256, result_logical_sha256, status, error_code, parity,
        registered_at_utc)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      backtest.accountId,
      backtest.backtestId,
      backtest.searchId,
      backtest.credentialId,
      backtest.strategyVersionId,
      backtest.window,
      backtest.variant,
      backtest.resultSha256,
      backtest.resultLogicalSha256,
      backtest.status,
      backtest.errorCode,
      backtest.parity,
      backtest.registeredAtUtc,
    ],
  );
}
