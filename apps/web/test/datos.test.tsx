/**
 * La sección Datos de la web servida por la API (`F2-UI-001`; ADR-0020 §10; concepto de interfaz
 * §14): la forma de la respuesta, contrastada con el esquema de `@buoh/contracts`; sus textos; la
 * vista en cada estado, sin controles para cambiar nada; y la lectura de la API, sin el token CSRF.
 * Los datasets son sintéticos, con la forma de los que publicó producción.
 */
import {
  dataDatasetsPageSchema,
  dataDatasetSummariesSchema,
  type DataDataset,
  type DataDatasetSequenceSummary,
  type DataDatasetSummaries,
  type DataDatasetsPage,
} from '@buoh/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { api } from '../src/components/auth/api';
import { DatosReal } from '../src/components/DatosReal';
import {
  DatasetsPublicadosView,
  sequenceFoldId,
  type DatasetsState,
} from '../src/components/datos/DatasetsPublicados';
import { DatasetDetalle } from '../src/components/datos/Detalle';
import { loadPageOrLast } from '../src/components/Paginas';
import {
  datasetEnd,
  datasetIncidents,
  datasetPeriod,
  datasetRecords,
  incidentBadgeText,
  sequenceInterval,
  sequenceTitle,
  summaryText,
  verificationText,
} from '../src/components/datos/datasets';
import {
  CLOSED,
  goToPage,
  pageFailed,
  pageNote,
  pageReceived,
  shownPage,
  toggleSequence,
  type SequencePages,
} from '../src/components/datos/paginas';
import {
  DATA_DATASETS_PAGE_SIZE,
  readDatasetSummaries,
  readDatasetsPage,
} from '../src/components/datos/respuesta';

const hex = (digit: string) => digit.repeat(64);

const CLEAN = {
  dataset_id: `sha256:${hex('1')}`,
  publication_id: '019b76da-a800-7000-8000-000000000042',
  published_at_utc: '2026-11-14T12:21:23.290Z',
  source: 'deriv_options',
  symbols: ['R_100'],
  log: 1,
  first_segment: 0,
  last_segment: 71,
  event_time_from_utc: '2026-11-01T00:06:06.000Z',
  event_time_to_utc: '2026-11-01T05:59:58.000Z',
  source_event_count: 11_226,
  raw_frame_count: 11_200,
  normalized_tick_count: 11_190,
  incident_count: 3,
  condition_event_count: 2,
  quality_rule_version: '3.0.0',
  quality_profile_id: 'deriv_options-publication-v1-R_100',
  clean: true,
  pending_continuity_symbols: [],
  open_condition_types: [],
  incidents: [
    { incident_type: 'connection_lost', severity: 'warning', count: 1 },
    { incident_type: 'duplicate_exact', severity: 'info', count: 2 },
  ],
  verifications: {
    verify_only: {
      status: 'passed',
      verified_at_utc: '2026-11-14T12:21:33.759Z',
      error_code: null,
    },
    recompute: { status: 'passed', verified_at_utc: '2026-11-14T12:21:46.868Z', error_code: null },
  },
  batch: null,
} satisfies DataDataset;

const OPEN = {
  ...CLEAN,
  dataset_id: `sha256:${hex('2')}`,
  publication_id: '019b76da-a800-7000-8000-000000000041',
  published_at_utc: '2026-11-14T12:16:00.000Z',
  first_segment: 72,
  last_segment: 142,
  event_time_from_utc: null,
  event_time_to_utc: null,
  normalized_tick_count: 0,
  incident_count: 0,
  clean: false,
  pending_continuity_symbols: ['R_100'],
  open_condition_types: ['connection_lost'],
  incidents: [],
  verifications: {
    verify_only: {
      status: 'failed',
      verified_at_utc: '2026-11-14T12:16:10.000Z',
      error_code: 'STORAGE_OBJECT_MISMATCH',
    },
    recompute: null,
  },
} satisfies DataDataset;

/** Un día de velas de los lotes (core 1.1.0), con su horario y las incidencias de los lotes. */
const CANDLES = {
  ...CLEAN,
  dataset_id: `sha256:${hex('3')}`,
  publication_id: '019b76da-a800-7000-8000-000000000043',
  published_at_utc: '2026-11-27T00:05:00.000Z',
  symbols: ['frxEURUSD', 'frxXAUUSD'],
  first_segment: 0,
  last_segment: 4,
  event_time_from_utc: null,
  event_time_to_utc: null,
  source_event_count: 19,
  raw_frame_count: 15,
  normalized_tick_count: 0,
  incident_count: 4,
  condition_event_count: 0,
  quality_rule_version: '4.0.0',
  quality_profile_id: 'deriv_options-lotes-v1-velas',
  incidents: [
    { incident_type: 'candle_missing', severity: 'error', count: 2 },
    { incident_type: 'candle_repeated', severity: 'warning', count: 1 },
    { incident_type: 'contract_rejected', severity: 'warning', count: 1 },
  ],
  batch: {
    candle_time_from_utc: '2026-11-26T00:00:00.000Z',
    candle_time_to_utc: '2026-11-26T23:59:00.000Z',
    market_candle_count: 2879,
    trading_session_count: 1,
    contract_offer_count: 0,
    contract_quote_count: 0,
  },
} satisfies DataDataset;

/** Una página entera, la 1 de 1, de la secuencia con esos datasets. */
const pageOf = (sequence: string, datasets: Record<string, unknown>[]) => ({
  sequence,
  page: 1,
  page_count: 1,
  dataset_count: Math.max(datasets.length, 1),
  datasets,
});
/** Solo R_100, con esos datasets. */
const inR100 = (...datasets: Record<string, unknown>[]) => pageOf('R_100', datasets);

const LIVE = pageOf('R_100', [CLEAN, OPEN]) as DataDatasetsPage;
const CANDLES_PAGE = pageOf('lotes_velas', [CANDLES]) as DataDatasetsPage;

const SUMMARY_R100: DataDatasetSequenceSummary = {
  sequence: 'R_100',
  dataset_count: 2,
  latest_published_at_utc: CLEAN.published_at_utc,
  verified_count: 1,
  failed_count: 1,
  pending_count: 0,
  with_incidents_count: 1,
};
const SUMMARY_CANDLES: DataDatasetSequenceSummary = {
  sequence: 'lotes_velas',
  dataset_count: 21,
  latest_published_at_utc: CANDLES.published_at_utc,
  verified_count: 0,
  failed_count: 0,
  pending_count: 21,
  with_incidents_count: 1,
};
const SUMMARIES: DataDatasetSummaries = { sequences: [SUMMARY_R100, SUMMARY_CANDLES] };

/** La página que dice ser: su secuencia y su número, como la pide la web. */
function readAnyPage(value: unknown) {
  const record = (typeof value === 'object' && value !== null ? value : {}) as Record<
    string,
    unknown
  >;
  return readDatasetsPage(value, String(record.sequence), Number(record.page));
}

describe('la respuesta de los datasets, como el contrato', () => {
  const samples: unknown[] = [
    LIVE,
    // A igual hora, la de publication_id mayor primero.
    inR100(
      {
        ...OPEN,
        published_at_utc: CLEAN.published_at_utc,
        publication_id: 'ffffffff-ffff-7fff-bfff-ffffffffffff',
      },
      CLEAN,
    ),
    CANDLES_PAGE,
    // Después de la última, vacía, con los totales.
    { ...LIVE, page: 2, datasets: [] },
    {
      sequence: 'lotes_velas',
      page: 2,
      page_count: 2,
      dataset_count: 21,
      datasets: [CANDLES],
    },
    pageOf('lotes_cotizaciones', [
      {
        ...CANDLES,
        incident_count: 0,
        incidents: [],
        batch: {
          ...CANDLES.batch,
          candle_time_from_utc: null,
          candle_time_to_utc: null,
          market_candle_count: 0,
          trading_session_count: 0,
          contract_quote_count: 760,
        },
      },
    ]),
    inR100({
      ...CLEAN,
      verifications: {
        verify_only: {
          status: 'incomplete',
          verified_at_utc: CLEAN.published_at_utc,
          error_code: null,
        },
        recompute: {
          status: 'incomplete',
          verified_at_utc: CLEAN.published_at_utc,
          error_code: 'CHILD_TIMEOUT',
        },
      },
    }),
  ];

  it('acepta lo que acepta el esquema', () => {
    for (const sample of samples) {
      expect(dataDatasetsPageSchema.safeParse(sample).success).toBe(true);
      expect(readAnyPage(sample)).toEqual(sample);
    }
  });

  it('rechaza, como el esquema, cada regla entre campos', () => {
    const one = (value: Record<string, unknown>) => inR100(value);
    const invalid: unknown[] = [
      inR100(OPEN, CLEAN),
      inR100(CLEAN, CLEAN),
      // A igual hora, por publication_id de mayor a menor.
      inR100(CLEAN, {
        ...OPEN,
        published_at_utc: CLEAN.published_at_utc,
        publication_id: 'ffffffff-ffff-7fff-bfff-ffffffffffff',
      }),
      // Sus totales y los datasets que le tocan.
      { ...LIVE, dataset_count: 3 },
      { ...LIVE, page_count: 2 },
      { ...LIVE, dataset_count: 0, datasets: [] },
      { ...LIVE, page: 0 },
      { ...LIVE, page: 100_000 },
      { ...LIVE, page: 2 },
      { ...LIVE, sequence: 'lotes velas' },
      { ...LIVE, truncated: false },
      { sequences: [LIVE] },
      // El período de las velas, null exactamente sin velas y en orden.
      one({ ...CANDLES, batch: { ...CANDLES.batch, candle_time_to_utc: null } }),
      one({ ...CANDLES, batch: { ...CANDLES.batch, market_candle_count: 0 } }),
      one({
        ...CANDLES,
        batch: {
          ...CANDLES.batch,
          candle_time_from_utc: CANDLES.batch.candle_time_to_utc,
          candle_time_to_utc: CANDLES.batch.candle_time_from_utc,
        },
      }),
      one({ ...CANDLES, batch: { ...CANDLES.batch, extra: 1 } }),
      one({ ...CLEAN, batch: undefined }),
      one({ ...CLEAN, first_segment: 72 }),
      one({ ...CLEAN, event_time_to_utc: null }),
      one({ ...CLEAN, normalized_tick_count: 0 }),
      one({
        ...CLEAN,
        event_time_from_utc: CLEAN.event_time_to_utc,
        event_time_to_utc: CLEAN.event_time_from_utc,
      }),
      one({ ...CLEAN, raw_frame_count: CLEAN.source_event_count + 1 }),
      one({ ...CLEAN, incident_count: 4 }),
      one({ ...CLEAN, incidents: [...CLEAN.incidents].reverse() }),
      one({ ...CLEAN, incidents: [{ incident_type: 'otra', severity: 'info', count: 3 }] }),
      one({ ...CLEAN, pending_continuity_symbols: ['R_100'] }),
      one({ ...OPEN, clean: true }),
      one({ ...CLEAN, symbols: ['R_50', 'R_100'] }),
      one({ ...CLEAN, symbols: [] }),
      one({
        ...CLEAN,
        verifications: {
          ...CLEAN.verifications,
          verify_only: { ...CLEAN.verifications.verify_only, error_code: 'X' },
        },
      }),
      one({
        ...OPEN,
        verifications: {
          ...OPEN.verifications,
          verify_only: { ...OPEN.verifications.verify_only, error_code: null },
        },
      }),
      one({
        ...OPEN,
        verifications: {
          ...OPEN.verifications,
          verify_only: { ...OPEN.verifications.verify_only, error_code: 'con un mensaje' },
        },
      }),
      one({ ...CLEAN, quality_rule_version: '3' }),
      one({ ...CLEAN, publication_id: '00000000-0000-4000-8000-000000000001' }),
      one({ ...CLEAN, log: 1_000_000 }),
      one({ ...CLEAN, extra: 1 }),
      {
        ...LIVE,
        dataset_count: 21,
        page_count: 2,
        datasets: Array.from({ length: DATA_DATASETS_PAGE_SIZE + 1 }, (_, index) => ({
          ...CLEAN,
          dataset_id: `sha256:${index.toString(16).padStart(64, '0')}`,
        })),
      },
    ];
    for (const value of invalid) {
      expect(
        dataDatasetsPageSchema.safeParse(value).success,
        JSON.stringify(value).slice(0, 200),
      ).toBe(false);
      expect(readAnyPage(value), JSON.stringify(value).slice(0, 200)).toBeNull();
    }
    // La página que se pidió: otra secuencia u otro número no es ella.
    expect(readDatasetsPage(LIVE, 'R_100', 1)).toEqual(LIVE);
    expect(readDatasetsPage(LIVE, 'lotes_velas', 1)).toBeNull();
    expect(readDatasetsPage(LIVE, 'R_100', 2)).toBeNull();
  });

  function seeded(seed: number) {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const POOL: unknown[] = [
    null,
    0,
    1,
    3,
    -1,
    1.5,
    '',
    'x',
    'R_100',
    'R_50',
    true,
    false,
    [],
    {},
    '2026-11-01T00:06:06.000Z',
    '2026-11-14T12:21:23.290Z',
    '2026-11-14T12:21:23Z',
    'deriv_options',
    'passed',
    'failed',
    'incomplete',
    'connection_lost',
    'duplicate_exact',
    'event_gap_unresolved',
    'candle_missing',
    'lotes_velas',
    'info',
    'warning',
    'STORAGE_OBJECT_MISMATCH',
    '3.0.0',
    `sha256:${hex('e')}`,
    '01900000-0000-7000-8000-000000000099',
    999_999,
    1_000_000,
  ];

  /** Cambia una cosa al azar: borra, añade o reemplaza un campo, o reordena una lista. */
  function mutate(value: unknown, random: () => number): unknown {
    const copy = structuredClone(value);
    const holders: (Record<string, unknown> | unknown[])[] = [];
    const walk = (node: unknown) => {
      if (Array.isArray(node)) {
        holders.push(node);
        node.forEach(walk);
      } else if (typeof node === 'object' && node !== null) {
        holders.push(node as Record<string, unknown>);
        Object.values(node).forEach(walk);
      }
    };
    walk(copy);
    const holder = holders[Math.floor(random() * holders.length)];
    const pick = POOL[Math.floor(random() * POOL.length)];
    if (holder === undefined) {
      return pick;
    }
    if (Array.isArray(holder)) {
      const choice = random();
      if (holder.length > 0 && choice < 0.3) {
        holder.splice(Math.floor(random() * holder.length), 1);
      } else if (holder.length > 0 && choice < 0.6) {
        holder.push(structuredClone(holder[Math.floor(random() * holder.length)]));
      } else if (choice < 0.8) {
        holder.reverse();
      } else {
        holder[Math.floor(random() * Math.max(holder.length, 1))] = pick;
      }
      return copy;
    }
    const keys = Object.keys(holder);
    const choice = random();
    const key = keys[Math.floor(random() * keys.length)];
    if (key !== undefined && choice < 0.2) {
      Reflect.deleteProperty(holder, key);
    } else if (choice < 0.3) {
      holder.extra = pick;
    } else if (key !== undefined) {
      holder[key] = pick;
    }
    return copy;
  }

  it('da lo mismo que el esquema en miles de respuestas cambiadas al azar', () => {
    const small = samples;
    const random = seeded(2027);
    let accepted = 0;
    for (let round = 0; round < 4000; round += 1) {
      const base = small[round % small.length];
      const value = mutate(round % 5 === 0 ? mutate(base, random) : base, random);
      const expected = dataDatasetsPageSchema.safeParse(value).success;
      expect(readAnyPage(value) !== null, JSON.stringify(value).slice(0, 2000)).toBe(expected);
      accepted += expected ? 1 : 0;
    }
    // Las mutaciones no son todas inválidas: también prueban lo que se acepta.
    expect(accepted).toBeGreaterThan(100);
  }, 30_000);
});

describe('los textos de cada dataset', () => {
  it('el período, cómo terminó, sus incidencias y sus verificaciones', () => {
    expect(datasetPeriod(CLEAN)).toBe('1 nov 2026, 00:06:06 UTC – 1 nov 2026, 05:59:58 UTC');
    expect(datasetPeriod(OPEN)).toBe('Sin ticks');
    expect(datasetEnd(CLEAN)).toBe('Limpio');
    expect(datasetEnd(OPEN)).toBe(
      'Con algo abierto: continuidad pendiente de R_100 y conexión perdida abierta',
    );
    expect(
      datasetEnd({
        ...OPEN,
        pending_continuity_symbols: [],
        open_condition_types: ['connection_lost', 'event_gap_unresolved'],
      }),
    ).toBe('Con algo abierto: conexión perdida y hueco sin resolver abiertos');
    expect(datasetIncidents(CLEAN)).toBe('3: 1 conexión perdida, 2 duplicados exactos');
    expect(datasetIncidents(OPEN)).toBe('Ninguna');
    expect(verificationText(CLEAN.verifications.verify_only)).toBe('Pasó');
    expect(verificationText(OPEN.verifications.verify_only)).toBe('Falló: STORAGE_OBJECT_MISMATCH');
    expect(verificationText(OPEN.verifications.recompute)).toBe('Pendiente');
    expect(
      verificationText({
        status: 'incomplete',
        verified_at_utc: CLEAN.published_at_utc,
        error_code: 'CHILD_TIMEOUT',
      }),
    ).toBe('Sin resultado: CHILD_TIMEOUT');
    expect(
      verificationText({
        status: 'incomplete',
        verified_at_utc: CLEAN.published_at_utc,
        error_code: null,
      }),
    ).toBe('Sin resultado');
  });

  it('en un dataset de los lotes: el período de sus velas, sus registros y las incidencias de los lotes', () => {
    expect(datasetRecords(CLEAN)).toBe('11190 ticks');
    expect(datasetRecords({ ...OPEN, normalized_tick_count: 1 })).toBe('1 tick');
    expect(datasetPeriod(CANDLES)).toBe(
      'Velas de 26 nov 2026, 00:00:00 UTC – 26 nov 2026, 23:59:00 UTC',
    );
    expect(datasetRecords(CANDLES)).toBe('2879 velas y 1 horario');
    expect(datasetIncidents(CANDLES)).toBe(
      '4: 2 tramos sin velas, 1 vela repetida, 1 contrato rechazado',
    );
    // Los tramos sin ticks de la historia (PR 6b de ADR-0021).
    expect(
      datasetIncidents({
        ...CANDLES,
        incident_count: 3,
        incidents: [
          { incident_type: 'tick_gap', severity: 'error', count: 2 },
          { incident_type: 'duplicate_exact', severity: 'warning', count: 1 },
        ],
      }),
    ).toBe('3: 2 tramos sin ticks, 1 duplicado exacto');
    const schedules = {
      ...CANDLES,
      batch: {
        ...CANDLES.batch,
        candle_time_from_utc: null,
        candle_time_to_utc: null,
        market_candle_count: 0,
        trading_session_count: 16,
        contract_offer_count: 8,
      },
    };
    expect(datasetPeriod(schedules)).toBe('Sin ticks ni velas');
    expect(datasetRecords(schedules)).toBe('16 horarios y 8 ofertas de contratos');
    expect(
      datasetRecords({
        ...schedules,
        batch: { ...schedules.batch, trading_session_count: 0, contract_offer_count: 0 },
      }),
    ).toBe('Ninguno');
    expect(
      datasetRecords({
        ...schedules,
        batch: { ...schedules.batch, contract_offer_count: 1, contract_quote_count: 1 },
      }),
    ).toBe('16 horarios, 1 oferta de contratos y 1 cotización');
  });

  it('el nombre y el intervalo de cada secuencia; una que la web no conoce, con su nombre y sin intervalo', () => {
    expect(sequenceTitle('R_100')).toBe('R_100 en vivo');
    expect(sequenceTitle('lotes_velas')).toBe('Lotes: velas de 1 minuto');
    expect(sequenceTitle('lotes_nuevos')).toBe('lotes_nuevos');
    expect(sequenceTitle('toString')).toBe('toString');
    expect(sequenceInterval('lotes_cotizaciones')).toBe(
      'Cada dataset tiene unas 3 horas de cotizaciones, cortadas cada 3 horas desde la medianoche UTC.',
    );
    expect(sequenceTitle('lotes_historia_frxxauusd')).toBe(
      'Historia: oro (frxXAUUSD), un año de ticks',
    );
    expect(sequenceInterval('lotes_historia_r_100')).toBe(
      'Cada dataset tiene un bloque de hasta 6 horas de ticks del año anterior a la captura en vivo, con el horario de su día.',
    );
    expect(sequenceTitle('lotes_historia_velas')).toBe('Historia: velas de 1 minuto, un año');
    expect(sequenceInterval('lotes_historia_velas')).toBe(
      'Cada dataset tiene un día de velas de 1 minuto de los siete mercados reales, del año anterior a las velas de cada día, con el horario de ese día.',
    );
    // El oro llega al techo de 16 000 elementos antes de las 6 horas (ADR-0021 §2).
    expect(sequenceInterval('frxXAUUSD')).toBe(
      'Cada dataset tiene hasta 6 horas de captura, cortadas cerca de las 00:00, 06:00, 12:00 o 18:00 UTC, o antes, a los 16 000 elementos: unas 4 horas con el mercado abierto.',
    );
    expect(sequenceInterval('lotes_nuevos')).toBeNull();
  });
});

describe('el resumen de las secuencias, como el contrato', () => {
  it('acepta y rechaza lo mismo que el esquema', () => {
    const valid: unknown[] = [SUMMARIES, { sequences: [] }, { sequences: [SUMMARY_CANDLES] }];
    const invalid: unknown[] = [
      { sequences: [SUMMARY_CANDLES, SUMMARY_R100] },
      { sequences: [SUMMARY_R100, SUMMARY_R100] },
      { sequences: [{ ...SUMMARY_R100, pending_count: 1 }] },
      { sequences: [{ ...SUMMARY_R100, with_incidents_count: 3 }] },
      {
        sequences: [{ ...SUMMARY_R100, dataset_count: 0, verified_count: 0, failed_count: 0 }],
      },
      { sequences: [{ ...SUMMARY_R100, latest_published_at_utc: '2026-11-14' }] },
      { sequences: [{ ...SUMMARY_R100, sequence: 'lotes velas' }] },
      { sequences: [{ ...SUMMARY_R100, extra: 1 }] },
      { sequences: [LIVE] },
      { sequences: [], extra: 1 },
    ];
    for (const value of valid) {
      expect(dataDatasetSummariesSchema.safeParse(value).success).toBe(true);
      expect(readDatasetSummaries(value)).toEqual(value);
    }
    for (const value of invalid) {
      expect(dataDatasetSummariesSchema.safeParse(value).success, JSON.stringify(value)).toBe(
        false,
      );
      expect(readDatasetSummaries(value), JSON.stringify(value)).toBeNull();
    }
  });

  it('el texto del resumen, en singular y en plural, y la insignia de incidencias, con y sin ellas', () => {
    expect(summaryText(SUMMARY_R100)).toBe(
      '2 datasets, el último, publicado el 14 nov 2026, 12:21:23 UTC. 1 pasó la verificación en los dos modos, 1 falló alguno y 0 la esperan o no tienen resultado; 1 con incidencias.',
    );
    expect(
      summaryText({
        ...SUMMARY_CANDLES,
        dataset_count: 1,
        pending_count: 1,
        with_incidents_count: 0,
      }),
    ).toMatch(
      /^1 dataset, .* 0 pasaron .* 0 fallaron alguno y 1 la espera o no tiene resultado; 0 con incidencias\.$/u,
    );
    expect(incidentBadgeText(CLEAN)).toBe('3 incidencias');
    expect(incidentBadgeText({ ...CLEAN, incident_count: 1 })).toBe('1 incidencia');
    expect(incidentBadgeText({ ...CLEAN, incident_count: 0, incidents: [] })).toBeNull();
  });
});

describe('la vista de los datasets publicados', () => {
  const READ_AT = '2026-11-14T15:50:12.345Z';
  const read = (page: DataDatasetsPage) => ({ page, readAtUtc: READ_AT });
  const opened = (page: DataDatasetsPage): SequencePages => ({
    ...CLOSED,
    open: true,
    read: new Map([[page.page, read(page)]]),
    shown: page.page,
  });
  const render = (
    state: DatasetsState,
    pages?: ReadonlyMap<string, SequencePages>,
    openId: string | null = null,
  ) => renderToStaticMarkup(<DatasetsPublicadosView state={state} pages={pages} openId={openId} />);
  const READY: DatasetsState = { kind: 'ready', data: SUMMARIES, readAtUtc: READ_AT };

  it('abre con una tarjeta cerrada por secuencia, con su nombre, su resumen y su intervalo, sin pedir sus datasets', () => {
    const html = render(READY);
    expect(html.match(/class="w-fold"/gu)?.length).toBe(2);
    expect(html).toContain('R_100 en vivo');
    expect(html.indexOf('Lotes: velas de 1 minuto')).toBeGreaterThan(html.indexOf('R_100 en vivo'));
    expect(html).toContain('2 datasets, el último, publicado el 14 nov 2026, 12:21:23 UTC.');
    expect(html).toContain('21 datasets');
    expect(html.match(/aria-expanded="false"/gu)?.length).toBe(2);
    expect(html).toContain(`aria-controls="${sequenceFoldId('R_100')}"`);
    expect(html).not.toContain('<table');
    // Cerrada, también su intervalo (ADR-0032 §2).
    expect(html).toContain(
      'Cada dataset tiene un día de velas de 1 minuto, cortado a la medianoche UTC, con el horario de ese día.',
    );
    expect(html).toContain('Los datasets no vencen');
    expect(html).toContain(
      'Resumen leído el 14 nov 2026, 15:50:12 UTC; la página no se actualiza sola.',
    );
    expect(html).not.toContain('Datos ficticios');
  });

  it('abierta, la tabla de su página, sin «Identificador» ni «Incidencias», con «Ver detalle» y la insignia solo con incidencias', () => {
    const html = render(READY, new Map([['R_100', opened(LIVE)]]));
    expect(html.match(/<table/gu)?.length).toBe(1);
    expect(html).toContain('aria-expanded="true"');
    for (const column of [
      'Publicado',
      'Período',
      'Origen',
      'Registros',
      'Final',
      'Verificación',
      'Detalle',
    ]) {
      expect(html).toContain(`<th scope="col">${column}</th>`);
    }
    expect(html).not.toContain('<th scope="col">Identificador</th>');
    expect(html).not.toContain('<th scope="col">Incidencias</th>');
    expect(html).not.toContain(CLEAN.dataset_id);
    expect(html.match(/>Ver detalle</gu)?.length).toBe(2);
    expect(html).toContain('aria-haspopup="dialog"');
    // CLEAN tiene 3 incidencias; OPEN, ninguna: una sola insignia.
    expect(html.match(/\d+ incidencias?</gu)).toEqual(['3 incidencias<']);
    expect(html).toContain('Log 1 · segmentos 0–71');
    expect(html).toContain('11190 ticks');
    expect(html).toContain('Falló: STORAGE_OBJECT_MISMATCH');
    expect(html).toContain('>14 nov 2026, 12:21:33 UTC<');
    expect(html).toContain(
      'Cada dataset tiene unas 6 horas de captura, cortadas cerca de las 00:00, 06:00, 12:00 o 18:00 UTC, y uno nuevo suele llegar poco después de esas horas.',
    );
    expect(html).toContain(
      'Página 1 de 1: del 1 al 2 de 2, del más nuevo al más viejo. Leída el 14 nov 2026, 15:50:12 UTC.',
    );
    // Una sola página: sin sus botones.
    expect(html).not.toContain('Páginas de R_100 en vivo');
    expect(render(READY, new Map([['R_100', opened(LIVE)]]), CLEAN.dataset_id)).toContain(
      'aria-current="true"',
    );
  });

  it('con más de una página, sus números debajo, la que se ve marcada; leyendo otra o con su fallo, lo dice', () => {
    const second = {
      sequence: 'lotes_velas',
      page: 2,
      page_count: 2,
      dataset_count: 21,
      datasets: [CANDLES],
    } as DataDatasetsPage;
    const html = render(READY, new Map([['lotes_velas', opened(second)]]));
    expect(html).toContain('aria-label="Páginas de Lotes: velas de 1 minuto"');
    expect(html).toMatch(
      /aria-current="page"[^>]*><span class="b-visually-hidden">Página <\/span>2</u,
    );
    expect(html).toContain('Página 2 de 2: del 21 al 21 de 21');
    expect(html).toContain('2879 velas y 1 horario');
    const loading = render(READY, new Map([['lotes_velas', { ...opened(second), loading: 1 }]]));
    expect(loading).toContain('Cargando la página 1…');
    // La que se veía sigue a la vista mientras llega la otra.
    expect(loading).toContain('2879 velas y 1 horario');
    const failed = render(
      READY,
      new Map([
        [
          'lotes_velas',
          {
            ...opened(second),
            error: {
              message: 'Tu sesión no es válida. Vuelve a iniciar sesión.',
              unauthenticated: true,
            },
          },
        ],
      ]),
    );
    expect(failed).toContain('No se pudo cargar la página');
    expect(failed).toContain('href="/acceso"');
    const first = render(READY, new Map([['R_100', { ...CLOSED, open: true, loading: 1 }]]));
    expect(first).toContain('Cargando la página 1…');
    expect(first).not.toContain('<table');
  });

  it('cargando, vacío y con un error, con el enlace para iniciar sesión si falta', () => {
    const loading = render({ kind: 'loading' });
    expect(loading).toContain('Cargando los datasets publicados…');
    expect(loading).not.toContain('Leído');
    const empty = render({ kind: 'ready', data: { sequences: [] }, readAtUtc: READ_AT });
    expect(empty).toContain(
      'Todavía no hay datasets publicados: buoh publica uno con cada 6 horas de captura. Vuelve a abrir la página más tarde.',
    );
    const unauthenticated = render({
      kind: 'error',
      message: 'Tu sesión no es válida. Vuelve a iniciar sesión.',
      unauthenticated: true,
    });
    expect(unauthenticated).toContain('href="/acceso"');
    const failed = render({
      kind: 'error',
      message: 'Ocurrió un error inesperado.',
      unauthenticated: false,
    });
    expect(failed).toContain('Ocurrió un error inesperado.');
    expect(failed).not.toContain('href="/acceso"');
  });

  it('el detalle: el identificador entero con su botón para copiarlo, las incidencias por tipo y gravedad y los demás datos de su fila', () => {
    const html = renderToStaticMarkup(<DatasetDetalle dataset={CLEAN} sequence="R_100" />);
    expect(html).toContain(CLEAN.dataset_id);
    expect(html).toContain('Copiar el identificador');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('1 conexión perdida');
    expect(html).toContain('2 duplicados exactos');
    expect(html).toContain('Severidad');
    expect(html).toContain('R_100 en vivo');
    expect(html).toContain('Log 1 · segmentos 0–71');
    expect(html).toContain('Pasó, el 14 nov 2026, 12:21:33 UTC');
    // Los símbolos, que la lista ya no dice debajo de las tablas.
    expect(
      renderToStaticMarkup(
        <DatasetDetalle
          dataset={{ ...CANDLES, symbols: ['frxXAUUSD', 'R_100'] }}
          sequence="lotes_velas"
        />,
      ),
    ).toContain('frxXAUUSD, R_100');
    expect(html).toContain('3.0.0, perfil deriv_options-publication-v1-R_100');
    const none = renderToStaticMarkup(
      <DatasetDetalle dataset={{ ...OPEN, incident_count: 0, incidents: [] }} sequence="R_100" />,
    );
    expect(none).toContain('Ninguna.');
    expect(none).toContain('Pendiente');
  });

  it('la página pide el resumen al abrirse, sin la tabla ficticia del escritorio', () => {
    const html = renderToStaticMarkup(<DatosReal />);
    expect(html).toContain('Datasets publicados');
    expect(html).toContain('Cargando los datasets publicados…');
    expect(html).not.toContain('Incidencias de calidad');
    expect(html).toContain('Los datasets no vencen.');
    expect(html).toContain('La incidencia de un dataset no desaparece al resolverse');
    expect(html).toContain('la lista de cada una todavía no está');
    expect(html).not.toContain('/auditoria');
    // La ventana solo existe abierta.
    expect(html).not.toContain('<dialog');
  });
});

describe('la lectura de los datasets, sin el token CSRF', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch(status: number, body: unknown) {
    const requests: { readonly path: string; readonly init: RequestInit | undefined }[] = [];
    vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
      requests.push({ path, init });
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    return requests;
  }

  it('el resumen y una página: GET al mismo origen, sin cuerpo ni token; otra secuencia, otra página o sin la forma del contrato, «unexpected»', async () => {
    const requests = stubFetch(200, SUMMARIES);
    await expect(api.dataDatasetSummaries()).resolves.toEqual(SUMMARIES);
    const pageRequests = stubFetch(200, CANDLES_PAGE);
    await expect(api.dataDatasetsPage('lotes_velas', 1)).resolves.toEqual(CANDLES_PAGE);
    expect(requests[0]?.path).toBe('/api/v3/datos/datasets');
    expect(pageRequests[0]?.path).toBe('/api/v3/datos/datasets/lotes_velas?page=1');
    for (const request of [requests[0], pageRequests[0]]) {
      expect(request?.init?.method).toBe('GET');
      expect(request?.init?.credentials).toBe('same-origin');
      expect(JSON.stringify(request?.init?.headers ?? {})).not.toMatch(/csrf/iu);
      expect(request?.init?.body).toBeUndefined();
    }
    await expect(api.dataDatasetsPage('R_100', 1)).rejects.toMatchObject({
      failure: { code: 'unexpected' },
    });
    await expect(api.dataDatasetsPage('lotes_velas', 2)).rejects.toMatchObject({
      failure: { code: 'unexpected' },
    });
    stubFetch(200, { sequences: [SUMMARY_CANDLES, SUMMARY_R100] });
    await expect(api.dataDatasetSummaries()).rejects.toMatchObject({
      failure: { code: 'unexpected' },
    });
  });

  it('un error llega con su código', async () => {
    stubFetch(401, {
      error: { code: 'unauthenticated', request_id: '7c2a4f9e-1f5b-4c3d-9a8e-2b6d0f1e3a5c' },
    });
    await expect(api.dataDatasetSummaries()).rejects.toMatchObject({
      failure: { code: 'unauthenticated' },
    });
    await expect(api.dataDatasetsPage('R_100', 1)).rejects.toMatchObject({
      failure: { code: 'unauthenticated' },
    });
  });
});

describe('las páginas de una secuencia (ADR-0032 §2)', () => {
  const AT = '2026-11-14T15:50:12.345Z';
  const second = { ...CANDLES_PAGE, page: 2, page_count: 2, dataset_count: 21 };
  const first = {
    ...CANDLES_PAGE,
    page_count: 2,
    dataset_count: 21,
    datasets: Array.from({ length: DATA_DATASETS_PAGE_SIZE }, (_, index) => ({
      ...CANDLES,
      dataset_id: `sha256:${index.toString(16).padStart(64, '0')}`,
    })),
  } as DataDatasetsPage;

  it('al abrir por primera vez pide la página 1; al cerrar y volver a abrir, se ve la que se veía sin pedir nada', () => {
    const opening = toggleSequence(CLOSED);
    expect(opening.request).toBe(1);
    expect(opening.state).toMatchObject({ open: true, loading: 1, shown: null });
    const ready = pageReceived(opening.state, 1, first, AT);
    expect(shownPage(ready)?.page).toBe(first);
    const closed = toggleSequence(ready);
    expect(closed).toEqual({ state: { ...ready, open: false }, request: null });
    const again = toggleSequence(closed.state);
    expect(again).toEqual({ state: ready, request: null });
  });

  it('pide una página sin leer, vuelve a una leída sin pedir nada y no pide otra mientras lee', () => {
    const ready = pageReceived(toggleSequence(CLOSED).state, 1, first, AT);
    const going = goToPage(ready, 2);
    expect(going.request).toBe(2);
    // Mientras se lee, ni otra página ni la misma.
    expect(goToPage(going.state, 1)).toEqual({ state: going.state, request: null });
    expect(shownPage(going.state)?.page).toBe(first);
    const both = pageReceived(going.state, 2, second, AT);
    expect(both.shown).toBe(2);
    expect(goToPage(both, 1)).toEqual({ state: { ...both, shown: 1 }, request: null });
  });

  it('la que llega con otro número, la última en lugar de una después de ella, se guarda con el suyo; una que no se pedía no cuenta', () => {
    const ready = pageReceived(toggleSequence(CLOSED).state, 1, first, AT);
    const going = goToPage(ready, 5).state;
    const last = pageReceived(going, 5, second, AT);
    expect([last.shown, last.loading, [...last.read.keys()]]).toEqual([2, null, [1, 2]]);
    expect(pageReceived(ready, 5, second, AT)).toBe(ready);
    expect(pageFailed(ready, 5, 'x', false)).toBe(ready);
  });

  it('un fallo deja a la vista la que se veía, con su texto, y se puede volver a pedir', () => {
    const ready = pageReceived(toggleSequence(CLOSED).state, 1, first, AT);
    const failed = pageFailed(goToPage(ready, 2).state, 2, 'Ocurrió un error inesperado.', false);
    expect(failed.loading).toBeNull();
    expect(failed.error).toEqual({
      message: 'Ocurrió un error inesperado.',
      unauthenticated: false,
    });
    expect(shownPage(failed)?.page).toBe(first);
    expect(goToPage(failed, 2)).toMatchObject({ request: 2, state: { error: null, loading: 2 } });
    // Si falló la primera, al volver a abrir se vuelve a pedir.
    const lost = pageFailed(toggleSequence(CLOSED).state, 1, 'x', false);
    expect(toggleSequence(toggleSequence(lost).state).request).toBe(1);
  });

  it('el texto de cada página: su número, cuántas hay, sus puestos y cuándo se leyó', () => {
    const formatted = (iso: string) => `[${iso}]`;
    expect(pageNote({ page: first, readAtUtc: AT }, formatted)).toBe(
      `Página 1 de 2: del 1 al 20 de 21, del más nuevo al más viejo. Leída el [${AT}].`,
    );
    expect(pageNote({ page: second, readAtUtc: AT }, formatted)).toBe(
      `Página 2 de 2: del 21 al 21 de 21, del más nuevo al más viejo. Leída el [${AT}].`,
    );
  });

  it('pide la última si la pedida pasa de ella', async () => {
    const calls: number[] = [];
    const load = (_sequence: string, page: number) => {
      calls.push(page);
      return Promise.resolve(page === 5 ? { ...second, page: 5, datasets: [] } : second);
    };
    await expect(loadPageOrLast(load, 'lotes_velas', 5)).resolves.toBe(second);
    expect(calls).toEqual([5, 2]);
  });
});
