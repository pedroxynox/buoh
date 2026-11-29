import type { PoolClient } from 'pg';

import type { Queryable } from '../accounts/store.js';

/**
 * Las consultas de la credencial del motor, de sus búsquedas y de sus resúmenes sobre las tablas de
 * las migraciones `0005_investigacion.sql` y `0006_resumenes.sql` (ADR-0023 §5 y §6). Solo leen e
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
