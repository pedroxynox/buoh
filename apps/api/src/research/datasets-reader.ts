import { sha256HexSchema, utcTimestampMsSchema, type DeploymentEnvironment } from '@buoh/contracts';
import { DatasetIntegrityError, DERIV_SOURCE } from '@buoh/market-data-worker/lectura';
import type { Pool } from 'pg';

import { RESEARCH_SEQUENCES, type ResearchStoredDataset } from './datasets.js';

/**
 * Los datasets publicados que puede usar el motor de investigación (ADR-0023 §4), leídos de
 * `buoh_datasets` con `buoh_api_lectura` (ADR-0020 §5): de la fuente de Deriv, del entorno de la API,
 * de las secuencias de `RESEARCH_SEQUENCES`, cada uno con su publicación activa, su rango, sus
 * instantes, si su última verificación pasó en los dos modos y su manifiesto. No lee R2.
 */

/** El esquema de los datasets de producción (ADR-0020 §5), como lo nombra el worker. */
const DATASETS_SCHEMA = 'buoh_datasets';
const UNDEFINED_TABLE = '42P01';
/** `s3://<bucket>/<clave>`, como lo escribe la publicación (`objectUri`). */
const OBJECT_URI_PATTERN = /^s3:\/\/[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]\/(.+)$/u;
const KEY_PATTERN = /^[A-Za-z0-9._:-]+(?:\/[A-Za-z0-9._:-]+)*$/u;

interface Row {
  dataset_id: string;
  sequence: string;
  log_number: number;
  first_segment: number;
  last_segment: number;
  published_at_utc: string;
  manifest_object_uri: string;
  manifest_document_sha256: string;
  manifest_object_bytes_sha256: string;
  event_from: string | null;
  event_to: string | null;
  candle_from: string | null;
  candle_to: string | null;
  verify_only: string | null;
  recompute: string | null;
}

function check(condition: boolean): void {
  if (!condition) {
    throw new DatasetIntegrityError();
  }
}

const isUtc = (value: string): boolean => utcTimestampMsSchema.safeParse(value).success;

/**
 * Las velas de las secuencias de velas son de 1 minuto (ADR-0021 §3 y §4), y el instante de cada una
 * es su fin (ADR-0024 §4): su apertura, que guarda el núcleo, y un minuto.
 */
const CANDLE_MS = 60_000;

/** Un par de instantes del núcleo, los dos o ninguno, en orden, y movidos `shiftMs`. */
function spanOf(
  from: string | null,
  to: string | null,
  shiftMs = 0,
): { readonly from_utc: string; readonly to_utc: string } | null {
  if (from === null && to === null) {
    return null;
  }
  if (from === null || to === null || !isUtc(from) || !isUtc(to) || from > to) {
    throw new DatasetIntegrityError();
  }
  const shift = (value: string) => new Date(Date.parse(value) + shiftMs).toISOString();
  return { from_utc: shift(from), to_utc: shift(to) };
}

function datasetOf(row: Row): ResearchStoredDataset {
  const key = OBJECT_URI_PATTERN.exec(row.manifest_object_uri)?.[1] ?? '';
  check(
    key.length <= 512 &&
      KEY_PATTERN.test(key) &&
      !key.split('/').includes('..') &&
      sha256HexSchema.safeParse(row.manifest_document_sha256).success &&
      sha256HexSchema.safeParse(row.manifest_object_bytes_sha256).success &&
      isUtc(row.published_at_utc) &&
      Number.isSafeInteger(row.log_number) &&
      Number.isSafeInteger(row.first_segment) &&
      Number.isSafeInteger(row.last_segment) &&
      row.first_segment >= 0 &&
      row.last_segment >= row.first_segment,
  );
  return {
    dataset_id: row.dataset_id,
    sequence: row.sequence,
    log: row.log_number,
    first_segment: row.first_segment,
    last_segment: row.last_segment,
    published_at_utc: row.published_at_utc,
    verified: row.verify_only === 'passed' && row.recompute === 'passed',
    ticks: spanOf(row.event_from, row.event_to),
    candles: spanOf(row.candle_from, row.candle_to, CANDLE_MS),
    manifest: {
      dataset_id: row.dataset_id,
      sequence: row.sequence,
      log_number: row.log_number,
      first_segment: row.first_segment,
      last_segment: row.last_segment,
      manifest_key: key,
      manifest_document_sha256: row.manifest_document_sha256,
      manifest_object_bytes_sha256: row.manifest_object_bytes_sha256,
    },
  };
}

/**
 * Los datasets de `RESEARCH_SEQUENCES` publicados en `environment`, en el orden de su secuencia, su
 * log y sus segmentos. Los instantes salen de su núcleo, que la base guarda en JCS y comprueba con su
 * `dataset_id`. Sin el esquema `buoh_datasets`, ninguno; con él, un fallo al leerlo rechaza con el
 * error de PostgreSQL. Lanza `DatasetIntegrityError` si una fila no tiene sus formatos.
 */
export async function readResearchDatasets(
  pool: Pick<Pool, 'query'>,
  environment: DeploymentEnvironment,
): Promise<ResearchStoredDataset[]> {
  let rows: Row[];
  try {
    ({ rows } = await pool.query<Row>(
      `SELECT d.dataset_id, g.sequence, g.log_number, g.first_segment, g.last_segment,
              r.published_at_utc, r.manifest_object_uri, r.manifest_document_sha256,
              r.manifest_object_bytes_sha256,
              c.core ->> 'event_time_from_utc' AS event_from,
              c.core ->> 'event_time_to_utc' AS event_to,
              c.core ->> 'candle_time_from_utc' AS candle_from,
              c.core ->> 'candle_time_to_utc' AS candle_to,
              (SELECT v.status FROM ${DATASETS_SCHEMA}.dataset_verifications v
                WHERE v.publication_id = r.publication_id AND v.mode = 'verify-only'
                ORDER BY v.verification_id DESC LIMIT 1) AS verify_only,
              (SELECT v.status FROM ${DATASETS_SCHEMA}.dataset_verifications v
                WHERE v.publication_id = r.publication_id AND v.mode = 'recompute'
                ORDER BY v.verification_id DESC LIMIT 1) AS recompute
         FROM ${DATASETS_SCHEMA}.published_manifest_records r
         JOIN ${DATASETS_SCHEMA}.datasets d USING (dataset_id)
         JOIN ${DATASETS_SCHEMA}.dataset_log_ranges g USING (dataset_id)
         CROSS JOIN LATERAL (SELECT d.manifest_core_jcs::jsonb AS core) c
        WHERE d.source = $1 AND r.deployment_environment = $2 AND r.state = 'active'
          AND g.sequence = ANY($3::text[])
        ORDER BY g.sequence, g.log_number, g.first_segment`,
      [DERIV_SOURCE, environment, Object.keys(RESEARCH_SEQUENCES)],
    ));
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === UNDEFINED_TABLE) {
      const { rows: missing } = await pool.query<{ missing: boolean }>(
        'SELECT to_regnamespace($1) IS NULL AS missing',
        [DATASETS_SCHEMA],
      );
      if (missing[0]?.missing === true) {
        return [];
      }
    }
    throw error;
  }
  return rows.map(datasetOf);
}
