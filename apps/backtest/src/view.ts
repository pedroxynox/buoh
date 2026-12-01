import { gzipSync } from 'node:zlib';

import {
  BACKTEST_PART_ROWS,
  canonicalJson,
  dataViewEventSchema,
  isBatchManifestCore,
  sha256Hex,
  type DatasetManifest,
  type DataViewEvent,
  type JsonValue,
} from '@buoh/contracts';
import {
  createPipelineProfile,
  DataView,
  type DataViewState,
  type PipelineProfile,
} from '@buoh/domain';

import { BacktestError, fail } from './errors.js';
import {
  PART_MAX_LINE_BYTES,
  PART_MAX_LOGICAL_BYTES,
  readDatasetManifest,
  readDocument,
  readParts,
  type ObjectReader,
} from './parts.js';
import { BACKTEST_SEQUENCES, type SeriesDataset } from './series.js';

/**
 * La vista de cada dataset para el motor de investigación (ADR-0024 §9, «Las series del motor»):
 * la vista de cada instante (§2) de un log de la captura, que se deriva desde su segmento 0 a
 * través de sus datasets, escrita dataset a dataset en partes de NDJSON en gzip, una línea en JCS
 * por `DataViewEvent`. Entre un dataset y el siguiente del mismo log pasa su estado guardado
 * (`SavedLogView`), y el final del log, con el instante del primer evento del log siguiente, va en
 * sus propias partes.
 */

/** Una parte de la vista, con la forma de las partes del resultado (contratos de dominio). */
export interface ViewPart {
  readonly part_index: number;
  readonly row_count: number;
  /** El SHA-256 del gzip, que es su nombre. */
  readonly object_sha256: string;
  readonly object_bytes: number;
  /** El SHA-256 del NDJSON. */
  readonly logical_sha256: string;
  readonly logical_bytes: number;
  readonly bytes: Uint8Array;
}

/** Recibe cada parte cuando está completa. Si la escritura falla después, lo escrito no vale. */
export type ViewPartSink = (part: ViewPart) => Promise<void> | void;

/** Como las partes del resultado: 16 MiB físicos como mucho (contratos de dominio, «Backtest»). */
export const VIEW_PART_MAX_OBJECT_BYTES = 16 * 1024 * 1024;

/**
 * El estado de la vista de un log después de un dataset: el log, el segmento con el que sigue, el
 * último dataset, el perfil y el esquema de fuente de sus datasets y el estado de `DataView`. Es
 * JSON, para que el motor lo guarde en su caché.
 */
export interface SavedLogView {
  readonly sequence: string;
  readonly log_number: number;
  readonly next_segment: number;
  readonly last_dataset_id: string;
  readonly quality_profile_sha256: string;
  readonly source_schema_sha256: string;
  readonly view: DataViewState;
}

/** Arma las partes de la vista: 50 000 filas cada una, salvo la última. */
class ViewPartWriter {
  private rows: string[] = [];
  private logicalBytes = 0;
  private partIndex = 0;
  eventCount = 0;

  constructor(private readonly sink: ViewPartSink) {}

  async add(event: DataViewEvent): Promise<void> {
    if (!dataViewEventSchema.safeParse(event).success) {
      throw new TypeError('La vista dio un evento que no cumple DataViewEvent.');
    }
    const line = `${canonicalJson(event as unknown as JsonValue)}\n`;
    const size = Buffer.byteLength(line);
    // Como al leer: 64 KiB por línea sin su salto. Un evento de la vista no llega ni de lejos.
    if (size - 1 > PART_MAX_LINE_BYTES) {
      throw new TypeError('Un evento de la vista pasa de 64 KiB.');
    }
    if (this.rows.length === BACKTEST_PART_ROWS) {
      await this.flush();
    }
    this.rows.push(line);
    this.logicalBytes += size;
    this.eventCount += 1;
  }

  async flush(): Promise<number> {
    if (this.rows.length > 0) {
      // 50 000 eventos de la vista quedan muy por debajo de los dos topes.
      if (this.logicalBytes > PART_MAX_LOGICAL_BYTES) {
        throw new TypeError('Una parte de la vista pasa de 64 MiB.');
      }
      const logical = Buffer.from(this.rows.join(''), 'utf8');
      const bytes = gzipSync(logical, { level: 9 });
      if (bytes.byteLength > VIEW_PART_MAX_OBJECT_BYTES) {
        throw new TypeError('Una parte de la vista pasa de 16 MiB.');
      }
      await this.sink({
        bytes,
        logical_bytes: logical.byteLength,
        logical_sha256: sha256Hex(logical),
        object_bytes: bytes.byteLength,
        object_sha256: sha256Hex(bytes),
        part_index: this.partIndex,
        row_count: this.rows.length,
      });
      this.partIndex += 1;
      this.rows = [];
      this.logicalBytes = 0;
    }
    return this.partIndex;
  }
}

/** Escribe unos eventos en partes; para las pruebas y para quien ya tiene los eventos. */
export async function writeViewParts(
  events: Iterable<DataViewEvent>,
  write: ViewPartSink,
): Promise<{ readonly event_count: number; readonly part_count: number }> {
  const writer = new ViewPartWriter(write);
  for (const event of events) {
    await writer.add(event);
  }
  const parts = await writer.flush();
  return { event_count: writer.eventCount, part_count: parts };
}

/**
 * El perfil con el que se derivan los source events de un dataset de la captura: su perfil de
 * calidad y su esquema de fuente, verificados, con el conector y la release de su core.
 */
async function pipelineProfileOf(
  reader: ObjectReader,
  manifest: DatasetManifest,
): Promise<PipelineProfile> {
  const core = manifest.manifest_core;
  const [quality, schema] = [
    await readDocument(reader, manifest, 'quality_profile'),
    await readDocument(reader, manifest, 'source_schema'),
  ];
  let profile: PipelineProfile;
  try {
    profile = createPipelineProfile({
      connector_version: core.connector_version,
      quality_profile_bytes: quality,
      source_schema_bytes: schema,
      source_schema_release: core.source_schema_release,
    });
  } catch (error) {
    fail(
      'version_unsupported',
      'El perfil del dataset no se puede aplicar.',
      {
        dataset_id: manifest.dataset_id,
      },
      error,
    );
  }
  if (
    profile.quality_profile_sha256 !== core.quality_profile_sha256 ||
    profile.source_schema_sha256 !== core.source_schema_sha256
  ) {
    fail('part_integrity_failed', 'El perfil no es el del core.', {
      dataset_id: manifest.dataset_id,
    });
  }
  return profile;
}

/** Un dataset de la captura y su manifiesto, con el perfil de su log. */
export async function openLiveDataset(
  reader: ObjectReader,
  dataset: SeriesDataset,
  saved: SavedLogView | null,
): Promise<{ manifest: DatasetManifest; profile: PipelineProfile }> {
  if (BACKTEST_SEQUENCES[dataset.sequence]?.data !== 'live_ticks') {
    throw new TypeError(`${dataset.sequence} no es una secuencia de la captura.`);
  }
  const details = { dataset_id: dataset.dataset_id };
  if (!dataset.verified) {
    fail('dataset_not_verified', 'El dataset no está verificado en los dos modos.', details);
  }
  const manifest = await readDatasetManifest(reader, dataset);
  if (isBatchManifestCore(manifest.manifest_core)) {
    fail('version_unsupported', 'El dataset no es de la captura.', details);
  }
  const segments = manifest.manifest_core.logical_artifacts.filter(
    (artifact) => artifact.role === 'source_events',
  ).length;
  if (segments !== dataset.last_segment - dataset.first_segment + 1) {
    fail(
      'series_not_contiguous',
      'El dataset no tiene los segmentos de su lugar en el log.',
      details,
    );
  }
  const profile = await pipelineProfileOf(reader, manifest);
  if (
    saved !== null &&
    (profile.quality_profile_sha256 !== saved.quality_profile_sha256 ||
      profile.source_schema_sha256 !== saved.source_schema_sha256)
  ) {
    fail('log_not_derivable', 'El dataset no tiene el perfil de su log.', details);
  }
  return { manifest, profile };
}

export function viewOf(profile: PipelineProfile, state: DataViewState | undefined): DataView {
  try {
    return new DataView(profile, state);
  } catch (error) {
    fail('version_unsupported', 'La vista guardada es de otra versión.', {}, error);
  }
}

/**
 * Aplica a la vista los source events de un dataset de la captura, de parte en parte y en el orden
 * del log, y da sus eventos. Un log que no se deriva hace fallar la vista (`log_not_derivable`).
 */
export async function* datasetViewEvents(
  reader: ObjectReader,
  dataset: SeriesDataset,
  manifest: DatasetManifest,
  view: DataView,
): AsyncGenerator<DataViewEvent> {
  for await (const part of readParts(reader, manifest, 'source_events')) {
    // El segmento del log: el primero del dataset más el índice de su parte (ADR-0024 §2).
    const place = {
      dataset_id: dataset.dataset_id,
      segment_index: dataset.first_segment + part.segment_index,
    };
    for (const event of part.records) {
      let events: DataViewEvent[];
      try {
        events = view.apply(event, place);
      } catch (error) {
        fail(
          'log_not_derivable',
          'El log no se deriva.',
          { dataset_id: dataset.dataset_id },
          error,
        );
      }
      yield* events;
    }
  }
}

/**
 * Escribe la vista de un dataset de la captura y da el estado con el que sigue el log. Sin estado,
 * el dataset empieza en el segmento 0 de su log; con él, sigue al último dataset de su log, en su
 * mismo segmento. Si no, es `series_not_contiguous`.
 */
export async function writeDatasetView(input: {
  readonly reader: ObjectReader;
  readonly dataset: SeriesDataset;
  readonly saved: SavedLogView | null;
  readonly write: ViewPartSink;
}): Promise<{
  readonly saved: SavedLogView;
  readonly event_count: number;
  readonly part_count: number;
}> {
  const { dataset, saved } = input;
  if (
    saved === null
      ? dataset.first_segment !== 0
      : saved.sequence !== dataset.sequence ||
        saved.log_number !== dataset.log_number ||
        saved.next_segment !== dataset.first_segment
  ) {
    fail('series_not_contiguous', 'El dataset no sigue a la vista de su log.', {
      dataset_id: dataset.dataset_id,
    });
  }
  const { manifest, profile } = await openLiveDataset(input.reader, dataset, saved);
  const view = viewOf(profile, saved?.view);
  const writer = new ViewPartWriter(input.write);
  for await (const event of datasetViewEvents(input.reader, dataset, manifest, view)) {
    await writer.add(event);
  }
  const parts = await writer.flush();
  return {
    event_count: writer.eventCount,
    part_count: parts,
    saved: {
      last_dataset_id: dataset.dataset_id,
      log_number: dataset.log_number,
      next_segment: dataset.last_segment + 1,
      quality_profile_sha256: profile.quality_profile_sha256,
      sequence: dataset.sequence,
      source_schema_sha256: profile.source_schema_sha256,
      view: view.state(),
    },
  };
}

/**
 * Escribe el final de la vista de un log: los ticks que retenía con la continuidad pendiente, con
 * el instante del primer evento del log siguiente (`logStartInstant`), que es cuando `shadow` sabe
 * que el log terminó (ADR-0024 §2). `dataset` es el último que se aplicó, el de `saved`.
 */
export async function writeLogEndView(input: {
  readonly reader: ObjectReader;
  readonly dataset: SeriesDataset;
  readonly saved: SavedLogView;
  readonly instant_utc: string;
  readonly write: ViewPartSink;
}): Promise<{ readonly event_count: number; readonly part_count: number }> {
  const { dataset, saved } = input;
  if (saved.last_dataset_id !== dataset.dataset_id) {
    throw new TypeError('La vista guardada no es la de ese dataset.');
  }
  const { profile } = await openLiveDataset(input.reader, dataset, saved);
  const view = viewOf(profile, saved.view);
  let ticks: DataViewEvent[];
  try {
    ticks = view.finish(input.instant_utc);
  } catch (error) {
    fail('log_not_derivable', 'El log ya terminó.', { dataset_id: dataset.dataset_id }, error);
  }
  return writeViewParts(ticks, input.write);
}

/**
 * El instante del primer evento de un log, el de su primer dataset: la recepción de su frame o la
 * ocurrencia de su evento (ADR-0024 §3).
 */
export async function logStartInstant(
  reader: ObjectReader,
  dataset: SeriesDataset,
): Promise<string> {
  if (dataset.first_segment !== 0) {
    fail('series_not_contiguous', 'El dataset no es el primero de su log.', {
      dataset_id: dataset.dataset_id,
    });
  }
  const { manifest } = await openLiveDataset(reader, dataset, null);
  for await (const part of readParts(reader, manifest, 'source_events')) {
    const [first] = part.records;
    if (first !== undefined) {
      return first.kind === 'raw_source_frame' ? first.received_at_utc : first.occurred_at_utc;
    }
  }
  throw new BacktestError('part_integrity_failed', 'El log no tiene eventos.', {
    dataset_id: dataset.dataset_id,
  });
}
