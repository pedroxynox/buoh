import {
  RESEARCH_DATASET_SET_MAX,
  type LaboratoryEngine,
  type ResearchDatasetCoverage,
  type ResearchDatasetManifest,
  type ResearchDatasetSet,
  type ResearchDatasets,
  type ResearchSearchRejection,
  type ResearchSearchSpec,
  type ResearchSequenceData,
} from '@buoh/contracts';

/**
 * Qué datasets puede usar el motor de investigación y cuáles registra la API para una búsqueda
 * (ADR-0023 §4 y §6; ADR-0024 §4). Son funciones puras sobre los datasets publicados del entorno de
 * la API, que lee `datasets-reader.ts` de `buoh_datasets`.
 */

/**
 * Las secuencias de buoh que puede usar una búsqueda (ADR-0021 §1, `LOG_SEQUENCES`), con la clase
 * de sus datos y, en las de ticks, su símbolo. Las velas son de los siete mercados, en las mismas
 * secuencias. Una secuencia nueva entra aquí con su PR.
 */
export const RESEARCH_SEQUENCES: Readonly<
  Record<string, { readonly data: ResearchSequenceData; readonly symbol: string | null }>
> = {
  R_100: { data: 'ticks', symbol: 'R_100' },
  frxXAUUSD: { data: 'ticks', symbol: 'frxXAUUSD' },
  lotes_cotizaciones: { data: 'records', symbol: null },
  lotes_historia_frxxauusd: { data: 'ticks', symbol: 'frxXAUUSD' },
  lotes_historia_horarios: { data: 'records', symbol: null },
  lotes_historia_horarios_b: { data: 'records', symbol: null },
  lotes_historia_r_100: { data: 'ticks', symbol: 'R_100' },
  lotes_historia_velas: { data: 'candles', symbol: null },
  lotes_horarios: { data: 'records', symbol: null },
  lotes_velas: { data: 'candles', symbol: null },
};

/** Un dataset publicado del entorno de la API, con su publicación activa. */
export interface ResearchStoredDataset {
  readonly dataset_id: string;
  readonly sequence: string;
  readonly log: number;
  readonly first_segment: number;
  readonly last_segment: number;
  readonly published_at_utc: string;
  /** Si su última verificación pasó en los dos modos de `data:replay` (ADR-0020 §8). */
  readonly verified: boolean;
  /** El primer y el último instante de sus ticks (`event_time_*`), o `null` sin ticks. */
  readonly ticks: { readonly from_utc: string; readonly to_utc: string } | null;
  /**
   * El instante de su primera y su última vela, su fin: la apertura que guarda `candle_time_*` y un
   * minuto (ADR-0024 §4); `null` sin velas.
   */
  readonly candles: { readonly from_utc: string; readonly to_utc: string } | null;
  readonly manifest: ResearchDatasetManifest;
}

/** Un tramo de una secuencia: datasets verificados seguidos desde el segmento 0 de su primer log. */
interface Interval {
  readonly datasets: ResearchStoredDataset[];
}

/** El tramo de tiempo de un dataset en la clase de datos de su secuencia, o `null`. */
function spanOf(
  dataset: ResearchStoredDataset,
  data: ResearchSequenceData,
): { readonly from_utc: string; readonly to_utc: string } | null {
  return data === 'ticks' ? dataset.ticks : data === 'candles' ? dataset.candles : null;
}

/**
 * Los tramos de una secuencia, de sus datasets en el orden de su log y de sus segmentos. Un tramo
 * empieza en el segmento 0 de un log y sigue mientras cada dataset empieza en el segmento siguiente
 * al del anterior, en el mismo log o, desde el 0, en el log siguiente. Un dataset sin verificar en
 * los dos modos lo corta y deja fuera el resto de su log, porque la vista de cada instante deriva el
 * log desde su segmento 0 (ADR-0024 §4); un log que falta, o un dataset que no sigue al anterior,
 * también lo cortan.
 */
function intervalsOf(datasets: readonly ResearchStoredDataset[]): Interval[] {
  const intervals: Interval[] = [];
  let current: ResearchStoredDataset[] | null = null;
  let skippedLog: number | null = null;
  let previous: ResearchStoredDataset | null = null;
  const close = () => {
    if (current !== null) {
      intervals.push({ datasets: current });
      current = null;
    }
  };
  for (const dataset of datasets) {
    const follows =
      previous !== null &&
      ((dataset.log === previous.log && dataset.first_segment === previous.last_segment + 1) ||
        (dataset.log === previous.log + 1 && dataset.first_segment === 0));
    previous = dataset;
    if (!follows) {
      close();
    }
    if (dataset.log === skippedLog) {
      continue;
    }
    if (!dataset.verified) {
      close();
      skippedLog = dataset.log;
      continue;
    }
    if (current === null) {
      if (dataset.first_segment !== 0) {
        skippedLog = dataset.log;
        continue;
      }
      current = [];
    }
    current.push(dataset);
  }
  close();
  return intervals;
}

/** El primer y el último instante de los datos de unos datasets, o `null` si ninguno los tiene. */
function boundsOf(
  datasets: readonly ResearchStoredDataset[],
  data: ResearchSequenceData,
): { readonly from_utc: string; readonly to_utc: string } | null {
  const spans = datasets
    .map((dataset) => spanOf(dataset, data))
    .filter(
      (span): span is { readonly from_utc: string; readonly to_utc: string } => span !== null,
    );
  if (spans.length === 0) {
    return null;
  }
  let { from_utc: from, to_utc: to } = spans[0] ?? { from_utc: '', to_utc: '' };
  for (const span of spans) {
    from = span.from_utc < from ? span.from_utc : from;
    to = span.to_utc > to ? span.to_utc : to;
  }
  return { from_utc: from, to_utc: to };
}

/** Los datasets de cada secuencia, en el orden de su log y de sus segmentos. */
function bySequence(
  datasets: readonly ResearchStoredDataset[],
): Map<string, ResearchStoredDataset[]> {
  const groups = new Map<string, ResearchStoredDataset[]>();
  for (const dataset of datasets) {
    const group = groups.get(dataset.sequence) ?? [];
    group.push(dataset);
    groups.set(dataset.sequence, group);
  }
  for (const group of groups.values()) {
    group.sort((a, b) => a.log - b.log || a.first_segment - b.first_segment);
  }
  return groups;
}

/** Los tramos de los datasets de una secuencia, como los da `ResearchDatasets`. */
function intervalViews(
  datasets: readonly ResearchStoredDataset[],
  data: ResearchSequenceData,
): ResearchDatasets['sequences'][number]['intervals'] {
  return intervalsOf(datasets).map((interval) => {
    const logs = interval.datasets.map((dataset) => dataset.log);
    const bounds = boundsOf(interval.datasets, data);
    return {
      first_log: Math.min(...logs),
      last_log: Math.max(...logs),
      dataset_count: interval.datasets.length,
      from_utc: bounds?.from_utc ?? null,
      to_utc: bounds?.to_utc ?? null,
    };
  });
}

/**
 * La respuesta de `GET /api/v1/investigacion/datasets` (`ResearchDatasets`): los tramos de cada
 * secuencia de `RESEARCH_SEQUENCES` que tiene datasets, por su nombre.
 */
export function researchDatasetsOf(datasets: readonly ResearchStoredDataset[]): ResearchDatasets {
  const groups = bySequence(datasets);
  const names = [...groups.keys()]
    .filter((name) => RESEARCH_SEQUENCES[name] !== undefined)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    sequences: names.map((name) => {
      const { data } = RESEARCH_SEQUENCES[name] as { data: ResearchSequenceData };
      return {
        sequence: name,
        data,
        intervals: intervalViews(groups.get(name) ?? [], data),
      };
    }),
  };
}

/**
 * La respuesta de `GET /api/v2/investigacion/datasets` (`ResearchDatasetCoverage`; precisión del PR
 * de la agenda en ADR-0023 §14): la de `researchDatasetsOf` y, de cada secuencia, si su último
 * dataset publicado, en el orden de su log y de sus segmentos, está en un tramo, y cuándo se
 * publicó. Con ellos, el motor ve lo que piden `seriesJoins` (que la secuencia anterior de una
 * serie termine en su último dataset) y `recordsSelection` (que los registros vayan enteros en un
 * tramo y que el último se publicara en el final del período o después).
 */
export function researchDatasetCoverageOf(
  datasets: readonly ResearchStoredDataset[],
): ResearchDatasetCoverage {
  const groups = bySequence(datasets);
  return {
    sequences: researchDatasetsOf(datasets).sequences.map((item) => {
      // Solo están las secuencias con algún dataset publicado.
      const group = groups.get(item.sequence) ?? [];
      const last = group.at(-1);
      return {
        ...item,
        last_in_interval: last !== undefined && intervalsOf(group).at(-1)?.datasets.at(-1) === last,
        last_published_at_utc: last?.published_at_utc ?? '',
      };
    }),
  };
}

/**
 * Los datos que puede usar el motor, para el Laboratorio (`LaboratoryEngine.datasets`; ADR-0027 §1,
 * punto 10; PR 2b de su §9): de cada secuencia de `RESEARCH_SEQUENCES`, por su nombre y también sin
 * datasets, cuántos tiene publicados, el primer y el último instante de sus datos y sus tramos
 * verificados, los de `ResearchDatasets`: hasta dónde está verificada.
 */
export function laboratoryDatasetsOf(
  datasets: readonly ResearchStoredDataset[],
): Omit<NonNullable<LaboratoryEngine['datasets']>, 'read_at_utc'> {
  const groups = bySequence(datasets);
  const names = Object.keys(RESEARCH_SEQUENCES).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    sequences: names.map((name) => {
      const { data } = RESEARCH_SEQUENCES[name] as { data: ResearchSequenceData };
      const group = groups.get(name) ?? [];
      const bounds = boundsOf(group, data);
      return {
        sequence: name,
        data,
        dataset_count: group.length,
        from_utc: bounds?.from_utc ?? null,
        to_utc: bounds?.to_utc ?? null,
        intervals: intervalViews(group, data),
      };
    }),
  };
}

/** Por qué los datasets no dan la serie de una búsqueda, con el motivo de `search_rejected`. */
export class ResearchSearchRejectedError extends Error {
  readonly reason: ResearchSearchRejection;

  constructor(reason: ResearchSearchRejection) {
    super(`Los datasets no dan la serie de la búsqueda: ${reason}.`);
    this.name = 'ResearchSearchRejectedError';
    this.reason = reason;
  }
}

/**
 * Los datasets de una secuencia de ticks o de velas para el período `[from, to]`: los del único
 * tramo que lo toca, desde el segmento 0 del log donde empieza el período (el del último dataset que
 * empieza en él o antes; si no hay, el primer log del tramo) hasta el primero que llega a su final, o
 * hasta el final del tramo. Sin ningún tramo que lo toque, o con más de uno, que dejarían un hueco,
 * no cubre el período.
 */
function dataSelection(
  datasets: readonly ResearchStoredDataset[],
  data: ResearchSequenceData,
  from: string,
  to: string,
): ResearchStoredDataset[] {
  const touching = intervalsOf(datasets).filter((interval) => {
    const bounds = boundsOf(interval.datasets, data);
    return bounds !== null && bounds.to_utc >= from && bounds.from_utc <= to;
  });
  const interval = touching.length === 1 ? touching[0] : undefined;
  if (interval === undefined) {
    throw new ResearchSearchRejectedError('datasets_not_covered');
  }
  const items = interval.datasets;
  let startLog = Math.min(...items.map((dataset) => dataset.log));
  for (const dataset of items) {
    const span = spanOf(dataset, data);
    if (span !== null && span.from_utc <= from) {
      startLog = dataset.log;
    }
  }
  const start = items.findIndex((dataset) => dataset.log === startLog);
  let end = items.length - 1;
  for (const [index, dataset] of items.entries()) {
    const span = spanOf(dataset, data);
    if (index >= start && span !== null && span.to_utc >= to) {
      end = index;
      break;
    }
  }
  return items.slice(start, end + 1);
}

/**
 * Los datasets de una secuencia de registros de los lotes: todos los publicados, que tienen que ser
 * un solo tramo desde el segmento 0 de su log 1. La búsqueda necesita el registro que valía al
 * principio de su serie y, antes del paso de los lotes, el primero que se guardó (ADR-0024 §4). Sus
 * datasets no tienen instantes en `buoh_datasets`, así que la API no sabe qué registros caen en el
 * período, y la cola de un log detenido puede publicarse después que el log siguiente (runbook de
 * ingesta, «Logs detenidos»): con todos, no falta ninguno de antes del final. Uno sin verificar, o un
 * log que falta, en cualquier sitio de la secuencia, no la cubren. El último, en el orden del log,
 * tiene que haberse publicado en el final del período o después: uno publicado antes solo tiene
 * registros de antes, y la cola de un log detenido publicada tarde no dice nada de los siguientes.
 * Una historia de registros (`CLOSED_RECORD_SEQUENCES`) no recibe nada después de terminar, así que
 * no lo necesita: en su lugar, tiene que estar entera, con todos los datasets de su perfil.
 */
function recordsSelection(
  datasets: readonly ResearchStoredDataset[],
  to: string,
  closedCount: number | null,
): ResearchStoredDataset[] {
  const [first] = intervalsOf(datasets);
  if (
    first?.datasets.length !== datasets.length ||
    datasets[0]?.log !== 1 ||
    (closedCount === null
      ? (datasets.at(-1)?.published_at_utc ?? '') < to
      : datasets.length !== closedCount)
  ) {
    throw new ResearchSearchRejectedError('datasets_not_covered');
  }
  return [...datasets];
}

/** Las secuencias de registros que lleva toda serie: las cotizaciones y los horarios (ADR-0024 §4). */
const RECORD_SEQUENCES = ['lotes_cotizaciones', 'lotes_horarios'] as const;

/**
 * Las secuencias de registros que son una historia, pedida una vez y terminada, con cuántos datasets
 * tiene entera: la de los horarios que faltan (precisión del PR de los horarios que faltan de
 * ADR-0021 §9), un dataset por día del 2026-11-02 al 2026-11-26, y la del horario del 2026-07-14
 * (precisión del PR del horario del 2026-07-14), un dataset, que una serie puede llevar además de
 * las de `RECORD_SEQUENCES`. Con menos, como la de un comando que paró a medias, el conjunto de
 * una búsqueda quedaría fijado sin algunos horarios.
 */
const CLOSED_RECORD_SEQUENCES: ReadonlyMap<string, number> = new Map([
  ['lotes_historia_horarios', 25],
  ['lotes_historia_horarios_b', 1],
]);

/**
 * Si las secuencias de datos de una serie se siguen sin hueco, como la historia descargada y la
 * captura en vivo (ADR-0024 §4): en el orden de su primer instante, cada una termina en el último
 * dataset publicado de su secuencia, y la siguiente empieza en su log 1, desde el segmento 0, como
 * empieza siempre lo elegido de un log. La historia llega hasta el primer tick en vivo (ADR-0021 §4), así que un
 * dataset sin verificar o un log que falta en la unión dejaría un hueco. La API no sabe si la
 * historia está publicada entera hasta ese tick: lo vuelve a comprobar el backtest.
 */
function seriesJoins(
  names: readonly string[],
  groups: ReadonlyMap<string, readonly ResearchStoredDataset[]>,
  selected: ReadonlyMap<string, readonly ResearchStoredDataset[]>,
  data: ResearchSequenceData,
): boolean {
  const ordered = names
    .map((name) => ({
      group: groups.get(name) ?? [],
      chosen: selected.get(name) ?? [],
      from: boundsOf(selected.get(name) ?? [], data)?.from_utc ?? '',
    }))
    .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  return ordered.every((current, index) => {
    const next = ordered[index + 1];
    if (next === undefined) {
      return true;
    }
    const start = next.chosen[0];
    return current.chosen.at(-1) === current.group.at(-1) && start?.log === 1;
  });
}

/**
 * Lo que decide el conjunto de datasets: el mercado, el período y las secuencias de cada serie, con
 * su símbolo. Lo tienen una búsqueda (`ResearchSearchSpec`) y lo que pide el motor sin registrar
 * ninguna (`ResearchDatasetQuery`; precisión del PR 1a de ADR-0033 §9).
 */
export interface ResearchSelectionInput {
  readonly market: Pick<ResearchSearchSpec['market'], 'data'>;
  readonly period: ResearchSearchSpec['period'];
  readonly series: readonly Pick<ResearchSearchSpec['series'][number], 'symbol' | 'sequences'>[];
}

/** El conjunto de datasets de una búsqueda y los manifiestos de sus datasets, en su orden. */
export interface ResearchSelection {
  readonly set: ResearchDatasetSet;
  readonly manifests: ResearchDatasetManifest[];
}

/**
 * El conjunto de datasets que registra la API para una búsqueda (ADR-0023 §6; ADR-0024 §4): de cada
 * secuencia de sus series, por su nombre, los datasets publicados y verificados en los dos modos que
 * dan su período (`dataSelection` y `recordsSelection`). Comprueba que cada secuencia es de buoh
 * (`sequence_unknown`); que cada serie tiene alguna secuencia con sus datos, que las de ticks son
 * de su símbolo y las de velas, de una búsqueda de velas, y que lleva las cotizaciones y los horarios
 * (`sequence_mismatch`); que los datos de cada serie cubren su período sin huecos entre sus
 * secuencias (`datasets_not_covered`, `seriesJoins`); y que el conjunto no pasa de 10 000 datasets
 * (`too_many_datasets`). Lanza `ResearchSearchRejectedError` con el primer motivo.
 */
export function selectResearchDatasets(
  spec: ResearchSelectionInput,
  datasets: readonly ResearchStoredDataset[],
): ResearchSelection {
  const { from_utc: from, to_utc: to } = spec.period;
  const names = [...new Set(spec.series.flatMap((series) => series.sequences))].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  if (names.some((name) => RESEARCH_SEQUENCES[name] === undefined)) {
    throw new ResearchSearchRejectedError('sequence_unknown');
  }
  for (const series of spec.series) {
    const kinds = series.sequences.map(
      (name) => RESEARCH_SEQUENCES[name] as { data: ResearchSequenceData; symbol: string | null },
    );
    const own = kinds.filter((kind) => kind.data !== 'records');
    if (
      own.length === 0 ||
      RECORD_SEQUENCES.some((name) => !series.sequences.includes(name)) ||
      own.some((kind) =>
        spec.market.data === 'ticks'
          ? kind.data !== 'ticks' || kind.symbol !== series.symbol
          : kind.data !== 'candles',
      )
    ) {
      throw new ResearchSearchRejectedError('sequence_mismatch');
    }
  }
  const groups = bySequence(datasets);
  const selected = new Map<string, ResearchStoredDataset[]>();
  for (const name of names) {
    const { data } = RESEARCH_SEQUENCES[name] as { data: ResearchSequenceData };
    const group = groups.get(name) ?? [];
    selected.set(
      name,
      data === 'records'
        ? recordsSelection(group, to, CLOSED_RECORD_SEQUENCES.get(name) ?? null)
        : dataSelection(group, data, from, to),
    );
  }
  for (const series of spec.series) {
    const own = series.sequences.filter(
      (name) => (RESEARCH_SEQUENCES[name] as { data: ResearchSequenceData }).data !== 'records',
    );
    const data = spec.market.data === 'ticks' ? 'ticks' : 'candles';
    const bounds = boundsOf(
      own.flatMap((name) => selected.get(name) ?? []),
      data,
    );
    if (
      bounds === null ||
      bounds.from_utc > from ||
      bounds.to_utc < to ||
      !seriesJoins(own, groups, selected, data)
    ) {
      throw new ResearchSearchRejectedError('datasets_not_covered');
    }
  }
  const series = names.map((name) => ({
    sequence: name,
    dataset_ids: (selected.get(name) ?? []).map((dataset) => dataset.dataset_id),
  }));
  const manifests = names.flatMap((name) =>
    (selected.get(name) ?? []).map((dataset) => dataset.manifest),
  );
  if (manifests.length > RESEARCH_DATASET_SET_MAX) {
    throw new ResearchSearchRejectedError('too_many_datasets');
  }
  return { set: { schema_version: '1.0.0', series }, manifests };
}

/** Los datasets de la serie de una prueba fuera de muestra, por secuencia, en su orden. */
export interface OutOfSampleSelection {
  readonly series: readonly { readonly sequence: string; readonly dataset_ids: string[] }[];
  readonly datasets: readonly ResearchStoredDataset[];
}

/**
 * La serie de la prueba fuera de muestra de una versión (ADR-0025 §7; PR 5b de su §15), o `null`
 * si los datasets publicados y verificados todavía no cubren su ventana: de las secuencias de la
 * serie del mercado de su búsqueda, por su nombre, los registros de los lotes como en una búsqueda
 * (`recordsSelection`, con el último publicado en el final de la ventana o después), y de las de
 * datos, las que tienen algún tramo verificado que toca `[desde, hasta]`, que suele ser solo la
 * captura en vivo, con `dataSelection`. Los datos tienen que cubrir el período, del arranque de los
 * indicadores al final de la ventana, sin huecos entre sus secuencias (`seriesJoins`), y la serie no
 * pasa de 10 000 datasets. `data` es la clase de los datos de la estrategia.
 */
export function selectOutOfSampleDatasets(
  sequences: readonly string[],
  data: 'ticks' | 'candles',
  datasets: readonly ResearchStoredDataset[],
  period: { readonly from_utc: string; readonly to_utc: string },
): OutOfSampleSelection | null {
  const { from_utc: from, to_utc: to } = period;
  const names = [...new Set(sequences)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const groups = bySequence(datasets);
  const selected = new Map<string, ResearchStoredDataset[]>();
  const own: string[] = [];
  try {
    for (const name of names) {
      const kind = RESEARCH_SEQUENCES[name];
      if (kind === undefined) {
        return null;
      }
      const group = groups.get(name) ?? [];
      if (kind.data === 'records') {
        selected.set(name, recordsSelection(group, to, CLOSED_RECORD_SEQUENCES.get(name) ?? null));
        continue;
      }
      if (kind.data !== data) {
        return null;
      }
      const touches = intervalsOf(group).some((interval) => {
        const bounds = boundsOf(interval.datasets, data);
        return bounds !== null && bounds.to_utc >= from && bounds.from_utc <= to;
      });
      if (touches) {
        selected.set(name, dataSelection(group, data, from, to));
        own.push(name);
      }
    }
  } catch (error) {
    if (error instanceof ResearchSearchRejectedError) {
      return null;
    }
    throw error;
  }
  const bounds = boundsOf(
    own.flatMap((name) => selected.get(name) ?? []),
    data,
  );
  if (
    bounds === null ||
    bounds.from_utc > from ||
    bounds.to_utc < to ||
    !seriesJoins(own, groups, selected, data)
  ) {
    return null;
  }
  const chosen = [...selected.keys()];
  const series = chosen.map((name) => ({
    sequence: name,
    dataset_ids: (selected.get(name) ?? []).map((dataset) => dataset.dataset_id),
  }));
  const all = chosen.flatMap((name) => selected.get(name) ?? []);
  if (all.length > RESEARCH_DATASET_SET_MAX) {
    return null;
  }
  return { series, datasets: all };
}
