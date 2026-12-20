import type { BacktestSpec } from '@buoh/contracts';

import { fail } from './errors.js';
import {
  readDatasetManifest,
  readDocument,
  readParts,
  type DatasetManifestRef,
  type ObjectReader,
} from './parts.js';

/**
 * Las comprobaciones de la serie de ADR-0024 §4 («Una serie continua»), con lo que la API no sabe
 * (contratos de dominio, «Mensajes de la API»): los datasets de cada secuencia, sus logs y sus
 * segmentos, su verificación y la unión de la historia descargada con la captura.
 */

/** La clase de los datos de una secuencia: ticks en vivo o de la historia, velas o registros. */
export type SequenceData = 'candles' | 'history_ticks' | 'live_ticks' | 'records';

/**
 * Las secuencias de buoh que puede usar un backtest, como `RESEARCH_SEQUENCES` de la API, con su
 * clase y, en las de ticks, su símbolo. Una secuencia nueva entra aquí con su PR.
 */
export const BACKTEST_SEQUENCES: Readonly<
  Record<string, { readonly data: SequenceData; readonly symbol: string | null }>
> = {
  R_100: { data: 'live_ticks', symbol: 'R_100' },
  frxXAUUSD: { data: 'live_ticks', symbol: 'frxXAUUSD' },
  lotes_cotizaciones: { data: 'records', symbol: null },
  lotes_historia_frxxauusd: { data: 'history_ticks', symbol: 'frxXAUUSD' },
  lotes_historia_horarios: { data: 'records', symbol: null },
  lotes_historia_horarios_b: { data: 'records', symbol: null },
  lotes_historia_r_100: { data: 'history_ticks', symbol: 'R_100' },
  lotes_historia_velas: { data: 'candles', symbol: null },
  lotes_horarios: { data: 'records', symbol: null },
  lotes_velas: { data: 'candles', symbol: null },
};

/** Las secuencias de registros que lleva toda serie (ADR-0024 §4). */
const RECORD_SEQUENCES = ['lotes_cotizaciones', 'lotes_horarios'] as const;
/** La historia de las velas, que llega hasta el primer día de `lotes_velas` (ADR-0021 §4). */
const CANDLE_HISTORY = 'lotes_historia_velas';

/**
 * Un dataset de la serie, con su lugar en `dataset_log_ranges` (su secuencia, su log y sus
 * segmentos), si su última verificación pasó en los dos modos (ADR-0020 §8) y su manifiesto. Lo da
 * quien lanza el backtest: la API, de `buoh_datasets`, o el motor, del registro de su búsqueda.
 */
export interface SeriesDataset {
  readonly dataset_id: string;
  readonly sequence: string;
  readonly log_number: number;
  readonly first_segment: number;
  readonly last_segment: number;
  readonly verified: boolean;
  readonly manifest: DatasetManifestRef;
}

/** Los datasets de un log de una secuencia, en su orden, desde su segmento 0. */
export interface SeriesLog {
  readonly log_number: number;
  readonly datasets: readonly SeriesDataset[];
}

/** Una secuencia de la serie, con su clase, su símbolo y sus logs. */
export interface SeriesSequence {
  readonly sequence: string;
  readonly data: SequenceData;
  readonly symbol: string | null;
  readonly logs: readonly SeriesLog[];
}

/** La serie de un backtest, con sus secuencias en el orden del `BacktestSpec`. */
export interface Series {
  readonly sequences: readonly SeriesSequence[];
}

function notContiguous(message: string, details: Readonly<Record<string, string | number>>): never {
  fail('series_not_contiguous', message, details);
}

/** Los logs de una secuencia: cada uno desde su segmento 0, seguidos y sin repetir ninguno. */
function logsOf(sequence: string, datasets: readonly SeriesDataset[]): SeriesLog[] {
  const logs: { log_number: number; datasets: SeriesDataset[] }[] = [];
  let previous: SeriesDataset | null = null;
  for (const dataset of datasets) {
    const details = { dataset_id: dataset.dataset_id, sequence };
    if (!dataset.verified) {
      fail('dataset_not_verified', 'Un dataset no está verificado en los dos modos.', details);
    }
    if (
      !Number.isSafeInteger(dataset.log_number) ||
      dataset.log_number < 1 ||
      !Number.isSafeInteger(dataset.first_segment) ||
      dataset.first_segment < 0 ||
      !Number.isSafeInteger(dataset.last_segment) ||
      dataset.last_segment < dataset.first_segment
    ) {
      notContiguous('El lugar de un dataset en su log no es válido.', details);
    }
    const sameLog =
      previous !== null &&
      dataset.log_number === previous.log_number &&
      dataset.first_segment === previous.last_segment + 1;
    const nextLog =
      dataset.first_segment === 0 &&
      (previous === null || dataset.log_number === previous.log_number + 1);
    if (!sameLog && !nextLog) {
      notContiguous(
        'Un dataset no sigue al anterior: su log no empieza en el segmento 0 o le falta un tramo.',
        details,
      );
    }
    if (nextLog) {
      logs.push({ datasets: [dataset], log_number: dataset.log_number });
    } else {
      logs.at(-1)?.datasets.push(dataset);
    }
    previous = dataset;
  }
  return logs;
}

/**
 * La forma de la serie, sin leer nada: cada secuencia del `BacktestSpec` es de buoh y cada uno de
 * sus datasets es de ella, está verificado en los dos modos (`dataset_not_verified`) y sigue al
 * anterior, en su log desde el segmento 0 o en el log siguiente; las de registros empiezan en su
 * log 1, para cubrir la serie desde su principio; la serie tiene datos de una sola clase y de un
 * solo símbolo, con las cotizaciones y los horarios; y, si une la historia con lo de después, lo de
 * después empieza en su log 1. Lo demás es `series_not_contiguous`.
 */
export function seriesLayout(
  series: BacktestSpec['series'],
  datasets: readonly SeriesDataset[],
): Series {
  const byId = new Map<string, SeriesDataset>();
  for (const dataset of datasets) {
    if (byId.has(dataset.dataset_id)) {
      notContiguous('Un dataset aparece dos veces.', { dataset_id: dataset.dataset_id });
    }
    byId.set(dataset.dataset_id, dataset);
  }
  const sequences = series.map(({ sequence, dataset_ids }) => {
    const known = BACKTEST_SEQUENCES[sequence];
    if (known === undefined) {
      notContiguous('La secuencia no es de buoh.', { sequence });
    }
    const own = dataset_ids.map((id) => {
      const dataset = byId.get(id);
      if (dataset?.sequence !== sequence) {
        notContiguous('Un dataset no es de su secuencia.', { dataset_id: id, sequence });
      }
      return dataset;
    });
    const logs = logsOf(sequence, own);
    if (known.data === 'records' && logs[0]?.log_number !== 1) {
      notContiguous('Los registros de los lotes no empiezan en su log 1.', { sequence });
    }
    return { data: known.data, logs, sequence, symbol: known.symbol };
  });

  const data = sequences.filter((item) => item.data !== 'records');
  // Las velas no tienen símbolo en la tabla: con ticks, la serie tendría dos.
  const symbols = new Set(data.map((item) => item.symbol));
  if (
    data.length === 0 ||
    symbols.size !== 1 ||
    RECORD_SEQUENCES.some((name) => !sequences.some((item) => item.sequence === name))
  ) {
    notContiguous(
      'La serie no tiene datos de una sola clase y un solo símbolo, con las cotizaciones y los horarios.',
      { sequences: sequences.map((item) => item.sequence).join(',') },
    );
  }
  const history = data.find(
    (item) => item.data === 'history_ticks' || item.sequence === CANDLE_HISTORY,
  );
  const after = data.find((item) => item !== history);
  if (history !== undefined && after !== undefined && after.logs[0]?.log_number !== 1) {
    notContiguous('Lo que sigue a la historia no empieza en su log 1.', {
      sequence: after.sequence,
    });
  }
  return { sequences };
}

/** Lo que necesita el backtest del perfil de una historia de ticks (ADR-0021 §4). */
interface HistoryProfile {
  readonly end_epoch: number;
  readonly maximum_tick_gap_ms: number;
  readonly symbol: string;
}

function historyProfileOf(bytes: Uint8Array, datasetId: string): HistoryProfile {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    value = null;
  }
  const profile = (typeof value === 'object' && value !== null ? value : {}) as Record<
    string,
    unknown
  >;
  const { end_epoch: end, maximum_tick_gap_ms: gap, symbol } = profile;
  if (
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(gap) ||
    (gap as number) <= 0 ||
    typeof symbol !== 'string'
  ) {
    notContiguous('El perfil de la historia no dice hasta dónde llega.', { dataset_id: datasetId });
  }
  return { end_epoch: end as number, maximum_tick_gap_ms: gap as number, symbol };
}

const SECOND_MS = 1000;

/**
 * La historia descargada llega hasta el primer tick en vivo (ADR-0021 §4), que la API no puede
 * comprobar: el primer tick del log 1 en vivo es de su símbolo y del segundo siguiente a
 * `end_epoch`, el último de su perfil, la historia no tiene ticks después y su último dataset llega
 * a `end_epoch`. Llega si un `tick_gap` de su símbolo termina en `end_epoch` o si, desde su último
 * tick, quedan menos segundos sin ticks que su umbral: así no le falta una cola publicada después, que el anfitrión no vería como un intervalo
 * sin datos registrados (precisión del PR 4a de ADR-0024 §12, «La historia y la captura»).
 */
async function checkHistoryJoin(
  reader: ObjectReader,
  history: SeriesDataset,
  live: SeriesDataset,
): Promise<void> {
  const historyManifest = await readDatasetManifest(reader, history);
  const profile = historyProfileOf(
    await readDocument(reader, historyManifest, 'quality_profile'),
    history.dataset_id,
  );
  const liveManifest = await readDatasetManifest(reader, live);
  const firstLive = liveManifest.manifest_core.event_time_from_utc;
  if (
    !liveManifest.manifest_core.symbols.includes(profile.symbol) ||
    firstLive === null ||
    Math.floor(Date.parse(firstLive) / SECOND_MS) !== profile.end_epoch + 1
  ) {
    notContiguous('La historia no termina en el segundo anterior al primer tick en vivo.', {
      dataset_id: live.dataset_id,
    });
  }
  const lastTick = historyManifest.manifest_core.event_time_to_utc;
  const lastSecond = lastTick === null ? null : Math.floor(Date.parse(lastTick) / SECOND_MS);
  if (lastSecond !== null && lastSecond > profile.end_epoch) {
    notContiguous('La historia tiene ticks después de su final.', {
      dataset_id: history.dataset_id,
    });
  }
  if (
    lastSecond !== null &&
    profile.end_epoch - lastSecond < profile.maximum_tick_gap_ms / SECOND_MS
  ) {
    return;
  }
  const end = profile.end_epoch * SECOND_MS;
  for await (const part of readParts(reader, historyManifest, 'quality_incidents')) {
    if (
      part.records.some(
        (incident) =>
          incident.incident_type === 'tick_gap' &&
          incident.symbol === profile.symbol &&
          Date.parse(incident.evidence.to_event_time_utc) === end,
      )
    ) {
      return;
    }
  }
  notContiguous('La historia publicada no llega hasta el primer tick en vivo.', {
    dataset_id: history.dataset_id,
  });
}

/**
 * La serie de un backtest, comprobada: su forma (`seriesLayout`) y, si une la historia de ticks con
 * la captura, que la historia llega hasta el primer tick en vivo. Si a un log le quedaron segmentos
 * sin publicar antes del siguiente, los datos publicados no lo dicen; la vista marca el primer tick
 * de cada log con `after_unrecorded` (ADR-0024 §2), así que ese tramo es un intervalo sin datos
 * registrados más (precisión del PR 4b de ADR-0024 §12).
 */
export async function checkSeries(
  reader: ObjectReader,
  series: BacktestSpec['series'],
  datasets: readonly SeriesDataset[],
): Promise<Series> {
  const layout = seriesLayout(series, datasets);
  const history = layout.sequences.find((item) => item.data === 'history_ticks');
  const live = layout.sequences.find((item) => item.data === 'live_ticks');
  const last = history?.logs.at(-1)?.datasets.at(-1);
  const first = live?.logs[0]?.datasets[0];
  if (last !== undefined && first !== undefined) {
    await checkHistoryJoin(reader, last, first);
  }
  return layout;
}
