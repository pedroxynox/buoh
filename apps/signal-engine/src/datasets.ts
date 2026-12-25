import { sha256HexSchema, utcTimestampMsSchema, type DeploymentEnvironment } from '@buoh/contracts';
import { DatasetIntegrityError, DERIV_SOURCE } from '@buoh/market-data-worker/lectura';
import type { Pool } from 'pg';

/**
 * Los datasets publicados que lee el motor para el arranque de cada versión y para el esquema de su
 * evaluación (ADR-0026 §2; precisión del PR 3b2 de su §13), de `buoh_datasets`, con el rol del
 * motor, miembro de `buoh_lectura` (ADR-0020 §5): de la fuente de Deriv, del entorno del motor, con
 * su publicación activa y su hora, su rango en su log, sus instantes y el perfil y el esquema de su
 * núcleo. No
 * lee R2: los manifiestos y las partes los lee `apps/backtest` (`readDatasetManifest`), que comprueba
 * cada SHA-256.
 */

const DATASETS_SCHEMA = 'buoh_datasets';
const UNDEFINED_TABLE = '42P01';
/** `s3://<bucket>/<clave>`, como lo escribe la publicación (`objectUri`). */
const OBJECT_URI_PATTERN = /^s3:\/\/[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]\/(.+)$/u;
const KEY_PATTERN = /^[A-Za-z0-9._:-]+(?:\/[A-Za-z0-9._:-]+)*$/u;

export interface PublishedDataset {
  readonly dataset_id: string;
  readonly sequence: string;
  readonly log_number: number;
  readonly first_segment: number;
  readonly last_segment: number;
  /**
   * El primer y el último instante de sus ticks, o `null` sin ninguno, como en los de los lotes: su
   * núcleo los saca de sus ticks normalizados.
   */
  readonly event_from_ms: number | null;
  readonly event_to_ms: number | null;
  /** La hora de su publicación activa: todo lo que tiene se recibió antes. */
  readonly published_at_ms: number;
  readonly quality_profile_sha256: string;
  readonly source_schema_sha256: string;
  readonly manifest: {
    readonly manifest_key: string;
    readonly manifest_document_sha256: string;
    readonly manifest_object_bytes_sha256: string;
  };
}

export interface DatasetCatalog {
  /** Los datasets de las secuencias, en el orden de su secuencia, su log y su primer segmento. */
  published(sequences: readonly string[]): Promise<readonly PublishedDataset[]>;
}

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
  quality_profile_sha256: string | null;
  source_schema_sha256: string | null;
}

const isUtc = (value: string | null): value is string =>
  value !== null && utcTimestampMsSchema.safeParse(value).success;
const isSha = (value: string | null): value is string =>
  value !== null && sha256HexSchema.safeParse(value).success;

function datasetOf(row: Row): PublishedDataset {
  const key = OBJECT_URI_PATTERN.exec(row.manifest_object_uri)?.[1] ?? '';
  const span = (row.event_from === null) === (row.event_to === null);
  if (
    key.length > 512 ||
    !KEY_PATTERN.test(key) ||
    key.split('/').includes('..') ||
    !isSha(row.manifest_document_sha256) ||
    !isSha(row.manifest_object_bytes_sha256) ||
    !isSha(row.quality_profile_sha256) ||
    !isSha(row.source_schema_sha256) ||
    !isUtc(row.published_at_utc) ||
    !span ||
    (row.event_from !== null && !isUtc(row.event_from)) ||
    (row.event_to !== null && !isUtc(row.event_to)) ||
    !Number.isSafeInteger(row.log_number) ||
    !Number.isSafeInteger(row.first_segment) ||
    !Number.isSafeInteger(row.last_segment) ||
    row.first_segment < 0 ||
    row.last_segment < row.first_segment
  ) {
    throw new DatasetIntegrityError();
  }
  return {
    dataset_id: row.dataset_id,
    event_from_ms: row.event_from === null ? null : Date.parse(row.event_from),
    event_to_ms: row.event_to === null ? null : Date.parse(row.event_to),
    first_segment: row.first_segment,
    last_segment: row.last_segment,
    log_number: row.log_number,
    manifest: {
      manifest_document_sha256: row.manifest_document_sha256,
      manifest_key: key,
      manifest_object_bytes_sha256: row.manifest_object_bytes_sha256,
    },
    published_at_ms: Date.parse(row.published_at_utc),
    quality_profile_sha256: row.quality_profile_sha256,
    sequence: row.sequence,
    source_schema_sha256: row.source_schema_sha256,
  };
}

/** `buoh_datasets` sobre PostgreSQL. Sin el esquema, ningún dataset. */
export class PostgresDatasetCatalog implements DatasetCatalog {
  readonly #pool: Pick<Pool, 'query'>;
  readonly #environment: DeploymentEnvironment;

  constructor(pool: Pick<Pool, 'query'>, environment: DeploymentEnvironment) {
    this.#pool = pool;
    this.#environment = environment;
  }

  async published(sequences: readonly string[]): Promise<readonly PublishedDataset[]> {
    let rows: Row[];
    try {
      ({ rows } = await this.#pool.query<Row>(
        `SELECT d.dataset_id, g.sequence, g.log_number, g.first_segment, g.last_segment,
                r.published_at_utc, r.manifest_object_uri, r.manifest_document_sha256, r.manifest_object_bytes_sha256,
                c.event_time_from_utc AS event_from, c.event_time_to_utc AS event_to,
                c.quality_profile_sha256, c.source_schema_sha256
           FROM ${DATASETS_SCHEMA}.published_manifest_records r
           JOIN ${DATASETS_SCHEMA}.datasets d USING (dataset_id)
           JOIN ${DATASETS_SCHEMA}.dataset_log_ranges g USING (dataset_id)
           CROSS JOIN LATERAL json_to_record(d.manifest_core_jcs::json)
                AS c(event_time_from_utc text, event_time_to_utc text,
                     quality_profile_sha256 text, source_schema_sha256 text)
          WHERE d.source = $1 AND r.deployment_environment = $2 AND r.state = 'active'
            AND g.sequence = ANY($3::text[])
          ORDER BY g.sequence, g.log_number, g.first_segment`,
        [DERIV_SOURCE, this.#environment, [...sequences]],
      ));
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === UNDEFINED_TABLE) {
        const { rows: missing } = await this.#pool.query<{ missing: boolean }>(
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
}
