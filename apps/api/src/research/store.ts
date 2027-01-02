import { REFREEZE_CODES, type ResearchBacktestVariant } from '@buoh/contracts';
import type { PoolClient } from 'pg';

import type { Queryable } from '../accounts/store.js';
import type { FrozenVersion } from './freezes.js';

/**
 * Las consultas de la credencial del motor, de sus búsquedas, de sus resúmenes, de las
 * repeticiones de sus finalistas y de sus congelaciones sobre las tablas de las migraciones
 * `0005_investigacion.sql`, `0006_resumenes.sql`, `0008_repeticiones.sql` y
 * `0010_congelaciones.sql`, con las revisiones de `0011_revisiones.sql` y las pruebas fuera de
 * muestra de `0012_pruebas.sql`, y sobre el registro de
 * estrategias de `0007_estrategias.sql`, donde la congelación deja su versión en `draft` (ADR-0023
 * §5 y §6; ADR-0024 §10; ADR-0025 §5). Solo leen e insertan: anular una credencial es una fila
 * nueva.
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

/**
 * Cuántas búsquedas registró la cuenta desde `fromUtc`, incluida, contando también cada
 * confirmación (ADR-0033 §3; migración `0014_confirmaciones.sql`).
 */
export async function countResearchSearchesSince(
  client: Queryable,
  accountId: string,
  fromUtc: string,
): Promise<number> {
  const { rows } = await client.query<{ count: number }>(
    `SELECT ((SELECT count(*) FROM buoh_api.research_searches
               WHERE account_id = $1 AND registered_at_utc >= $2)
           + (SELECT count(*) FROM buoh_api.research_confirmations
               WHERE account_id = $1 AND registered_at_utc >= $2))::int AS count`,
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

/**
 * Una repetición registrada de una cuenta (migración `0008_repeticiones.sql`), con la confirmación
 * que cita la de una versión en ticks desde la migración `0015_repeticiones_de_confirmaciones.sql`
 * (ADR-0033 §4), y `null` la de una finalista de su búsqueda.
 */
export interface ResearchBacktestRow {
  readonly backtestId: string;
  readonly searchId: string;
  readonly confirmationId: string | null;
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
  confirmation_id: string | null;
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

const RESEARCH_BACKTEST_COLUMNS = `backtest_id, search_id, confirmation_id, strategy_version_id,
            window_role, variant, result_sha256, result_logical_sha256, status, error_code, parity,
            registered_at_utc`;

function researchBacktestOf(row: ResearchBacktestColumns): ResearchBacktestRow {
  return {
    backtestId: row.backtest_id,
    searchId: row.search_id,
    confirmationId: row.confirmation_id,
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
 * §5): las de sus finalistas o, con `confirmation`, las de su confirmación en ticks (ADR-0033 §4; PR
 * 3d2 de su §9), que tiene una como mucho. `limit` como mucho, después de saltar `offset`, de la más
 * nueva a la más vieja por su hora de registro y, con la misma hora, por su identidad. En la misma
 * consulta, para que cuadren, si la búsqueda es de la cuenta y cuántas repeticiones tiene. Sin un
 * índice por búsqueda (ADR-0028 §12 no admitía migraciones antes del día 8): recorre las
 * repeticiones de la cuenta, unas 300 por búsqueda.
 */
export async function pageResearchSearchBacktests(
  client: Queryable,
  accountId: string,
  searchId: string,
  limit: number,
  offset: number,
  confirmation = false,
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
                      WHERE account_id = $1 AND search_id = $2
                        AND (confirmation_id IS NOT NULL) = $5) AS count) c
       LEFT JOIN LATERAL (
         SELECT ${RESEARCH_BACKTEST_COLUMNS}
           FROM buoh_api.research_backtests
          WHERE account_id = $1 AND search_id = $2 AND (confirmation_id IS NOT NULL) = $5
          ORDER BY registered_at_utc DESC, backtest_id DESC
          LIMIT $3 OFFSET $4) p ON true
      ORDER BY p.registered_at_utc DESC, p.backtest_id DESC`,
    [accountId, searchId, limit, offset, confirmation],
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
 * finalistas (ADR-0027 §6, «Las 5 finalistas»), sin las de su confirmación, de la más nueva a la
 * más vieja por su hora de registro y, con la misma hora, por su identidad, `limit` como mucho. Sin
 * un índice por búsqueda:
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
        AND confirmation_id IS NULL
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
       (account_id, backtest_id, search_id, confirmation_id, credential_id, strategy_version_id,
        window_role, variant, result_sha256, result_logical_sha256, status, error_code, parity,
        registered_at_utc)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [
      backtest.accountId,
      backtest.backtestId,
      backtest.searchId,
      backtest.confirmationId,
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

/** Las repeticiones registradas de la cuenta con esas identidades, las que existen. */
export async function findResearchBacktests(
  client: Queryable,
  accountId: string,
  backtestIds: readonly string[],
): Promise<readonly ResearchBacktestRow[]> {
  const { rows } = await client.query<ResearchBacktestColumns>(
    `SELECT ${RESEARCH_BACKTEST_COLUMNS}
       FROM buoh_api.research_backtests
      WHERE account_id = $1 AND backtest_id = ANY($2::text[])`,
    [accountId, [...new Set(backtestIds)]],
  );
  return rows.map(researchBacktestOf);
}

/** Una congelación registrada de una cuenta (migración `0010_congelaciones.sql`). */
export interface ResearchFreezeRow {
  readonly freezeId: string;
  readonly searchId: string;
  readonly candidateNumber: number;
  readonly versionId: string;
  readonly evaluationId: string;
  readonly preRegistrationId: string;
  readonly preRegistrationJcs: string;
  readonly frozenAtUtc: string;
  readonly demonstration: boolean;
}

export async function findResearchFreeze(
  client: Queryable,
  accountId: string,
  freezeId: string,
): Promise<ResearchFreezeRow | null> {
  const { rows } = await client.query<{
    freeze_id: string;
    search_id: string;
    candidate_number: string;
    version_id: string;
    evaluation_id: string;
    pre_registration_id: string;
    pre_registration_jcs: string;
    frozen_at_utc: string;
    demonstration: boolean;
  }>(
    `SELECT freeze_id, search_id, candidate_number, version_id, evaluation_id, pre_registration_id,
            pre_registration_jcs, frozen_at_utc, demonstration
       FROM buoh_api.research_freezes
      WHERE account_id = $1 AND freeze_id = $2`,
    [accountId, freezeId],
  );
  const row = rows[0];
  return row === undefined
    ? null
    : {
        freezeId: row.freeze_id,
        searchId: row.search_id,
        candidateNumber: Number(row.candidate_number),
        versionId: row.version_id,
        evaluationId: row.evaluation_id,
        preRegistrationId: row.pre_registration_id,
        preRegistrationJcs: row.pre_registration_jcs,
        frozenAtUtc: row.frozen_at_utc,
        demonstration: row.demonstration,
      };
}

/**
 * Las congelaciones anteriores de la cuenta que pueden decidir un rechazo (ADR-0025 §5): las de
 * las mismas reglas, las del símbolo con la ventana fuera de muestra abierta en `nowUtc` y las de
 * demostración, cada una con si su versión congelada está en `retired`, si lo está alguna versión
 * de `shadow` que sale de ella (su último evento, por `write_order`) y si su evaluación terminó sin
 * resultado fuera de muestra con un código de `REFREEZE_CODES`: su revisión técnica falló así
 * (`strategy_reviews`, desde el PR 5a de ADR-0025) o su prueba fuera de muestra
 * (`strategy_oos_tests`, desde el 5b).
 */
export async function listRelatedFreezes(
  client: Queryable,
  input: {
    readonly accountId: string;
    readonly rulesId: string;
    readonly symbol: string;
    readonly nowUtc: string;
  },
): Promise<readonly FrozenVersion[]> {
  const { rows } = await client.query<{
    rules_id: string;
    symbol: string;
    demonstration: boolean;
    out_of_sample_to_utc: string;
    retired: boolean;
    shadow_retired: boolean;
    refreezable: boolean;
  }>(
    `SELECT f.rules_id, f.symbol, f.demonstration, f.out_of_sample_to_utc,
            COALESCE((SELECT e.state FROM buoh_api.strategy_lifecycle_events e
                       WHERE e.account_id = f.account_id AND e.version_id = f.version_id
                       ORDER BY e.write_order DESC LIMIT 1) = 'retired', false) AS retired,
            EXISTS (SELECT 1 FROM buoh_api.strategy_versions s
                     WHERE s.account_id = f.account_id
                       AND s.promoted_from_version_id = f.version_id
                       AND (SELECT e.state FROM buoh_api.strategy_lifecycle_events e
                             WHERE e.account_id = s.account_id AND e.version_id = s.version_id
                             ORDER BY e.write_order DESC LIMIT 1) = 'retired') AS shadow_retired,
            (EXISTS (SELECT 1 FROM buoh_api.strategy_reviews r
                      WHERE r.account_id = f.account_id AND r.version_id = f.version_id
                        AND r.outcome = 'failed' AND r.code = ANY($5::text[]))
             OR EXISTS (SELECT 1 FROM buoh_api.strategy_oos_tests t
                         WHERE t.account_id = f.account_id AND t.version_id = f.version_id
                           AND t.result_jcs IS NULL AND t.code = ANY($5::text[]))) AS refreezable
       FROM buoh_api.research_freezes f
      WHERE f.account_id = $1
        AND (f.rules_id = $2
             OR (f.symbol = $3 AND f.out_of_sample_to_utc COLLATE "C" > $4 COLLATE "C")
             OR f.demonstration)`,
    [input.accountId, input.rulesId, input.symbol, input.nowUtc, [...REFREEZE_CODES]],
  );
  return rows.map((row) => ({
    rulesId: row.rules_id,
    symbol: row.symbol,
    demonstration: row.demonstration,
    outOfSampleToUtc: row.out_of_sample_to_utc,
    retired: row.retired,
    shadowRetired: row.shadow_retired,
    refreezable: row.refreezable,
  }));
}

/** Cuántas congelaciones registró la cuenta desde `fromUtc`: el límite semanal (ADR-0023 §5). */
export async function countResearchFreezesSince(
  client: Queryable,
  accountId: string,
  fromUtc: string,
): Promise<number> {
  const { rows } = await client.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM buoh_api.research_freezes
      WHERE account_id = $1 AND frozen_at_utc >= $2`,
    [accountId, fromUtc],
  );
  return rows[0]?.count ?? 0;
}

/** Si la cuenta ya tiene alguna versión de la familia `strategyId` (ADR-0022 §9). */
export async function hasStrategyFamily(
  client: Queryable,
  accountId: string,
  strategyId: string,
): Promise<boolean> {
  const { rows } = await client.query<{ found: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM buoh_api.strategy_versions
                     WHERE account_id = $1 AND strategy_id = $2) AS found`,
    [accountId, strategyId],
  );
  return rows[0]?.found === true;
}

/**
 * Registra la versión congelada en `disabled` y su primer estado, `draft`, con el motor como autor
 * (ADR-0022 §10; ADR-0023 §6), y la congelación con su registro previo. La entrada de auditoría que
 * cita el evento ya está escrita, en la misma transacción.
 */
export async function insertResearchFreeze(
  client: Queryable,
  freeze: {
    readonly accountId: string;
    readonly credentialId: string;
    readonly freezeId: string;
    readonly searchId: string;
    readonly candidateNumber: number;
    readonly versionId: string;
    readonly rulesId: string;
    readonly strategyId: string;
    readonly semanticVersion: string;
    readonly symbol: string;
    readonly demonstration: boolean;
    readonly definitionJcs: string;
    readonly freezeJcs: string;
    readonly evaluationId: string;
    readonly preRegistrationId: string;
    readonly preRegistrationJcs: string;
    readonly frozenAtUtc: string;
    readonly outOfSampleToUtc: string;
    readonly lifecycleEventId: string;
    readonly auditEventId: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO buoh_api.strategy_versions
       (account_id, version_id, strategy_id, semantic_version, execution_mode,
        promoted_from_version_id, definition_jcs, registered_at_utc)
     VALUES ($1, $2, $3, $4, 'disabled', NULL, $5, $6)`,
    [
      freeze.accountId,
      freeze.versionId,
      freeze.strategyId,
      freeze.semanticVersion,
      freeze.definitionJcs,
      freeze.frozenAtUtc,
    ],
  );
  await client.query(
    `INSERT INTO buoh_api.strategy_lifecycle_events
       (event_id, account_id, version_id, state, actor, reason, recorded_at_utc, audit_event_id)
     VALUES ($1, $2, $3, 'draft', 'research_engine', $4, $5, $6)`,
    [
      freeze.lifecycleEventId,
      freeze.accountId,
      freeze.versionId,
      freeze.demonstration ? 'demonstration' : 'frozen',
      freeze.frozenAtUtc,
      freeze.auditEventId,
    ],
  );
  await client.query(
    `INSERT INTO buoh_api.research_freezes
       (account_id, freeze_id, credential_id, search_id, candidate_number, version_id, rules_id,
        symbol, demonstration, freeze_jcs, evaluation_id, pre_registration_id,
        pre_registration_jcs, frozen_at_utc, out_of_sample_to_utc)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [
      freeze.accountId,
      freeze.freezeId,
      freeze.credentialId,
      freeze.searchId,
      freeze.candidateNumber,
      freeze.versionId,
      freeze.rulesId,
      freeze.symbol,
      freeze.demonstration,
      freeze.freezeJcs,
      freeze.evaluationId,
      freeze.preRegistrationId,
      freeze.preRegistrationJcs,
      freeze.frozenAtUtc,
      freeze.outOfSampleToUtc,
    ],
  );
}
