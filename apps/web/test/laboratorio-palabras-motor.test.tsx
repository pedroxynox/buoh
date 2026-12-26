/**
 * El historial de búsquedas con su resultado en palabras, el informe semanal en frases y la ayuda de
 * una línea para cada término (ADR-0027 §1, puntos 8, 9 y 11; PR 4a de su §9; concepto de interfaz
 * §16). Las frases esperadas se escriben a mano desde las reglas de ADR-0027 y de ADR-0025 §4, sobre
 * el resumen y el informe de los ejemplos de packages/contracts y sus variantes, sintéticas.
 */
import { readFileSync } from 'node:fs';

import {
  EVALUATION_LIVE_SYMBOLS,
  laboratoryEngineSchema,
  researchDocumentSha256,
  researchSearchSummarySchema,
  researchWeeklyReportSchema,
  type LaboratoryEngine,
  type LaboratorySearch,
  type ResearchSearchSummary,
  type ResearchWeeklyReport,
} from '@buoh/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import {
  AyudaView,
  GLOSSARY_PATH,
  glossaryAnchor,
  glossaryHref,
  HelpLink,
} from '../src/components/laboratorio/Ayuda';
import { ENGINE_HELP } from '../src/components/laboratorio/ayuda-motor';
import { BusquedasView, BusquedaView } from '../src/components/laboratorio/Busquedas';
import { InformeView } from '../src/components/laboratorio/Informes';
import { MotorView } from '../src/components/laboratorio/Motor';
import {
  canFreeze,
  elapsedText,
  reportSentences,
  searchResultText,
  summarySentences,
} from '../src/components/laboratorio/palabras-motor';
import { SYMBOL_NAMES } from '../src/components/laboratorio/reglas';
import { knownSearchId, type EngineReadState } from '../src/components/laboratorio/store-motor';
import {
  FILTER_NAMES,
  PATTERN_NAMES,
  PHASE_NAMES,
  ROLE_NAMES,
} from '../src/components/laboratorio/textos-motor';

const FIXTURE = JSON.parse(
  readFileSync(
    new URL('../../../packages/contracts/test/fixtures/research-contracts.json', import.meta.url),
    'utf8',
  ),
) as {
  spec: LaboratorySearch['spec'];
  status: Record<string, unknown>;
  note: Record<string, unknown>;
  summary: ResearchSearchSummary;
  report: ReportV1;
  report_1_1: ReportV11;
  search_id: string;
  summary_sha256: string;
};

type ReportV1 = Extract<ResearchWeeklyReport, { schema_version: '1.0.0' }>;
type ReportV11 = Extract<ResearchWeeklyReport, { schema_version: '1.1.0' }>;

const SEARCH_ID = FIXTURE.search_id;
const OTHER_ID = `sha256:${'7'.repeat(64)}`;
const READ_AT = '2026-11-25T00:00:00.000Z';

const clone = <T,>(value: T): T => structuredClone(value);

/** Una lectura buena del motor con lo último que entrega la API (`latest`), que vale con su esquema. */
function engineWith(latest: unknown): EngineReadState {
  const data = {
    read_at_utc: READ_AT,
    latest,
    too_many_objects: false,
    future_notes: false,
    datasets: null,
  };
  expect(laboratoryEngineSchema.safeParse(data).success).toBe(true);
  return {
    kind: 'ready',
    data: data as unknown as LaboratoryEngine,
    receivedAtMs: 0,
    checkedAtMs: 0,
    refreshFailure: null,
  };
}

/** El estado de cada hora del ejemplo con otra búsqueda, con su nombre, o uno que no vale (`null`). */
function statusWith(search: unknown) {
  const status = search === undefined ? null : { ...clone(FIXTURE.status), search };
  return {
    source: 'status',
    object_sha256:
      status === null
        ? '3'.repeat(64)
        : researchDocumentSha256(status as Parameters<typeof researchDocumentSha256>[0]),
    stored_at_utc: '2026-11-24T12:00:01.585Z',
    status,
  };
}

/** La nota de cada minuto del ejemplo, con su nombre, calculado con Python en packages/contracts. */
const NOTE_LATEST = {
  source: 'note',
  hour: '2026-11-24T12',
  object_sha256: '075bd5ec5161b409d0712651fe1699b3dec8da3130ba4da0b6db2c55e2417064',
  stored_at_utc: '2026-11-24T12:00:00.912Z',
  note: FIXTURE.note,
};

function summaryOf(outcome: 'completed' | 'interrupted', finalists: number) {
  return {
    summary_id: `sha256:${FIXTURE.summary_sha256}`,
    summarized_at_utc: '2026-11-24T20:31:00.000Z',
    outcome,
    finalists,
  };
}

describe('el resultado de cada búsqueda en palabras (punto 8)', () => {
  it('sin resumen: en curso, ni en curso ni resumida, y sin una nota o un estado válidos no lo afirma', () => {
    const entry = { search_id: SEARCH_ID, summary: null };
    const text = (state: EngineReadState) => searchResultText(entry, knownSearchId(state));
    const running = clone(FIXTURE.status.search) as Record<string, unknown>;
    // La búsqueda del ejemplo, en curso según la nota y según el estado de cada hora.
    expect(running.search_id).toBe(SEARCH_ID);
    for (const latest of [NOTE_LATEST, statusWith(running)]) {
      expect(text(engineWith(latest))).toBe(
        'En curso: el resultado llega con su resumen, al terminar.',
      );
    }
    // El motor sin búsqueda, o con otra: esta no llegó a registrar su resumen.
    for (const latest of [statusWith(null), statusWith({ ...running, search_id: OTHER_ID })]) {
      expect(text(engineWith(latest))).toBe(
        'Sin resumen, y el motor no la tiene en curso: no llegó a registrarlo.',
      );
    }
    // Sin respuesta, sin nota ni estado, o con uno que no vale, no se sabe qué tiene en curso.
    for (const state of [
      { kind: 'loading' } as const,
      { kind: 'failed', failure: { code: 'unexpected' } } as unknown as EngineReadState,
      engineWith(null),
      engineWith(statusWith(undefined)),
    ]) {
      expect(text(state)).toBe('Sin resumen todavía: en curso o sin terminar.');
    }
  });

  it('con resumen: cómo terminó y sus finalistas, y sin ninguna, que no midió su validación', () => {
    const text = (outcome: 'completed' | 'interrupted', finalists: number) =>
      searchResultText({ search_id: SEARCH_ID, summary: summaryOf(outcome, finalists) }, null);
    // Las finalistas son las mejores del entrenamiento, sin umbral: sin ninguna, no midió su validación.
    expect(text('completed', 0)).toBe(
      'Terminó sin finalistas: no llegó a medir ninguna candidata en validación.',
    );
    expect(text('completed', 1)).toBe('Terminó con 1 finalista medida en validación.');
    expect(text('completed', 50)).toBe('Terminó con 50 finalistas medidas en validación.');
    expect(text('interrupted', 0)).toBe(
      'Se interrumpió en el tope de 48 horas sin finalistas: no llegó a medir ninguna candidata en validación.',
    );
    expect(text('interrupted', 3)).toBe(
      'Se interrumpió en el tope de 48 horas con 3 finalistas medidas en validación.',
    );
  });

  it('lo que duró, en horas y minutos enteros, con sus bordes', () => {
    expect(elapsedText(0)).toBe('menos de 1 min');
    expect(elapsedText(59_999)).toBe('menos de 1 min');
    expect(elapsedText(60_000)).toBe('1 min');
    expect(elapsedText(3_599_999)).toBe('59 min');
    expect(elapsedText(3_600_000)).toBe('1 h');
    expect(elapsedText(48 * 3_600_000)).toBe('48 h');
    expect(elapsedText(43.5 * 3_600_000)).toBe('43 h 30 min');
  });

  it('el resumen del ejemplo en frases: cada serie, la finalista, los filtros, los controles y la PBO', () => {
    expect(summarySentences(FIXTURE.summary, FIXTURE.spec.market)).toEqual([
      'Terminó el 24 nov 2026, 20:30:00 UTC, después de 43 h 30 min.',
      'En la serie del mercado, Oro (frxXAUUSD), evaluó 50002 candidatas: 50000 al azar, 2 evolutivas y 0 de Optuna; otra salió repetida y no se evaluó otra vez. Midió 2 en validación.',
      'En el control con la serie barajada, evaluó 50002 candidatas: 50000 al azar, 2 evolutivas y 0 de Optuna; otra salió repetida y no se evaluó otra vez. Midió 2 en validación.',
      'En el control con R_100, evaluó 50002 candidatas: 50000 al azar, 2 evolutivas y 0 de Optuna; otra salió repetida y no se evaluó otra vez. Midió 2 en validación.',
      'Dejó 1 finalista, una candidata de la serie del mercado medida en validación.',
      'Cuántas de sus 2 medidas en validación pasaron cada filtro: Sharpe deflactado, 1; Muestra mínima, 2.',
      'Cuántas pasaron todos los filtros a la vez no lo dice el resumen.',
      'El control con la serie barajada no aprobó ninguna, como se espera sobre datos sin patrón.',
      'El control con R_100 no aprobó ninguna, como se espera sobre datos sin patrón.',
      'La probabilidad de sobreajuste (PBO) es del 31,25 %: cuanto más alta, más probable es que lo mejor del entrenamiento sea suerte, y por encima del 50 % la búsqueda no congela nada.',
    ]);
  });

  it('interrumpida, sin finalistas, un filtro que nadie pasa, sin filtros, un control que aprueba y sin PBO', () => {
    const interrupted = clone(FIXTURE.summary);
    interrupted.outcome = 'interrupted';
    interrupted.finished_at_utc = '2026-11-25T01:00:00.000Z';
    interrupted.finalists = [];
    interrupted.pbo = null;
    const [market, shuffled, r100] = interrupted.series;
    if (market === undefined || shuffled === undefined || r100 === undefined) {
      throw new Error('El ejemplo tiene tres series.');
    }
    // La lista tiene una fila por candidata, también las repetidas.
    market.duplicates = 0;
    market.list.row_count -= 1;
    shuffled.duplicates = 3;
    shuffled.list.row_count += 2;
    shuffled.control = 'approved';
    r100.control = 'not_computed';
    expect(researchSearchSummarySchema.safeParse(interrupted).success).toBe(true);
    const sentences = summarySentences(interrupted, FIXTURE.spec.market);
    expect(sentences[0]).toBe(
      'Se interrumpió por el tope de 48 horas: el resumen cuenta lo que llegó a evaluar hasta el 25 nov 2026, 01:00:00 UTC, después de 48 h.',
    );
    expect(sentences[1]).toBe(
      'En la serie del mercado, Oro (frxXAUUSD), evaluó 50002 candidatas: 50000 al azar, 2 evolutivas y 0 de Optuna. Midió 2 en validación.',
    );
    expect(sentences[2]).toContain('; otras 3 salieron repetidas y no se evaluaron otra vez.');
    // Sin finalistas no hay filtros que contar.
    expect(sentences.slice(4)).toEqual([
      'No dejó ninguna finalista.',
      'El control con la serie barajada aprobó alguna candidata sobre datos sin patrón: es una mala señal, y el informe semanal dice si los controles fallan.',
      'El control con R_100 no tiene resultado: no se calculó.',
      'La probabilidad de sobreajuste (PBO) no se calculó.',
    ]);

    // La serie del mercado cortada antes de su validación: sin medidas, sin filtros y sin finalistas.
    const cut = clone(interrupted);
    const cutMarket = cut.series[0];
    if (cutMarket === undefined) throw new Error('El ejemplo tiene la serie del mercado.');
    cutMarket.validation_measurements = 0;
    cutMarket.statistics.validation = { count: 0, sum_micros: '0', sum_squares_micros: '0' };
    cutMarket.filters = [];
    expect(researchSearchSummarySchema.safeParse(cut).success).toBe(true);
    expect(summarySentences(cut, FIXTURE.spec.market)).toContain(
      'No dejó ninguna finalista: no llegó a medir ninguna candidata en validación.',
    );

    const none = clone(FIXTURE.summary);
    const noneMarket = none.series[0];
    if (noneMarket === undefined) throw new Error('El ejemplo tiene la serie del mercado.');
    noneMarket.filters = [{ filter: 'min_sample', passed: 0 }];
    expect(summarySentences(none, FIXTURE.spec.market)).toContain(
      'Ninguna pasó todos los filtros: no encontró nada que proponer.',
    );
    noneMarket.filters = [];
    // Sin filtros: en una búsqueda que puede congelar, sobre ticks de R_100 o del oro, el motor los
    // calcula después del resumen desde el PR 6b de ADR-0025, que se sabe si algún control salió
    // calculado; en las demás, desde el PR del informe semanal, y el informe 1.1.0 los cuenta
    // (ADR-0023 §14, precisiones de esos PR).
    const freezable = summarySentences(none, { symbol: 'R_100', data: 'ticks' });
    expect(freezable).toContain(
      'El resumen no trae los filtros de la serie del mercado: el motor los calcula después, con la repetición de sus finalistas, si los estadísticos de su familia llegan a tiempo. Un informe semanal de la versión 1.1.0 dice cuántas finalistas pasaron cada uno; uno anterior no los guardaba. Los de una versión congelada que dependen de ella los vuelve a calcular buoh con su réplica, y su informe de evidencia los dice.',
    );
    expect(summarySentences(none, { symbol: 'frxXAUUSD', data: 'ticks' })).toEqual(freezable);
    const unknown = clone(none);
    for (const series of unknown.series) {
      if (series.role !== 'market') series.control = 'not_computed';
    }
    expect(summarySentences(unknown, { symbol: 'R_100', data: 'ticks' })).toContain(
      'El resumen no trae los filtros de la serie del mercado. Desde su versión del 23 de diciembre de 2026, el motor los calcula después, con la repetición de sus finalistas, si los estadísticos de su familia llegan a tiempo, y un informe semanal de la versión 1.1.0 dice cuántas pasaron cada uno; una versión anterior no los calculaba, y este resumen no dice cuál lo hizo. Los de una versión congelada que dependen de ella los vuelve a calcular buoh con su réplica, y su informe de evidencia los dice.',
    );
    for (const market of [
      { symbol: 'frxXAUUSD', data: 'deriv_candles' },
      { symbol: 'R_100', data: 'deriv_candles' },
      { symbol: 'cryBTCUSD', data: 'ticks' },
    ] as const) {
      expect(summarySentences(none, market)).toContain(
        'El resumen no trae los filtros de la serie del mercado. Esta búsqueda no puede congelar: solo se congela sobre ticks de R_100 o del oro. Un motor que escribe el informe semanal 1.1.0 los calcula igual después, con la repetición de sus finalistas, y ese informe cuenta cuántas pasaron cada uno y, como hallazgos, las que habría congelado sobre ticks de R_100 o del oro; uno anterior no los calculaba en estas búsquedas.',
      );
    }
  });

  it('una búsqueda puede congelar solo sobre ticks de los mercados de EVALUATION_LIVE_SYMBOLS', () => {
    for (const symbol of Object.keys(SYMBOL_NAMES) as (keyof typeof SYMBOL_NAMES)[]) {
      for (const data of ['ticks', 'deriv_candles'] as const) {
        expect(canFreeze({ symbol, data }), `${symbol} ${data}`).toBe(
          data === 'ticks' && (EVALUATION_LIVE_SYMBOLS as readonly string[]).includes(symbol),
        );
      }
    }
  });

  it('la lista dice el resultado de cada fila, y el detalle, el resumen en palabras', () => {
    const list = renderToStaticMarkup(
      <BusquedasView
        state={{
          kind: 'ready',
          readAtUtc: READ_AT,
          data: {
            searches: [
              {
                search_id: OTHER_ID,
                registered_at_utc: '2026-11-24T00:00:00.000Z',
                market: FIXTURE.spec.market,
                windows: FIXTURE.spec.windows,
                summary: null,
              },
              {
                search_id: SEARCH_ID,
                registered_at_utc: '2026-11-23T00:59:00.000Z',
                market: FIXTURE.spec.market,
                windows: FIXTURE.spec.windows,
                summary: summaryOf('completed', 0),
              },
            ],
            truncated: false,
          },
        }}
        currentSearchId={OTHER_ID}
      />,
    );
    // La nota de la lista: desde cuándo y en qué búsquedas calcula el motor los filtros.
    expect(list).toContain(
      'desde el 23 de diciembre de 2026, en una búsqueda sobre ticks de R_100 o del oro, sus filtros los calcula el motor con su repetición, si los estadísticos de su familia llegan a tiempo, y los de una versión congelada los dice su informe de evidencia.',
    );
    expect(list).toContain('<th scope="col">Resultado</th>');
    expect(list).toContain('En curso: el resultado llega con su resumen, al terminar.');
    expect(list).toContain(
      'Terminó sin finalistas: no llegó a medir ninguna candidata en validación.',
    );
    expect(list).toContain('no una estrategia que funcione');

    const detail = renderToStaticMarkup(
      <BusquedaView
        state={{
          kind: 'ready',
          readAtUtc: READ_AT,
          data: {
            search_id: SEARCH_ID,
            registered_at_utc: '2026-11-23T00:59:00.000Z',
            spec: FIXTURE.spec,
            summary: {
              summary_id: `sha256:${FIXTURE.summary_sha256}`,
              summarized_at_utc: '2026-11-24T20:31:00.000Z',
              summary: FIXTURE.summary,
            },
          },
        }}
      />,
    );
    expect(detail).toContain('<h4>En palabras</h4>');
    expect(detail).toContain(
      '<li>Terminó el 24 nov 2026, 20:30:00 UTC, después de 43 h 30 min.</li>',
    );
  });
});

describe('el informe semanal en frases (punto 9)', () => {
  it('el informe del ejemplo: búsquedas, finalistas, lo que no encontró, la propuesta, controles, paridad y patrones', () => {
    expect(reportSentences(FIXTURE.report)).toEqual([
      'Esa semana el motor corrió 2 búsquedas: 1 terminada y 1 en curso al cerrar la semana, con 51002 candidatas evaluadas en total.',
      'Las que acabaron dejaron 1 finalista, medida en validación.',
      'No dejó ninguna finalista en EUR/USD (frxEURUSD) con velas de Deriv: no llegó a medir ninguna candidata en validación.',
      'Propone congelar 1 candidata: una propuesta no es evidencia ni una aprobación, y pasa por la congelación, la réplica y la revisión técnica de la API, la prueba fuera de muestra y la aprobación del propietario.',
      'Los controles no fallan: 0 de los últimos 2 de la versión 1.0.0 aprobaron alguna candidata sobre datos sin patrón, y fallan con 4 o más.',
      'No registró ninguna diferencia de paridad con el evaluador de buoh.',
      'El estudio midió 2 patrones en la ventana de entrenamiento: describen los datos y no son evidencia ni una señal.',
    ]);
  });

  it('una semana sin búsquedas, sin controles que contar ni patrones', () => {
    const empty: ReportV1 = {
      ...clone(FIXTURE.report),
      searches: [],
      candidates_evaluated: 0,
      controls: { engine_version: '1.0.0', considered: 0, approved: 0, failing: false },
      proposals: [],
      not_found: [],
      patterns: [],
    };
    expect(researchWeeklyReportSchema.safeParse(empty).success).toBe(true);
    expect(reportSentences(empty)).toEqual([
      'Esa semana el motor no corrió ninguna búsqueda.',
      'No propone congelar ninguna estrategia.',
      'Todavía no hay controles de la versión 1.0.0 que contar.',
      'No registró ninguna diferencia de paridad con el evaluador de buoh.',
      'El estudio no midió patrones esa semana.',
    ]);
  });

  it('los controles que fallan, la paridad, las inconsistentes, lo encontrado fuera de lo que se congela y las interrumpidas', () => {
    const [completed, running] = FIXTURE.report.searches;
    if (completed === undefined || running === undefined) {
      throw new Error('El informe del ejemplo tiene dos búsquedas.');
    }
    const bad: ReportV1 = {
      ...clone(FIXTURE.report),
      engine_versions: ['1.0.0', '1.1.0'],
      searches: [
        { ...completed, status: 'interrupted', finalists: 0 },
        { ...running, status: 'interrupted', summary_sha256: '1'.repeat(64), finalists: 2 },
      ],
      controls: { engine_version: '1.0.0', considered: 20, approved: 4, failing: true },
      parity_mismatch_versions: ['1.0.0', '1.1.0'],
      inconsistent_searches: [completed.search_id],
      proposals: [],
      not_live_findings: [
        { search_id: running.search_id, candidate_number: 1, strategy_version_id: OTHER_ID },
        { search_id: running.search_id, candidate_number: 2, strategy_version_id: OTHER_ID },
      ],
      not_found: [],
    };
    expect(researchWeeklyReportSchema.safeParse(bad).success).toBe(true);
    expect(reportSentences(bad)).toEqual([
      'Esa semana el motor corrió 2 búsquedas: 2 interrumpidas en el tope de 48 horas, con 51002 candidatas evaluadas en total.',
      'Las que acabaron dejaron 2 finalistas, medidas en validación.',
      'No propone congelar ninguna estrategia.',
      'Encontró 2 candidatas en otros mercados o en velas, que no se congelan: solo se proponen las de los ticks de R_100 y del oro, lo que buoh captura en vivo.',
      'Los controles fallan: 4 de los últimos 20 de la versión 1.0.0 aprobaron alguna candidata sobre datos sin patrón, así que el motor no congela nada, de ningún mercado, hasta una versión nueva.',
      'Las versiones 1.0.0 y 1.1.0 tuvieron diferencias de paridad con el evaluador de buoh: no se congela nada de ellas desde entonces.',
      'La API marcó 1 búsqueda inconsistente: no pudo repetir sus cifras desde sus listas, y no se congela nada de su familia mientras se solape con ella.',
      'El estudio midió 2 patrones en la ventana de entrenamiento: describen los datos y no son evidencia ni una señal.',
    ]);
    const one = { ...bad, parity_mismatch_versions: ['1.1.0'] };
    expect(reportSentences(one)).toContain(
      'La versión 1.1.0 tuvo diferencias de paridad con el evaluador de buoh: no se congela nada de ella desde entonces.',
    );
    const notFailing = { ...bad, controls: { ...bad.controls, approved: 1, failing: false } };
    expect(reportSentences(notFailing)).toContain(
      'Los controles no fallan: 1 de los últimos 20 de la versión 1.0.0 aprobó alguna candidata sobre datos sin patrón, y fallan con 4 o más.',
    );
  });

  it('una semana solo con búsquedas en curso no cuenta finalistas, y las terminadas sin ninguna lo dicen', () => {
    const [completed, running] = FIXTURE.report.searches;
    if (completed === undefined || running === undefined) {
      throw new Error('El informe del ejemplo tiene dos búsquedas.');
    }
    const onlyRunning: ReportV1 = {
      ...clone(FIXTURE.report),
      searches: [running],
      candidates_evaluated: running.candidates_evaluated,
      proposals: [],
    };
    expect(researchWeeklyReportSchema.safeParse(onlyRunning).success).toBe(true);
    const sentences = reportSentences(onlyRunning);
    expect(sentences.slice(0, 2)).toEqual([
      'Esa semana el motor corrió 1 búsqueda: 1 en curso al cerrar la semana, con 1000 candidatas evaluadas en total.',
      'Ninguna acabó esa semana, así que todavía no hay finalistas que contar.',
    ]);
    const none: ReportV1 = {
      ...clone(FIXTURE.report),
      searches: [{ ...completed, finalists: 0 }, running],
      proposals: [],
    };
    expect(reportSentences(none)).toContain(
      'Las que acabaron no dejaron finalistas medidas en validación.',
    );
  });

  it('el informe 1.1.0 del ejemplo: lo que congeló, los filtros del mercado y lo que encontró', () => {
    expect(reportSentences(FIXTURE.report_1_1)).toEqual([
      'Esa semana el motor corrió 3 búsquedas: 2 terminadas y 1 en curso al cerrar la semana, con 71002 candidatas evaluadas en total.',
      'Las que acabaron dejaron 3 finalistas, medidas en validación.',
      'No dejó ninguna finalista en EUR/USD (frxEURUSD) con velas de Deriv: no llegó a medir ninguna candidata en validación.',
      'Congeló 1 candidata que pasó todos los filtros: una congelación no es evidencia ni una aprobación, y pasa por la réplica y la revisión técnica de la API, la prueba fuera de muestra y la aprobación del propietario.',
      '2 búsquedas de la semana tienen los filtros de su serie del mercado, calculados con la repetición de sus finalistas esa semana o antes: la tabla de búsquedas dice cuántas pasaron cada uno.',
      'Encontró 1 candidata en otros mercados o en velas, que no se congelan: solo se proponen las de los ticks de R_100 y del oro, lo que buoh captura en vivo.',
      'Los controles no fallan: 0 de los últimos 2 de la versión 1.0.0 aprobaron alguna candidata sobre datos sin patrón, y fallan con 4 o más.',
      'No registró ninguna diferencia de paridad con el evaluador de buoh.',
      'El estudio midió 2 patrones en la ventana de entrenamiento: describen los datos y no son evidencia ni una señal.',
    ]);
  });

  it('una versión detenida con sus aprobados fuera de los 20, una de demostración y la paridad con su hora', () => {
    const [proposal] = FIXTURE.report_1_1.proposals;
    if (proposal === undefined) {
      throw new Error('El informe 1.1.0 del ejemplo tiene una propuesta.');
    }
    const report: ReportV11 = {
      ...clone(FIXTURE.report_1_1),
      engine_versions: ['0.9.0', '1.0.0'],
      controls: {
        engine_version: '1.0.0',
        considered: 20,
        approved: 1,
        failing: false,
        stopped_since_utc: '2026-11-28T12:00:00.000Z',
      },
      parity_mismatches: [{ engine_version: '0.9.0', found_at_utc: '2026-11-24T08:00:00.000Z' }],
      proposals: [{ ...proposal, demonstration: true }],
    };
    expect(researchWeeklyReportSchema.safeParse(report).success).toBe(true);
    const sentences = reportSentences(report);
    expect(sentences).toContain(
      'Congeló 1 candidata de demostración, sin ventaja demostrada: ninguna finalista de su búsqueda pasó todos los filtros, y sirve solo para probar el motor shadow; también pasa por la réplica y la revisión técnica de la API, la prueba fuera de muestra y la aprobación del propietario.',
    );
    expect(sentences).not.toContain('No propone congelar ninguna estrategia.');
    expect(sentences).toContain(
      'La versión 1.0.0 sigue detenida desde el 28 nov 2026, 12:00:00 UTC: sus controles fallaron, y no congela nada, de ningún mercado, hasta una versión nueva, aunque de sus últimos 20 controles solo 1 aprobó alguna candidata.',
    );
    expect(sentences).toContain(
      'La versión 0.9.0 tuvo diferencias de paridad con el evaluador de buoh: no se congela nada de ella desde entonces.',
    );
    const html = renderToStaticMarkup(
      <InformeView
        state={{
          kind: 'ready',
          readAtUtc: READ_AT,
          data: { object_sha256: '5'.repeat(64), report },
        }}
      />,
    );
    expect(html).toContain('La versión sigue detenida');
    expect(html).toContain('desde el 28 nov 2026, 12:00:00 UTC el motor no congela nada');
    expect(html).toContain('Candidata de demostración, sin ventaja demostrada');
    expect(html).toContain('en la versión 0.9.0, desde el 24 nov 2026, 08:00:00 UTC');
  });

  it('la tarjeta 1.1.0 da los filtros del mercado de cada búsqueda y la hora de cada congelación', () => {
    const html = renderToStaticMarkup(
      <InformeView
        state={{
          kind: 'ready',
          readAtUtc: READ_AT,
          data: { object_sha256: '5'.repeat(64), report: FIXTURE.report_1_1 },
        }}
      />,
    );
    expect(html).toContain('<th scope="col">Filtros del mercado</th>');
    expect(html).toContain(
      '1 con sus filtros: Costos ×1,5 y latencia de 2000 ms, 1; Sharpe deflactado, 1; Muestra mínima, 1; Vecinas, 1; Subventanas, 1',
    );
    expect(html).toContain('Sin calcular');
    expect(html).toContain('<th scope="col">Congelada</th>');
    expect(html).toContain('25 nov 2026, 10:00:00 UTC');
    expect(html).toContain('Pasó todos los filtros');
    // Un informe 1.0.0 no tiene esas columnas.
    const old = renderToStaticMarkup(
      <InformeView
        state={{
          kind: 'ready',
          readAtUtc: READ_AT,
          data: { object_sha256: '5'.repeat(64), report: FIXTURE.report },
        }}
      />,
    );
    expect(old).not.toContain('Filtros del mercado');
    expect(old).not.toContain('Congelada');
  });

  it('el informe elegido empieza por sus frases', () => {
    const html = renderToStaticMarkup(
      <InformeView
        state={{
          kind: 'ready',
          readAtUtc: READ_AT,
          data: {
            object_sha256: '5'.repeat(64),
            report: FIXTURE.report,
          },
        }}
      />,
    );
    const words = html.indexOf('<h4>En palabras</h4>');
    expect(words).toBeGreaterThan(-1);
    expect(words).toBeLessThan(html.indexOf('Versiones del motor'));
    expect(html).toContain('<li>Propone congelar 1 candidata: ');
  });
});

describe('la ayuda de una línea para cada término (punto 11)', () => {
  const terms = ENGINE_HELP.flatMap((group) => group.terms);

  it('cada ayuda es una sola frase corta, y cada término sale una vez', () => {
    for (const { term, help } of terms) {
      expect(term.length).toBeGreaterThan(0);
      expect(help, term).not.toMatch(/\n/u);
      expect(help, term).toMatch(/\.$/u);
      expect(help.slice(0, -1), term).not.toMatch(/\.\s/u);
      expect(help.length, term).toBeLessThanOrEqual(160);
    }
    expect(new Set(terms.map((item) => item.term)).size).toBe(terms.length);
  });

  it('explica cada fase, cada control, cada filtro y cada patrón que nombra el panel, y los términos de ADR-0027', () => {
    const named = new Set(terms.map((item) => item.term));
    const expected = [
      ...Object.values(PHASE_NAMES),
      ROLE_NAMES.shuffled,
      ROLE_NAMES.r_100,
      ...Object.values(FILTER_NAMES),
      ...Object.values(PATTERN_NAMES),
      // Los que nombran ADR-0027 §1 y las tarjetas del motor, sus búsquedas y sus informes.
      'Nota de cada minuto',
      'Estado de cada hora',
      'Presupuesto',
      'Ritmo',
      'Pronóstico',
      'Tope de 48 horas',
      'Agenda',
      'Memoria anónima',
      'Tendencia',
      'Actualizador',
      'Punto de control',
      'Finalista',
      'Entrenamiento',
      'Validación',
      'Probabilidad de sobreajuste (PBO)',
      'Sharpe diario',
      'CI',
      'Historia',
      'Lotes',
      'Réplica',
      'Revisión técnica',
      'Paridad',
      'Búsqueda inconsistente',
      'Tramo verificado',
      'Secuencia',
      'Log',
      'Verificación',
    ];
    for (const term of expected) {
      expect(named.has(term), term).toBe(true);
    }
  });

  it('el glosario: una tabla por tema, cada una con su ancla, y el motor enlaza a la suya (ADR-0032 §6)', () => {
    const html = renderToStaticMarkup(<AyudaView />);
    expect(html).toContain('Qué significa cada término');
    expect(html.match(/<table/gu)).toHaveLength(ENGINE_HELP.length);
    // Cada tema, con su ancla, una sola vez.
    expect(new Set(ENGINE_HELP.map((group) => group.id)).size).toBe(ENGINE_HELP.length);
    for (const group of ENGINE_HELP) {
      expect(html.split(`id="${glossaryAnchor(group.id)}"`)).toHaveLength(2);
    }
    expect(html).toContain(
      '<th scope="row" class="w-small">Probabilidad de sobreajuste (PBO)</th>',
    );
    expect(html).not.toContain('<button');
    const motor = renderToStaticMarkup(<MotorView state={{ kind: 'loading' }} />);
    expect(motor).toContain(`href="${GLOSSARY_PATH}#glosario-motor"`);
    expect(motor).not.toContain('más abajo');
  });

  it('el «?» de una tarjeta lleva a la tabla de su tema, con su nombre para el lector de pantalla', () => {
    expect(GLOSSARY_PATH).toBe('/laboratorio/glosario');
    expect(glossaryHref('busquedas')).toBe('/laboratorio/glosario#glosario-busquedas');
    const html = renderToStaticMarkup(<HelpLink topic="motor" />);
    expect(html).toContain('href="/laboratorio/glosario#glosario-motor"');
    expect(html).toContain('<span aria-hidden="true">?</span>');
    expect(html).toContain(
      '<span class="b-visually-hidden">Qué significa cada término: El motor y su VPS</span>',
    );
  });
});
