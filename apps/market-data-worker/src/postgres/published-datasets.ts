import {
  conditionTypeSchema,
  dataQualityIncidentTypeSchema,
  datasetManifestCoreSchema,
  deriveDatasetId,
  isSortedUnique,
  severitySchema,
  symbolSchema,
  utcTimestampMsSchema,
  uuidV7Schema,
  type DataQualityIncidentType,
  type DatasetManifestCore,
  type DeploymentEnvironment,
  type JsonValue,
} from '@buoh/contracts';
import pg, { type Pool } from 'pg';
import type { z } from 'zod';

import { DATASETS_SCHEMA } from '../datasets/location.js';
import { MAX_LOG_NUMBER } from '../successive-logs.js';
import { SEQUENCE_NAME_PATTERN } from './data-events.js';

// Los datasets publicados para la sección Datos (ADR-0020 §10): de `buoh_datasets`, cada dataset por
// su publicación activa, con su `DatasetManifestCore` (1.0.0 en vivo o 1.1.0 de los lotes), su
// secuencia y su rango de `dataset_log_ranges`, sus
// incidencias por tipo y gravedad y la última verificación de cada modo. Lo escriben la publicación
// y `buoh-operaciones`; aquí solo se lee, con el esquema en cada tabla, para un pool cuyas sesiones
// no lo tienen en el `search_path`, como el de la API. No lee R2.

/** El último resultado de la verificación de un dataset en un modo (`dataset_verifications`). */
export interface StoredDatasetVerification {
  readonly status: 'failed' | 'incomplete' | 'passed';
  readonly verified_at_utc: string;
  readonly error_code: string | null;
}

/**
 * Cuántas incidencias de un tipo y una gravedad tiene el dataset (`dataset_quality_incidents`), con
 * todos los tipos de `DataQualityIncident`, también los de los lotes: `contract_rejected`,
 * `candle_repeated`, `candle_missing` y `tick_gap`.
 */
export interface StoredDatasetIncidentCount {
  readonly incident_type: DataQualityIncidentType;
  readonly severity: z.infer<typeof severitySchema>;
  readonly count: number;
}

/** Un dataset publicado, por su publicación activa. */
export interface StoredPublishedDataset {
  readonly dataset_id: string;
  readonly publication_id: string;
  readonly published_at_utc: string;
  /** Un core 1.0.0, el de la captura en vivo, o 1.1.0, el de los lotes (ADR-0021 §3). */
  readonly core: DatasetManifestCore;
  /** La secuencia del log del dataset (`dataset_log_ranges.sequence`; ADR-0021 §1). */
  readonly sequence: string;
  readonly log: number;
  readonly first_segment: number;
  readonly last_segment: number;
  readonly clean: boolean;
  readonly pending_continuity_symbols: readonly string[];
  readonly open_condition_types: readonly z.infer<typeof conditionTypeSchema>[];
  readonly incidents: readonly StoredDatasetIncidentCount[];
  readonly verifications: {
    readonly verify_only: StoredDatasetVerification | null;
    readonly recompute: StoredDatasetVerification | null;
  };
}

export interface ReadPublishedDatasetSummariesInput {
  readonly source: string;
  /** Solo los publicados en este entorno (`published_manifest_records.deployment_environment`). */
  readonly environment: DeploymentEnvironment;
}

/**
 * El resumen de una secuencia (ADR-0032 §2): cuántos datasets de publicación activa tiene, cuándo se
 * publicó el último y, por la última verificación de cada modo, cuántos pasaron los dos, cuántos
 * fallaron alguno y cuántos no tienen todavía un resultado de los dos sin que falle ninguno; y
 * cuántos tienen alguna incidencia.
 */
export interface StoredDatasetSequenceSummary {
  readonly sequence: string;
  readonly dataset_count: number;
  readonly latest_published_at_utc: string;
  readonly verified_count: number;
  readonly failed_count: number;
  readonly pending_count: number;
  readonly with_incidents_count: number;
}

export interface ReadPublishedDatasetsPageInput {
  readonly source: string;
  readonly environment: DeploymentEnvironment;
  /** La secuencia de logs (`dataset_log_ranges.sequence`; ADR-0021 §1). */
  readonly sequence: string;
  /** Cuántos tiene cada página, uno como mínimo. */
  readonly pageSize: number;
  /** El número de la página, desde 1. */
  readonly page: number;
}

/** Una página de una secuencia, con cuántos datasets tiene la secuencia entera. */
export interface StoredPublishedDatasetsPage {
  readonly datasetCount: number;
  readonly datasets: readonly StoredPublishedDataset[];
}

/**
 * Una fila de un dataset publicado que no pasa sus comprobaciones: un `manifest_core` que no es JSON,
 * que no cumple su contrato, un identificador que no es el SHA-256 del JCS de su núcleo, otra
 * fuente, un dataset activo sin su fila de rango, una secuencia, un rango, una incidencia o una verificación que no
 * tienen sus formatos, unos símbolos pendientes o unos tipos de condición abiertos sin orden o
 * repetidos, o unas incidencias que no suman el `incident_count` de su núcleo. No repite nada de su
 * contenido.
 */
export class DatasetIntegrityError extends TypeError {
  constructor() {
    super('Un dataset publicado no pasa sus comprobaciones.');
    this.name = 'DatasetIntegrityError';
  }
}

function check(condition: boolean): void {
  if (!condition) {
    throw new DatasetIntegrityError();
  }
}

/** Una tabla que no existe: con el nombre del esquema, también si es el esquema el que falta. */
const UNDEFINED_TABLE = '42P01';

// Las columnas del rango son null en un dataset sin su fila de `dataset_log_ranges` (LEFT JOIN).
interface DatasetRow {
  publication_id: string;
  published_at_utc: string;
  dataset_id: string;
  source: string;
  manifest_core_jcs: string;
  sequence: string | null;
  log_number: number | null;
  first_segment: number | null;
  last_segment: number | null;
  clean: boolean | null;
  pending_continuity_symbols: string[] | null;
  open_condition_types: string[] | null;
}

interface IncidentRow {
  dataset_id: string;
  incident_type: string;
  severity: string;
  count: number;
}

interface VerificationRow {
  publication_id: string;
  mode: string;
  status: string;
  error_code: string | null;
  verified_at_utc: string;
}

const isSegment = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const isLogNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= MAX_LOG_NUMBER;

/** El log y los segmentos de un dataset, y cómo terminó (`dataset_log_ranges`). */
type StoredDatasetRange = Pick<
  StoredPublishedDataset,
  | 'clean'
  | 'first_segment'
  | 'last_segment'
  | 'log'
  | 'open_condition_types'
  | 'pending_continuity_symbols'
  | 'sequence'
>;

/**
 * El rango del dataset, comprobado: su log y sus segmentos, y lo que dejó abierto, en orden y sin
 * repetir, como lo escribe la publicación y lo pide el contrato. Un dataset activo sin su fila de
 * rango, que la publicación inserta en el mismo `COMMIT` que lo hace visible, llega con esas columnas
 * en null y no pasa: es un error de programación (ADR-0020 §9), y la lista no lo omite en silencio.
 */
function rangeOf(row: DatasetRow): StoredDatasetRange {
  const { clean, first_segment: first, last_segment: last, log_number: log, sequence } = row;
  const pending = row.pending_continuity_symbols;
  const open = row.open_condition_types;
  if (
    typeof sequence !== 'string' ||
    !SEQUENCE_NAME_PATTERN.test(sequence) ||
    !isLogNumber(log) ||
    !isSegment(first) ||
    !isSegment(last) ||
    last < first ||
    typeof clean !== 'boolean' ||
    !Array.isArray(pending) ||
    !pending.every((symbol) => symbolSchema.safeParse(symbol).success) ||
    !isSortedUnique(pending) ||
    !Array.isArray(open) ||
    !open.every((type) => conditionTypeSchema.safeParse(type).success) ||
    !isSortedUnique(open)
  ) {
    throw new DatasetIntegrityError();
  }
  return {
    clean,
    first_segment: first,
    last_segment: last,
    log,
    open_condition_types: open as StoredPublishedDataset['open_condition_types'],
    pending_continuity_symbols: pending,
    sequence,
  };
}

/**
 * El núcleo del manifiesto, validado con su contrato y con su identificador, el SHA-256 de su JCS: el
 * mismo contenido que la base guardó para ese dataset, que comprueba que `dataset_id` es el SHA-256 de
 * `manifest_core_jcs`. Un texto que no está en JCS da otro identificador, así que no pasa.
 */
function coreOf(row: DatasetRow): DatasetManifestCore {
  let stored: unknown;
  try {
    stored = JSON.parse(row.manifest_core_jcs);
  } catch {
    throw new DatasetIntegrityError();
  }
  const parsed = datasetManifestCoreSchema.safeParse(stored);
  check(
    parsed.success &&
      deriveDatasetId(parsed.data as JsonValue) === row.dataset_id &&
      parsed.data.source === row.source,
  );
  return (parsed as { data: DatasetManifestCore }).data;
}

function verificationOf(row: VerificationRow): StoredDatasetVerification {
  check(
    (row.status === 'passed' || row.status === 'failed' || row.status === 'incomplete') &&
      utcTimestampMsSchema.safeParse(row.verified_at_utc).success &&
      (row.error_code === null || /^[A-Z][A-Z0-9_]{0,62}$/u.test(row.error_code)),
  );
  return {
    error_code: row.error_code,
    status: row.status as StoredDatasetVerification['status'],
    verified_at_utc: row.verified_at_utc,
  };
}

/**
 * Lo que falta por qué: sin el esquema `buoh_datasets`, que crea `buoh-operaciones` antes de la
 * primera publicación, `true`; con él, el error es otro, y se propaga.
 */
async function schemaMissing(pool: Pick<Pool, 'query'>, error: unknown): Promise<boolean> {
  if ((error as { code?: unknown } | null)?.code !== UNDEFINED_TABLE) {
    return false;
  }
  const { rows } = await pool.query<{ missing: boolean }>(
    'SELECT to_regnamespace($1) IS NULL AS missing',
    [DATASETS_SCHEMA],
  );
  return rows[0]?.missing === true;
}

// Los datasets de `source` en `environment` por su publicación activa, con su rango si lo tienen.
const ACTIVE_DATASETS = (schema: string) => `
  ${schema}.published_manifest_records r
  JOIN ${schema}.datasets d USING (dataset_id)
  LEFT JOIN ${schema}.dataset_log_ranges g USING (dataset_id)
  WHERE d.source = $1 AND r.deployment_environment = $2 AND r.state = 'active'`;

interface SummaryRow {
  sequence: string | null;
  dataset_count: number;
  latest_published_at_utc: string;
  verified_count: number;
  failed_count: number;
  with_incidents_count: number;
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * El resumen de cada secuencia (ADR-0032 §2), por su nombre, en el orden de las unidades UTF-16: de
 * los datasets de `source` en `environment` por su publicación activa, cuántos tiene cada una, cuándo
 * se publicó el último y, por la última verificación de cada modo de esa publicación (por
 * `verification_id`, un UUIDv7, como en la página), cuántos pasaron los dos, cuántos fallaron alguno y
 * cuántos quedan, y cuántos tienen alguna fila en `dataset_quality_incidents`. Una consulta, que no
 * lee los núcleos de los manifiestos. Sin el esquema `buoh_datasets`, ninguna; con él, un fallo al
 * leerlo rechaza con el error de PostgreSQL. Lanza `DatasetIntegrityError` si a un dataset activo le
 * falta su rango, como la página, o si una fila no tiene sus formatos. No escribe nada.
 */
export async function readPublishedDatasetSummaries(
  pool: Pick<Pool, 'query'>,
  input: ReadPublishedDatasetSummariesInput,
): Promise<StoredDatasetSequenceSummary[]> {
  const schema = pg.escapeIdentifier(DATASETS_SCHEMA);
  let rows: SummaryRow[];
  try {
    ({ rows } = await pool.query<SummaryRow>(
      `WITH active AS (
         SELECT r.publication_id, r.published_at_utc, d.dataset_id, g.sequence
           FROM ${ACTIVE_DATASETS(schema)}
       ), latest AS (
         SELECT DISTINCT ON (v.publication_id, v.mode) v.publication_id, v.mode, v.status
           FROM ${schema}.dataset_verifications v
           JOIN active a USING (publication_id)
          ORDER BY v.publication_id, v.mode, v.verification_id DESC
       ), per_dataset AS (
         SELECT a.sequence, a.published_at_utc,
                count(l.mode) FILTER (WHERE l.status = 'passed') = 2 AS verified,
                coalesce(bool_or(l.status = 'failed'), false) AS failed,
                EXISTS (SELECT 1 FROM ${schema}.dataset_quality_incidents q
                         WHERE q.dataset_id = a.dataset_id) AS with_incidents
           FROM active a
           LEFT JOIN latest l USING (publication_id)
          GROUP BY a.publication_id, a.dataset_id, a.sequence, a.published_at_utc
       )
       SELECT sequence, count(*)::int AS dataset_count,
              max(published_at_utc) AS latest_published_at_utc,
              (count(*) FILTER (WHERE verified))::int AS verified_count,
              (count(*) FILTER (WHERE failed))::int AS failed_count,
              (count(*) FILTER (WHERE with_incidents))::int AS with_incidents_count
         FROM per_dataset
        GROUP BY sequence`,
      [input.source, input.environment],
    ));
  } catch (error) {
    if (await schemaMissing(pool, error)) {
      return [];
    }
    throw error;
  }
  return rows
    .map((row): StoredDatasetSequenceSummary => {
      const sequence = row.sequence ?? '';
      // Un dataset que pasó los dos modos no falló ninguno: sus últimas verificaciones pasaron.
      check(
        SEQUENCE_NAME_PATTERN.test(sequence) &&
          utcTimestampMsSchema.safeParse(row.latest_published_at_utc).success &&
          [row.dataset_count, row.verified_count, row.failed_count, row.with_incidents_count].every(
            isCount,
          ) &&
          row.dataset_count >= 1 &&
          row.verified_count + row.failed_count <= row.dataset_count &&
          row.with_incidents_count <= row.dataset_count,
      );
      return {
        dataset_count: row.dataset_count,
        failed_count: row.failed_count,
        latest_published_at_utc: row.latest_published_at_utc,
        pending_count: row.dataset_count - row.verified_count - row.failed_count,
        sequence,
        verified_count: row.verified_count,
        with_incidents_count: row.with_incidents_count,
      };
    })
    .sort((a, b) => (a.sequence < b.sequence ? -1 : a.sequence > b.sequence ? 1 : 0));
}

/**
 * Una página de una secuencia (ADR-0032 §2): de los datasets de `source` en `environment` por su
 * publicación activa que están en `sequence`, los `pageSize` de la página `page`, por su
 * `published_at_utc` y, a igual hora, por su `publication_id`, de la más nueva a la más vieja, cada
 * uno con su núcleo, 1.0.0 o 1.1.0, su secuencia, su rango, sus incidencias por tipo y gravedad, en
 * orden, y la última verificación de cada modo de esa publicación (por `verification_id`, un UUIDv7),
 * o `null` si no tiene; y cuántos tiene la secuencia, contados en la misma consulta que la página.
 * Una página después de la última va vacía. `null` si la secuencia no tiene ninguno, o si falta el
 * esquema `buoh_datasets`; con el esquema, un fallo al leerlo, como sin privilegios (`42501`) o sin
 * una de sus tablas, rechaza con el error de PostgreSQL. Lanza `DatasetIntegrityError` si una fila
 * no pasa sus comprobaciones, también si a un dataset activo de la fuente le falta su rango, de
 * cualquier secuencia, que no se omite. No escribe nada.
 */
export async function readPublishedDatasetsPage(
  pool: Pick<Pool, 'query'>,
  input: ReadPublishedDatasetsPageInput,
): Promise<StoredPublishedDatasetsPage | null> {
  for (const value of [input.pageSize, input.page]) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new TypeError('El tamaño y el número de la página son enteros positivos.');
    }
  }
  if (!SEQUENCE_NAME_PATTERN.test(input.sequence)) {
    throw new TypeError('La secuencia no tiene el formato de un nombre de secuencia.');
  }
  const read = await readDatasets(pool, input);
  if (read === null || read.datasetCount === 0) {
    return null;
  }
  return read;
}

// Las columnas de la página son null en la fila que solo lleva los conteos (LEFT JOIN LATERAL).
type PageRow = { dataset_count: number; orphan_count: number } & {
  [Key in keyof DatasetRow]: DatasetRow[Key] | null;
};

/**
 * Lo que lee la página: los conteos y los datasets de la página, en una consulta, y después sus
 * incidencias y sus verificaciones. `null` sin el esquema.
 */
async function readDatasets(
  pool: Pick<Pool, 'query'>,
  input: ReadPublishedDatasetsPageInput,
): Promise<StoredPublishedDatasetsPage | null> {
  const schema = pg.escapeIdentifier(DATASETS_SCHEMA);
  let rows: PageRow[];
  let incidents: IncidentRow[];
  let verifications: VerificationRow[];
  try {
    // Los conteos y la página en una sola consulta, para que cuadren entre sí aunque llegue una
    // publicación. Un dataset activo sin su fila de rango no tiene secuencia: se cuenta aparte
    // (`orphan_count`) para que no pase sus comprobaciones.
    ({ rows } = await pool.query<PageRow>(
      `SELECT c.dataset_count, c.orphan_count, p.*
         FROM (SELECT (count(*) FILTER (WHERE g.sequence = $3))::int AS dataset_count,
                      (count(*) FILTER (WHERE g.sequence IS NULL))::int AS orphan_count
                 FROM ${ACTIVE_DATASETS(schema)}) c
         LEFT JOIN LATERAL (
           SELECT r.publication_id::text AS publication_id, r.published_at_utc, d.dataset_id,
                  d.source, d.manifest_core_jcs, g.sequence, g.log_number, g.first_segment,
                  g.last_segment, g.clean, g.pending_continuity_symbols, g.open_condition_types
             FROM ${ACTIVE_DATASETS(schema)} AND g.sequence = $3
            ORDER BY r.published_at_utc DESC, r.publication_id DESC
            LIMIT $4 OFFSET $5) p ON true
        ORDER BY p.published_at_utc DESC, p.publication_id DESC`,
      [
        input.source,
        input.environment,
        input.sequence,
        input.pageSize,
        (input.page - 1) * input.pageSize,
      ],
    ));
    const ids = rows.flatMap((row) => (row.dataset_id === null ? [] : [row.dataset_id]));
    const publications = rows.flatMap((row) =>
      row.publication_id === null ? [] : [row.publication_id],
    );
    ({ rows: incidents } = await pool.query<IncidentRow>(
      `SELECT dataset_id, incident_type, severity, count(*)::int AS count
         FROM ${schema}.dataset_quality_incidents
        WHERE dataset_id = ANY($1::text[])
        GROUP BY dataset_id, incident_type, severity`,
      [ids],
    ));
    ({ rows: verifications } = await pool.query<VerificationRow>(
      `SELECT DISTINCT ON (publication_id, mode)
              publication_id::text AS publication_id, mode, status, error_code, verified_at_utc
         FROM ${schema}.dataset_verifications
        WHERE publication_id = ANY($1::uuid[])
        ORDER BY publication_id, mode, verification_id DESC`,
      [publications],
    ));
  } catch (error) {
    if (await schemaMissing(pool, error)) {
      return null;
    }
    throw error;
  }
  // La fila de los conteos siempre llega, con la página o sin ella.
  const datasetCount = rows[0]?.dataset_count ?? -1;
  check(isCount(datasetCount) && rows[0]?.orphan_count === 0);
  const datasets = rows.filter((row): row is PageRow & DatasetRow => row.publication_id !== null);
  return {
    datasetCount,
    datasets: datasets.map((row) => datasetOf(row, incidents, verifications)),
  };
}

/** Un dataset de la página, comprobado, con sus incidencias y sus verificaciones. */
function datasetOf(
  row: DatasetRow,
  incidents: readonly IncidentRow[],
  verifications: readonly VerificationRow[],
): StoredPublishedDataset {
  check(
    uuidV7Schema.safeParse(row.publication_id).success &&
      utcTimestampMsSchema.safeParse(row.published_at_utc).success,
  );
  const range = rangeOf(row);
  const core = coreOf(row);
  const own = incidents
    .filter((item) => item.dataset_id === row.dataset_id)
    .map((item): StoredDatasetIncidentCount => {
      const type = dataQualityIncidentTypeSchema.safeParse(item.incident_type);
      const severity = severitySchema.safeParse(item.severity);
      if (!type.success || !severity.success || !Number.isSafeInteger(item.count)) {
        throw new DatasetIntegrityError();
      }
      return { count: item.count, incident_type: type.data, severity: severity.data };
    })
    // Por tipo y gravedad, en el orden de las unidades UTF-16, como el contrato: el de la base
    // depende de su intercalación.
    .sort((a, b) => {
      const left = `${a.incident_type} ${a.severity}`;
      const right = `${b.incident_type} ${b.severity}`;
      return left < right ? -1 : left > right ? 1 : 0;
    });
  // Las incidencias de su núcleo, ni una más ni una menos: los grupos suman su `incident_count`.
  check(own.reduce((sum, item) => sum + item.count, 0) === core.incident_count);
  const latest = (mode: string) => {
    const found = verifications.find(
      (item) => item.publication_id === row.publication_id && item.mode === mode,
    );
    return found === undefined ? null : verificationOf(found);
  };
  return {
    clean: range.clean,
    core,
    dataset_id: row.dataset_id,
    first_segment: range.first_segment,
    incidents: own,
    last_segment: range.last_segment,
    log: range.log,
    open_condition_types: range.open_condition_types,
    pending_continuity_symbols: range.pending_continuity_symbols,
    publication_id: row.publication_id,
    published_at_utc: row.published_at_utc,
    sequence: range.sequence,
    verifications: { recompute: latest('recompute'), verify_only: latest('verify-only') },
  };
}
