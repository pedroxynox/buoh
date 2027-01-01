import type { DatasetManifest, SourceEvent, StrategyDefinition } from '@buoh/contracts';
import {
  createPipelineProfile,
  DataView,
  type BatchLogConfig,
  type PipelineProfile,
} from '@buoh/domain';
import {
  readDatasetManifest,
  readDocument,
  readParts,
  type ObjectReader,
  type ReadableRole,
  type RoleRecords,
} from '@buoh/backtest';
import {
  hostRecordApplies,
  mergeHostInputsAsync,
  prepareHost,
  type HostInput,
  type HostItem,
  type HostPrelude,
} from '@buoh/strategy-sdk';

import {
  SHADOW_BATCH_SEQUENCES,
  type IndexCursor,
  type IndexRow,
  type LogSource,
  type ShadowBatchSequence,
} from './capture.js';
import type { PublishedDataset, DatasetCatalog } from './datasets.js';
import type { BatchCursor } from './engine.js';
import {
  batchHostInput,
  batchReceivedAt,
  batchRecordsOf,
  type ShadowBatchRecord,
} from './records.js';
import {
  checkedEvent,
  eventInstant,
  LIVE_DATASET_ID,
  logInfoOf,
  viewInput,
  type LogInfo,
  type LogPosition,
} from './sequence.js';
import { INDEX_PAGE_ROWS, READ_CONCURRENCY } from './service.js';

/**
 * El arranque de una versión al activarse (ADR-0026 §2; precisión del PR 3b2 de su §13): lo que el
 * anfitrión aplica antes de su activación, desde su `indicators_from_utc`, en el orden del backtest
 * (ADR-0024 §3), leído de los datasets publicados y, de lo que todavía no lo está, del log.
 *
 * - **Los datos de su símbolo.** La vista de cada log de su secuencia, desde el segmento 0 del último
 *   log que empieza en `indicators_from_utc` o antes, hasta la posición de la secuencia del motor: de
 *   cada log, sus datasets, que van seguidos desde el segmento 0 (`dataset_log_ranges`), y después
 *   su cola, del log, con cada objeto comprobado con su fila. De un log que ya no está, porque venció
 *   (ADR-0018 §7), solo sus datasets, con el perfil de su manifiesto. Un log empieza en su primer
 *   evento, el de su primer dataset o, sin él, el de su primera fila. Al empezar el log siguiente, la
 *   vista del anterior da lo que retenía, como en `LiveSequence`.
 * - **Los registros de los lotes.** Los horarios, los contratos que se ofrecen, las cotizaciones y
 *   sus rechazos que le tocan a la versión (`hostRecordApplies`), recibidos desde un día antes de
 *   `indicators_from_utc` hasta el cursor de cada log de los lotes, que el motor ya aplicó: de los
 *   datasets anteriores al segmento del cursor y, después, del log. Los demás no cambian nada para
 *   ella, y no se guardan. Con ellos se arma también lo que se aplica hacia atrás (`prepareHost`).
 *
 * Los registros de los datasets salen de sus partes, cuyos SHA-256 comprueba `readParts`.
 */

/** Antes de `indicators_from_utc`, lo que se lee de los lotes: el horario del primer día. */
export const BATCH_MARGIN_MS = 86_400_000;
/** Una posición después de cualquier evento de un segmento, para leer desde el siguiente. */
const SEGMENT_END = 2_147_483_647;

export type WarmupErrorCode =
  | 'dataset_profile_mismatch'
  | 'event_object_check_failed'
  | 'log_not_derivable'
  | 'warmup_unavailable';

/** El arranque no se pudo armar: la versión no se activa, y se vuelve a intentar. */
export class WarmupError extends Error {
  readonly code: WarmupErrorCode;

  constructor(code: WarmupErrorCode, message: string) {
    super(message);
    this.name = 'WarmupError';
    this.code = code;
  }
}

export interface WarmupDeps {
  readonly capture: LogSource;
  readonly catalog: DatasetCatalog;
  /** Los objetos de los datasets, en el bucket de la captura y sin prefijo. */
  readonly datasets: ObjectReader;
}

/** Hasta dónde llega el arranque: la posición de la secuencia del símbolo y cada cursor de los lotes. */
export interface WarmupPoint {
  readonly position: LogPosition;
  readonly batches: ReadonlyMap<string, BatchCursor | null>;
}

export interface Warmup {
  readonly prelude: HostPrelude;
  readonly items: AsyncIterable<HostItem>;
  /** La última recepción de sus registros de los lotes, o `null` sin ninguno. */
  readonly recordsUntilMs: number | null;
}

interface Keyed {
  readonly key: readonly [string, number, string, string];
  readonly input: HostInput;
}

function compareKeys(left: Keyed, right: Keyed): number {
  const [leftReceived, leftRank, leftObservation, leftSymbol] = left.key;
  const [rightReceived, rightRank, rightObservation, rightSymbol] = right.key;
  if (leftReceived !== rightReceived) {
    return leftReceived < rightReceived ? -1 : 1;
  }
  if (leftRank !== rightRank) {
    return leftRank - rightRank;
  }
  if (leftObservation !== rightObservation) {
    return leftObservation < rightObservation ? -1 : 1;
  }
  if (leftSymbol !== rightSymbol) {
    return leftSymbol < rightSymbol ? -1 : 1;
  }
  return 0;
}

/**
 * La clave de orden de un registro: los horarios y los contratos, por su recepción, su observación y
 * su símbolo (`compareBatchRecords`); las cotizaciones y los rechazos, por su recepción, la
 * cotización antes con la misma (precisión del PR 4c de ADR-0024 §12).
 */
function keyed(record: ShadowBatchRecord): Keyed {
  const input = batchHostInput(record);
  const received = batchReceivedAt(record);
  if (record.record_class === 'contract_rejected') {
    return {
      input,
      key: [received, 1, record.record.observed_ref, record.record.symbol ?? ''],
    };
  }
  return {
    input,
    key: [received, 0, record.record.observation_id, record.record.symbol],
  };
}

const after = (left: LogPosition, right: LogPosition): boolean =>
  left.log_number > right.log_number ||
  (left.log_number === right.log_number &&
    (left.segment_index > right.segment_index ||
      (left.segment_index === right.segment_index && left.position > right.position)));

function hasRecords(manifest: DatasetManifest, role: ReadableRole): boolean {
  return manifest.manifest_core.logical_artifacts.some(
    (artifact) => artifact.role === role && artifact.record_count > 0,
  );
}

async function* roleRecords<R extends ReadableRole>(
  reader: ObjectReader,
  manifest: DatasetManifest,
  role: R,
): AsyncGenerator<RoleRecords[R]> {
  if (!hasRecords(manifest, role)) {
    return;
  }
  for await (const part of readParts(reader, manifest, role)) {
    yield* part.records;
  }
}

async function* asyncOf<T>(items: readonly T[]): AsyncGenerator<T> {
  await Promise.resolve();
  yield* items;
}

/** Los datasets de un log de la secuencia, seguidos desde el segmento 0. */
function logDatasets(
  datasets: readonly PublishedDataset[],
  sequence: string,
  logNumber: number,
): PublishedDataset[] {
  const own = datasets
    .filter((item) => item.sequence === sequence && item.log_number === logNumber)
    .sort((left, right) => left.first_segment - right.first_segment);
  const out: PublishedDataset[] = [];
  let next = 0;
  for (const dataset of own) {
    if (dataset.first_segment !== next) {
      break;
    }
    out.push(dataset);
    next = dataset.last_segment + 1;
  }
  return out;
}

export class WarmupReader {
  readonly #deps: WarmupDeps;

  constructor(deps: WarmupDeps) {
    this.#deps = deps;
  }

  /**
   * El arranque de `definition` hasta `point`, desde `indicatorsFromMs`. Lo que se aplica hacia
   * atrás y los registros de los lotes se leen antes; los datos del símbolo, mientras se aplican.
   * Rechaza con `WarmupError` si los datos no llegan a `indicatorsFromMs` o no pasan sus
   * comprobaciones, y con el error de lectura si PostgreSQL o R2 fallan.
   */
  async prepare(
    definition: StrategyDefinition,
    indicatorsFromMs: number,
    point: WarmupPoint,
  ): Promise<Warmup> {
    const symbol = definition.market.symbol;
    const datasets = await this.#deps.catalog.published([
      symbol,
      'lotes_cotizaciones',
      'lotes_horarios',
    ]);
    const records: ShadowBatchRecord[] = [];
    const quotes: ShadowBatchRecord[] = [];
    for (const sequence of SHADOW_BATCH_SEQUENCES) {
      const cursor = point.batches.get(sequence) ?? null;
      if (cursor === null) {
        continue;
      }
      for (const record of await this.batchRecords(
        definition,
        datasets,
        sequence,
        indicatorsFromMs - BATCH_MARGIN_MS,
        cursor,
      )) {
        (sequence === 'lotes_horarios' ? records : quotes).push(record);
      }
    }
    const first = await this.firstLog(
      datasets,
      symbol,
      indicatorsFromMs,
      point.position.log_number,
    );
    return assembleWarmup(
      definition,
      records,
      quotes,
      this.view(datasets, symbol, first, point.position),
    );
  }

  /** Los registros de una secuencia de los lotes recibidos desde `fromMs` hasta su cursor. */
  private async batchRecords(
    definition: StrategyDefinition,
    datasets: readonly PublishedDataset[],
    sequence: ShadowBatchSequence,
    fromMs: number,
    cursor: BatchCursor,
  ): Promise<ShadowBatchRecord[]> {
    const { capture } = this.#deps;
    const existing = new Set(await capture.logs(sequence));
    const numbers = [
      ...new Set([
        ...datasets.filter((item) => item.sequence === sequence).map((item) => item.log_number),
        ...existing,
      ]),
    ]
      .filter((number) => number <= cursor.log_number)
      .sort((left, right) => left - right);
    const out: ShadowBatchRecord[] = [];
    const keep = (record: ShadowBatchRecord) => {
      if (
        Date.parse(batchReceivedAt(record)) >= fromMs &&
        hostRecordApplies(definition, batchHostInput(record))
      ) {
        out.push(record);
      }
    };
    for (const logNumber of numbers) {
      const end =
        logNumber === cursor.log_number
          ? {
              log_number: logNumber,
              position: cursor.position,
              segment_index: cursor.segment_index,
            }
          : null;
      const own = logDatasets(datasets, sequence, logNumber);
      if (!existing.has(logNumber) && hasGap(datasets, own, sequence, logNumber)) {
        throw new WarmupError(
          'warmup_unavailable',
          `Los datasets del log ${String(logNumber)} de ${sequence} tienen un hueco.`,
        );
      }
      let covered = -1;
      for (const dataset of own) {
        if (end !== null && dataset.last_segment >= end.segment_index) {
          break;
        }
        covered = dataset.last_segment;
        // Todo lo de un dataset se recibió antes de su publicación: uno publicado antes de `fromMs`
        // no tiene nada que entre. Los de los lotes no tienen el rango de sus eventos en su núcleo.
        if (dataset.published_at_ms < fromMs) {
          continue;
        }
        await this.datasetRecords(dataset, sequence, keep);
      }
      if (!existing.has(logNumber)) {
        continue;
      }
      let config: BatchLogConfig | null = null;
      for await (const { event } of this.logEvents(sequence, logNumber, covered, end)) {
        config ??= await capture.batchConfig(sequence, logNumber);
        if (config === null) {
          throw new WarmupError(
            'warmup_unavailable',
            `El log ${String(logNumber)} de ${sequence} no tiene su esquema de fuente.`,
          );
        }
        for (const record of batchRecordsOf(event, sequence, logNumber, config)) {
          keep(record);
        }
      }
    }
    return out;
  }

  /**
   * Los registros de un dataset de los lotes, como los lee el backtest (ADR-0024 §4), cada uno a
   * `keep` según se lee, sin guardar el dataset entero.
   */
  private async datasetRecords(
    dataset: PublishedDataset,
    sequence: ShadowBatchSequence,
    keep: (record: ShadowBatchRecord) => void,
  ): Promise<void> {
    const reader = this.#deps.datasets;
    const manifest = await readDatasetManifest(reader, dataset);
    const base = { log_number: dataset.log_number, sequence };
    if (sequence === 'lotes_horarios') {
      for await (const record of roleRecords(reader, manifest, 'trading_sessions')) {
        keep({ ...base, record, record_class: 'trading_session' });
      }
      for await (const record of roleRecords(reader, manifest, 'contract_offers')) {
        keep({ ...base, record, record_class: 'contract_offer' });
      }
      return;
    }
    for await (const record of roleRecords(reader, manifest, 'contract_quotes')) {
      keep({ ...base, record, record_class: 'contract_quote' });
    }
    for await (const record of roleRecords(reader, manifest, 'quality_incidents')) {
      if (record.incident_type === 'contract_rejected') {
        keep({ ...base, record, record_class: 'contract_rejected' });
      }
    }
  }

  /**
   * El primer log del arranque: el último que empieza en `fromMs` o antes, bajando desde el de la
   * posición, de uno en uno. Si uno no está, ni en PostgreSQL ni en sus datasets, o ninguno llega, el
   * arranque no se puede armar.
   */
  private async firstLog(
    datasets: readonly PublishedDataset[],
    symbol: string,
    fromMs: number,
    lastLog: number,
  ): Promise<number> {
    const existing = new Set(await this.#deps.capture.logs(symbol));
    for (let logNumber = lastLog; logNumber >= 1; logNumber -= 1) {
      const start = await this.logStart(datasets, existing, symbol, logNumber);
      if (start === null) {
        break;
      }
      if (start <= fromMs) {
        return logNumber;
      }
    }
    throw new WarmupError(
      'warmup_unavailable',
      `Los logs de ${symbol} no llegan al principio de los indicadores.`,
    );
  }

  /**
   * El instante del primer evento del log: el del primer evento de su primer dataset o, si todavía no
   * está publicado, el de su primera fila; `null` si no tiene ninguno de los dos.
   */
  private async logStart(
    datasets: readonly PublishedDataset[],
    existing: ReadonlySet<number>,
    symbol: string,
    logNumber: number,
  ): Promise<number | null> {
    const first = logDatasets(datasets, symbol, logNumber)[0];
    if (first !== undefined) {
      const manifest = await readDatasetManifest(this.#deps.datasets, first);
      for await (const part of readParts(this.#deps.datasets, manifest, 'source_events')) {
        const event = part.records[0];
        if (event !== undefined) {
          return Date.parse(eventInstant(event));
        }
      }
      return null;
    }
    if (!existing.has(logNumber)) {
      return null;
    }
    for await (const { event } of this.logEvents(symbol, logNumber, -1, null, 1)) {
      return Date.parse(eventInstant(event));
    }
    return null;
  }

  /** El perfil de un log que ya no está, del manifiesto de su primer dataset, con su comprobación. */
  private datasetProfile(dataset: PublishedDataset): Promise<PipelineProfile> {
    return datasetLogProfile(this.#deps.datasets, dataset);
  }

  /** La vista de los logs del símbolo, desde el segmento 0 de `firstLog` hasta `end`. */
  private async *view(
    datasets: readonly PublishedDataset[],
    symbol: string,
    firstLog: number,
    end: LogPosition,
  ): AsyncGenerator<HostInput> {
    let ended: { view: DataView; log: LogInfo } | null = null;
    const existing = new Set(await this.#deps.capture.logs(symbol));
    for (let logNumber = firstLog; logNumber <= end.log_number; logNumber += 1) {
      const own = logDatasets(datasets, symbol, logNumber);
      const kept = existing.has(logNumber);
      const firstDataset = own[0];
      if (!kept && firstDataset === undefined) {
        throw new WarmupError(
          'warmup_unavailable',
          `El log ${String(logNumber)} de ${symbol} no está, ni sus datasets.`,
        );
      }
      // De un log vencido, sus datasets tienen que ir seguidos: lo que sigue a un hueco ya no está.
      if (!kept && hasGap(datasets, own, symbol, logNumber)) {
        throw new WarmupError(
          'warmup_unavailable',
          `Los datasets del log ${String(logNumber)} de ${symbol} tienen un hueco.`,
        );
      }
      const profile =
        kept || firstDataset === undefined
          ? await this.#deps.capture.profile(symbol, logNumber)
          : await this.datasetProfile(firstDataset);
      if (profile === null) {
        throw new WarmupError(
          'warmup_unavailable',
          `El log ${String(logNumber)} de ${symbol} no tiene su esquema de fuente.`,
        );
      }
      const log = logInfoOf(logNumber, profile);
      const view = new DataView(profile);
      const stop = logNumber === end.log_number ? end : null;
      const apply = (event: SourceEvent, segment: number): HostInput[] => {
        const out: HostInput[] = [];
        if (ended !== null) {
          for (const item of this.finish(ended.view, eventInstant(event))) {
            out.push(viewInput(item, ended.log, symbol));
          }
          ended = null;
        }
        let events;
        try {
          events = view.apply(event, { dataset_id: LIVE_DATASET_ID, segment_index: segment });
        } catch {
          throw new WarmupError('log_not_derivable', `El log ${String(logNumber)} no se deriva.`);
        }
        for (const item of events) {
          out.push(viewInput(item, log, symbol));
        }
        return out;
      };
      let covered = -1;
      for (const dataset of own) {
        if (kept && stop !== null && dataset.last_segment >= stop.segment_index) {
          break;
        }
        checkProfile(dataset, profile);
        covered = dataset.last_segment;
        const manifest = await readDatasetManifest(this.#deps.datasets, dataset);
        for await (const part of readParts(this.#deps.datasets, manifest, 'source_events')) {
          const segment = dataset.first_segment + part.segment_index;
          for (const event of part.records) {
            yield* apply(event, segment);
          }
        }
      }
      // De un log que ya no está, solo sus datasets.
      if (kept) {
        for await (const { event, position } of this.logEvents(symbol, logNumber, covered, stop)) {
          yield* apply(event, position.segment_index);
        }
      }
      ended = { log, view };
    }
  }

  private finish(view: DataView, instantUtc: string) {
    try {
      return view.finish(instantUtc);
    } catch {
      throw new WarmupError('log_not_derivable', 'El log anterior no termina.');
    }
  }

  /**
   * Los eventos de un log desde el segmento siguiente a `covered` hasta `end` (incluido), o hasta
   * el final del log sin él, cada uno con su objeto comprobado con su fila, en el orden del índice.
   */
  private async *logEvents(
    sequence: string,
    logNumber: number,
    covered: number,
    end: LogPosition | null,
    limit = Number.POSITIVE_INFINITY,
  ): AsyncGenerator<{ readonly event: SourceEvent; readonly position: LogPosition }> {
    const { capture } = this.#deps;
    let cursor: IndexCursor =
      covered < 0 ? null : { position: SEGMENT_END, segment_index: covered };
    let given = 0;
    for (;;) {
      let rows: readonly IndexRow[] = await capture.rowsAfter(
        sequence,
        logNumber,
        cursor,
        INDEX_PAGE_ROWS,
      );
      const full = rows.length === INDEX_PAGE_ROWS;
      if (end !== null) {
        rows = rows.filter((row) => !after(row, end));
      }
      // Sin leer más objetos de los que se piden.
      rows = rows.slice(0, Math.max(0, limit - given));
      for (let start = 0; start < rows.length; start += READ_CONCURRENCY) {
        const page = rows.slice(start, start + READ_CONCURRENCY);
        const reads = await Promise.all(page.map((row) => capture.readEvent(sequence, row)));
        for (const read of reads) {
          const checked = checkedEvent(read);
          if ('failed' in checked) {
            throw checked.failed === 'not_derivable'
              ? new WarmupError('log_not_derivable', `El log ${String(logNumber)} no se deriva.`)
              : new WarmupError(
                  'event_object_check_failed',
                  `Un objeto del log ${String(logNumber)} no es el de su fila.`,
                );
          }
          yield {
            event: checked.event,
            position: {
              log_number: logNumber,
              position: read.position,
              segment_index: read.segment_index,
            },
          };
          given += 1;
          if (given >= limit) {
            return;
          }
        }
      }
      const last = rows.at(-1);
      if (!full || last === undefined || (end !== null && rows.length < INDEX_PAGE_ROWS)) {
        return;
      }
      cursor = { position: last.position, segment_index: last.segment_index };
    }
  }
}

/** Si el log tiene datasets después de un hueco: más allá de los que van seguidos desde el 0. */
function hasGap(
  datasets: readonly PublishedDataset[],
  own: readonly PublishedDataset[],
  sequence: string,
  logNumber: number,
): boolean {
  const last = own.at(-1)?.last_segment ?? -1;
  return datasets.some(
    (item) =>
      item.sequence === sequence && item.log_number === logNumber && item.first_segment > last,
  );
}

/** Un dataset del log tiene su perfil y su esquema de fuente. */
function checkProfile(dataset: PublishedDataset, profile: PipelineProfile): void {
  if (
    dataset.quality_profile_sha256 !== profile.quality_profile_sha256 ||
    dataset.source_schema_sha256 !== profile.source_schema_sha256
  ) {
    throw new WarmupError(
      'dataset_profile_mismatch',
      `El dataset ${dataset.dataset_id} no tiene el perfil de su log.`,
    );
  }
}

/**
 * El perfil de un log del manifiesto de un dataset suyo, con su comprobación: el de un log que ya no
 * está, en el arranque, y el de cada log en la réplica (`decisions:replay`), que solo lee datasets.
 */
export async function datasetLogProfile(
  reader: ObjectReader,
  dataset: PublishedDataset,
): Promise<PipelineProfile> {
  const manifest = await readDatasetManifest(reader, dataset);
  const core = manifest.manifest_core;
  const quality = await readDocument(reader, manifest, 'quality_profile');
  const schema = await readDocument(reader, manifest, 'source_schema');
  let profile: PipelineProfile;
  try {
    profile = createPipelineProfile({
      connector_version: core.connector_version,
      quality_profile_bytes: quality,
      source_schema_bytes: schema,
      source_schema_release: core.source_schema_release,
    });
  } catch {
    throw new WarmupError(
      'dataset_profile_mismatch',
      `El perfil del dataset ${dataset.dataset_id} no se puede aplicar.`,
    );
  }
  checkProfile(dataset, profile);
  return profile;
}

/**
 * El arranque con sus registros de los lotes y su vista, como en el backtest: los horarios y las
 * cotizaciones, cada uno en su orden; lo que se aplica hacia atrás, de los dos; y su última recepción.
 */
export function assembleWarmup(
  definition: StrategyDefinition,
  schedules: readonly ShadowBatchRecord[],
  quotes: readonly ShadowBatchRecord[],
  view: AsyncIterable<HostInput>,
): Warmup {
  const records = schedules.map(keyed).sort(compareKeys);
  const quoted = quotes.map(keyed).sort(compareKeys);
  const prelude = prepareHost(
    definition,
    [...records, ...quoted].map((item) => item.input),
  );
  let recordsUntilMs: number | null = null;
  for (const item of [...records, ...quoted]) {
    recordsUntilMs = Math.max(recordsUntilMs ?? 0, Date.parse(item.key[0]));
  }
  return {
    items: mergeHostInputsAsync([
      view,
      asyncOf(records.map((item) => item.input)),
      asyncOf(quoted.map((item) => item.input)),
    ]),
    prelude,
    recordsUntilMs,
  };
}
