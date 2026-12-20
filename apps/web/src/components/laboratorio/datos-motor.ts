/**
 * Los datos que puede usar el motor, en palabras (ADR-0027 §1, punto 10; PR 3b de su §9): de cada
 * secuencia, lo publicado, lo verificado y hasta dónde, en sus tramos, y lo que la corta. Son los
 * tramos con que la API acepta o rechaza una búsqueda (`datasets_not_covered`) y con que el motor
 * compone sus series (contratos de dominio, «Mensajes de la API»). Son funciones puras, sin React ni
 * reloj.
 *
 * Lo que `datasets` no dice (PR 2b de ADR-0027 §9): si el dataset sin verificar que deja fuera a
 * otros falló su verificación, terminó sin resultado o todavía la espera, ni, con datasets fuera, si
 * además falta un log.
 * Por eso las frases nombran las causas posibles sin elegir una, y Datos muestra la verificación de
 * cada dataset; solo cuando ninguno queda fuera, el corte es un log sin datasets (`causesText`).
 */
import type { LaboratoryEngine } from '@buoh/contracts';
import { formatUtc } from '@buoh/prototype-data';
import { spanishList, SYMBOL_NAMES } from './reglas';

type Datasets = NonNullable<LaboratoryEngine['datasets']>;
type Sequence = Datasets['sequences'][number];
type Interval = Sequence['intervals'][number];

/** El nombre de cada secuencia de buoh que puede usar una búsqueda (`RESEARCH_SEQUENCES` de la API). */
export const SEQUENCE_NAMES: Readonly<Record<string, string>> = {
  lotes_historia_r_100: 'Historia de R_100',
  R_100: 'Captura en vivo de R_100',
  lotes_historia_frxxauusd: 'Historia del oro',
  frxXAUUSD: 'Captura en vivo del oro',
  lotes_historia_velas: 'Historia en velas de los siete mercados',
  lotes_velas: 'Velas de cada día de los siete mercados',
  lotes_cotizaciones: 'Cotizaciones de los lotes',
  lotes_horarios: 'Horarios de los lotes',
  lotes_historia_horarios: 'Horarios que faltaban, del 2026-11-02 al 2026-11-26',
  lotes_historia_horarios_b: 'Horario que faltaba, del 2026-07-14',
};

/**
 * La historia de cada secuencia de datos que la sigue: la historia llega hasta el principio de la
 * captura en vivo o de las velas de cada día (ADR-0021 §4), y una búsqueda las une (ADR-0024 §4).
 */
const HISTORY_OF: Readonly<Record<string, string>> = {
  R_100: 'lotes_historia_r_100',
  frxXAUUSD: 'lotes_historia_frxxauusd',
  lotes_velas: 'lotes_historia_velas',
};

/** Los siete mercados de las velas, que van en las mismas secuencias (ADR-0021 §1). */
const CANDLE_SYMBOLS = [
  'frxXAUUSD',
  'frxXAGUSD',
  'cryBTCUSD',
  'cryETHUSD',
  'frxEURUSD',
  'frxGBPUSD',
  'frxUSDJPY',
] as const;

/** Lo que el panel dice de una secuencia. */
export interface SequenceView {
  readonly sequence: string;
  readonly name: string;
  readonly published: string;
  /** Cuántos están en tramos verificados y hasta cuándo. */
  readonly inIntervals: string;
  /** Cada tramo verificado, en orden: hasta dónde está verificada. */
  readonly intervals: readonly string[];
  /** Lo que la corta y lo que eso deja fuera; vacío si nada. */
  readonly cuts: readonly string[];
}

const datasetsText = (count: number) => (count === 1 ? '1 dataset' : `${String(count)} datasets`);
const logsText = (interval: Interval) =>
  interval.first_log === interval.last_log
    ? `log ${String(interval.first_log)}`
    : `logs ${String(interval.first_log)} a ${String(interval.last_log)}`;

const capitalized = (text: string) => text.replace(/^./u, (first) => first.toUpperCase());

function intervalText(interval: Interval): string {
  const where = `${logsText(interval)}, ${datasetsText(interval.dataset_count)}`;
  return interval.from_utc === null || interval.to_utc === null
    ? capitalized(where)
    : `Del ${formatUtc(interval.from_utc)} al ${formatUtc(interval.to_utc)} (${where})`;
}

/**
 * Por qué se corta una secuencia, con lo que `datasets` deja saber. La API lee todos los datasets
 * publicados, también los que no están verificados, y la base no deja huecos dentro de un log: cada
 * dataset empieza en el segmento 0 o en el siguiente al último de su log (ADR-0020 §5). Así, lo que
 * queda fuera de los tramos lo deja fuera un dataset sin verificar, con el resto de su log, y
 * `datasets` no dice si su verificación falló (`failed`), terminó sin resultado (`incomplete`) o
 * todavía la espera (ADR-0020 §8). Más de un tramo, o uno de registros
 * que no empieza en el log 1, también puede venir de un log sin ningún dataset publicado; si ninguno
 * queda fuera, es lo único que lo corta.
 */
function causesText(outside: number, logCut: boolean): string {
  if (outside === 0) {
    return 'Como todos sus datasets publicados están en tramos verificados, lo que la corta es un log sin ningún dataset publicado.';
  }
  const log = logCut ? ' También puede cortarla un log sin ningún dataset publicado.' : '';
  return `La causa es al menos un dataset sin verificar, que deja fuera también lo que le sigue en su log: su verificación falló, terminó sin resultado o todavía la espera, y esta lista no dice cuál; Datos muestra la verificación de cada dataset.${log}`;
}

/**
 * Lo que corta una secuencia: datasets fuera de sus tramos, más de un tramo o, en una de registros,
 * un primer tramo que no empieza en el log 1. Con las consecuencias de ADR-0024 §4 (`recordsSelection`
 * y `seriesJoins` de la API): en las cotizaciones y los horarios, cualquier corte rechaza todas las
 * búsquedas; una historia se une a lo que la sigue solo si su último tramo llega a su último dataset;
 * y lo que sigue a una historia se une a ella solo desde su log 1.
 */
function cutsOf(item: Sequence): string[] {
  const cuts: string[] = [];
  const verified = item.intervals.reduce((total, interval) => total + interval.dataset_count, 0);
  const outside = item.dataset_count - verified;
  const records = item.data === 'records';
  const first = item.intervals[0];
  const last = item.intervals.at(-1);
  if (item.dataset_count === 0) {
    cuts.push('Todavía no tiene datasets publicados.');
  } else if (outside > 0 || item.intervals.length > 1 || (records && first?.first_log !== 1)) {
    const parts = [
      outside > 0
        ? `${datasetsText(outside)} de ${String(item.dataset_count)} ${outside === 1 ? 'queda' : 'quedan'} fuera de los tramos verificados`
        : null,
      item.intervals.length > 1 ? `está cortada en ${String(item.intervals.length)} tramos` : null,
      records && first !== undefined && first.first_log !== 1
        ? `su tramo empieza en el log ${String(first.first_log)}, no en el 1`
        : null,
    ].filter((part): part is string => part !== null);
    const logCut =
      item.intervals.length > 1 || (records && first !== undefined && first.first_log !== 1);
    cuts.push(`${capitalized(spanishList(parts))}. ${causesText(outside, logCut)}`);
  }
  if (records) {
    const whole =
      item.intervals.length === 1 &&
      first?.first_log === 1 &&
      outside === 0 &&
      item.dataset_count > 0;
    if (!whole) {
      cuts.push(
        'Así, la API rechaza todas las búsquedas: cada serie lleva las cotizaciones y los horarios, verificados enteros desde el log 1, sin ningún corte.',
      );
    }
    return cuts;
  }
  if (item.dataset_count > 0 && last === undefined) {
    cuts.push('Sin ningún tramo verificado, ninguna búsqueda puede usarla.');
  }
  const follower = Object.entries(HISTORY_OF).find(([, history]) => history === item.sequence)?.[0];
  const lastTo = last?.to_utc ?? null;
  // Los datos de una secuencia van en el orden de sus logs, así que su último instante es el de su
  // último dataset: si el último tramo termina antes, ese dataset queda fuera de él.
  if (follower !== undefined && lastTo !== null && item.to_utc !== null && lastTo < item.to_utc) {
    const name = SEQUENCE_NAMES[follower] ?? follower;
    cuts.push(
      `Sus datos llegan al ${formatUtc(item.to_utc)}, y su último tramo verificado solo al ${formatUtc(lastTo)}: una historia solo se une a lo que la sigue (${name}) si su último tramo llega a su último dataset.`,
    );
  }
  const history = HISTORY_OF[item.sequence];
  if (history !== undefined && last !== undefined && last.first_log !== 1) {
    const name = SEQUENCE_NAMES[history] ?? history;
    cuts.push(
      `Su tramo más reciente empieza en el log ${String(last.first_log)}: su historia (${name}) solo se une a ella desde el log 1.`,
    );
  }
  return cuts;
}

/** Cuántos están en tramos verificados y hasta dónde llegan: el final de su último tramo. */
function inIntervalsText(item: Sequence): string {
  const verified = item.intervals.reduce((total, interval) => total + interval.dataset_count, 0);
  const last = item.intervals.at(-1);
  if (item.dataset_count === 0) {
    return '—';
  }
  // Los datasets de los tramos, no los verificados: uno sin verificar deja fuera el resto de su log,
  // también los verificados que vienen detrás.
  const count = `${String(verified)} de ${String(item.dataset_count)}`;
  return last?.to_utc === null || last?.to_utc === undefined
    ? count
    : `${count}, hasta el ${formatUtc(last.to_utc)}`;
}

/**
 * Cada secuencia de `datasets` en palabras, en el orden de `SEQUENCE_NAMES` (cada historia antes
 * de lo que la sigue, y los registros al final) y, si la API trae otra, después, por su nombre.
 */
export function datasetsView(datasets: Datasets): readonly SequenceView[] {
  const order = Object.keys(SEQUENCE_NAMES);
  const rank = (name: string) => {
    const at = order.indexOf(name);
    return at === -1 ? order.length : at;
  };
  return [...datasets.sequences]
    .sort((a, b) => rank(a.sequence) - rank(b.sequence))
    .map((item) => ({
      sequence: item.sequence,
      name: SEQUENCE_NAMES[item.sequence] ?? item.sequence,
      published:
        item.dataset_count === 0
          ? 'Ninguno'
          : item.from_utc === null || item.to_utc === null
            ? datasetsText(item.dataset_count)
            : `${datasetsText(item.dataset_count)}, del ${formatUtc(item.from_utc)} al ${formatUtc(item.to_utc)}`,
      inIntervals: inIntervalsText(item),
      intervals: item.intervals.map(intervalText),
      cuts: cutsOf(item),
    }));
}

/** Lo que dice de las velas: los siete mercados van juntos, así que se verifican hasta el mismo día. */
export const CANDLE_MARKETS_TEXT = `Las velas son de los siete mercados reales (${spanishList(CANDLE_SYMBOLS.map((symbol) => SYMBOL_NAMES[symbol]))}) y van en las mismas secuencias, así que su historia está verificada hasta el mismo día para los siete.`;
