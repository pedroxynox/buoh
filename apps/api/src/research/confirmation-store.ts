import type { Queryable } from '../accounts/store.js';

/**
 * Las consultas de las confirmaciones en ticks de las búsquedas del oro en velas y de sus resúmenes,
 * sobre las tablas de la migración `0014_confirmaciones.sql` (ADR-0033 §3 y §4; PR 3b1 de su §9),
 * y las de su familia (§5; PR 3b2). Solo leen e insertan.
 */

/** Una confirmación registrada de una cuenta, con sus documentos en JCS. */
export interface ResearchConfirmationRow {
  readonly confirmationId: string;
  readonly searchId: string;
  readonly specJcs: string;
  readonly datasetSetId: string;
  readonly setJcs: string;
  readonly manifestsJcs: string;
  readonly registeredAtUtc: string;
}

const CONFIRMATION_COLUMNS = `c.confirmation_id, c.search_id, c.spec_jcs, c.dataset_set_id,
            d.set_jcs, c.manifests_jcs, c.registered_at_utc`;

interface ConfirmationColumns {
  confirmation_id: string;
  search_id: string;
  spec_jcs: string;
  dataset_set_id: string;
  set_jcs: string;
  manifests_jcs: string;
  registered_at_utc: string;
}

function confirmationOf(row: ConfirmationColumns | undefined): ResearchConfirmationRow | null {
  return row === undefined
    ? null
    : {
        confirmationId: row.confirmation_id,
        searchId: row.search_id,
        specJcs: row.spec_jcs,
        datasetSetId: row.dataset_set_id,
        setJcs: row.set_jcs,
        manifestsJcs: row.manifests_jcs,
        registeredAtUtc: row.registered_at_utc,
      };
}

/** La confirmación `confirmationId` de la cuenta, o `null`. */
export async function findResearchConfirmation(
  client: Queryable,
  accountId: string,
  confirmationId: string,
): Promise<ResearchConfirmationRow | null> {
  const { rows } = await client.query<ConfirmationColumns>(
    `SELECT ${CONFIRMATION_COLUMNS}
       FROM buoh_api.research_confirmations c
       JOIN buoh_api.research_dataset_sets d USING (dataset_set_id)
      WHERE c.account_id = $1 AND c.confirmation_id = $2`,
    [accountId, confirmationId],
  );
  return confirmationOf(rows[0]);
}

/** La confirmación de la búsqueda en velas `searchId` de la cuenta, o `null`: tiene una como mucho. */
export async function findSearchConfirmation(
  client: Queryable,
  accountId: string,
  searchId: string,
): Promise<ResearchConfirmationRow | null> {
  const { rows } = await client.query<ConfirmationColumns>(
    `SELECT ${CONFIRMATION_COLUMNS}
       FROM buoh_api.research_confirmations c
       JOIN buoh_api.research_dataset_sets d USING (dataset_set_id)
      WHERE c.account_id = $1 AND c.search_id = $2`,
    [accountId, searchId],
  );
  return confirmationOf(rows[0]);
}

export async function insertResearchConfirmation(
  client: Queryable,
  confirmation: {
    readonly accountId: string;
    readonly confirmationId: string;
    readonly searchId: string;
    readonly credentialId: string;
    readonly specJcs: string;
    readonly datasetSetId: string;
    readonly manifestsJcs: string;
    readonly registeredAtUtc: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO buoh_api.research_confirmations
       (account_id, confirmation_id, search_id, credential_id, spec_jcs, dataset_set_id,
        manifests_jcs, registered_at_utc)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      confirmation.accountId,
      confirmation.confirmationId,
      confirmation.searchId,
      confirmation.credentialId,
      confirmation.specJcs,
      confirmation.datasetSetId,
      confirmation.manifestsJcs,
      confirmation.registeredAtUtc,
    ],
  );
}

/** El resumen registrado de una confirmación, con cómo quedaron sus estadísticos. */
export interface ResearchConfirmationSummaryRow {
  readonly summaryId: string;
  readonly summaryJcs: string;
  readonly statistics: 'consistent' | 'inconsistent';
  readonly summarizedAtUtc: string;
}

export async function findResearchConfirmationSummary(
  client: Queryable,
  accountId: string,
  confirmationId: string,
): Promise<ResearchConfirmationSummaryRow | null> {
  const { rows } = await client.query<{
    summary_id: string;
    summary_jcs: string;
    statistics: 'consistent' | 'inconsistent';
    summarized_at_utc: string;
  }>(
    `SELECT summary_id, summary_jcs, statistics, summarized_at_utc
       FROM buoh_api.research_confirmation_summaries
      WHERE account_id = $1 AND confirmation_id = $2`,
    [accountId, confirmationId],
  );
  const row = rows[0];
  return row === undefined
    ? null
    : {
        summaryId: row.summary_id,
        summaryJcs: row.summary_jcs,
        statistics: row.statistics,
        summarizedAtUtc: row.summarized_at_utc,
      };
}

export async function insertResearchConfirmationSummary(
  client: Queryable,
  summary: {
    readonly accountId: string;
    readonly confirmationId: string;
    readonly credentialId: string;
    readonly summaryId: string;
    readonly summaryJcs: string;
    readonly statistics: 'consistent' | 'inconsistent';
    readonly summarizedAtUtc: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO buoh_api.research_confirmation_summaries
       (account_id, confirmation_id, credential_id, summary_id, summary_jcs, statistics,
        summarized_at_utc)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      summary.accountId,
      summary.confirmationId,
      summary.credentialId,
      summary.summaryId,
      summary.summaryJcs,
      summary.statistics,
      summary.summarizedAtUtc,
    ],
  );
}

/**
 * Una confirmación candidata a la familia de ticks del oro (ADR-0033 §5): su especificación en JCS y,
 * si tiene su resumen, su JCS y cómo quedaron sus estadísticos.
 */
export interface FamilyConfirmationRow {
  readonly confirmationId: string;
  readonly specJcs: string;
  readonly summaryJcs: string | null;
  readonly statistics: 'consistent' | 'inconsistent' | null;
}

/**
 * Las confirmaciones de la cuenta cuya ventana de validación se solapa con `[fromUtc, toUtc)`, por
 * su identidad, como las búsquedas de `listFamilyCandidates`: todas son del oro en ticks. Las horas
 * son UTC con milisegundos en el mismo formato, así que se comparan como texto, en el orden de sus
 * bytes (`COLLATE "C"`).
 */
export async function listFamilyConfirmations(
  client: Queryable,
  input: { readonly accountId: string; readonly fromUtc: string; readonly toUtc: string },
): Promise<readonly FamilyConfirmationRow[]> {
  const { rows } = await client.query<{
    confirmation_id: string;
    spec_jcs: string;
    summary_jcs: string | null;
    statistics: 'consistent' | 'inconsistent' | null;
  }>(
    `SELECT c.confirmation_id, c.spec_jcs, m.summary_jcs, m.statistics
       FROM buoh_api.research_confirmations c
       LEFT JOIN buoh_api.research_confirmation_summaries m
         ON m.account_id = c.account_id AND m.confirmation_id = c.confirmation_id
      WHERE c.account_id = $1
        AND (c.spec_jcs::jsonb #>> '{windows,validation,from_utc}') COLLATE "C" < $3 COLLATE "C"
        AND (c.spec_jcs::jsonb #>> '{windows,validation,to_utc}') COLLATE "C" > $2 COLLATE "C"
      ORDER BY c.confirmation_id COLLATE "C"`,
    [input.accountId, input.fromUtc, input.toUtc],
  );
  return rows.map((row) => ({
    confirmationId: row.confirmation_id,
    specJcs: row.spec_jcs,
    summaryJcs: row.summary_jcs,
    statistics: row.statistics,
  }));
}
