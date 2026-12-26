/**
 * El resultado de cada búsqueda y el informe semanal en frases (ADR-0027 §1, puntos 8 y 9; concepto
 * de interfaz §16): reglas fijas, siempre las mismas frases para lo mismo, sin inteligencia
 * artificial (ADR-0027 §6, «El tono»). Una búsqueda que no encuentra nada se cuenta igual que una
 * que encuentra, y nada de esto es evidencia: lo calcula el motor (plan de Fase 2, §4, punto 7).
 */
import type {
  LaboratoryReport,
  LaboratorySearch,
  LaboratorySearchEntry,
  ResearchSearchSpec,
} from '@buoh/contracts';
import { formatUtc } from '@buoh/prototype-data';
import { spanishList, SYMBOL_NAMES } from './reglas';
import { parityMismatchVersions } from './respuesta-motor';
import { dataText, FILTER_NAMES, percentText } from './textos-motor';

type Summary = NonNullable<LaboratorySearch['summary']>['summary'];
type SummarySeries = Summary['series'][number];
type Report = NonNullable<LaboratoryReport['report']>;

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

/** Un número con su nombre en singular o en plural: «1 finalista», «3 finalistas». */
function counted(count: number, one: string, many: string): string {
  return `${String(count)} ${count === 1 ? one : many}`;
}

/** Lo que duró algo, en horas y minutos enteros: «47 h 12 min», «12 min» o «menos de 1 min». */
export function elapsedText(ms: number): string {
  const hours = Math.floor(ms / HOUR_MS);
  const minutes = Math.floor((ms % HOUR_MS) / MINUTE_MS);
  if (hours > 0) {
    return minutes > 0 ? `${String(hours)} h ${String(minutes)} min` : `${String(hours)} h`;
  }
  return minutes > 0 ? `${String(minutes)} min` : 'menos de 1 min';
}

/**
 * El resultado de una búsqueda de la lista, en palabras (punto 8). Sin resumen, dice si el motor la
 * tiene en curso, con lo más nuevo que entrega la API del motor si es una nota o un estado válidos
 * (`knownSearchId` de `store-motor.ts`: `undefined` si no lo es, y `null` si no tiene búsqueda). Con resumen, cómo
 * terminó y cuántas finalistas midió en validación. Las finalistas son las mejores del
 * entrenamiento, sin umbral, así que una sin ninguna no llegó a medir su validación: no es una que
 * no encontró nada, y lo que encontró lo dicen sus filtros, en su detalle.
 */
export function searchResultText(
  entry: Pick<LaboratorySearchEntry, 'search_id' | 'summary'>,
  currentSearchId: string | null | undefined,
): string {
  const { summary } = entry;
  if (summary === null) {
    if (currentSearchId === undefined) {
      return 'Sin resumen todavía: en curso o sin terminar.';
    }
    return currentSearchId === entry.search_id
      ? 'En curso: el resultado llega con su resumen, al terminar.'
      : 'Sin resumen, y el motor no la tiene en curso: no llegó a registrarlo.';
  }
  const end = summary.outcome === 'completed' ? 'Terminó' : 'Se interrumpió en el tope de 48 horas';
  return summary.finalists === 0
    ? `${end} sin finalistas: no llegó a medir ninguna candidata en validación.`
    : `${end} con ${counted(summary.finalists, 'finalista medida', 'finalistas medidas')} en validación.`;
}

function seriesLabel(series: SummarySeries): string {
  switch (series.role) {
    case 'market':
      return `la serie del mercado, ${SYMBOL_NAMES[series.symbol]}`;
    case 'shuffled':
      return 'el control con la serie barajada';
    case 'r_100':
      return 'el control con R_100';
  }
}

function capitalized(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

function seriesSentence(series: SummarySeries): string {
  const { random, evolutionary, optuna } = series.evaluated;
  const total = random + evolutionary + optuna;
  const duplicates =
    series.duplicates === 0
      ? ''
      : series.duplicates === 1
        ? '; otra salió repetida y no se evaluó otra vez'
        : `; otras ${String(series.duplicates)} salieron repetidas y no se evaluaron otra vez`;
  return `En ${seriesLabel(series)}, evaluó ${counted(total, 'candidata', 'candidatas')}: ${String(random)} al azar, ${String(evolutionary)} evolutivas y ${String(optuna)} de Optuna${duplicates}. Midió ${String(series.validation_measurements)} en validación.`;
}

function controlSentence(series: SummarySeries): string | null {
  const label = capitalized(seriesLabel(series));
  switch (series.control) {
    case null:
      return null;
    case 'approved':
      return `${label} aprobó alguna candidata sobre datos sin patrón: es una mala señal, y el informe semanal dice si los controles fallan.`;
    case 'not_approved':
      return `${label} no aprobó ninguna, como se espera sobre datos sin patrón.`;
    case 'not_computed':
      return `${label} no tiene resultado: no se calculó.`;
  }
}

/**
 * Sin los filtros de la serie del mercado, en una búsqueda que puede congelar, sobre ticks de R_100
 * o del oro, resumida por el motor del PR 6b de ADR-0025, del 2026-12-23, o posterior: el motor los
 * calcula después del resumen, con la repetición de sus finalistas, si los estadísticos de su
 * familia llegan a tiempo (ADR-0023 §14, precisión de ese PR). Desde el PR del informe semanal, los
 * cuenta el informe semanal 1.1.0 de la semana en que los calcula. Se sabe que es de ese motor si
 * algún control salió calculado, porque el anterior los dejaba todos sin calcular.
 */
export const FILTERS_AFTER_SUMMARY =
  'El resumen no trae los filtros de la serie del mercado: el motor los calcula después, con la repetición de sus finalistas, si los estadísticos de su familia llegan a tiempo. Un informe semanal de la versión 1.1.0 dice cuántas finalistas pasaron cada uno; uno anterior no los guardaba. Los de una versión congelada que dependen de ella los vuelve a calcular buoh con su réplica, y su informe de evidencia los dice.';

/**
 * Lo mismo, cuando no se sabe qué motor la resumió: sin ningún control calculado, puede ser el
 * anterior al del 2026-12-23, que no calculaba los filtros, o el nuevo sin la familia a tiempo. La
 * versión del motor (`ENGINE_VERSION`) no cambió, así que el resumen no lo dice.
 */
export const FILTERS_AFTER_OR_BEFORE =
  'El resumen no trae los filtros de la serie del mercado. Desde su versión del 23 de diciembre de 2026, el motor los calcula después, con la repetición de sus finalistas, si los estadísticos de su familia llegan a tiempo, y un informe semanal de la versión 1.1.0 dice cuántas pasaron cada uno; una versión anterior no los calculaba, y este resumen no dice cuál lo hizo. Los de una versión congelada que dependen de ella los vuelve a calcular buoh con su réplica, y su informe de evidencia los dice.';

/**
 * Sin los filtros de la serie del mercado, en una búsqueda que no puede congelar: hasta el PR del
 * informe semanal, el motor no los calculaba; desde él, los calcula después del resumen, como en
 * las que congelan, y las finalistas que los pasan son sus hallazgos (ADR-0023 §14, precisión de
 * ese PR). El resumen no dice qué motor lo escribió.
 */
export const FILTERS_NOT_COMPUTED =
  'El resumen no trae los filtros de la serie del mercado. Esta búsqueda no puede congelar: solo se congela sobre ticks de R_100 o del oro. Un motor que escribe el informe semanal 1.1.0 los calcula igual después, con la repetición de sus finalistas, y ese informe cuenta cuántas pasaron cada uno y, como hallazgos, las que habría congelado sobre ticks de R_100 o del oro; uno anterior no los calculaba en estas búsquedas.';

/**
 * Si una búsqueda puede congelar: sobre ticks de un mercado que se captura en vivo (ADR-0023 §6;
 * `EVALUATION_LIVE_SYMBOLS`, que la web no importa porque la entrada de `@buoh/contracts` carga
 * módulos de Node).
 */
export function canFreeze(market: Pick<ResearchSearchSpec['market'], 'symbol' | 'data'>): boolean {
  return market.data === 'ticks' && (market.symbol === 'R_100' || market.symbol === 'frxXAUUSD');
}

/**
 * Los filtros de la serie del mercado. Sin filtros, la frase depende del mercado de la búsqueda: en
 * una que puede congelar, el motor los calcula después del resumen, salvo uno anterior al del
 * 2026-12-23, que se descarta si algún control salió calculado; en las demás, nunca.
 */
function filtersSentences(
  series: SummarySeries,
  market: Pick<ResearchSearchSpec['market'], 'symbol' | 'data'>,
  controlsComputed: boolean,
): string[] {
  if (series.filters.length === 0) {
    return [
      !canFreeze(market)
        ? FILTERS_NOT_COMPUTED
        : controlsComputed
          ? FILTERS_AFTER_SUMMARY
          : FILTERS_AFTER_OR_BEFORE,
    ];
  }
  const counts = series.filters
    .map((item) => `${FILTER_NAMES[item.filter]}, ${String(item.passed)}`)
    .join('; ');
  return [
    `Cuántas de sus ${String(series.validation_measurements)} medidas en validación pasaron cada filtro: ${counts}.`,
    series.filters.some((item) => item.passed === 0)
      ? 'Ninguna pasó todos los filtros: no encontró nada que proponer.'
      : 'Cuántas pasaron todos los filtros a la vez no lo dice el resumen.',
  ];
}

/**
 * El resumen de una búsqueda en frases (punto 8): cómo terminó y cuánto duró, lo que evaluó cada
 * serie, sus finalistas, sus filtros, sus controles y la PBO. El mercado es el de su especificación,
 * que dice si la búsqueda puede congelar.
 */
export function summarySentences(
  summary: Summary,
  market: Pick<ResearchSearchSpec['market'], 'symbol' | 'data'>,
): string[] {
  const elapsed = elapsedText(
    Date.parse(summary.finished_at_utc) - Date.parse(summary.started_at_utc),
  );
  const finished = formatUtc(summary.finished_at_utc);
  const sentences = [
    summary.outcome === 'completed'
      ? `Terminó el ${finished}, después de ${elapsed}.`
      : `Se interrumpió por el tope de 48 horas: el resumen cuenta lo que llegó a evaluar hasta el ${finished}, después de ${elapsed}.`,
    ...summary.series.map(seriesSentence),
    summary.finalists.length === 0
      ? summary.series.find((series) => series.role === 'market')?.validation_measurements === 0
        ? 'No dejó ninguna finalista: no llegó a medir ninguna candidata en validación.'
        : 'No dejó ninguna finalista.'
      : summary.finalists.length === 1
        ? 'Dejó 1 finalista, una candidata de la serie del mercado medida en validación.'
        : `Dejó ${String(summary.finalists.length)} finalistas, candidatas de la serie del mercado medidas en validación.`,
  ];
  const marketSeries = summary.series.find((series) => series.role === 'market');
  if (marketSeries !== undefined && summary.finalists.length > 0) {
    const controlsComputed = summary.series.some(
      (series) => series.control === 'approved' || series.control === 'not_approved',
    );
    sentences.push(...filtersSentences(marketSeries, market, controlsComputed));
  }
  for (const series of summary.series) {
    const sentence = controlSentence(series);
    if (sentence !== null) {
      sentences.push(sentence);
    }
  }
  sentences.push(
    summary.pbo === null
      ? 'La probabilidad de sobreajuste (PBO) no se calculó.'
      : `La probabilidad de sobreajuste (PBO) es del ${percentText(summary.pbo)}: cuanto más alta, más probable es que lo mejor del entrenamiento sea suerte, y por encima del 50 % la búsqueda no congela nada.`,
  );
  return sentences;
}

function searchesSentence(report: Report): string {
  const { searches } = report;
  if (searches.length === 0) {
    return 'Esa semana el motor no corrió ninguna búsqueda.';
  }
  const count = (status: Report['searches'][number]['status']) =>
    searches.filter((search) => search.status === status).length;
  const parts = [
    [count('completed'), 'terminada', 'terminadas'],
    [
      count('interrupted'),
      'interrumpida en el tope de 48 horas',
      'interrumpidas en el tope de 48 horas',
    ],
    [count('running'), 'en curso al cerrar la semana', 'en curso al cerrar la semana'],
  ] as const;
  const described = parts
    .filter(([value]) => value > 0)
    .map(([value, one, many]) => counted(value, one, many));
  return `Esa semana el motor corrió ${counted(searches.length, 'búsqueda', 'búsquedas')}: ${spanishList(described)}, con ${counted(report.candidates_evaluated, 'candidata evaluada', 'candidatas evaluadas')} en total.`;
}

/** Desde cuándo la versión del informe no congela nada por sus controles, o `null`. */
export function stoppedSince(report: Report): string | null {
  return report.schema_version === '1.0.0' ? null : report.controls.stopped_since_utc;
}

function controlsSentence(report: Report): string {
  const { controls } = report;
  const { approved, considered, engine_version: version } = controls;
  if (controls.failing) {
    return `Los controles fallan: ${String(approved)} de los últimos ${String(considered)} de la versión ${version} aprobaron alguna candidata sobre datos sin patrón, así que el motor no congela nada, de ningún mercado, hasta una versión nueva.`;
  }
  const stopped = stoppedSince(report);
  if (stopped !== null) {
    return `La versión ${version} sigue detenida desde el ${formatUtc(stopped)}: sus controles fallaron, y no congela nada, de ningún mercado, hasta una versión nueva, aunque de sus últimos ${String(considered)} controles solo ${String(approved)} ${approved === 1 ? 'aprobó' : 'aprobaron'} alguna candidata.`;
  }
  if (considered === 0) {
    return `Todavía no hay controles de la versión ${version} que contar.`;
  }
  return `Los controles no fallan: ${String(approved)} de los últimos ${String(considered)} de la versión ${version} ${approved === 1 ? 'aprobó' : 'aprobaron'} alguna candidata sobre datos sin patrón, y fallan con 4 o más.`;
}

/**
 * Lo que propone: en la 1.1.0, las congelaciones que registró la API en la semana, con las de
 * demostración aparte, que no tienen ventaja demostrada (`F2-SEARCH-001`).
 */
function proposalsSentences(report: Report): string[] {
  const demonstrations =
    report.schema_version === '1.0.0'
      ? 0
      : report.proposals.filter((item) => item.demonstration).length;
  const proposed = report.proposals.length - demonstrations;
  const after =
    'pasa por la réplica y la revisión técnica de la API, la prueba fuera de muestra y la aprobación del propietario';
  const sentences: string[] = [];
  if (proposed === 0 && demonstrations === 0) {
    sentences.push('No propone congelar ninguna estrategia.');
  }
  if (proposed > 0) {
    sentences.push(
      report.schema_version === '1.0.0'
        ? `Propone congelar ${counted(proposed, 'candidata', 'candidatas')}: una propuesta no es evidencia ni una aprobación, y pasa por la congelación, la réplica y la revisión técnica de la API, la prueba fuera de muestra y la aprobación del propietario.`
        : `Congeló ${counted(proposed, 'candidata que pasó', 'candidatas que pasaron')} todos los filtros: una congelación no es evidencia ni una aprobación, y ${after}.`,
    );
  }
  if (demonstrations > 0) {
    sentences.push(
      `Congeló ${counted(demonstrations, 'candidata de demostración', 'candidatas de demostración')}, sin ventaja demostrada: ninguna finalista de su búsqueda pasó todos los filtros, y sirve solo para probar el motor shadow; también ${after}.`,
    );
  }
  return sentences;
}

/**
 * El informe semanal en frases (punto 9): las búsquedas de la semana, sus finalistas, lo que no
 * encontró, lo que propone y lo que encontró fuera de lo que se congela, los controles, la paridad,
 * las búsquedas inconsistentes y los patrones. Un resultado negativo se dice entero.
 */
export function reportSentences(report: Report): string[] {
  const sentences = [searchesSentence(report)];
  // Acaban terminadas o interrumpidas en el tope; el motor cuenta 0 finalistas en las que siguen.
  const finished = report.searches.filter((search) => search.status !== 'running');
  if (report.searches.length > 0 && finished.length === 0) {
    sentences.push('Ninguna acabó esa semana, así que todavía no hay finalistas que contar.');
  } else if (finished.length > 0) {
    const finalists = finished.reduce((total, search) => total + search.finalists, 0);
    sentences.push(
      finalists === 0
        ? 'Las que acabaron no dejaron finalistas medidas en validación.'
        : finalists === 1
          ? 'Las que acabaron dejaron 1 finalista, medida en validación.'
          : `Las que acabaron dejaron ${String(finalists)} finalistas, medidas en validación.`,
    );
  }
  if (report.not_found.length > 0) {
    sentences.push(
      `No dejó ninguna finalista en ${spanishList(report.not_found.map((item) => `${SYMBOL_NAMES[item.symbol]} con ${dataText(item.data)}`))}: no llegó a medir ninguna candidata en validación.`,
    );
  }
  sentences.push(...proposalsSentences(report));
  const filtered =
    report.schema_version === '1.0.0'
      ? 0
      : report.searches.filter((search) => search.market_filters !== null).length;
  if (filtered > 0) {
    sentences.push(
      `${filtered === 1 ? '1 búsqueda de la semana tiene' : `${String(filtered)} búsquedas de la semana tienen`} los filtros de su serie del mercado, calculados con la repetición de sus finalistas esa semana o antes: la tabla de búsquedas dice cuántas pasaron cada uno.`,
    );
  }
  if (report.not_live_findings.length > 0) {
    sentences.push(
      `Encontró ${counted(report.not_live_findings.length, 'candidata', 'candidatas')} en otros mercados o en velas, que no se congelan: solo se proponen las de los ticks de R_100 y del oro, lo que buoh captura en vivo.`,
    );
  }
  sentences.push(controlsSentence(report));
  const mismatch = parityMismatchVersions(report);
  sentences.push(
    mismatch.length === 0
      ? 'No registró ninguna diferencia de paridad con el evaluador de buoh.'
      : `${mismatch.length === 1 ? 'La versión' : 'Las versiones'} ${spanishList(mismatch)} ${mismatch.length === 1 ? 'tuvo' : 'tuvieron'} diferencias de paridad con el evaluador de buoh: no se congela nada de ${mismatch.length === 1 ? 'ella' : 'ellas'} desde entonces.`,
  );
  if (report.inconsistent_searches.length > 0) {
    sentences.push(
      `La API marcó ${counted(report.inconsistent_searches.length, 'búsqueda inconsistente', 'búsquedas inconsistentes')}: no pudo repetir sus cifras desde sus listas, y no se congela nada de su familia mientras se solape con ella.`,
    );
  }
  sentences.push(
    report.patterns.length === 0
      ? 'El estudio no midió patrones esa semana.'
      : `El estudio midió ${counted(report.patterns.length, 'patrón', 'patrones')} en la ventana de entrenamiento: describen los datos y no son evidencia ni una señal.`,
  );
  return sentences;
}
