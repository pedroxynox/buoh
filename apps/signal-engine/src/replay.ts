import {
  canonicalJson,
  deriveStrategyVersionId,
  sha256Hex,
  type JsonValue,
  type ShadowChainRow,
  type SourceEvent,
} from '@buoh/contracts';
import type { PipelineProfile } from '@buoh/domain';
import { readDatasetManifest, readParts, type ObjectReader } from '@buoh/backtest';
import { hostRecordApplies, type HostInput } from '@buoh/strategy-sdk';

import { SHADOW_BATCH_SEQUENCES, type LogSource, type ShadowBatchSequence } from './capture.js';
import type { DatasetCatalog, PublishedDataset } from './datasets.js';
import { ShadowEngine, type BatchCursor } from './engine.js';
import {
  batchHostInput,
  batchReceivedAt,
  batchRecordRef,
  type ShadowBatchRecord,
} from './records.js';
import {
  LiveSequence,
  type ClosedSegmentRead,
  type LogEventRead,
  type LogPosition,
} from './sequence.js';
import type { VersionContext } from './version.js';
import { assembleWarmup, BATCH_MARGIN_MS, datasetLogProfile, WarmupError } from './warmup.js';

/**
 * La réplica de las decisiones del motor (`decisions:replay`, ADR-0026 §9; PR 8 de su §13): para
 * cada versión con filas en un período, vuelve a armar su activación y su cadena solo con los
 * datasets publicados de su símbolo y de los lotes, y las compara, fila a fila, con las que guardó el
 * motor en `buoh_senales`. No escribe nada ni contacta a Deriv.
 *
 * - **La activación.** Su definición, su evidencia y el cursor de cada log de los lotes salen del
 *   estado que el motor guardó con la fila de la activación (`engine_states`), en la misma
 *   transacción; la definición tiene que dar el `strategy_version_id` de la versión. El arranque es el
 *   de `WarmupReader`, pero solo de datasets: la vista de cada log desde el último que empieza en
 *   `indicators_from_utc` o antes, hasta la posición de la activación, y los registros de los lotes
 *   que le tocan hasta cada cursor. Del segmento del cursor, los datasets no dicen la posición de cada
 *   registro: entran los suyos menos los que la cadena aplicó después, con su posición registrada.
 * - **La cadena.** El motor aplica la vista desde los datasets, evento a evento y en su posición, y
 *   vuelve a aplicar en cada una las entradas registradas que no salen de ella, como tras un reinicio
 *   (§5): un paso del tiempo tiene que ser el próximo plazo, y no puede faltar ninguno antes del
 *   evento siguiente; un registro de los lotes tiene que estar en el dataset de su segmento, con su
 *   hash y una recepción no posterior a su instante; y una acción de la API vale lo que guardó el
 *   motor, porque la réplica no lee `buoh_api`.
 * - **Lo que da.** De cada versión, las filas y las decisiones del período que coinciden, las que no,
 *   desde la primera distinta, con su número y sus hashes, y las que esperan su dataset, que se
 *   publica cada 6 horas (ADR-0020 §7). Tras una fila distinta, las siguientes no se pueden comparar
 *   y cuentan como distintas.
 */

/** Las filas de las versiones que se comparan, desde su activación hasta el final del período. */
export interface RecordedVersion {
  readonly strategy_version_id: string;
  /** Todas sus filas registradas, en orden, desde la activación. */
  readonly rows: readonly ShadowChainRow[];
  /** De cada fila `batch_record`, la posición de su evento en su log, o `null` si no la guardó. */
  readonly batchEvents: ReadonlyMap<
    number,
    { readonly segment_index: number; readonly position: number } | null
  >;
  /** Del estado guardado con la activación, o `null` si no está. */
  readonly activation: {
    readonly context: VersionContext;
    readonly batches: ReadonlyMap<string, BatchCursor | null>;
  } | null;
}

/** Lo que la réplica lee de `buoh_senales`. */
export interface ReplaySource {
  /** Las versiones con alguna fila cuyo instante cae en el período, en orden. */
  versionsIn(fromUtc: string, toUtc: string): Promise<readonly string[]>;
  recorded(versionId: string): Promise<RecordedVersion>;
}

export interface ReplayDeps {
  readonly source: ReplaySource;
  readonly catalog: DatasetCatalog;
  /** Los objetos de los datasets, en el bucket de la captura y sin prefijo. */
  readonly datasets: ObjectReader;
  /**
   * Las filas del índice de la captura, solo para saber si un log sigue después de sus datasets:
   * la réplica no pasa al log siguiente sin haber aplicado entero el anterior. De un log que ya no
   * está, solo sus datasets.
   */
  readonly capture: Pick<LogSource, 'logs' | 'rowsAfter'>;
  readonly now: () => number;
}

export type ReplayReason =
  | 'activation_missing'
  | 'activation_state_missing'
  | 'definition_mismatch'
  | 'log_not_derivable'
  | 'dataset_profile_mismatch'
  | 'warmup_unavailable';

export type DivergenceReason =
  | 'batch_record_after_instant'
  | 'batch_record_not_in_dataset'
  | 'batch_record_position_missing'
  | 'different_row'
  | 'not_recorded'
  | 'not_reproduced';

export interface Counts {
  readonly matched: number;
  readonly mismatched: number;
  readonly pending: number;
}

/**
 * La primera fila que no coincide: su número, el hash de la registrada, o `null` si el motor no la
 * guardó (`not_recorded`), el de la que salió en la réplica, o `null` si no salió, y el motivo.
 */
export interface Divergence {
  readonly chain_number: number;
  readonly recorded_row_sha256: string | null;
  readonly replayed_row_sha256: string | null;
  readonly reason: DivergenceReason;
}

export interface VersionReplay {
  readonly strategy_version_id: string;
  /**
   * `matched` si todas sus filas comparadas salen iguales, `mismatched` si alguna no, `pending` si
   * todavía no se puede armar su activación porque le faltan datasets, y `unavailable` si no se puede
   * armar con lo que guardó el motor (`reason`).
   */
  readonly status: 'matched' | 'mismatched' | 'pending' | 'unavailable';
  readonly reason: ReplayReason | null;
  /** Las filas del período: entradas y decisiones. */
  readonly rows: Counts;
  /** Las decisiones del período (`ShadowDecision`). */
  readonly decisions: Counts;
  /** Las acciones de la API del período, que se comprueban con lo que guardó el motor. */
  readonly api_actions: number;
  readonly divergence: Divergence | null;
  /**
   * Hasta dónde se reprodujo: el instante del último evento de la vista que aplicó, o `null`. Sin
   * una fila distinta, `covers_period` dice si llegó después de `--to` o si la versión se retiró y
   * su retirada salió igual: si no, el final del período todavía no se reprodujo, porque sus
   * datasets no están publicados.
   */
  readonly reproduced_until_utc: string | null;
  readonly covers_period: boolean;
}

export interface DecisionsReplayReport {
  readonly status: 'matched' | 'mismatched';
  readonly from_utc: string;
  readonly to_utc: string;
  readonly versions: readonly VersionReplay[];
  readonly decisions: Counts;
  readonly rows: Counts;
  /** Si cada versión llega al final del período (`VersionReplay.covers_period`). */
  readonly covers_period: boolean;
  /** Las acciones de la API se comprueban con las filas del motor: la réplica no lee `buoh_api`. */
  readonly api_actions_checked_with: 'engine_rows';
}

const BATCH_ROLES = {
  contract_offer: 'contract_offers',
  contract_quote: 'contract_quotes',
  contract_rejected: 'quality_incidents',
  trading_session: 'trading_sessions',
} as const;
/** Una posición después de cualquier evento de un segmento. */
const SEGMENT_END = 2_147_483_647;
const ZERO: Counts = { matched: 0, mismatched: 0, pending: 0 };
/** Los datasets de los lotes cuyos registros guarda a la vez. */
const RECORD_DATASETS = 2;

const isApiAction = (row: ShadowChainRow): boolean =>
  'input' in row && (row.input === 'pause' || row.input === 'resume' || row.input === 'retirement');

function after(left: LogPosition, right: LogPosition): boolean {
  return (
    left.log_number > right.log_number ||
    (left.log_number === right.log_number &&
      (left.segment_index > right.segment_index ||
        (left.segment_index === right.segment_index && left.position > right.position)))
  );
}

function eventIdOf(event: SourceEvent): string {
  return event.kind === 'raw_source_frame' ? event.observation_id : event.event_id;
}

function eventInstantMs(event: SourceEvent): number {
  return Date.parse(
    event.kind === 'raw_source_frame' ? event.received_at_utc : event.occurred_at_utc,
  );
}

/** Un evento leído de un dataset, como lo leería el motor del log: su línea JCS. */
function readOfEvent(event: SourceEvent, position: LogPosition): LogEventRead {
  const bytes = Buffer.from(canonicalJson(event as unknown as JsonValue), 'utf8');
  return {
    ...position,
    byte_length: bytes.byteLength,
    bytes,
    event_id: eventIdOf(event),
    object_sha256: sha256Hex(bytes),
  };
}

type StreamItem =
  | {
      readonly kind: 'event';
      readonly read: LogEventRead;
      readonly event: SourceEvent;
      readonly profile: PipelineProfile;
    }
  | { readonly kind: 'close'; readonly segment: ClosedSegmentRead };

/** Los datasets publicados de las secuencias de una versión, leídos como el log que los dio. */
class DatasetLog {
  readonly #datasets: readonly PublishedDataset[];
  readonly #reader: ObjectReader;
  readonly #capture: ReplayDeps['capture'];
  readonly #records = new Map<string, Map<number, ShadowBatchRecord[]>>();

  constructor(
    datasets: readonly PublishedDataset[],
    reader: ObjectReader,
    capture: ReplayDeps['capture'],
  ) {
    this.#datasets = datasets;
    this.#reader = reader;
    this.#capture = capture;
  }

  /** Los datasets de un log, seguidos desde el segmento 0. */
  own(sequence: string, logNumber: number): PublishedDataset[] {
    const mine = this.#datasets
      .filter((item) => item.sequence === sequence && item.log_number === logNumber)
      .sort((left, right) => left.first_segment - right.first_segment);
    const out: PublishedDataset[] = [];
    let next = 0;
    for (const dataset of mine) {
      if (dataset.first_segment !== next) {
        break;
      }
      out.push(dataset);
      next = dataset.last_segment + 1;
    }
    return out;
  }

  /** Los logs de la secuencia que tienen algún dataset, en orden. */
  logs(sequence: string): number[] {
    return [
      ...new Set(
        this.#datasets.filter((item) => item.sequence === sequence).map((item) => item.log_number),
      ),
    ].sort((left, right) => left - right);
  }

  /**
   * Si sus datasets cubren el log entero: el log ya no está en la captura, y sus datasets van
   * seguidos, o no tiene ninguna fila después de su último segmento publicado.
   */
  async complete(sequence: string, logNumber: number): Promise<boolean> {
    const last = this.own(sequence, logNumber).at(-1)?.last_segment ?? -1;
    if (!(await this.#capture.logs(sequence)).includes(logNumber)) {
      // De un log que ya no está, lo que sigue a un hueco entre sus datasets ya no se puede leer.
      if (
        this.#datasets.some(
          (item) =>
            item.sequence === sequence &&
            item.log_number === logNumber &&
            item.first_segment > last,
        )
      ) {
        throw new WarmupError(
          'warmup_unavailable',
          `Los datasets del log ${String(logNumber)} de ${sequence} tienen un hueco.`,
        );
      }
      return last >= 0;
    }
    const cursor = last < 0 ? null : { position: SEGMENT_END, segment_index: last };
    return (await this.#capture.rowsAfter(sequence, logNumber, cursor, 1)).length === 0;
  }

  /** Los logs de la secuencia que siguen en la captura. */
  captureLogs(sequence: string): Promise<readonly number[]> {
    return this.#capture.logs(sequence);
  }

  /** El instante del primer evento del log, o `null` sin un dataset en su segmento 0. */
  async logStart(sequence: string, logNumber: number): Promise<number | null> {
    const first = this.own(sequence, logNumber)[0];
    if (first === undefined) {
      return null;
    }
    const manifest = await readDatasetManifest(this.#reader, first);
    for await (const part of readParts(this.#reader, manifest, 'source_events')) {
      const event = part.records[0];
      if (event !== undefined) {
        return eventInstantMs(event);
      }
    }
    return null;
  }

  /**
   * Los eventos de la secuencia desde el segmento 0 de `fromLog`, con el cierre de cada segmento antes
   * del primer evento del siguiente, hasta `until` (incluido) o hasta donde llegan sus datasets.
   */
  async *stream(
    sequence: string,
    fromLog: number,
    until: LogPosition | null,
    from: LogPosition | null = null,
  ): AsyncGenerator<StreamItem> {
    for (let logNumber = fromLog; ; logNumber += 1) {
      const own = this.own(sequence, logNumber);
      const first = own[0];
      if (first === undefined) {
        return;
      }
      const profile = await datasetLogProfile(this.#reader, first);
      let segment: number | null = null;
      let position = 0;
      let lines: string[] = [];
      for (const dataset of own) {
        if (
          dataset.quality_profile_sha256 !== profile.quality_profile_sha256 ||
          dataset.source_schema_sha256 !== profile.source_schema_sha256
        ) {
          throw new WarmupError(
            'dataset_profile_mismatch',
            `El dataset ${dataset.dataset_id} no tiene el perfil de su log.`,
          );
        }
        const manifest = await readDatasetManifest(this.#reader, dataset);
        for await (const part of readParts(this.#reader, manifest, 'source_events')) {
          const index = dataset.first_segment + part.segment_index;
          if (segment !== index) {
            // Un segmento que termina en `from` o antes ya lo cerró quien sigue desde ahí.
            const closed = {
              log_number: logNumber,
              position: position - 1,
              segment_index: segment ?? 0,
            };
            if (segment !== null && (from === null || after(closed, from))) {
              yield {
                kind: 'close',
                segment: {
                  checkpoint: null,
                  event_count: lines.length,
                  log_number: logNumber,
                  logical_content_sha256: sha256Hex(lines.map((line) => `${line}\n`).join('')),
                  segment_index: segment,
                },
              };
            }
            segment = index;
            position = 0;
            lines = [];
          }
          for (const event of part.records) {
            const place = { log_number: logNumber, position, segment_index: index };
            position += 1;
            lines.push(canonicalJson(event));
            if (from !== null && !after(place, from)) {
              continue;
            }
            if (until !== null && after(place, until)) {
              return;
            }
            yield { event, kind: 'event', profile, read: readOfEvent(event, place) };
          }
        }
      }
      if (until?.log_number === logNumber || !(await this.complete(sequence, logNumber))) {
        return;
      }
    }
  }

  /**
   * Los registros de los lotes del segmento de un log, como los lee el backtest, o `null` si ningún
   * dataset publicado lo tiene.
   */
  async segmentRecords(
    sequence: ShadowBatchSequence,
    logNumber: number,
    segmentIndex: number,
  ): Promise<ShadowBatchRecord[] | null> {
    const dataset = this.own(sequence, logNumber).find(
      (item) => item.first_segment <= segmentIndex && segmentIndex <= item.last_segment,
    );
    if (dataset === undefined) {
      return null;
    }
    let bySegment = this.#records.get(dataset.dataset_id);
    if (bySegment === undefined) {
      bySegment = new Map();
      const manifest = await readDatasetManifest(this.#reader, dataset);
      const base = { log_number: logNumber, sequence };
      const push = (segment: number, record: ShadowBatchRecord) => {
        const list = bySegment?.get(segment) ?? [];
        list.push(record);
        bySegment?.set(segment, list);
      };
      const roles =
        sequence === 'lotes_horarios'
          ? (['trading_session', 'contract_offer'] as const)
          : (['contract_quote', 'contract_rejected'] as const);
      for (const recordClass of roles) {
        const role = BATCH_ROLES[recordClass];
        if (
          !manifest.manifest_core.logical_artifacts.some(
            (artifact) => artifact.role === role && artifact.record_count > 0,
          )
        ) {
          continue;
        }
        for await (const part of readParts(this.#reader, manifest, role)) {
          const segment = dataset.first_segment + part.segment_index;
          for (const record of part.records) {
            if (recordClass === 'contract_rejected') {
              const incident = record as Extract<
                ShadowBatchRecord,
                { record_class: 'contract_rejected' }
              >['record'];
              if (incident.incident_type === 'contract_rejected') {
                push(segment, { ...base, record: incident, record_class: recordClass });
              }
              continue;
            }
            push(segment, { ...base, record, record_class: recordClass } as ShadowBatchRecord);
          }
        }
      }
      // Solo los dos últimos datasets: la réplica los lee en orden.
      this.#records.set(dataset.dataset_id, bySegment);
      for (const key of [...this.#records.keys()].slice(0, -RECORD_DATASETS)) {
        this.#records.delete(key);
      }
    }
    return bySegment.get(segmentIndex) ?? [];
  }
}

class Pending extends Error {
  constructor() {
    super('Faltan datasets.');
    this.name = 'Pending';
  }
}

/** Lo que una versión necesita y todavía no está publicado deja la réplica en `pending`. */
function pendingIf(condition: boolean): void {
  if (condition) {
    throw new Pending();
  }
}

/** Los registros de los lotes del arranque de una versión hasta el cursor de su secuencia. */
async function warmupRecords(
  log: DatasetLog,
  recorded: RecordedVersion,
  sequence: ShadowBatchSequence,
  cursor: BatchCursor,
  fromMs: number,
): Promise<ShadowBatchRecord[]> {
  const definition = recorded.activation?.context.definition;
  if (definition === undefined) {
    throw new TypeError('La versión no tiene su activación.');
  }
  // Del segmento del cursor, los que la cadena aplicó después de él, por su hash.
  const later = new Map<string, number>();
  for (const row of recorded.rows) {
    if (!('input' in row) || row.input !== 'batch_record') {
      continue;
    }
    const place = recorded.batchEvents.get(row.chain_number) ?? null;
    if (
      row.record.sequence === sequence &&
      row.record.log_number === cursor.log_number &&
      place?.segment_index === cursor.segment_index &&
      place.position > cursor.position
    ) {
      later.set(row.record.record_sha256, (later.get(row.record.record_sha256) ?? 0) + 1);
    }
  }
  const out: ShadowBatchRecord[] = [];
  // Los logs con datasets, los que siguen en la captura y el del cursor, como en `WarmupReader`.
  const numbers = [
    ...new Set([...log.logs(sequence), ...(await log.captureLogs(sequence)), cursor.log_number]),
  ]
    .filter((number) => number <= cursor.log_number)
    .sort((left, right) => left - right);
  for (const logNumber of numbers) {
    const own = log.own(sequence, logNumber);
    const last = own.at(-1)?.last_segment ?? -1;
    const end = logNumber === cursor.log_number ? cursor.segment_index : last;
    pendingIf(
      end > last || (logNumber < cursor.log_number && !(await log.complete(sequence, logNumber))),
    );
    for (let segment = 0; segment <= end; segment += 1) {
      const dataset = own.find(
        (item) => item.first_segment <= segment && segment <= item.last_segment,
      );
      // Todo lo de un dataset se recibió antes de su publicación (como en `WarmupReader`).
      if (dataset === undefined || dataset.published_at_ms < fromMs) {
        continue;
      }
      for (const record of (await log.segmentRecords(sequence, logNumber, segment)) ?? []) {
        if (logNumber === cursor.log_number && segment === cursor.segment_index) {
          const sha = batchRecordRef(record).record_sha256;
          const count = later.get(sha) ?? 0;
          if (count > 0) {
            later.set(sha, count - 1);
            continue;
          }
        }
        if (
          Date.parse(batchReceivedAt(record)) >= fromMs &&
          hostRecordApplies(definition, batchHostInput(record))
        ) {
          out.push(record);
        }
      }
    }
  }
  return out;
}

/** El primer log del arranque: el último que empieza en `fromMs` o antes, bajando desde `lastLog`. */
async function firstLog(
  log: DatasetLog,
  symbol: string,
  fromMs: number,
  lastLog: number,
): Promise<number> {
  for (let logNumber = lastLog; logNumber >= 1; logNumber -= 1) {
    const start = await log.logStart(symbol, logNumber);
    pendingIf(start === null && logNumber === lastLog);
    if (start === null) {
      break;
    }
    if (start <= fromMs) {
      return logNumber;
    }
  }
  throw new WarmupError(
    'warmup_unavailable',
    `Los datasets de ${symbol} no llegan al principio de los indicadores.`,
  );
}

/** La vista del arranque: lo que da `LiveSequence` desde el segmento 0 de `from` hasta `until`. */
async function* warmupView(
  log: DatasetLog,
  symbol: string,
  from: number,
  until: LogPosition,
  reached: { value: boolean },
): AsyncGenerator<HostInput> {
  const scratch = LiveSequence.empty(symbol);
  for await (const item of log.stream(symbol, from, until)) {
    if (item.kind === 'close') {
      scratch.closeSegment(item.segment);
      continue;
    }
    const step = scratch.apply(item.read, item.profile);
    if (step.kind !== 'applied') {
      throw new TypeError('Un evento de un dataset no pasa sus comprobaciones.');
    }
    for (const part of step.items) {
      if (part.kind === 'not_derivable') {
        throw new WarmupError('log_not_derivable', 'Un log del arranque no se deriva.');
      }
      if (part.kind === 'view') {
        yield part.input;
      }
    }
    if (!after(item.read, until) && !after(until, item.read)) {
      reached.value = true;
    }
  }
}

interface Classified {
  /** Una fila del período que sale en la réplica después de la última registrada, o `null`. */
  readonly notRecorded?: ShadowChainRow | null;
  /** Desde qué número las filas no coinciden, o `null`. */
  readonly mismatchFrom: number | null;
  /** Desde qué número esperan su dataset, o `null`. */
  readonly pendingFrom: number | null;
  readonly divergence: VersionReplay['divergence'];
}

function counted(
  rows: readonly ShadowChainRow[],
  fromMs: number,
  toMs: number,
  classified: Classified,
  only: (row: ShadowChainRow) => boolean,
): Counts {
  let matched = 0;
  let mismatched = 0;
  let pending = 0;
  for (const row of rows) {
    const instant = Date.parse(row.instant_utc);
    if (instant < fromMs || instant > toMs || !only(row)) {
      continue;
    }
    if (classified.mismatchFrom !== null && row.chain_number >= classified.mismatchFrom) {
      mismatched += 1;
    } else if (classified.pendingFrom !== null && row.chain_number >= classified.pendingFrom) {
      pending += 1;
    } else {
      matched += 1;
    }
  }
  const extra = classified.notRecorded ?? null;
  if (extra !== null && only(extra)) {
    // La fila que salió en la réplica dentro del período y el motor no guardó.
    mismatched += 1;
  }
  return { matched, mismatched, pending };
}

/** La réplica de una versión: su activación y su cadena, solo con datasets. */
export async function replayVersion(
  recorded: RecordedVersion,
  fromMs: number,
  toMs: number,
  deps: Omit<ReplayDeps, 'source'>,
): Promise<VersionReplay> {
  const id = recorded.strategy_version_id;
  const inPeriod = recorded.rows.filter((row) => {
    const instant = Date.parse(row.instant_utc);
    return instant >= fromMs && instant <= toMs;
  });
  const base = {
    api_actions: inPeriod.filter(isApiAction).length,
    strategy_version_id: id,
  };
  let lastInstantMs = Number.NEGATIVE_INFINITY;
  let retired = false;
  const finish = (
    status: VersionReplay['status'],
    reason: ReplayReason | null,
    classified: Classified,
  ): VersionReplay => ({
    ...base,
    covers_period:
      (status === 'matched' || status === 'mismatched') && (lastInstantMs > toMs || retired),
    reproduced_until_utc: Number.isFinite(lastInstantMs)
      ? new Date(lastInstantMs).toISOString()
      : null,
    decisions: counted(recorded.rows, fromMs, toMs, classified, (row) => 'decision' in row),
    divergence: classified.divergence,
    reason,
    rows: counted(recorded.rows, fromMs, toMs, classified, () => true),
    status,
  });
  const unavailable = (reason: ReplayReason) =>
    finish('unavailable', reason, { divergence: null, mismatchFrom: 0, pendingFrom: null });
  const pendingAll = () =>
    finish('pending', null, { divergence: null, mismatchFrom: null, pendingFrom: 0 });

  const first = recorded.rows[0];
  if (first === undefined || !('input' in first) || first.input !== 'activation') {
    return unavailable('activation_missing');
  }
  const activationRow = first;
  const state = recorded.activation;
  if (state === null || activationRow.log_position === null) {
    return unavailable('activation_state_missing');
  }
  const { context } = state;
  if (deriveStrategyVersionId(context.definition) !== id) {
    return unavailable('definition_mismatch');
  }
  const symbol = context.definition.market.symbol;
  const activationAt: LogPosition = activationRow.log_position;
  // Se comparan las filas registradas hasta la primera posterior al período: así una fila del
  // período que falta en lo registrado sale distinta, aunque sea la última.
  let compared = [...recorded.rows];

  const datasets = await deps.catalog.published([symbol, ...SHADOW_BATCH_SEQUENCES]);
  const log = new DatasetLog(datasets, deps.datasets, deps.capture);

  // Los registros de los lotes de la cadena, de los datasets de su segmento.
  const payloads = new Map<number, ShadowBatchRecord>();
  const problems = new Map<number, DivergenceReason>();
  let pendingFrom: number | null = null;
  for (const row of compared) {
    if (!('input' in row) || row.input !== 'batch_record') {
      continue;
    }
    const place = recorded.batchEvents.get(row.chain_number) ?? null;
    const sequence = row.record.sequence;
    if (place === null || !(SHADOW_BATCH_SEQUENCES as readonly string[]).includes(sequence)) {
      problems.set(row.chain_number, 'batch_record_position_missing');
      continue;
    }
    const records = await log.segmentRecords(
      sequence as ShadowBatchSequence,
      row.record.log_number,
      place.segment_index,
    );
    if (records === null) {
      pendingFrom = row.chain_number;
      break;
    }
    const found = records.find(
      (record) =>
        record.record_class === row.record.record_class &&
        batchRecordRef(record).record_sha256 === row.record.record_sha256,
    );
    if (found === undefined) {
      problems.set(row.chain_number, 'batch_record_not_in_dataset');
    } else if (Date.parse(batchReceivedAt(found)) > Date.parse(row.instant_utc)) {
      problems.set(row.chain_number, 'batch_record_after_instant');
    } else {
      payloads.set(row.chain_number, found);
    }
  }
  if (pendingFrom !== null) {
    const cut = pendingFrom;
    compared = compared.filter((row) => row.chain_number < cut);
  }

  const now = deps.now();
  const engine = new ShadowEngine();
  engine.follow(symbol);
  let lastApplied: LogPosition | null = null;
  // Tras la activación: si lo registrado se acabó, una fila nueva del período no la guardó el motor.
  let checking = false;
  let notRecorded: ShadowChainRow | null = null;
  const apply = (item: StreamItem): void => {
    if (item.kind === 'close') {
      engine.closeSegment(symbol, item.segment, now);
    } else {
      engine.applyEvent(symbol, item.read, item.profile, now);
      lastApplied = item.read;
      lastInstantMs = Math.max(lastInstantMs, eventInstantMs(item.event));
    }
    for (const row of engine.takeOutput().rows) {
      if (
        checking &&
        notRecorded === null &&
        pendingFrom === null &&
        row.strategy_version_id === id &&
        row.chain_number >= recorded.rows.length &&
        Date.parse(row.instant_utc) <= toMs
      ) {
        notRecorded = row;
      }
    }
  };
  try {
    const indicatorsFromMs = Date.parse(activationRow.start.indicators_from_utc);
    const start = await firstLog(log, symbol, indicatorsFromMs, activationAt.log_number);
    const schedules: ShadowBatchRecord[] = [];
    const quotes: ShadowBatchRecord[] = [];
    for (const sequence of SHADOW_BATCH_SEQUENCES) {
      const cursor = state.batches.get(sequence) ?? null;
      if (cursor !== null) {
        (sequence === 'lotes_horarios' ? schedules : quotes).push(
          ...(await warmupRecords(
            log,
            recorded,
            sequence,
            cursor,
            indicatorsFromMs - BATCH_MARGIN_MS,
          )),
        );
      }
    }
    // El motor, hasta la posición de la activación, como en vivo.
    for await (const item of log.stream(symbol, start, activationAt)) {
      apply(item);
    }
    const reachedPosition = lastApplied as LogPosition | null;
    pendingIf(
      reachedPosition === null ||
        after(activationAt, reachedPosition) ||
        after(reachedPosition, activationAt),
    );
    const reached = { value: false };
    const warmup = assembleWarmup(
      context.definition,
      schedules,
      quotes,
      warmupView(log, symbol, start, activationAt, reached),
    );
    const pending = engine.beginActivation(
      {
        api_recorded_at_utc: activationRow.api_recorded_at_utc,
        context,
        lifecycle_event_id: activationRow.lifecycle_event_id,
        prelude: warmup.prelude,
        start: activationRow.start,
      },
      warmup.recordsUntilMs,
    );
    try {
      for await (const item of warmup.items) {
        pending.add(item);
      }
    } catch (error) {
      engine.abandonActivation();
      throw error;
    }
    pendingIf(!reached.value);
    pending.finish(now);
    // Lo que sale de la activación, contra lo registrado.
    const activationRows = engine.takeOutput().rows;
    for (const [index, row] of activationRows.entries()) {
      const recordedRow = compared[index];
      if (recordedRow === undefined) {
        break;
      }
      if (recordedRow.row_sha256 !== row.row_sha256) {
        return finish('mismatched', null, {
          divergence: {
            chain_number: recordedRow.chain_number,
            reason: 'different_row',
            recorded_row_sha256: recordedRow.row_sha256,
            replayed_row_sha256: row.row_sha256,
          },
          mismatchFrom: recordedRow.chain_number,
          pendingFrom,
        });
      }
    }
    const rest = compared.slice(activationRows.length);
    const head = recorded.rows.at(-1);
    engine.beginRestart(
      new Map([
        [
          id,
          {
            head: {
              last_row_sha256: head?.row_sha256 ?? null,
              next_number: (head?.chain_number ?? -1) + 1,
            },
            payloads,
            rows: rest,
          },
        ],
      ]),
      now,
    );
    engine.takeOutput();
    checking = true;
    // Hasta pasar el período, salvo una fila distinta o, si algo espera su dataset, hasta que se
    // acaba lo registrado que se puede comparar.
    const done = (): boolean => {
      const status = engine.replayStatus(id);
      if (notRecorded !== null || (status?.divergence ?? null) !== null || status === null) {
        return true;
      }
      const remaining = status.remaining;
      if (remaining === null || remaining === 0) {
        return pendingFrom !== null || lastInstantMs > toMs;
      }
      const next = rest[rest.length - remaining];
      return lastInstantMs > toMs && next !== undefined && Date.parse(next.instant_utc) > toMs;
    };
    if (!done()) {
      try {
        for await (const item of log.stream(symbol, activationAt.log_number, null, activationAt)) {
          apply(item);
          if (done()) {
            break;
          }
        }
      } catch (error) {
        // Después de la activación, un hueco en los datasets de un log vencido para la réplica ahí:
        // lo anterior vale, y lo que sigue queda sin reproducir (`covers_period`). Un dataset de
        // otro perfil, o un log que no se deriva, deja la versión en `unavailable`.
        if (!(error instanceof WarmupError) || error.code !== 'warmup_unavailable') {
          throw error;
        }
      }
    }
    const lastRow = recorded.rows.at(-1);
    // La retirada cuenta si se volvió a aplicar: sin nada cortado por un registro sin publicar.
    retired =
      pendingFrom === null &&
      engine.replayStatus(id)?.remaining === 0 &&
      lastRow !== undefined &&
      'input' in lastRow &&
      lastRow.input === 'retirement';
    const status = engine.replayStatus(id);
    const divergence = status?.divergence ?? null;
    const extra = notRecorded as ShadowChainRow | null;
    if (divergence === null && extra !== null) {
      return finish('mismatched', null, {
        divergence: {
          chain_number: extra.chain_number,
          reason: 'not_recorded',
          recorded_row_sha256: null,
          replayed_row_sha256: extra.row_sha256,
        },
        mismatchFrom: extra.chain_number,
        notRecorded: extra,
        pendingFrom,
      });
    }
    if (divergence !== null) {
      const reason = problems.get(divergence.chain_number);
      return finish('mismatched', null, {
        divergence: {
          ...divergence,
          reason:
            reason ??
            (divergence.replayed_row_sha256 === null ? 'not_reproduced' : 'different_row'),
        },
        mismatchFrom: divergence.chain_number,
        pendingFrom,
      });
    }
    const remaining = status?.remaining ?? 0;
    if (remaining > 0) {
      const left = rest.slice(rest.length - remaining);
      // Una fila de omisiones se escribe con la entrada o la decisión que la cierra.
      const next = left.find((row) => !('decision' in row) || row.decision !== 'omitir');
      const appliedAt = lastApplied as LogPosition | null;
      const waits =
        next === undefined ||
        appliedAt === null ||
        (next.log_position !== null && after(next.log_position, appliedAt));
      const firstLeft = left[0];
      if (firstLeft !== undefined) {
        if (waits) {
          return finish(
            pendingFrom === null && compared.length === 0 ? 'pending' : 'matched',
            null,
            {
              divergence: null,
              mismatchFrom: null,
              pendingFrom: Math.min(
                firstLeft.chain_number,
                pendingFrom ?? Number.POSITIVE_INFINITY,
              ),
            },
          );
        }
        return finish('mismatched', null, {
          divergence: {
            chain_number: firstLeft.chain_number,
            reason: problems.get(firstLeft.chain_number) ?? 'not_reproduced',
            recorded_row_sha256: firstLeft.row_sha256,
            replayed_row_sha256: null,
          },
          mismatchFrom: firstLeft.chain_number,
          pendingFrom,
        });
      }
    }
    return finish('matched', null, { divergence: null, mismatchFrom: null, pendingFrom });
  } catch (error) {
    if (error instanceof Pending) {
      return pendingAll();
    }
    if (error instanceof WarmupError) {
      return unavailable(
        error.code === 'event_object_check_failed' ? 'warmup_unavailable' : error.code,
      );
    }
    throw error;
  }
}

function sum(items: readonly Counts[]): Counts {
  return items.reduce(
    (total, item) => ({
      matched: total.matched + item.matched,
      mismatched: total.mismatched + item.mismatched,
      pending: total.pending + item.pending,
    }),
    ZERO,
  );
}

/**
 * `decisions:replay` sobre un período: cada versión con filas en él, de una en una. `matched` si
 * ninguna fila comparada es distinta y ninguna versión queda sin poder armarse.
 */
export async function replayDecisions(
  period: { readonly fromUtc: string; readonly toUtc: string },
  deps: ReplayDeps,
): Promise<DecisionsReplayReport> {
  const fromMs = Date.parse(period.fromUtc);
  const toMs = Date.parse(period.toUtc);
  const versions: VersionReplay[] = [];
  for (const id of await deps.source.versionsIn(period.fromUtc, period.toUtc)) {
    versions.push(await replayVersion(await deps.source.recorded(id), fromMs, toMs, deps));
  }
  return {
    api_actions_checked_with: 'engine_rows',
    decisions: sum(versions.map((item) => item.decisions)),
    from_utc: period.fromUtc,
    covers_period: versions.every((item) => item.covers_period),
    rows: sum(versions.map((item) => item.rows)),
    status: versions.every((item) => item.status === 'matched' || item.status === 'pending')
      ? 'matched'
      : 'mismatched',
    to_utc: period.toUtc,
    versions,
  };
}
