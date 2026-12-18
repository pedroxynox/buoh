/**
 * Mercados con datos reales en la web servida por la API (`F2-UI-001`; concepto de interfaz §9 y
 * §11): la forma de las respuestas del gráfico y del catálogo, contrastada con los esquemas de
 * `@buoh/contracts`; los ticks en su hora, la línea cortada solo en los huecos del log, las bandas,
 * las velas y sus alternativas; la vista con cada estado; el almacén con su refresco; y las dos
 * lecturas de la API, sin el token CSRF. Los gráficos de prueba son sintéticos: ningún precio es de
 * mercado.
 */
import {
  DATA_CHART_SYMBOL_MAX_HOURS,
  DATA_CHART_SYMBOLS,
  dataCatalogSchema,
  dataChartSchema,
  type DataCatalog,
  type DataChart,
  type DataChartSymbol,
} from '@buoh/contracts';
import { formatUtc } from '@buoh/prototype-data';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { api, type ApiFailure } from '../src/components/auth/api';
import { CandleChart } from '../src/components/mercados/MarketCharts';
import { MercadosView, type ChartKind } from '../src/components/MercadosReal';
import {
  candleMinutes,
  candlesOf,
  describeTickChart,
  gapBandOf,
  isFalling,
  gapCauseText,
  gapShortText,
  gapsOf,
  qualityText,
  tickPath,
  ticksOf,
  timeScaleFor,
  type ChartGapRange,
  type ChartTick,
} from '../src/components/mercados/grafico';
import { filterCatalog, searchKey } from '../src/components/mercados/catalogo';
import {
  CHART_SYMBOL_MAX_HOURS,
  readDataCatalog,
  readDataChart,
} from '../src/components/mercados/respuesta';
import {
  CATALOG_REFRESH_MS,
  CHART_HOURS,
  CHART_REFRESH_MS,
  createMercadosStore,
  hoursFor,
  LOADING,
  type ChartHours,
  type Load,
  type MercadosState,
  type MercadosStoreDeps,
} from '../src/components/mercados/store';
import { showsFictitiousDataInApi } from '../src/navigation';

const HOUR_MS = 3_600_000;
const FROM = '2026-11-08T11:00:00.000Z';
const TO = '2026-11-08T12:00:00.000Z';
const FROM_MS = Date.parse(FROM);
const TO_MS = Date.parse(TO);
const at = (seconds: number, ms = 0) => new Date(FROM_MS + seconds * 1000 + ms).toISOString();

/**
 * Una hora de gráfico: tres ticks, una parada pedida, dos ticks, una conexión perdida que la historia
 * recuperó, un tick y otra conexión perdida que sigue, sin la historia todavía.
 */
const CHART: DataChart = {
  log: 2,
  source: 'deriv_options',
  symbol: 'R_100',
  from_utc: FROM,
  to_utc: TO,
  log_started_at_utc: '2026-11-08T00:00:01.000Z',
  ticks: {
    offsets_ms: [0, 2000, 4000, 60_000, 62_000, 70_000],
    quotes: ['1234.56', '1234.60', '1234.58', '1233.10', '1233.12', '1235.00'],
  },
  gaps: [
    {
      from_utc: at(4, 1),
      to_utc: at(59, 999),
      cause: 'capture_stopped',
      history: 'not_requested',
      reason: null,
      recovered_ticks: null,
    },
    {
      from_utc: at(62, 1),
      to_utc: at(69, 999),
      cause: 'connection_lost',
      history: 'recovered',
      reason: null,
      recovered_ticks: 4,
    },
    {
      from_utc: at(70, 1),
      to_utc: null,
      cause: 'connection_lost',
      history: 'pending',
      reason: null,
      recovered_ticks: null,
    },
  ],
};

const EMPTY: DataChart = {
  log: null,
  source: 'deriv_options',
  symbol: 'R_100',
  from_utc: FROM,
  to_utc: TO,
  log_started_at_utc: null,
  ticks: { offsets_ms: [], quotes: [] },
  gaps: [],
};

const ENTRY = {
  underlying_symbol: 'R_100',
  underlying_symbol_name: 'Volatility 100 Index',
  market: 'synthetic_index',
  submarket: 'random_index',
  subgroup: 'synthetics',
  pip_size: '0.01',
  exchange_is_open: 1,
  is_trading_suspended: 0,
} as const;

const CATALOG: DataCatalog = {
  log: 2,
  catalog: {
    source: 'deriv_options',
    version: 3,
    received_at_utc: '2026-11-08T00:00:02.500Z',
    source_schema_release: 'production_v20260901_0',
    content_sha256: 'c'.repeat(64),
    entries: [
      {
        ...ENTRY,
        underlying_symbol: '1HZ100V',
        underlying_symbol_name: 'Volatility 100 (1s) Index',
      },
      ENTRY,
      {
        ...ENTRY,
        underlying_symbol: 'frxEURUSD',
        underlying_symbol_name: 'EUR/USD',
        exchange_is_open: 0,
        market: 'forex',
      },
      {
        ...ENTRY,
        underlying_symbol: 'frxXAUUSD',
        underlying_symbol_name: 'Gold/USD',
        market: 'commodities',
      },
    ],
  },
};

describe('la forma de las respuestas, como los esquemas de @buoh/contracts', () => {
  const chartSamples: unknown[] = [
    CHART,
    EMPTY,
    { ...EMPTY, log: 1 },
    { ...EMPTY, log: 1, log_started_at_utc: at(30) },
    {
      ...CHART,
      from_utc: '2026-11-07T12:00:00.000Z',
      ticks: { offsets_ms: [24 * HOUR_MS], quotes: ['-1.5'] },
    },
    // El oro, con su ventana más larga, de 12 horas.
    {
      ...CHART,
      symbol: 'frxXAUUSD',
      from_utc: '2026-11-08T00:00:00.000Z',
      ticks: { offsets_ms: [12 * HOUR_MS], quotes: ['4213.45'] },
    },
    {
      ...EMPTY,
      log: 1,
      gaps: [
        {
          from_utc: '2026-11-08T10:30:00.001Z',
          to_utc: at(9, 999),
          cause: 'connection_lost',
          history: 'partial',
          reason: 'history_page_limit',
          recovered_ticks: 3,
        },
        {
          from_utc: at(10, 1),
          to_utc: at(20, 999),
          cause: 'connection_lost',
          history: 'unavailable',
          reason: 'history_timeout',
          recovered_ticks: null,
        },
        {
          from_utc: at(21, 1),
          to_utc: null,
          cause: 'capture_stopped',
          history: 'not_requested',
          reason: null,
          recovered_ticks: null,
        },
      ],
    },
    // Las paradas pedidas de un log v2, con lo que dijo su historia (ADR-0031 §7).
    {
      ...CHART,
      gaps: [
        {
          from_utc: at(4, 1),
          to_utc: at(9, 999),
          cause: 'capture_stopped',
          history: 'recovered',
          reason: null,
          recovered_ticks: 2,
        },
        {
          from_utc: at(21, 1),
          to_utc: null,
          cause: 'capture_stopped',
          history: 'pending',
          reason: null,
          recovered_ticks: null,
        },
      ],
    },
  ];
  const catalogSamples: unknown[] = [
    CATALOG,
    { log: null, catalog: null },
    { log: 4, catalog: null },
  ];

  it('acepta lo que aceptan los esquemas, sin cambiar nada', () => {
    for (const sample of chartSamples) {
      expect(dataChartSchema.safeParse(sample).success, JSON.stringify(sample)).toBe(true);
      expect(readDataChart(structuredClone(sample))).toEqual(sample);
    }
    for (const sample of catalogSamples) {
      expect(dataCatalogSchema.safeParse(sample).success).toBe(true);
      expect(readDataCatalog(structuredClone(sample))).toEqual(sample);
    }
  });

  it('rechaza lo que rechazan, regla por regla', () => {
    const gap = CHART.gaps[1];
    const invalidCharts: unknown[] = [
      null,
      [],
      { ...CHART, extra: 1 },
      { ...CHART, log: 0 },
      { ...CHART, log: 1_000_000 },
      { ...CHART, source: '' },
      { ...CHART, symbol: '' },
      { ...CHART, from_utc: '2026-11-08T11:00:00Z' },
      { ...CHART, to_utc: '2026-11-08T12:30:00.000Z' },
      { ...CHART, from_utc: '2026-11-07T11:00:00.000Z' },
      { ...CHART, from_utc: TO },
      { ...CHART, symbol: 'frxXAUUSD', from_utc: '2026-11-07T23:00:00.000Z' },
      { ...CHART, symbol: 'frxXAUUSD', from_utc: '2026-11-07T12:00:00.000Z' },
      { ...CHART, ticks: { offsets_ms: [0, 0], quotes: ['1', '2'] } },
      { ...CHART, ticks: { offsets_ms: [2000, 0], quotes: ['1', '2'] } },
      { ...CHART, ticks: { offsets_ms: [0], quotes: [] } },
      { ...CHART, ticks: { offsets_ms: [HOUR_MS + 1], quotes: ['1'] } },
      { ...CHART, ticks: { offsets_ms: [-1], quotes: ['1'] } },
      { ...CHART, ticks: { offsets_ms: [0.5], quotes: ['1'] } },
      { ...CHART, ticks: { offsets_ms: [0], quotes: ['1e3'] } },
      { ...CHART, ticks: { offsets_ms: [0], quotes: [1] } },
      { ...CHART, ticks: { offsets_ms: [0], quotes: ['1'], extra: [] } },
      { ...EMPTY, ticks: CHART.ticks },
      { ...EMPTY, gaps: [gap] },
      { ...EMPTY, log_started_at_utc: FROM },
      { ...CHART, gaps: [CHART.gaps[1], CHART.gaps[0]] },
      { ...CHART, gaps: [{ ...gap, history: 'not_requested', recovered_ticks: null }] },
      { ...CHART, gaps: [{ ...gap, reason: 'history_timeout' }] },
      { ...CHART, gaps: [{ ...gap, history: 'partial' }] },
      { ...CHART, gaps: [{ ...gap, recovered_ticks: null }] },
      { ...CHART, gaps: [{ ...gap, to_utc: null }] },
      {
        ...CHART,
        gaps: [
          { ...gap, history: 'unavailable', reason: 'x', recovered_ticks: null, to_utc: null },
        ],
      },
      { ...CHART, gaps: [{ ...gap, to_utc: at(1) }] },
      { ...CHART, gaps: [{ ...gap, reason: 'la historia no llegó', history: 'partial' }] },
      {
        ...CHART,
        gaps: [
          { ...gap, from_utc: '2026-11-08T12:00:00.001Z', to_utc: '2026-11-08T12:00:05.000Z' },
        ],
      },
      {
        ...CHART,
        gaps: [
          { ...gap, from_utc: '2026-11-08T10:00:00.001Z', to_utc: '2026-11-08T10:59:59.999Z' },
        ],
      },
      { ...CHART, gaps: [{ ...gap, extra: 1 }] },
    ];
    for (const sample of invalidCharts) {
      expect(dataChartSchema.safeParse(sample).success, JSON.stringify(sample)).toBe(false);
      expect(readDataChart(sample), JSON.stringify(sample)).toBeNull();
    }
    const catalog = CATALOG.catalog;
    if (catalog === null) {
      throw new Error('el catálogo de prueba no puede ser null');
    }
    const invalidCatalogs: unknown[] = [
      { log: null, catalog },
      { log: 2, catalog: { ...catalog, version: 0 } },
      { log: 2, catalog: { ...catalog, content_sha256: 'C'.repeat(64) } },
      { log: 2, catalog: { ...catalog, received_at_utc: '2026-11-08' } },
      { log: 2, catalog: { ...catalog, entries: [] } },
      { log: 2, catalog: { ...catalog, entries: [ENTRY, ENTRY] } },
      { log: 2, catalog: { ...catalog, entries: [...catalog.entries].reverse() } },
      { log: 2, catalog: { ...catalog, entries: [{ ...ENTRY, pip_size: 0.01 }] } },
      { log: 2, catalog: { ...catalog, entries: [{ ...ENTRY, exchange_is_open: 2 }] } },
      { log: 2, catalog: { ...catalog, entries: [{ ...ENTRY, underlying_symbol: '' }] } },
      // Una entrada de `/api/v1/`, con el campo que Deriv dejó de mandar: `/api/v2/` no lo lleva.
      {
        log: 2,
        catalog: { ...catalog, entries: [{ ...ENTRY, underlying_symbol_type: 'stockindex' }] },
      },
      { log: 2, catalog: { ...catalog, extra: 1 } },
      { log: 2, catalog: null, extra: 1 },
    ];
    for (const sample of invalidCatalogs) {
      expect(dataCatalogSchema.safeParse(sample).success, JSON.stringify(sample)).toBe(false);
      expect(readDataCatalog(sample), JSON.stringify(sample)).toBeNull();
    }
  });

  /** Un generador de números al azar con semilla: las mismas mutaciones en cada ejecución. */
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
    -1,
    1,
    1.5,
    3,
    HOUR_MS,
    24 * HOUR_MS + 1,
    '',
    'x',
    'R_100',
    true,
    [],
    {},
    FROM,
    TO,
    at(30),
    '2026-11-08T11:00:00Z',
    '1234.56',
    '1e3',
    'connection_lost',
    'capture_stopped',
    'recovered',
    'partial',
    'unavailable',
    'pending',
    'not_requested',
    'history_timeout',
    'c'.repeat(64),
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

  it('da lo mismo que los esquemas en miles de respuestas cambiadas al azar', () => {
    const random = seeded(97);
    let accepted = 0;
    for (let round = 0; round < 4000; round += 1) {
      const base = chartSamples[round % chartSamples.length];
      const value = mutate(round % 7 === 0 ? mutate(base, random) : base, random);
      const expected = dataChartSchema.safeParse(value).success;
      expect(readDataChart(value) !== null, JSON.stringify(value)).toBe(expected);
      accepted += expected ? 1 : 0;
    }
    for (let round = 0; round < 2000; round += 1) {
      const base = catalogSamples[round % catalogSamples.length];
      const value = mutate(base, random);
      expect(readDataCatalog(value) !== null, JSON.stringify(value)).toBe(
        dataCatalogSchema.safeParse(value).success,
      );
    }
    // Las mutaciones no son todas inválidas: también prueban lo que se acepta.
    expect(accepted).toBeGreaterThan(100);
  });

  it('con las horas pedidas, rechaza una ventana de otro largo, y con el símbolo pedido, otro', () => {
    expect(readDataChart(CHART, 1)).toEqual(CHART);
    expect(readDataChart(CHART, 6)).toBeNull();
    expect(readDataChart(CHART, 1, 'R_100')).toEqual(CHART);
    expect(readDataChart(CHART, 1, 'frxXAUUSD')).toBeNull();
    const gold = { ...CHART, symbol: 'frxXAUUSD' };
    expect(readDataChart(gold, 1, 'frxXAUUSD')).toEqual(gold);
  });
});

const ticks = ticksOf(CHART);
const gaps = gapsOf(CHART);

describe('los ticks, la línea y los huecos, en su hora', () => {
  it('cada tick en su hora de fuente, con su cotización exacta', () => {
    expect(ticks.map((tick) => [new Date(tick.timeMs).toISOString(), tick.quote])).toEqual([
      [at(0), '1234.56'],
      [at(2), '1234.60'],
      [at(4), '1234.58'],
      [at(60), '1233.10'],
      [at(62), '1233.12'],
      [at(70), '1235.00'],
    ]);
    expect(gaps.map((gap) => gap.toMs === null)).toEqual([false, false, true]);
  });

  it('la línea se corta solo donde empieza un hueco del log, nunca por la distancia entre dos ticks', () => {
    const scale = timeScaleFor(FROM_MS, TO_MS, [0, 10]);
    if (scale === null) {
      throw new Error('sin escala');
    }
    const tick = (seconds: number, value: number): ChartTick => ({
      quote: String(value),
      timeMs: FROM_MS + seconds * 1000,
      value,
    });
    const point = (seconds: number, value: number) =>
      `${scale.x(FROM_MS + seconds * 1000).toFixed(2)} ${scale.y(value).toFixed(2)}`;
    const far = [tick(0, 1), tick(1800, 2)];
    // Media hora entre dos ticks, sin un hueco del log: la línea los une.
    expect(tickPath(far, [], scale)).toBe(`M${point(0, 1)}L${point(1800, 2)}`);
    const lost: ChartGapRange = {
      cause: 'connection_lost',
      fromMs: FROM_MS + 1001,
      history: 'pending',
      reason: null,
      recoveredTicks: null,
      toMs: FROM_MS + 1_799_999,
    };
    expect(tickPath(far, [lost], scale)).toBe(
      `M${point(0, 1)}L${point(0, 1)}M${point(1800, 2)}L${point(1800, 2)}`,
    );
    const three = [tick(0, 1), tick(2, 2), tick(4, 3)];
    const after = { ...lost, fromMs: FROM_MS + 2001, toMs: FROM_MS + 3999 };
    expect(tickPath(three, [after], scale)).toBe(
      `M${point(0, 1)}L${point(2, 2)}M${point(4, 3)}L${point(4, 3)}`,
    );
  });

  it('la banda de un hueco se recorta a la ventana, y la de uno que sigue llega a su final', () => {
    const scale = timeScaleFor(FROM_MS, TO_MS, [1]);
    if (scale === null) {
      throw new Error('sin escala');
    }
    const early: ChartGapRange = {
      cause: 'connection_lost',
      fromMs: FROM_MS - 600_000,
      history: 'recovered',
      reason: null,
      recoveredTicks: 2,
      toMs: FROM_MS + 360_000,
    };
    expect(gapBandOf(early, FROM_MS, TO_MS, scale)).toEqual({ width: 100, x: 0 });
    const open = { ...early, fromMs: TO_MS - 360_000, toMs: null };
    const band = gapBandOf(open, FROM_MS, TO_MS, scale);
    expect(band.x).toBeCloseTo(900);
    expect(band.width).toBeCloseTo(100);
    // Un hueco que termina después de la hora de la lectura, porque el primer tick posterior trae
    // una hora de la fuente adelantada, también se recorta al final de la ventana.
    const late = gapBandOf({ ...open, toMs: TO_MS + 360_000 }, FROM_MS, TO_MS, scale);
    expect(late.x).toBeCloseTo(900);
    expect(late.width).toBeCloseTo(100);
  });

  it('la alternativa en texto: período, ticks, el primero y el último, los extremos exactos y cada hueco', () => {
    const text = describeTickChart({ fromMs: FROM_MS, gaps, ticks, title: 'Precio', toMs: TO_MS });
    expect(text).toBe(
      `Precio, del ${formatUtc(FROM)} al ${formatUtc(TO)}: 6 ticks, el primero a 1234.56 y el último a 1235.00, entre 1233.10 y 1235.00. 3 huecos: del ${formatUtc(at(4, 1))} al ${formatUtc(at(59, 999))}: Captura parada, como en un despliegue o un reinicio. No se recupera. del ${formatUtc(at(62, 1))} al ${formatUtc(at(69, 999))}: Conexión perdida. La historia la recuperó con 4 ticks, que todavía no se dibujan. desde el ${formatUtc(at(70, 1))}, y sigue: Conexión perdida. La historia todavía no llegó.`,
    );
    expect(
      describeTickChart({ fromMs: FROM_MS, gaps: [], ticks: [], title: 'Precio', toMs: TO_MS }),
    ).toBe(`Precio, del ${formatUtc(FROM)} al ${formatUtc(TO)}: no llegó ningún tick. Sin huecos.`);
  });

  it('lo que dice cada hueco y la calidad de la ventana', () => {
    const base: ChartGapRange = {
      cause: 'connection_lost',
      fromMs: FROM_MS,
      history: 'partial',
      reason: 'history_page_limit',
      recoveredTicks: 3,
      toMs: FROM_MS + 1000,
    };
    expect(gapCauseText(base)).toBe(
      'Conexión perdida. La historia trajo 3 ticks, pero no la cubre entera (history_page_limit).',
    );
    expect(
      gapCauseText({
        ...base,
        history: 'unavailable',
        reason: 'history_timeout',
        recoveredTicks: null,
      }),
    ).toBe('Conexión perdida. La historia no la pudo recuperar (history_timeout).');
    // Desde el PR 2b2 de ADR-0031, una parada pedida de un log v2 dice lo que trajo su historia.
    const stopped = { ...base, cause: 'capture_stopped' } as const;
    expect(gapCauseText(stopped)).toBe(
      'Captura parada, como en un despliegue o un reinicio. La historia trajo 3 ticks, pero no la cubre entera (history_page_limit).',
    );
    expect(gapCauseText({ ...stopped, history: 'recovered', reason: null })).toBe(
      'Captura parada, como en un despliegue o un reinicio. La historia la recuperó con 3 ticks, que todavía no se dibujan.',
    );
    expect(
      gapCauseText({ ...stopped, history: 'pending', reason: null, recoveredTicks: null }),
    ).toBe('Captura parada, como en un despliegue o un reinicio. La historia todavía no llegó.');
    expect(
      gapCauseText({ ...stopped, history: 'not_requested', reason: null, recoveredTicks: null }),
    ).toBe('Captura parada, como en un despliegue o un reinicio. No se recupera.');
    expect(
      (['recovered', 'partial', 'unavailable', 'pending', 'not_requested'] as const).map(
        (history) => gapShortText({ ...stopped, history }),
      ),
    ).toEqual([
      'Captura parada, recuperada',
      'Captura parada, sin recuperar',
      'Captura parada, sin recuperar',
      'Captura parada, pendiente',
      'Captura parada',
    ]);
    expect(qualityText([{ ...stopped, history: 'recovered', reason: null }])).toBe(
      '1 hueco recuperado',
    );
    expect(qualityText([])).toBe('Sin huecos');
    expect(qualityText([base])).toBe('1 hueco sin recuperar');
    expect(qualityText(gaps)).toBe('3 huecos, 2 sin recuperar');
    expect(qualityText([{ ...base, history: 'recovered', reason: null }])).toBe(
      '1 hueco recuperado',
    );
  });
});

describe('las velas (concepto de interfaz §9)', () => {
  it('el intervalo: el menor con el que la ventana dura como mucho 120', () => {
    expect([1, 2, 3, 10, 11, 24, 30, 31].map((hours) => candleMinutes(hours * HOUR_MS))).toEqual([
      1, 1, 5, 5, 15, 15, 15, 60,
    ]);
  });

  it('cada vela resume su intervalo alineado en UTC, y la que toca un hueco lo lleva', () => {
    const candles = candlesOf(ticks, gaps, 1);
    expect(
      candles.map((candle) => ({
        close: candle.close.quote,
        gaps: candle.gaps.map((gap) => gap.cause + ':' + gap.history),
        high: candle.high.quote,
        low: candle.low.quote,
        open: candle.open.quote,
        start: new Date(candle.startMs).toISOString(),
        ticks: candle.ticks,
      })),
    ).toEqual([
      {
        close: '1234.58',
        gaps: ['capture_stopped:not_requested'],
        high: '1234.60',
        low: '1234.56',
        open: '1234.56',
        start: at(0),
        ticks: 3,
      },
      {
        close: '1235.00',
        gaps: ['connection_lost:recovered', 'connection_lost:pending'],
        high: '1235.00',
        low: '1233.10',
        open: '1233.10',
        start: at(60),
        ticks: 3,
      },
    ]);
    // Un intervalo sin ticks no tiene vela: con velas de 5 minutos, los seis ticks son una sola.
    expect(candlesOf(ticks, [], 5).map((candle) => [candle.ticks, candle.gaps.length])).toEqual([
      [6, 0],
    ]);
  });

  it('baja la que cierra por debajo de su apertura; la que cierra igual se dibuja como la que sube', () => {
    const tick = (seconds: number, quote: string): ChartTick => ({
      quote,
      timeMs: FROM_MS + seconds * 1000,
      value: Number(quote),
    });
    // Una vela que baja, una que cierra igual que abre y una que sube.
    const falling = [
      [tick(0, '10.5'), tick(2, '10.4')],
      [tick(60, '10.5'), tick(62, '10.7'), tick(64, '10.5')],
      [tick(120, '10.5'), tick(122, '10.6')],
    ].map((members) => {
      const [candle] = candlesOf(members, [], 1);
      if (candle === undefined) {
        throw new Error('sin vela');
      }
      return isFalling(candle);
    });
    expect(falling).toEqual([true, false, false]);
  });

  it('dibuja llena la que baja, hueca la que sube, con borde discontinuo y del color del hueco la que lo toca, y la banda del hueco', () => {
    const tick = (seconds: number, quote: string): ChartTick => ({
      quote,
      timeMs: FROM_MS + seconds * 1000,
      value: Number(quote),
    });
    // Una vela que baja sin huecos y una que sube con una parada a mitad de su minuto.
    const local = [tick(0, '10.5'), tick(2, '10.4'), tick(60, '10.5'), tick(62, '10.6')];
    const gap: ChartGapRange = {
      cause: 'capture_stopped',
      fromMs: FROM_MS + 62_001,
      history: 'not_requested',
      reason: null,
      recoveredTicks: null,
      toMs: FROM_MS + 119_999,
    };
    const html = renderToStaticMarkup(
      <CandleChart
        title="Precio"
        fromMs={FROM_MS}
        toMs={TO_MS}
        ticks={local}
        candles={candlesOf(local, [gap], 1)}
        gaps={[gap]}
        minutes={1}
      />,
    );
    const rects = [...html.matchAll(/<rect [^>]*>/gu)].map((match) => match[0]);
    const bodies = rects.filter((rect) => /fill="(?:var\(--b-chart-line\)|none)"/u.test(rect));
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toContain('fill="var(--b-chart-line)"');
    expect(bodies[0]).toContain('stroke="var(--b-chart-line)"');
    expect(bodies[0]).not.toContain('stroke-dasharray');
    expect(bodies[1]).toContain('fill="none"');
    expect(bodies[1]).toContain('stroke="var(--b-chart-gap)"');
    expect(bodies[1]).toContain('stroke-dasharray="3 2"');
    const bands = rects.filter((rect) => rect.includes('stroke-dasharray="4 4"'));
    expect(bands).toHaveLength(1);
    expect(bands[0]).toContain('stroke="var(--b-chart-gap)"');
  });
});

const RECEIVED_MS = Date.parse('2026-11-08T12:00:03.000Z');

function ready<T>(data: T, refreshFailure: ApiFailure | null = null): Load<T> {
  return {
    checkedAtMs: RECEIVED_MS,
    data,
    kind: 'ready',
    receivedAtMs: RECEIVED_MS,
    refreshFailure,
  };
}

function render(
  chart: Load<DataChart>,
  catalog: Load<DataCatalog> = LOADING,
  kind: ChartKind = 'ticks',
  hours: ChartHours = 1,
  symbol: DataChartSymbol = 'R_100',
  catalogOpen = true,
  catalogQuery = '',
): string {
  const state: MercadosState = { catalog, catalogOpen, chart, hours, symbol };
  return renderToStaticMarkup(
    <MercadosView
      state={state}
      kind={kind}
      catalogQuery={catalogQuery}
      onHours={() => undefined}
      onSymbol={() => undefined}
      onKind={() => undefined}
      onCatalogOpen={() => undefined}
      onCatalogQuery={() => undefined}
    />,
  );
}

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const decode = (value: string) =>
  value.replaceAll('&quot;', '"').replaceAll('&#x27;', "'").replaceAll('&amp;', '&');

describe('la vista de Mercados', () => {
  it('cargando: esqueletos, la ventana elegida y ningún dato ficticio', () => {
    const html = render(LOADING);
    expect(text(html)).toContain('Cargando el gráfico de R_100');
    expect(text(html)).toContain('Cargando el catálogo de Deriv');
    expect(text(html)).toContain('Última hora · se actualiza sola cada minuto');
    expect(html).toMatch(/aria-pressed="true"[^>]*>1\u00a0h</u);
    expect(text(html)).not.toMatch(/ficticio|ejemplo|Vantage|Deriv MT5/u);
  });

  it('con la ventana de 24 horas, se actualiza cada 5 minutos', () => {
    expect(text(render(LOADING, LOADING, 'ticks', 24))).toContain(
      'Últimas 24 horas · se actualiza sola cada 5 minutos',
    );
  });

  it('el símbolo elegido: R_100 o el oro, con sus ventanas, la del oro hasta 12 horas (ADR-0021 §5)', () => {
    const r100 = render(LOADING);
    expect(r100).toMatch(/aria-label="Símbolo"/u);
    expect(r100).toMatch(/aria-pressed="true"[^>]*>R_100</u);
    expect(r100).toMatch(/aria-pressed="false"[^>]*>Oro</u);
    expect(r100).toMatch(/>24\u00a0h</u);
    expect(r100).not.toMatch(/>12\u00a0h</u);
    expect(text(r100)).toContain('Volatility 100 Index');
    const gold = render(LOADING, LOADING, 'ticks', 12, 'frxXAUUSD');
    expect(gold).toMatch(/aria-pressed="true"[^>]*>Oro</u);
    expect(gold).toMatch(/aria-pressed="true"[^>]*>12\u00a0h</u);
    expect(gold).not.toMatch(/>24\u00a0h</u);
    expect(text(gold)).toContain('Gold/USD');
    expect(text(gold)).toContain('Cargando el gráfico de frxXAUUSD');
    expect(text(gold)).toContain('Últimas 12 horas · se actualiza sola cada 5 minutos');
    const chart: DataChart = { ...CHART, symbol: 'frxXAUUSD' };
    const html = render(ready(chart), LOADING, 'ticks', 1, 'frxXAUUSD');
    expect(html).toContain('aria-label="Precio del oro (frxXAUUSD)');
    expect(text(html)).toContain('El oro no cotiza los fines de semana');
    expect(text(html)).toContain('lo normal es que la captura las marque como un hueco');
    expect(text(render(ready(CHART)))).not.toContain('El oro no cotiza');
  });

  it('las ventanas de cada símbolo terminan en la más larga de los contratos', () => {
    expect(DATA_CHART_SYMBOLS).toEqual(['R_100', 'frxXAUUSD']);
    expect(CHART_SYMBOL_MAX_HOURS).toEqual(DATA_CHART_SYMBOL_MAX_HOURS);
    for (const symbol of DATA_CHART_SYMBOLS) {
      expect(CHART_HOURS[symbol].at(-1)).toBe(DATA_CHART_SYMBOL_MAX_HOURS[symbol]);
    }
    expect(hoursFor('frxXAUUSD', 24)).toBe(12);
    expect(hoursFor('frxXAUUSD', 6)).toBe(6);
    expect(hoursFor('R_100', 12)).toBe(24);
  });

  it('sin sesión: el error con su texto fijo y el enlace para entrar', () => {
    const html = render({ failure: { code: 'unauthenticated' }, kind: 'failed' });
    expect(text(html)).toContain('No se pudo leer el gráfico');
    expect(html).toContain('href="/acceso"');
  });

  it('el gráfico de ticks: su alternativa, los metadatos, la calidad y la lista de huecos', () => {
    const html = render(ready(CHART));
    const label = /role="img" aria-label="([^"]*)"/u.exec(html)?.[1];
    expect(label === undefined ? undefined : decode(label)).toBe(
      describeTickChart({
        fromMs: FROM_MS,
        gaps,
        ticks,
        title: 'Precio de Volatility 100 (R_100)',
        toMs: TO_MS,
      }),
    );
    const plain = text(html);
    for (const fragment of [
      'Símbolo R_100',
      'Fuente Deriv · WebSocket público',
      'Zona horaria UTC',
      'Intervalo Cada tick, en su hora de fuente',
      `Período Del ${formatUtc(FROM)} al ${formatUtc(TO)}`,
      'Frescura Último tick a las 11:01:10 UTC; leído a las 12:00:03 UTC',
      'Calidad 3 huecos, 2 sin recuperar',
      'Log activo Log 2',
      'Captura parada',
      'Conexión perdida, recuperada',
      'Conexión perdida, pendiente',
    ]) {
      expect(plain).toContain(fragment);
    }
    expect(html).toContain('stroke="var(--b-chart-gap)"');
  });

  it('las velas: el dibujo oculto y su tabla, con las incompletas marcadas', () => {
    const html = render(ready(CHART), LOADING, 'candles');
    expect(html).toContain('class="w-chart" aria-hidden="true"');
    const rows = html.match(/<tr>/gu) ?? [];
    // La cabecera y dos velas.
    expect(rows).toHaveLength(3);
    const plain = text(html);
    expect(plain).toContain('Velas de 1 minuto');
    expect(plain).toContain(`velas de 1 minuto, del ${formatUtc(FROM)} al ${formatUtc(TO)}`);
    expect(plain).toContain('Incompleta: Captura parada');
    expect(plain).toContain(
      'Incompleta: Conexión perdida, recuperada, Conexión perdida, pendiente',
    );
  });

  it('sin log activo, sin ticks y con el log empezado dentro de la ventana', () => {
    expect(text(render(ready(EMPTY)))).toContain(
      'Todavía no hay ningún log de captura activo, así que no hay datos que dibujar.',
    );
    const stopped: DataChart = {
      ...EMPTY,
      log: 3,
      log_started_at_utc: at(600),
      gaps: [
        {
          from_utc: at(601),
          to_utc: null,
          cause: 'capture_stopped',
          history: 'not_requested',
          reason: null,
          recovered_ticks: null,
        },
      ],
    };
    const plain = text(render(ready(stopped)));
    expect(plain).toContain('no llegó ningún tick');
    expect(plain).toContain(`desde el ${formatUtc(at(601))}, y sigue`);
    expect(plain).toContain(`El log 3 empezó el ${formatUtc(at(600))}`);
  });

  it('una actualización fallida conserva lo anterior y lo dice', () => {
    const plain = text(render(ready(CHART, { code: 'storage_unavailable' })));
    expect(plain).toContain('No se pudo actualizar');
    expect(plain).toContain('El almacenamiento de los datos no responde ahora mismo.');
    expect(plain).toContain('Lo que ves es de la lectura de las 12:00:03 UTC.');
  });

  it('el catálogo: su versión, su fecha, sus instrumentos y los que se capturan, R_100 y el oro (ADR-0021 §9, PR 3)', () => {
    const html = render(LOADING, ready(CATALOG));
    const plain = text(html);
    expect(plain).toContain('Versión 3, del log 2');
    expect(plain).toContain(`Recibida ${formatUtc('2026-11-08T00:00:02.500Z')}`);
    expect(plain).toContain('Instrumentos 4');
    expect(plain).toContain('R_100 Se captura');
    expect(plain).toContain('frxXAUUSD Se captura');
    expect(plain).not.toContain('frxEURUSD Se captura');
    expect(plain).not.toContain('1HZ100V Se captura');
    expect(plain).toContain('En la Fase 2, buoh captura R_100 y el oro (frxXAUUSD) de Deriv');
    expect(plain).toContain('esta página muestra los dos');
    expect(plain).not.toContain('solo captura R_100');
    expect(plain).toContain('EUR/USD');
    expect(plain).toContain('Cerrado');
    expect(text(render(LOADING, ready({ log: 2, catalog: null })))).toContain(
      'El log 2 todavía no tiene ninguna versión del catálogo',
    );
    expect(text(render(LOADING, ready({ log: null, catalog: null })))).toContain('no hay catálogo');
  });

  it('el catálogo cerrado: una línea con su título y lo que es, y el botón que lo abre (ADR-0032 §1)', () => {
    for (const catalog of [LOADING, ready(CATALOG)] as const) {
      const html = render(LOADING, catalog, 'ticks', 1, 'R_100', false);
      const plain = text(html);
      expect(plain).toContain('Catálogo de Deriv');
      expect(plain).toContain('Los instrumentos activos según Deriv, con sus nombres oficiales');
      expect(html).toMatch(
        /aria-expanded="false" aria-controls="catalogo-deriv"[^>]*>Abrir<span class="b-visually-hidden"> el catálogo de Deriv<\/span>/u,
      );
      expect(html).toContain('<div id="catalogo-deriv" hidden=""></div>');
      expect(plain).not.toContain('Cargando el catálogo de Deriv');
      expect(plain).not.toContain('Versión 3');
      expect(plain).not.toContain('EUR/USD');
      expect(html).not.toContain('catalogo-buscar');
    }
    const open = render(LOADING, ready(CATALOG));
    expect(open).toMatch(/aria-expanded="true" aria-controls="catalogo-deriv"[^>]*>Cerrar</u);
    expect(open).toContain('<div id="catalogo-deriv"><div class="w-stack">');
  });

  it('la búsqueda del catálogo, por símbolo o por nombre, sin distinguir mayúsculas ni tildes (ADR-0032 §1)', () => {
    const entries = CATALOG.catalog?.entries ?? [];
    const symbols = (query: string) =>
      filterCatalog(entries, query).map((entry) => entry.underlying_symbol);
    expect(filterCatalog(entries, '')).toBe(entries);
    expect(filterCatalog(entries, '   ')).toBe(entries);
    expect(symbols('r_100')).toEqual(['R_100']);
    expect(symbols('VOLATILITY 100')).toEqual(['1HZ100V', 'R_100']);
    expect(symbols('  gold ')).toEqual(['frxXAUUSD']);
    expect(symbols('frx')).toEqual(['frxEURUSD', 'frxXAUUSD']);
    // Ni las tildes de la búsqueda ni las del nombre cuentan, tampoco las mayúsculas.
    expect(symbols('GÓLD/ÚSD')).toEqual(['frxXAUUSD']);
    const accented = [
      {
        ...ENTRY,
        underlying_symbol: 'X1',
        underlying_symbol_name: 'Índice Ñandú',
        submarket: 'major_pairs',
        subgroup: 'baskets',
      },
    ];
    expect(filterCatalog(accented, 'indice nandu')).toHaveLength(1);
    expect(filterCatalog(accented, 'ÍNDICE')).toHaveLength(1);
    expect(filterCatalog(accented, 'oro')).toHaveLength(0);
    // El mercado, el submercado y el grupo no se buscan: solo el símbolo y el nombre.
    expect(symbols('forex')).toEqual([]);
    expect(filterCatalog(accented, 'major')).toHaveLength(0);
    expect(filterCatalog(accented, 'baskets')).toHaveLength(0);
    // Los tramos de espacios, también los duros, cuentan como uno.
    expect(symbols('volatility  100')).toEqual(['1HZ100V', 'R_100']);
    expect(symbols('volatility\u00a0100')).toEqual(['1HZ100V', 'R_100']);
    expect(searchKey(' Árbol \t Ñu ')).toBe('arbol nu');

    const all = render(LOADING, ready(CATALOG));
    expect(all).toContain('id="catalogo-buscar"');
    expect(all).toContain('type="search"');
    expect(text(all)).toContain('Buscar por símbolo o nombre');
    expect(text(all)).not.toContain('Se ven');
    const gold = render(LOADING, ready(CATALOG), 'ticks', 1, 'R_100', true, 'oro');
    expect(text(gold)).toContain('Ningún instrumento coincide con «oro».');
    expect(gold).not.toContain('<table');
    const found = render(LOADING, ready(CATALOG), 'ticks', 1, 'R_100', true, 'Volatility');
    const plain = text(found);
    expect(plain).toContain('Se ven 2 de 4 instrumentos.');
    expect(plain).toContain('versión 3: 2 de 4 instrumentos con la búsqueda «Volatility».');
    expect(plain).toContain('Instrumentos 4');
    expect(plain).toContain('R_100 Se captura');
    expect(plain).not.toContain('EUR/USD');
    expect(plain).not.toContain('Gold/USD');
  });

  it('Mercados ya no lleva la marca de datos ficticios en la web servida por la API', () => {
    expect(showsFictitiousDataInApi('/mercados/')).toBe(false);
    expect(showsFictitiousDataInApi('/mercados')).toBe(false);
  });
});

/** Un almacén con su reloj, sus temporizadores, la visibilidad y las respuestas que da la prueba. */
function fakeStore() {
  let nowMs = RECEIVED_MS;
  let handle = 0;
  let visible = true;
  let onVisible: (() => void) | null = null;
  const charts: {
    readonly hours: ChartHours;
    readonly symbol: DataChartSymbol;
    readonly settle: (value: DataChart | Error) => void;
  }[] = [];
  const catalogs: ((value: DataCatalog | Error) => void)[] = [];
  const timers = new Map<number, { readonly callback: () => void; readonly ms: number }>();
  const pending = <T,>(push: (settle: (value: T | Error) => void) => void) =>
    new Promise<T>((resolve, reject) => {
      push((value) => {
        if (value instanceof Error) {
          reject(value);
        } else {
          resolve(value);
        }
      });
    });
  const deps: MercadosStoreDeps = {
    fetchChart: (hours, symbol) =>
      pending<DataChart>((settle) => {
        charts.push({ hours, settle, symbol });
      }),
    fetchCatalog: () =>
      pending<DataCatalog>((settle) => {
        catalogs.push(settle);
      }),
    now: () => nowMs,
    setTimer: (callback, ms) => {
      handle += 1;
      timers.set(handle, { callback, ms });
      return handle;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
    visible: () => visible,
    watchVisibility: (listener) => {
      onVisible = listener;
      return () => {
        onVisible = null;
      };
    },
  };
  return {
    catalogs,
    charts,
    store: createMercadosStore(deps),
    timers,
    elapse: (ms: number) => {
      nowMs += ms;
      const due = [...timers.values()];
      timers.clear();
      for (const timer of due) {
        timer.callback();
      }
    },
    setVisible: (value: boolean) => {
      visible = value;
      if (value) {
        onVisible?.();
      }
    },
  };
}

const flush = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

describe('el almacén de Mercados', () => {
  it('lee el gráfico al abrir, el catálogo al abrir su tarjeta, y el gráfico otra vez según la ventana', async () => {
    const fake = fakeStore();
    const stop = fake.store.subscribe(() => undefined);
    expect(fake.charts.map((call) => call.hours)).toEqual([1]);
    expect(fake.store.snapshot().catalogOpen).toBe(false);
    expect(fake.catalogs).toHaveLength(0);
    fake.store.setCatalogOpen(true);
    expect(fake.store.snapshot().catalogOpen).toBe(true);
    expect(fake.catalogs).toHaveLength(1);
    fake.charts[0]?.settle(CHART);
    fake.catalogs[0]?.(CATALOG);
    await flush();
    expect(fake.store.snapshot().chart).toMatchObject({ data: CHART, kind: 'ready' });
    expect(fake.store.snapshot().catalog).toMatchObject({ data: CATALOG, kind: 'ready' });
    expect([...fake.timers.values()].map((timer) => timer.ms)).toEqual([CHART_REFRESH_MS[1]]);
    fake.elapse(CHART_REFRESH_MS[1]);
    expect(fake.charts).toHaveLength(2);
    // El catálogo no se vuelve a leer hasta que pasan sus 30 minutos.
    expect(fake.catalogs).toHaveLength(1);
    fake.charts[1]?.settle(CHART);
    await flush();
    fake.store.setHours(24);
    expect(fake.store.snapshot()).toMatchObject({ chart: LOADING, hours: 24 });
    expect(fake.charts.at(-1)?.hours).toBe(24);
    fake.charts.at(-1)?.settle(CHART);
    await flush();
    expect([...fake.timers.values()].map((timer) => timer.ms)).toEqual([CHART_REFRESH_MS[24]]);
    fake.elapse(CATALOG_REFRESH_MS);
    expect(fake.catalogs).toHaveLength(2);
    stop();
    expect(fake.timers.size).toBe(0);
  });

  it('una respuesta de la ventana anterior no se muestra', async () => {
    const fake = fakeStore();
    fake.store.subscribe(() => undefined);
    fake.store.setHours(6);
    expect(fake.charts.map((call) => call.hours)).toEqual([1, 6]);
    fake.charts[0]?.settle(CHART);
    await flush();
    expect(fake.store.snapshot().chart).toEqual(LOADING);
    // Ni programa la lectura siguiente: la de la ventana nueva sigue en curso.
    expect(fake.timers.size).toBe(0);
    const six = { ...CHART, from_utc: '2026-11-08T06:00:00.000Z' };
    fake.charts[1]?.settle(six);
    await flush();
    expect(fake.store.snapshot().chart).toMatchObject({ data: six, kind: 'ready' });
    expect([...fake.timers.values()].map((timer) => timer.ms)).toEqual([CHART_REFRESH_MS[6]]);
  });

  it('con la pestaña oculta no lee, y al volver a ella lee en el acto', async () => {
    const fake = fakeStore();
    fake.store.subscribe(() => undefined);
    fake.charts[0]?.settle(CHART);
    await flush();
    fake.setVisible(false);
    fake.elapse(CHART_REFRESH_MS[1]);
    expect(fake.charts).toHaveLength(1);
    fake.setVisible(true);
    expect(fake.charts).toHaveLength(2);
  });

  it('un fallo conserva lo anterior, salvo sin sesión, y el catálogo fallido se vuelve a pedir', async () => {
    const fake = fakeStore();
    fake.store.subscribe(() => undefined);
    fake.store.setCatalogOpen(true);
    fake.charts[0]?.settle(CHART);
    fake.catalogs[0]?.(new Error('sin red'));
    await flush();
    expect(fake.store.snapshot().catalog).toEqual({
      failure: { code: 'unexpected' },
      kind: 'failed',
    });
    fake.elapse(CHART_REFRESH_MS[1]);
    expect(fake.catalogs).toHaveLength(2);
    fake.charts[1]?.settle(new Error('sin red'));
    await flush();
    expect(fake.store.snapshot().chart).toMatchObject({
      data: CHART,
      kind: 'ready',
      refreshFailure: { code: 'unexpected' },
    });
    const { ApiCallError } = await import('../src/components/auth/api');
    fake.elapse(CHART_REFRESH_MS[1]);
    fake.charts[2]?.settle(new ApiCallError({ code: 'unauthenticated' }));
    await flush();
    expect(fake.store.snapshot().chart).toEqual({
      failure: { code: 'unauthenticated' },
      kind: 'failed',
    });
  });

  it('sin sesión tampoco muestra el catálogo que llegó con ella', async () => {
    const fake = fakeStore();
    fake.store.subscribe(() => undefined);
    fake.store.setCatalogOpen(true);
    fake.charts[0]?.settle(CHART);
    fake.catalogs[0]?.(CATALOG);
    await flush();
    const { ApiCallError } = await import('../src/components/auth/api');
    fake.elapse(CHART_REFRESH_MS[1]);
    fake.charts[1]?.settle(new ApiCallError({ code: 'unauthenticated' }));
    await flush();
    expect(fake.store.snapshot().catalog).toEqual({
      failure: { code: 'unauthenticated' },
      kind: 'failed',
    });
  });

  it('si el gráfico llega de otro log, como tras el corte semanal, vuelve a leer el catálogo', async () => {
    const fake = fakeStore();
    fake.store.subscribe(() => undefined);
    fake.store.setCatalogOpen(true);
    fake.charts[0]?.settle(CHART);
    fake.catalogs[0]?.(CATALOG);
    await flush();
    fake.elapse(CHART_REFRESH_MS[1]);
    fake.charts[1]?.settle(CHART);
    await flush();
    expect(fake.catalogs).toHaveLength(1);
    const next = CHART.log === null ? 1 : CHART.log + 1;
    fake.elapse(CHART_REFRESH_MS[1]);
    fake.charts[2]?.settle({ ...CHART, log: next });
    await flush();
    expect(fake.catalogs).toHaveLength(2);
  });

  it('al volver a la página sin recargar, se abre otra vez con R_100 y la última hora', async () => {
    const fake = fakeStore();
    const stop = fake.store.subscribe(() => undefined);
    fake.store.setHours(24);
    fake.charts.at(-1)?.settle(CHART);
    await flush();
    stop();
    fake.store.subscribe(() => undefined);
    expect(fake.store.snapshot()).toMatchObject({ chart: LOADING, hours: 1, symbol: 'R_100' });
    expect(fake.charts.at(-1)).toMatchObject({ hours: 1, symbol: 'R_100' });
    fake.store.setSymbol('frxXAUUSD');
    fake.charts.at(-1)?.settle({ ...CHART, symbol: 'frxXAUUSD' });
    await flush();
    fake.store.subscribe(() => undefined)();
    expect(fake.store.snapshot()).toMatchObject({ hours: 1, symbol: 'frxXAUUSD' });
  });

  it('cerrado no pide el catálogo, ni a los 30 minutos ni con otro log; al abrirlo, solo si le toca (ADR-0032 §1)', async () => {
    const fake = fakeStore();
    fake.store.subscribe(() => undefined);
    fake.charts[0]?.settle(CHART);
    await flush();
    fake.elapse(CATALOG_REFRESH_MS);
    const next = CHART.log === null ? 1 : CHART.log + 1;
    fake.charts[1]?.settle({ ...CHART, log: next });
    await flush();
    expect(fake.catalogs).toHaveLength(0);
    // Abrir y cerrar con una lectura en curso: no pide otra.
    fake.store.setCatalogOpen(true);
    fake.store.setCatalogOpen(false);
    fake.store.setCatalogOpen(true);
    expect(fake.catalogs).toHaveLength(1);
    const current = { ...CATALOG, log: next };
    fake.catalogs[0]?.(current);
    await flush();
    // Cerrado otra vez, ni a los 30 minutos.
    fake.store.setCatalogOpen(false);
    fake.elapse(CATALOG_REFRESH_MS);
    fake.charts[2]?.settle({ ...CHART, log: next });
    await flush();
    expect(fake.catalogs).toHaveLength(1);
    expect(fake.store.snapshot().catalog).toMatchObject({ data: current, kind: 'ready' });
    // Al abrirlo después de sus 30 minutos, lo lee en el acto; antes, no.
    fake.store.setCatalogOpen(true);
    expect(fake.catalogs).toHaveLength(2);
    fake.catalogs[1]?.(current);
    await flush();
    fake.store.setCatalogOpen(false);
    fake.store.setCatalogOpen(true);
    expect(fake.catalogs).toHaveLength(2);
    // Con la pestaña oculta tampoco lo lee al abrirlo.
    fake.store.setCatalogOpen(false);
    fake.setVisible(false);
    fake.elapse(CATALOG_REFRESH_MS);
    fake.store.setCatalogOpen(true);
    expect(fake.catalogs).toHaveLength(2);
  });

  it('al abrirlo, lo vuelve a pedir si el gráfico de R_100 llegó de otro log mientras estaba cerrado, también con el oro elegido', async () => {
    for (const goldAfter of [false, true]) {
      const fake = fakeStore();
      fake.store.subscribe(() => undefined);
      fake.store.setCatalogOpen(true);
      fake.charts[0]?.settle(CHART);
      fake.catalogs[0]?.(CATALOG);
      await flush();
      fake.store.setCatalogOpen(false);
      const next = CHART.log === null ? 1 : CHART.log + 1;
      fake.elapse(CHART_REFRESH_MS[1]);
      fake.charts[1]?.settle({ ...CHART, log: next });
      await flush();
      expect(fake.catalogs).toHaveLength(1);
      if (goldAfter) {
        // El oro cuenta sus logs aparte: su gráfico no cambia el log de R_100 que se recuerda.
        fake.store.setSymbol('frxXAUUSD');
        fake.charts.at(-1)?.settle({ ...CHART, log: 1, symbol: 'frxXAUUSD' });
        await flush();
      }
      fake.store.setCatalogOpen(true);
      expect(fake.catalogs).toHaveLength(2);
      fake.catalogs[1]?.({ ...CATALOG, log: next });
      await flush();
      // Con el catálogo ya del log nuevo, cerrar y abrir no lo vuelve a pedir.
      fake.store.setCatalogOpen(false);
      fake.store.setCatalogOpen(true);
      expect(fake.catalogs).toHaveLength(2);
    }
  });

  it('con el oro elegido y el catálogo de un log posterior al último gráfico de R_100, no lo vuelve a pedir en cada lectura', async () => {
    const fake = fakeStore();
    fake.store.subscribe(() => undefined);
    fake.store.setCatalogOpen(true);
    fake.charts[0]?.settle(CHART);
    fake.catalogs[0]?.(CATALOG);
    await flush();
    fake.store.setSymbol('frxXAUUSD');
    const gold = { ...CHART, log: 1, symbol: 'frxXAUUSD' } as const;
    fake.charts.at(-1)?.settle(gold);
    await flush();
    // A los 30 minutos llega el catálogo del log siguiente de R_100, como tras el corte semanal.
    fake.elapse(CATALOG_REFRESH_MS);
    expect(fake.catalogs).toHaveLength(2);
    fake.catalogs[1]?.({ ...CATALOG, log: (CATALOG.log ?? 0) + 1 });
    fake.charts.at(-1)?.settle(gold);
    await flush();
    for (let round = 0; round < 5; round += 1) {
      fake.elapse(CHART_REFRESH_MS[1]);
      fake.charts.at(-1)?.settle(gold);
      await flush();
    }
    fake.store.setCatalogOpen(false);
    fake.store.setCatalogOpen(true);
    expect(fake.catalogs).toHaveLength(2);
  });

  it('con el catálogo fallando sin haber llegado nunca, lo pide una sola vez en cada lectura del gráfico de R_100', async () => {
    const fake = fakeStore();
    fake.store.subscribe(() => undefined);
    fake.store.setCatalogOpen(true);
    fake.catalogs[0]?.(new Error('sin red'));
    await flush();
    fake.charts[0]?.settle(CHART);
    await flush();
    expect(fake.catalogs).toHaveLength(1);
    for (let round = 1; round <= 3; round += 1) {
      fake.elapse(CHART_REFRESH_MS[1]);
      expect(fake.catalogs).toHaveLength(round + 1);
      // El catálogo falla antes de que llegue el gráfico, de otro log: no se pide otra vez en la vuelta.
      fake.catalogs[round]?.(new Error('sin red'));
      await flush();
      fake.charts[round]?.settle({ ...CHART, log: (CHART.log ?? 0) + round });
      await flush();
      expect(fake.catalogs).toHaveLength(round + 1);
    }
  });

  it('al volver a la página sin recargar, el catálogo está cerrado otra vez y no se pide', async () => {
    const fake = fakeStore();
    const stop = fake.store.subscribe(() => undefined);
    fake.store.setCatalogOpen(true);
    fake.charts[0]?.settle(CHART);
    fake.catalogs[0]?.(new Error('sin red'));
    await flush();
    stop();
    fake.store.subscribe(() => undefined);
    expect(fake.store.snapshot().catalogOpen).toBe(false);
    expect(fake.catalogs).toHaveLength(1);
  });

  it('al elegir el oro lee su gráfico en el acto, con la misma ventana o, si no la tiene, su más larga', async () => {
    const fake = fakeStore();
    fake.store.subscribe(() => undefined);
    fake.store.setCatalogOpen(true);
    fake.charts[0]?.settle(CHART);
    fake.catalogs[0]?.(CATALOG);
    await flush();
    fake.store.setHours(24);
    fake.store.setSymbol('frxXAUUSD');
    expect(fake.store.snapshot()).toMatchObject({ chart: LOADING, hours: 12, symbol: 'frxXAUUSD' });
    expect(fake.charts.map(({ hours, symbol }) => `${String(hours)}:${symbol}`)).toEqual([
      '1:R_100',
      '24:R_100',
      '12:frxXAUUSD',
    ]);
    // La respuesta de R_100, que sigue en curso, ya no se muestra.
    fake.charts[1]?.settle(CHART);
    await flush();
    expect(fake.store.snapshot().chart).toEqual(LOADING);
    // El oro cuenta sus logs aparte: un log de otro número no vuelve a leer el catálogo, que es el de
    // R_100.
    const gold = { ...CHART, log: 7, symbol: 'frxXAUUSD', from_utc: '2026-11-08T00:00:00.000Z' };
    fake.charts[2]?.settle(gold);
    await flush();
    expect(fake.store.snapshot().chart).toMatchObject({ data: gold, kind: 'ready' });
    expect(fake.catalogs).toHaveLength(1);
    // Una ventana que el oro no tiene no se elige.
    fake.store.setHours(24);
    expect(fake.store.snapshot()).toMatchObject({ hours: 12, symbol: 'frxXAUUSD' });
    expect(fake.charts).toHaveLength(3);
    fake.store.setHours(6);
    expect(fake.charts.at(-1)).toMatchObject({ hours: 6, symbol: 'frxXAUUSD' });
    fake.store.setSymbol('R_100');
    expect(fake.charts.at(-1)).toMatchObject({ hours: 6, symbol: 'R_100' });
  });
});

describe('las lecturas de la API, sin el token CSRF', () => {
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

  it('el gráfico: GET con las horas y el símbolo, mismo origen, sin cuerpo ni token', async () => {
    const requests = stubFetch(200, CHART);
    await expect(api.dataChart(1, 'R_100')).resolves.toEqual(CHART);
    expect(requests[0]?.path).toBe('/api/v1/datos/grafico?hours=1&symbol=R_100');
    expect(requests[0]?.init?.method).toBe('GET');
    expect(requests[0]?.init?.credentials).toBe('same-origin');
    expect(JSON.stringify(requests[0]?.init?.headers ?? {})).not.toMatch(/csrf/iu);
    expect(requests[0]?.init?.body).toBeUndefined();
    // La respuesta de otra ventana o de otro símbolo, o sin la forma del contrato, es «unexpected».
    await expect(api.dataChart(6, 'R_100')).rejects.toMatchObject({
      failure: { code: 'unexpected' },
    });
    await expect(api.dataChart(1, 'frxXAUUSD')).rejects.toMatchObject({
      failure: { code: 'unexpected' },
    });
    expect(requests[2]?.path).toBe('/api/v1/datos/grafico?hours=1&symbol=frxXAUUSD');
    stubFetch(200, { ...CHART, log: 'dos' });
    await expect(api.dataChart(1, 'R_100')).rejects.toMatchObject({
      failure: { code: 'unexpected' },
    });
  });

  it('el catálogo: GET sin token, y un error con su código', async () => {
    const requests = stubFetch(200, CATALOG);
    await expect(api.dataCatalog()).resolves.toEqual(CATALOG);
    expect(requests[0]?.path).toBe('/api/v2/datos/catalogo');
    expect(JSON.stringify(requests[0]?.init?.headers ?? {})).not.toMatch(/csrf/iu);
    stubFetch(503, {
      error: { code: 'storage_unavailable', request_id: '7c2a4f9e-1f5b-4c3d-9a8e-2b6d0f1e3a5c' },
    });
    await expect(api.dataCatalog()).rejects.toMatchObject({
      failure: { code: 'storage_unavailable' },
    });
  });
});
