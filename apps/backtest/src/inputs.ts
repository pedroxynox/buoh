import {
  isBatchManifestCore,
  type ContractOffer,
  type ContractQuote,
  type DataQualityIncident,
  type DatasetManifest,
  type DataViewEvent,
  type SourceEvent,
  type StrategyDefinition,
  type TradingSession,
} from '@buoh/contracts';
import type { DataView } from '@buoh/domain';
import {
  createHostPrelude,
  type EvaluatorProfile,
  type HostInput,
  type HostPlace,
  type HostPrelude,
} from '@buoh/strategy-sdk';

import { BacktestError, fail, type BacktestErrorCode } from './errors.js';
import {
  readDatasetManifest,
  readParts,
  type ObjectReader,
  type ReadableRole,
  type RoleRecords,
} from './parts.js';
import type { Series, SeriesDataset, SeriesSequence } from './series.js';
import { openLiveDataset, viewOf } from './view.js';

/**
 * Los registros de la serie como entradas del anfitrión (`HostInput`; ADR-0024 §3 y §4, con la
 * precisión del PR 4a en §12), en tres fuentes, cada una en su orden:
 *
 * - **los datos:** la historia de ticks, con sus tramos sin datos (`tick_gap`), y después la vista de
 *   cada log de la captura (§2), desde su segmento 0; o las velas de 1 minuto, las de la historia y
 *   después las de `lotes_velas`;
 * - **los horarios y los contratos** (`TradingSession` y `ContractOffer`) de todos los datasets de
 *   los lotes de la serie, en el orden de sus registros: su recepción, su observación y su símbolo;
 * - **las cotizaciones y los rechazos** (`ContractQuote` y las incidencias `contract_rejected`) de
 *   `lotes_cotizaciones`, por su recepción.
 *
 * Antes de empezar, un recorrido previo (`readSeriesPrelude`) lee los manifiestos y las incidencias
 * de cada dataset, los horarios y los contratos, que son pocos y se quedan en memoria, y las
 * cotizaciones hasta la primera del contrato de cada backtest, para lo que se aplica hacia atrás.
 */

const QUOTES_SEQUENCE = 'lotes_cotizaciones';
const CANDLE_HISTORY = 'lotes_historia_velas';
const MINUTE_MS = 60_000;

/** Lo que el backtest guarda de cada dataset en el recorrido previo: poco, nunca su manifiesto. */
export interface DatasetSummary {
  readonly profile: EvaluatorProfile;
  readonly symbols: readonly string[];
  /** La primera y la última hora de la fuente de sus ticks, o la apertura de sus velas. */
  readonly dataFromMs: number | null;
  readonly dataToMs: number | null;
}

export interface SeriesPrelude {
  readonly summaries: ReadonlyMap<string, DatasetSummary>;
  /** Los horarios y los contratos de la serie, en su orden. */
  readonly records: readonly HostInput[];
  /** Los tramos sin ticks de cada dataset de la historia, por su fin. */
  readonly gaps: ReadonlyMap<string, readonly Unrecorded[]>;
  /** Los rechazos de cada dataset de las cotizaciones, por su recepción. */
  readonly rejections: ReadonlyMap<string, readonly Rejection[]>;
  /** Las incidencias de los datasets de la serie, por tipo (§10). */
  readonly incidents: ReadonlyMap<string, number>;
  /** Lo que se aplica hacia atrás o desde las 00:00 en cada backtest, en su orden (§4). */
  readonly preludes: readonly HostPrelude[];
  /** El fallo de los datos al buscar la primera cotización de cada backtest, o `null`. */
  readonly failures: readonly (BacktestErrorCode | null)[];
}

type Unrecorded = Extract<HostInput, { kind: 'unrecorded' }>;
type Rejection = Extract<HostInput, { kind: 'rejection' }>;

const profileOf = (manifest: DatasetManifest): EvaluatorProfile => ({
  id: manifest.manifest_core.quality_profile_id,
  sha256: manifest.manifest_core.quality_profile_sha256,
});

const placeOf = (dataset: SeriesDataset, observationId: string): HostPlace => ({
  logNumber: dataset.log_number,
  observationId,
  sequence: dataset.sequence,
});

/** Cada dataset de una secuencia, en su orden. */
function* datasetsOf(sequence: SeriesSequence): Generator<SeriesDataset> {
  for (const log of sequence.logs) {
    yield* log.datasets;
  }
}

/** Si el rol tiene algún registro: los vacíos no se leen, porque no dan nada. */
function hasRecords(manifest: DatasetManifest, role: ReadableRole): boolean {
  return manifest.manifest_core.logical_artifacts.some(
    (artifact) => artifact.role === role && artifact.record_count > 0,
  );
}

async function* records<R extends ReadableRole>(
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

function sessionInput(session: TradingSession): HostInput {
  return {
    date: session.trading_date,
    intervals: session.intervals.map((interval) => ({
      fromMs: Date.parse(interval.opens_at_utc),
      toMs: Date.parse(interval.closes_at_utc),
    })),
    kind: 'session',
    receivedAtMs: Date.parse(session.received_at_utc),
    symbol: session.symbol,
  };
}

function offerInput(offer: ContractOffer): HostInput {
  return {
    kind: 'offer',
    offers: offer.offers,
    receivedAtMs: Date.parse(offer.received_at_utc),
    symbol: offer.symbol,
  };
}

function quoteInput(
  quote: ContractQuote,
  dataset: SeriesDataset,
): Extract<HostInput, { kind: 'quote' }> {
  return {
    amount:
      quote.contract_category === 'multiplier' ? quote.commission_decimal : quote.payout_decimal,
    contract:
      quote.contract_category === 'multiplier'
        ? {
            category: 'multiplier',
            contractType: quote.contract_type,
            multiplier: quote.multiplier_decimal,
          }
        : {
            category: 'callput',
            contractType: quote.contract_type,
            duration: {
              duration: quote.duration.duration,
              durationUnit: quote.duration.duration_unit,
            },
          },
    kind: 'quote',
    place: placeOf(dataset, quote.observation_id),
    receivedAtMs: Date.parse(quote.received_at_utc),
    stake: quote.stake_decimal,
    symbol: quote.symbol,
  };
}

/** Una incidencia de los lotes que el anfitrión usa: un tramo sin ticks o un rechazo (§4). */
function incidentInput(incident: DataQualityIncident): Unrecorded | Rejection | null {
  if (incident.incident_type === 'tick_gap') {
    return {
      fromMs: Date.parse(incident.evidence.from_event_time_utc),
      kind: 'unrecorded',
      symbol: incident.symbol,
      toMs: Date.parse(incident.evidence.to_event_time_utc),
    };
  }
  if (incident.incident_type === 'contract_rejected') {
    return {
      contractType: incident.evidence.contract_type,
      kind: 'rejection',
      multiplier: incident.evidence.multiplier_decimal,
      receivedAtMs: Date.parse(incident.observed_at_utc),
      symbol: incident.symbol,
    };
  }
  return null;
}

type RecordKey = Pick<TradingSession, 'observation_id' | 'received_at_utc' | 'symbol'>;

/** El orden de los registros de los lotes (`compareBatchRecords`). */
function compareRecords(left: RecordKey, right: RecordKey): number {
  for (const key of ['received_at_utc', 'observation_id', 'symbol'] as const) {
    if (left[key] !== right[key]) {
      return left[key] < right[key] ? -1 : 1;
    }
  }
  return 0;
}

/**
 * El recorrido previo: el manifiesto de cada dataset, con su perfil y sus horas; sus incidencias,
 * contadas por tipo, con los tramos sin ticks de la historia y los rechazos de las cotizaciones;
 * los horarios y los contratos; y las cotizaciones, hasta la primera del contrato de cada backtest.
 */
export async function readSeriesPrelude(
  reader: ObjectReader,
  series: Series,
  definitions: readonly StrategyDefinition[],
): Promise<SeriesPrelude> {
  const summaries = new Map<string, DatasetSummary>();
  const incidents = new Map<string, number>();
  const gaps = new Map<string, Unrecorded[]>();
  const rejections = new Map<string, Rejection[]>();
  const batchRecords: { key: RecordKey; input: HostInput }[] = [];

  for (const sequence of series.sequences) {
    for (const dataset of datasetsOf(sequence)) {
      const manifest = await readDatasetManifest(reader, dataset);
      const core = manifest.manifest_core;
      const batch = isBatchManifestCore(core);
      const candles = sequence.data === 'candles';
      const from =
        (candles && batch ? core.candle_time_from_utc : core.event_time_from_utc) ?? null;
      const to = (candles && batch ? core.candle_time_to_utc : core.event_time_to_utc) ?? null;
      summaries.set(dataset.dataset_id, {
        dataFromMs: from === null ? null : Date.parse(from),
        dataToMs: to === null ? null : Date.parse(to),
        profile: profileOf(manifest),
        symbols: core.symbols,
      });
      const unrecorded: Unrecorded[] = [];
      const rejected: Rejection[] = [];
      for await (const incident of records(reader, manifest, 'quality_incidents')) {
        incidents.set(incident.incident_type, (incidents.get(incident.incident_type) ?? 0) + 1);
        const input = batch ? incidentInput(incident) : null;
        if (input?.kind === 'unrecorded' && sequence.data === 'history_ticks') {
          unrecorded.push(input);
        } else if (input?.kind === 'rejection' && sequence.sequence === QUOTES_SEQUENCE) {
          rejected.push(input);
        }
      }
      if (unrecorded.length > 0) {
        gaps.set(
          dataset.dataset_id,
          unrecorded.sort((left, right) => left.toMs - right.toMs),
        );
      }
      if (rejected.length > 0) {
        rejections.set(
          dataset.dataset_id,
          rejected.sort((left, right) => left.receivedAtMs - right.receivedAtMs),
        );
      }
      if (!batch) {
        continue;
      }
      for await (const record of records(reader, manifest, 'trading_sessions')) {
        const session = record;
        batchRecords.push({ input: sessionInput(session), key: session });
      }
      for await (const record of records(reader, manifest, 'contract_offers')) {
        const offer = record;
        batchRecords.push({ input: offerInput(offer), key: offer });
      }
    }
  }
  const ordered = batchRecords
    .sort((left, right) => compareRecords(left.key, right.key))
    .map((item) => item.input);

  const builders = definitions.map((definition) => createHostPrelude(definition));
  for (const input of ordered) {
    for (const builder of builders) {
      builder.add(input);
    }
  }
  // Las cotizaciones, hasta la primera del contrato de cada backtest. Lo que se lee aquí depende
  // de los demás backtests del recorrido, así que un fallo de los datos solo cuenta para los que
  // todavía la buscaban: el mismo resultado que si cada uno corriera solo (§1).
  const failures: (BacktestErrorCode | null)[] = builders.map(() => null);
  const quotes = series.sequences.find((item) => item.sequence === QUOTES_SEQUENCE);
  const searching = () =>
    builders.some((builder, index) => !builder.quoteKnown() && failures[index] === null);
  try {
    for (const dataset of quotes === undefined ? [] : datasetsOf(quotes)) {
      if (!searching()) {
        break;
      }
      for await (const input of quoteInputs(reader, dataset, rejections.get(dataset.dataset_id))) {
        for (const builder of builders) {
          if (!builder.quoteKnown()) {
            builder.add(input);
          }
        }
        if (!searching()) {
          break;
        }
      }
    }
  } catch (error) {
    if (!(error instanceof BacktestError)) {
      throw error;
    }
    builders.forEach((builder, index) => {
      if (!builder.quoteKnown()) {
        failures[index] = error.code;
      }
    });
  }
  return {
    gaps,
    incidents,
    failures,
    preludes: builders.map((builder) => builder.finish()),
    records: ordered,
    rejections,
    summaries,
  };
}

/** Las cotizaciones de un dataset de `lotes_cotizaciones`, con sus rechazos, por su recepción. */
async function* quoteInputs(
  reader: ObjectReader,
  dataset: SeriesDataset,
  rejected: readonly Rejection[] = [],
): AsyncGenerator<HostInput> {
  const manifest = await readDatasetManifest(reader, dataset);
  let index = 0;
  for await (const record of records(reader, manifest, 'contract_quotes')) {
    const input = quoteInput(record, dataset);
    // Con la misma recepción, la cotización va antes (precisión del PR 4c de ADR-0024 §12).
    for (
      let next = rejected[index];
      next !== undefined && next.receivedAtMs < input.receivedAtMs;
    ) {
      yield next;
      index += 1;
      next = rejected[index];
    }
    yield input;
  }
  yield* rejected.slice(index);
}

/** La fuente de las cotizaciones y los rechazos. */
export async function* quoteSource(
  reader: ObjectReader,
  series: Series,
  prelude: SeriesPrelude,
): AsyncGenerator<HostInput> {
  const quotes = series.sequences.find((item) => item.sequence === QUOTES_SEQUENCE);
  if (quotes === undefined) {
    return;
  }
  for (const dataset of datasetsOf(quotes)) {
    yield* quoteInputs(reader, dataset, prelude.rejections.get(dataset.dataset_id));
  }
}

/** La fuente de los horarios y los contratos, que ya están en memoria. */
export async function* recordSource(prelude: SeriesPrelude): AsyncGenerator<HostInput> {
  await Promise.resolve();
  yield* prelude.records;
}

/** Los ticks de un dataset de la historia, con sus tramos sin datos por la hora de su fin. */
async function* historyInputs(
  reader: ObjectReader,
  dataset: SeriesDataset,
  prelude: SeriesPrelude,
): AsyncGenerator<HostInput> {
  const manifest = await readDatasetManifest(reader, dataset);
  const profile = profileOf(manifest);
  const ticks = async function* (): AsyncGenerator<Extract<HostInput, { kind: 'history_tick' }>> {
    for await (const record of records(reader, manifest, 'normalized_ticks')) {
      const tick = record;
      yield {
        kind: 'history_tick',
        place: placeOf(dataset, tick.observation_id),
        price: tick.quote_decimal,
        profile,
        sourceTimeMs: Date.parse(tick.event_time_utc),
        symbol: tick.symbol,
      };
    }
  };
  const gaps = prelude.gaps.get(dataset.dataset_id) ?? [];
  let index = 0;
  for await (const tick of ticks()) {
    // Un tramo sin ticks llega en su último segundo, antes del tick que lo sigue.
    for (let gap = gaps[index]; gap !== undefined && gap.toMs < tick.sourceTimeMs;) {
      yield gap;
      index += 1;
      gap = gaps[index];
    }
    yield tick;
  }
  yield* gaps.slice(index);
}

/** Las velas de 1 minuto de un dataset de velas. */
async function* candleInputs(
  reader: ObjectReader,
  dataset: SeriesDataset,
): AsyncGenerator<HostInput> {
  const manifest = await readDatasetManifest(reader, dataset);
  const profile = profileOf(manifest);
  for await (const record of records(reader, manifest, 'market_candles')) {
    const candle = record;
    yield {
      close: candle.close_decimal,
      high: candle.high_decimal,
      history: dataset.sequence === CANDLE_HISTORY,
      kind: 'deriv_candle',
      low: candle.low_decimal,
      open: candle.open_decimal,
      place: placeOf(dataset, candle.observation_id),
      profile,
      startMs: Date.parse(candle.open_time_utc),
      symbol: candle.symbol,
    };
  }
}

/** Un evento de la vista como entrada del anfitrión. */
function viewInput(
  event: DataViewEvent,
  dataset: SeriesDataset,
  profile: EvaluatorProfile,
): HostInput {
  const instantMs = Date.parse(event.instant_utc);
  if (event.kind === 'health') {
    return {
      health: {
        failure: null,
        openConditionTypes: event.report.open_condition_types,
        pendingContinuity: event.pending_continuity_symbols.length > 0,
        serviceHealth: event.report.service_health,
      },
      instantMs,
      kind: 'health',
    };
  }
  return {
    afterUnrecorded: event.quality_flags.includes('after_unrecorded'),
    instantMs,
    kind: 'view_tick',
    origin: event.origin === 'history_recovery' ? 'history_recovery' : 'stream',
    place: placeOf(dataset, event.observation_id),
    price: event.quote_decimal,
    profile,
    sourceTimeMs: Date.parse(event.event_time_utc),
    symbol: event.symbol,
  };
}

/** El instante de un source event: la recepción de su frame o su ocurrencia (§3). */
function eventInstant(event: SourceEvent): string {
  return event.kind === 'raw_source_frame' ? event.received_at_utc : event.occurred_at_utc;
}

interface EndedLog {
  readonly view: DataView;
  readonly dataset: SeriesDataset;
  readonly profile: EvaluatorProfile;
}

/**
 * La vista de cada log de una secuencia de la captura, desde su segmento 0, a través de sus
 * datasets (como `writeDatasetView`). Al empezar el log siguiente, la vista del anterior da lo que
 * retenía con el instante de su primer evento (§2), con el lugar y el perfil de su último dataset;
 * el último log de la serie termina sin ese final, porque nada dice que terminó.
 */
async function* liveInputs(
  reader: ObjectReader,
  sequence: SeriesSequence,
): AsyncGenerator<HostInput> {
  let ended: EndedLog | null = null;
  for (const log of sequence.logs) {
    let view: DataView | null = null;
    let logProfile: string | null = null;
    let last: EndedLog | null = null;
    for (const dataset of log.datasets) {
      const details = { dataset_id: dataset.dataset_id };
      const { manifest, profile } = await openLiveDataset(reader, dataset, null);
      const key = `${profile.quality_profile_sha256}:${profile.source_schema_sha256}`;
      if (logProfile !== null && logProfile !== key) {
        fail('log_not_derivable', 'El dataset no tiene el perfil de su log.', details);
      }
      logProfile = key;
      view ??= viewOf(profile, undefined);
      const evaluatorProfile = profileOf(manifest);
      for await (const part of readParts(reader, manifest, 'source_events')) {
        // El segmento del log: el primero del dataset más el índice de su parte (ADR-0024 §2).
        const place = {
          dataset_id: dataset.dataset_id,
          segment_index: dataset.first_segment + part.segment_index,
        };
        for (const event of part.records) {
          if (ended !== null) {
            let retained: DataViewEvent[];
            try {
              retained = ended.view.finish(eventInstant(event));
            } catch (error) {
              fail(
                'log_not_derivable',
                'El log ya terminó.',
                { dataset_id: ended.dataset.dataset_id },
                error,
              );
            }
            for (const tick of retained) {
              yield viewInput(tick, ended.dataset, ended.profile);
            }
            ended = null;
          }
          let events: DataViewEvent[];
          try {
            events = view.apply(event, place);
          } catch (error) {
            fail('log_not_derivable', 'El log no se deriva.', details, error);
          }
          for (const item of events) {
            yield viewInput(item, dataset, evaluatorProfile);
          }
        }
      }
      last = { dataset, profile: evaluatorProfile, view };
    }
    ended = last;
  }
}

/** La fuente de los datos de la serie (§4): la historia y después la captura, o las velas. */
export async function* dataSource(
  reader: ObjectReader,
  series: Series,
  prelude: SeriesPrelude,
): AsyncGenerator<HostInput> {
  const history = series.sequences.filter((item) => item.data === 'history_ticks');
  const live = series.sequences.filter((item) => item.data === 'live_ticks');
  const candles = series.sequences
    .filter((item) => item.data === 'candles')
    // La historia de las velas llega hasta el primer día de `lotes_velas` (ADR-0021 §4).
    .sort((left, right) =>
      left.sequence === CANDLE_HISTORY ? -1 : right.sequence === CANDLE_HISTORY ? 1 : 0,
    );
  for (const sequence of history) {
    for (const dataset of datasetsOf(sequence)) {
      yield* historyInputs(reader, dataset, prelude);
    }
  }
  for (const sequence of live) {
    yield* liveInputs(reader, sequence);
  }
  for (const sequence of candles) {
    for (const dataset of datasetsOf(sequence)) {
      yield* candleInputs(reader, dataset);
    }
  }
}

/** El fin de la última vela o la hora del último tick más 1 ms: hasta dónde llegan los datos. */
export function dataCoverage(
  series: Series,
  prelude: SeriesPrelude,
): { readonly fromMs: number; readonly toMs: number } | null {
  let fromMs: number | null = null;
  let toMs: number | null = null;
  for (const sequence of series.sequences) {
    if (sequence.data === 'records') {
      continue;
    }
    const tail = sequence.data === 'candles' ? MINUTE_MS : 1;
    for (const dataset of datasetsOf(sequence)) {
      const summary = prelude.summaries.get(dataset.dataset_id);
      if (summary?.dataFromMs == null || summary.dataToMs === null) {
        continue;
      }
      fromMs = fromMs === null ? summary.dataFromMs : Math.min(fromMs, summary.dataFromMs);
      const end = summary.dataToMs + tail;
      toMs = toMs === null ? end : Math.max(toMs, end);
    }
  }
  return fromMs === null || toMs === null ? null : { fromMs, toMs };
}
