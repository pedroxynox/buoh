import { createHash } from 'node:crypto';

import {
  canonicalJson,
  rawSourceFrameSchema,
  type JsonValue,
  type RawSourceFrame,
} from '@buoh/contracts';
import {
  BATCH_RULE_SET,
  BATCH_SOURCE_SCHEMA_OPERATIONS,
  batchSourceSchemaBytes,
  buildBatchDatasetPublication,
  deriveContractOffer,
  deriveContractQuote,
  deriveHistoryDownloadTicks,
  deriveMarketCandles,
  deriveTradingSessions,
} from '@buoh/domain';
import { describe, expect, it } from 'vitest';

import {
  batchLogConfigOptions,
  batchLogProfileVersion,
  batchProfileBytes,
  DERIV_BATCH_CONNECTOR_VERSION,
  derivBatchLogProfileRow,
  derivCandleHistoryProfile,
  derivCandlesProfile,
  derivHistoryProfile,
  derivQuotesProfile,
  derivScheduleHistoryProfile,
  derivSchedulesProfile,
  newBatchProfileVersion,
  type CandleHistoryProfile,
} from '../src/deriv/batch-profile.js';
import {
  batchRequestBody,
  candleHistoryBlocks,
  candleRequests,
  dayStartEpoch,
  encodeBatchRequest,
  expectedBatchMsgType,
  HISTORY_WINDOW_MARGIN_SECONDS,
  historyBlocks,
  historyRequestsFrom,
  quoteRequests,
  scheduleRequests,
  type BatchRequest,
  scheduleHistoryBlocks,
} from '../src/deriv/batch-requests.js';
import { openSchemaArchive } from '../src/deriv/schema-archive.js';
import { DERIV_BATCH_OPERATIONS } from '../src/deriv/schema-release.js';
import { syntheticSchemaArchive } from './support/deriv-fixtures.js';

// Los perfiles y las peticiones de los lotes del PR 5a de ADR-0021 §9 (§3). El oráculo de las listas
// es la medición del canal público de Deriv, sin cuenta, del 2026-11-25 (PR 4b y PR 5a), escrita
// aquí a mano. Sin red: los esquemas de petición son los sintéticos de `deriv-fixtures.ts`, con las
// formas de la release fijada, y las respuestas, sintéticas.

const SHA256 = /^[0-9a-f]{64}$/u;
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** Lo que aceptó `proposal` el 2026-11-25, por mercado: multiplicadores y duraciones de sube/baja. */
const MEASURED = {
  R_100: {
    durations: ['5t', '15s', '1m', '5m', '15m', '60m', '240m'],
    multipliers: [40, 100, 200, 300, 400],
  },
  cryBTCUSD: { durations: [], multipliers: [50, 100, 150, 200, 300] },
  cryETHUSD: { durations: [], multipliers: [50, 100, 150, 200] },
  frxEURUSD: { durations: ['15m', '60m', '240m'], multipliers: [50, 100, 150, 250, 500] },
  frxGBPUSD: { durations: ['15m', '60m', '240m'], multipliers: [50, 100, 150, 250, 500] },
  frxUSDJPY: { durations: ['15m', '60m', '240m'], multipliers: [50, 100, 150, 250, 500] },
  frxXAGUSD: { durations: ['5m', '15m', '60m', '240m'], multipliers: [50, 100, 150, 250, 500] },
  frxXAUUSD: { durations: ['5m', '15m', '60m', '240m'], multipliers: [50, 100, 150, 250, 500] },
} as const;

const REAL_MARKETS = [
  'cryBTCUSD',
  'cryETHUSD',
  'frxEURUSD',
  'frxGBPUSD',
  'frxUSDJPY',
  'frxXAGUSD',
  'frxXAUUSD',
];

function batchSchemas() {
  const { archive, expected } = syntheticSchemaArchive({}, DERIV_BATCH_OPERATIONS);
  const result = openSchemaArchive(archive, expected, DERIV_BATCH_OPERATIONS);
  if (result.status !== 'loaded') {
    throw new TypeError(`Carga fallida: ${result.reason}`);
  }
  return result.schemas;
}

let sequence = 0;
/** Un frame durable de la respuesta, con su texto exacto. */
function frame(text: string): RawSourceFrame {
  sequence += 1;
  return rawSourceFrameSchema.parse({
    connection_id: '019b76da-a800-7000-8000-00000000c000',
    connector_version: DERIV_BATCH_CONNECTOR_VERSION,
    kind: 'raw_source_frame',
    observation_id: `019b76da-a800-7000-8000-${String(sequence).padStart(12, '0')}`,
    payload_utf8: text,
    raw_payload_sha256: sha256(text),
    received_at_utc: '2026-11-26T12:00:00.250Z',
    schema_version: '1.0.0',
    source: 'deriv_options',
  });
}
const accept = { validate: () => true };

describe('perfiles de los lotes (ADR-0021 §3)', () => {
  it('cada perfil es de la fuente, con las reglas de los lotes 4.0.0 y su propio identificador', () => {
    const profiles = [derivSchedulesProfile(), derivQuotesProfile(), derivCandlesProfile()];
    expect(profiles.map((profile) => profile.profile_id)).toEqual([
      'deriv_options-lotes-v1-horarios',
      'deriv_options-lotes-v1-cotizaciones',
      'deriv_options-lotes-v1-velas',
    ]);
    for (const profile of profiles) {
      expect(profile.source).toBe('deriv_options');
      expect(profile.quality_rule_version).toBe('4.0.0');
    }
    expect(BATCH_RULE_SET.quality_rule_version).toBe('4.0.0');
    expect(DERIV_BATCH_CONNECTOR_VERSION).toBe('deriv-options-lotes-1.0.0');
  });

  it('las cotizaciones piden lo medido: 10 USD y, por mercado, sus multiplicadores y duraciones', () => {
    const profile = derivQuotesProfile();
    expect(profile).toMatchObject({ currency: 'USD', interval_minutes: 30, stake: '10' });
    const measured = Object.fromEntries(
      profile.markets.map((market) => [
        market.symbol,
        {
          durations: market.durations.map((d) => `${String(d.duration)}${d.duration_unit}`),
          multipliers: market.multipliers,
        },
      ]),
    );
    expect(measured).toEqual(MEASURED);
    // En orden de símbolo, en unidades UTF-16.
    expect(profile.markets.map((market) => market.symbol)).toEqual(Object.keys(MEASURED));
  });

  it('los horarios piden los ocho mercados de las cotizaciones y el día siguiente', () => {
    expect(derivSchedulesProfile()).toMatchObject({
      days_ahead: 1,
      symbols: Object.keys(MEASURED),
    });
  });

  it('las velas son de 1 minuto, de los siete mercados reales, en páginas de 12 horas', () => {
    expect(derivCandlesProfile()).toMatchObject({
      count: 1000,
      granularity_seconds: 60,
      page_seconds: 43_200,
      symbols: REAL_MARKETS,
    });
  });

  it('la fila de cada log lleva el SHA-256 del JCS de su perfil, que solo cambia con el perfil', () => {
    for (const kind of [
      'candles',
      'quotes',
      'schedules',
      'history_r_100',
      'history_frxxauusd',
      'history_candles',
    ] as const) {
      const row = derivBatchLogProfileRow(kind);
      const text = new TextDecoder().decode(batchProfileBytes(kind));
      expect(row.quality_profile_sha256).toMatch(SHA256);
      expect(row.quality_profile_sha256).toBe(sha256(text));
      // JCS: sin espacios y con las claves en orden.
      expect(text.startsWith('{"')).toBe(true);
      expect(text).not.toMatch(/\s/u);
    }
    expect(derivBatchLogProfileRow('quotes').profile_id).toBe(
      'deriv_options-lotes-v1-cotizaciones',
    );
    // Lo que leen las reglas de los lotes de cada perfil, como en su publicación.
    expect(batchLogConfigOptions('history_frxxauusd')).toEqual({
      maximum_tick_gap_ms: { frxXAUUSD: 60_000 },
      quality_rule_version: '4.1.0',
      trading_times_symbols: ['frxXAUUSD'],
    });
    expect(batchLogConfigOptions('history_r_100')).toMatchObject({
      maximum_tick_gap_ms: { R_100: 2_000 },
      trading_times_symbols: ['R_100'],
    });
    expect(batchLogConfigOptions('quotes')).toEqual({
      quality_rule_version: '4.0.0',
      trading_times_symbols: [],
    });
    expect(derivBatchLogProfileRow('history_r_100').profile_id).toBe(
      'deriv_options-lotes-v1-historia-r_100',
    );
    expect(derivBatchLogProfileRow('history_frxxauusd').profile_id).toBe(
      'deriv_options-lotes-v1-historia-frxxauusd',
    );
    // La historia de las velas (precisión del PR 6d): las reglas 4.0.0 y los símbolos de las velas
    // de cada día, sin umbral del tramo sin ticks.
    expect(derivBatchLogProfileRow('history_candles').profile_id).toBe(
      'deriv_options-lotes-v1-historia-velas',
    );
    expect(batchLogConfigOptions('history_candles')).toEqual({
      quality_rule_version: '4.0.0',
      trading_times_symbols: batchLogConfigOptions('candles').trading_times_symbols,
    });
    // Fijados: cambiar un perfil sin cambiar su `profile_id` haría fallar esta prueba. Los de las
    // historias, desde que sus secuencias los usan (precisiones de los PR 6c y 6d de ADR-0021 §9).
    expect({
      candles: derivBatchLogProfileRow('candles').quality_profile_sha256,
      history_candles: derivBatchLogProfileRow('history_candles').quality_profile_sha256,
      history_frxxauusd: derivBatchLogProfileRow('history_frxxauusd').quality_profile_sha256,
      history_r_100: derivBatchLogProfileRow('history_r_100').quality_profile_sha256,
      quotes: derivBatchLogProfileRow('quotes').quality_profile_sha256,
      schedules: derivBatchLogProfileRow('schedules').quality_profile_sha256,
    }).toMatchInlineSnapshot(`
      {
        "candles": "cfd28f452e86d54ec22e908a761ff6e53163bdbf1bcd14332941ce326dc3bbec",
        "history_candles": "6dc952c6dccc19d2c9313e9556f9d67391af1cccb0d1a58f3b21e0404d4d10ca",
        "history_frxxauusd": "d5af3f7958bad3dd84f33ec76fdb27db0394e2972f4e691749eac611bbddee65",
        "history_r_100": "0d98df1887311329290f3cc5ba72b1d7fbe6803ddcce3db24ca5c136f1ad8460",
        "quotes": "b678115c46608d9547349647cfdaca4a11f975bb68405a905ddd07237c8c71ad",
        "schedules": "ef33c15d14efdb75c86a14b77bd504bdb57b3bb358ca2e9f0b45003be37121c7",
      }
    `);
  });

  // Precisión del PR del catálogo de los horarios en ADR-0012 §7: el v2 de los horarios, con las
  // reglas 4.2.0, para los logs nuevos de `lotes_horarios`; el v1 no cambia, y cada lector arma el
  // de la fila de su log.
  it('los horarios tienen el v2, con las reglas 4.2.0, que piden lo mismo que el v1 y reciben sus logs nuevos', () => {
    const v1 = derivSchedulesProfile('v1');
    const v2 = derivSchedulesProfile('v2');
    expect(derivSchedulesProfile()).toEqual(v1);
    expect(v2).toEqual({
      ...v1,
      profile_id: 'deriv_options-lotes-v2-horarios',
      quality_rule_version: '4.2.0',
    });
    for (const day of ['2026-11-25', '2027-01-11']) {
      expect(scheduleRequests(v2, day)).toEqual(scheduleRequests(v1, day));
    }
    const row = derivBatchLogProfileRow('schedules', 'v2');
    const text = new TextDecoder().decode(batchProfileBytes('schedules', 'v2'));
    expect(row.profile_id).toBe('deriv_options-lotes-v2-horarios');
    expect(row.quality_profile_sha256).toBe(sha256(text));
    expect(text).toBe(canonicalJson(v2 as unknown as JsonValue));
    // Fijado, como los v1: cambiar el v2 sin cambiar su `profile_id` haría fallar esta prueba.
    expect(row.quality_profile_sha256).toMatchInlineSnapshot(
      `"79f431b1d8322eca67086a6146242fd4b76698571f0458814d0334b729dda5d7"`,
    );
    expect(batchLogConfigOptions('schedules', 'v2')).toEqual({
      quality_rule_version: '4.2.0',
      trading_times_symbols: v1.symbols,
    });
    expect(batchLogConfigOptions('schedules')).toEqual({
      quality_rule_version: '4.0.0',
      trading_times_symbols: v1.symbols,
    });
    // Los logs nuevos de los horarios reciben el v2; los de las demás clases, su v1, la única.
    const kinds = [
      'candles',
      'quotes',
      'schedules',
      'history_r_100',
      'history_frxxauusd',
      'history_candles',
      'history_schedules',
      'history_schedules_b',
    ] as const;
    expect(Object.fromEntries(kinds.map((kind) => [kind, newBatchProfileVersion(kind)]))).toEqual({
      candles: 'v1',
      history_candles: 'v1',
      history_frxxauusd: 'v1',
      history_r_100: 'v1',
      history_schedules: 'v1',
      history_schedules_b: 'v1',
      quotes: 'v1',
      schedules: 'v2',
    });
    for (const kind of kinds) {
      if (kind !== 'schedules') {
        expect(() => derivBatchLogProfileRow(kind, 'v2'), kind).toThrow(TypeError);
      }
    }
  });

  it('la versión de la fila de un log es la de su clase con el mismo profile_id y el mismo SHA-256', () => {
    const v1 = derivBatchLogProfileRow('schedules', 'v1');
    const v2 = derivBatchLogProfileRow('schedules', 'v2');
    expect(batchLogProfileVersion(v1, 'schedules')).toBe('v1');
    expect(batchLogProfileVersion(v2, 'schedules')).toBe('v2');
    expect(batchLogProfileVersion(derivBatchLogProfileRow('quotes'), 'quotes')).toBe('v1');
    // Otra clase, el SHA-256 de otra versión o un perfil que este código no arma: ninguna.
    expect(batchLogProfileVersion(v2, 'quotes')).toBeNull();
    expect(batchLogProfileVersion(derivBatchLogProfileRow('quotes'), 'schedules')).toBeNull();
    expect(
      batchLogProfileVersion(
        { profile_id: v2.profile_id, quality_profile_sha256: v1.quality_profile_sha256 },
        'schedules',
      ),
    ).toBeNull();
    expect(
      batchLogProfileVersion(
        { profile_id: 'deriv_options-lotes-v3-horarios', quality_profile_sha256: 'a'.repeat(64) },
        'schedules',
      ),
    ).toBeNull();
  });
});

describe('peticiones de los lotes', () => {
  const schemas = batchSchemas();

  it('una vuelta de cotizaciones son las 126 peticiones del perfil, en orden', () => {
    const requests = quoteRequests(derivQuotesProfile());
    expect(requests).toHaveLength(126);
    expect(requests.slice(0, 2)).toEqual([
      {
        contract_type: 'MULTUP',
        multiplier: 40,
        operation: 'proposal',
        stake: 10,
        symbol: 'R_100',
      },
      {
        contract_type: 'MULTUP',
        multiplier: 100,
        operation: 'proposal',
        stake: 10,
        symbol: 'R_100',
      },
    ]);
    expect(requests[10]).toEqual({
      contract_type: 'CALL',
      duration: { duration: 5, duration_unit: 't' },
      operation: 'proposal',
      stake: 10,
      symbol: 'R_100',
    });
    expect(requests.at(-1)).toEqual({
      contract_type: 'PUT',
      duration: { duration: 240, duration_unit: 'm' },
      operation: 'proposal',
      stake: 10,
      symbol: 'frxXAUUSD',
    });
    const perMarket = new Map<string, number>();
    for (const request of requests) {
      if (request.operation === 'proposal') {
        perMarket.set(request.symbol, (perMarket.get(request.symbol) ?? 0) + 1);
      }
    }
    expect(Object.fromEntries(perMarket)).toEqual({
      R_100: 24,
      cryBTCUSD: 10,
      cryETHUSD: 8,
      frxEURUSD: 16,
      frxGBPUSD: 16,
      frxUSDJPY: 16,
      frxXAGUSD: 18,
      frxXAUUSD: 18,
    });
  });

  it('rechaza una apuesta que no es un entero positivo o en otra moneda', () => {
    const profile = derivQuotesProfile();
    for (const stake of ['0', '10.5', '-10', '1e1', '010']) {
      expect(() => quoteRequests({ ...profile, stake }), stake).toThrow(TypeError);
    }
    expect(() => quoteRequests({ ...profile, currency: 'EUR' })).toThrow(TypeError);
  });

  it('los horarios de un día piden su trading_times y el del día siguiente, el catálogo y cada contracts_for', () => {
    const requests = scheduleRequests(derivSchedulesProfile(), '2026-11-30');
    expect(requests).toEqual([
      { date: '2026-11-30', operation: 'trading_times' },
      { date: '2026-12-01', operation: 'trading_times' },
      { operation: 'active_symbols' },
      ...Object.keys(MEASURED).map((symbol) => ({ operation: 'contracts_for', symbol })),
    ]);
    // El último día del año pasa al año siguiente.
    expect(scheduleRequests(derivSchedulesProfile(), '2026-12-31')[1]).toEqual({
      date: '2027-01-01',
      operation: 'trading_times',
    });
  });

  it('las velas de un día son su horario y dos páginas por mercado, contiguas, de las 00:00:00 a las 23:59:59', () => {
    const day = Date.UTC(2026, 10, 25) / 1000;
    const requests = candleRequests(derivCandlesProfile(), '2026-11-25');
    // Primero el horario de ese día, con el que se buscan las velas que faltan (PR 5d1).
    expect(requests).toHaveLength(15);
    expect(requests[0]).toEqual({ date: '2026-11-25', operation: 'trading_times' });
    expect(requests.slice(1, 3)).toEqual([
      {
        count: 1000,
        end: day + 43_199,
        granularity: 60,
        operation: 'ticks_history',
        start: day,
        symbol: 'cryBTCUSD',
      },
      {
        count: 1000,
        end: day + 86_399,
        granularity: 60,
        operation: 'ticks_history',
        start: day + 43_200,
        symbol: 'cryBTCUSD',
      },
    ]);
    expect(
      requests
        .slice(1)
        .map((request) => (request.operation === 'ticks_history' ? request.symbol : null)),
    ).toEqual(REAL_MARKETS.flatMap((symbol) => [symbol, symbol]));
  });

  it('rechaza velas que no son de 60 s, que las reglas 4.0.0 no reconocen', () => {
    const profile = derivCandlesProfile();
    for (const granularity_seconds of [120, 300]) {
      expect(() => candleRequests({ ...profile, granularity_seconds }, '2026-11-25')).toThrow(
        TypeError,
      );
    }
  });

  it('rechaza páginas que no parten el día en velas enteras o que no caben en una página', () => {
    const profile = derivCandlesProfile();
    // Cada una rompe una sola condición: no es positiva, no parte el día, no es de velas enteras o
    // no cabe en una página.
    for (const page_seconds of [-43_200, 36_000, 3_456, 86_400]) {
      expect(
        () => candleRequests({ ...profile, page_seconds }, '2026-11-25'),
        String(page_seconds),
      ).toThrow(TypeError);
    }
  });

  it('solo admite días UTC reales AAAA-MM-DD', () => {
    expect(dayStartEpoch('2026-11-25')).toBe(Date.UTC(2026, 10, 25) / 1000);
    expect(dayStartEpoch('2028-02-29')).toBe(Date.UTC(2028, 1, 29) / 1000);
    for (const date of [
      '2026-02-30',
      '2026-11-5',
      'today',
      '2026-13-01',
      '2026-11-25T00:00:00Z',
      '',
    ]) {
      expect(() => dayStartEpoch(date), date).toThrow(TypeError);
      expect(() => scheduleRequests(derivSchedulesProfile(), date), date).toThrow(TypeError);
    }
  });

  it('cada petición cumple su esquema de petición y espera su respuesta', () => {
    const requests: BatchRequest[] = [
      ...scheduleRequests(derivSchedulesProfile(), '2026-11-25'),
      ...quoteRequests(derivQuotesProfile()),
      ...candleRequests(derivCandlesProfile(), '2026-11-24'),
    ];
    expect(requests).toHaveLength(11 + 126 + 15);
    for (const [index, request] of requests.entries()) {
      const text = encodeBatchRequest(schemas, request, index + 1);
      expect(text, JSON.stringify(request)).not.toBeNull();
      expect(JSON.parse(text ?? 'null')).toEqual(batchRequestBody(request, index + 1));
    }
    expect(
      Object.fromEntries(
        requests.map((request) => [request.operation, expectedBatchMsgType(request)]),
      ),
    ).toEqual({
      active_symbols: 'active_symbols',
      contracts_for: 'contracts_for',
      proposal: 'proposal',
      ticks_history: 'candles',
      trading_times: 'trading_times',
    });
  });

  it('una petición que su esquema rechaza no se envía', () => {
    const bad = encodeBatchRequest(schemas, { operation: 'contracts_for', symbol: 'no válido' }, 1);
    expect(bad).toBeNull();
  });

  it('los cuerpos son los que esperan las reglas, con los campos en el orden del JCS', () => {
    expect(batchRequestBody({ operation: 'trading_times', date: '2026-11-25' }, 1)).toEqual({
      req_id: 1,
      trading_times: '2026-11-25',
    });
    expect(
      batchRequestBody(
        {
          contract_type: 'MULTDOWN',
          multiplier: 50,
          operation: 'proposal',
          stake: 10,
          symbol: 'frxXAUUSD',
        },
        2,
      ),
    ).toEqual({
      amount: 10,
      basis: 'stake',
      contract_type: 'MULTDOWN',
      currency: 'USD',
      multiplier: 50,
      proposal: 1,
      req_id: 2,
      underlying_symbol: 'frxXAUUSD',
    });
  });
});

describe('las respuestas a estas peticiones dan sus registros con las reglas 4.0.0', () => {
  const SPOT = '1795694400';

  it('una cotización de cada clase es del paso de los lotes', () => {
    const [multiplier] = quoteRequests(derivQuotesProfile());
    const callput = quoteRequests(derivQuotesProfile()).find(
      (request) => request.operation === 'proposal' && 'duration' in request,
    );
    if (multiplier === undefined || callput === undefined) {
      throw new TypeError('faltan peticiones');
    }
    const fields = {
      multiplier: `"ask_price":10.00,"commission":0.20,"date_start":${SPOT},"id":"x","longcode":"x","multiplier":40,"payout":0,"spot":100.25,"spot_time":${SPOT}`,
      callput: `"ask_price":10.00,"date_expiry":1795694700,"date_start":${SPOT},"id":"x","longcode":"x","payout":18.50,"spot":100.25,"spot_time":${SPOT}`,
    };
    for (const [request, body] of [
      [multiplier, fields.multiplier],
      [callput, fields.callput],
    ] as const) {
      const echo = JSON.stringify(batchRequestBody(request, 3));
      const result = deriveContractQuote(
        frame(`{"echo_req":${echo},"msg_type":"proposal","proposal":{${body}},"req_id":3}`),
        accept,
      );
      expect(result.incidents, echo).toEqual([]);
      expect(result.records).toHaveLength(1);
      expect(result.records[0]).toMatchObject({ stake_decimal: '10', symbol: 'R_100' });
    }
  });

  it('cada una de las 152 peticiones distintas de un día da su registro, salvo el catálogo, sin incidencias', () => {
    let records = 0;
    for (const request of quoteRequests(derivQuotesProfile())) {
      if (request.operation !== 'proposal') {
        throw new TypeError('se esperaba proposal');
      }
      const echo = JSON.stringify(batchRequestBody(request, 3));
      const body =
        'multiplier' in request
          ? `"ask_price":10.00,"commission":0.20,"date_start":${SPOT},"id":"x","longcode":"x","multiplier":${String(request.multiplier)},"payout":0,"spot":1.25,"spot_time":${SPOT}`
          : `"ask_price":10.00,"date_expiry":1795694700,"date_start":${SPOT},"id":"x","longcode":"x","payout":18.50,"spot":1.25,"spot_time":${SPOT}`;
      const result = deriveContractQuote(
        frame(`{"echo_req":${echo},"msg_type":"proposal","proposal":{${body}},"req_id":3}`),
        accept,
      );
      expect(result.incidents, echo).toEqual([]);
      expect(result.records, echo).toMatchObject([{ stake_decimal: '10', symbol: request.symbol }]);
      records += result.records.length;
    }
    for (const page of candleRequests(derivCandlesProfile(), '2026-11-24')) {
      if (page.operation === 'trading_times') {
        // El horario del día de las velas: lo buscan en los siete mercados de su perfil.
        const echo = JSON.stringify(batchRequestBody(page, 6));
        const result = deriveTradingSessions(
          frame(
            `{"echo_req":${echo},"msg_type":"trading_times","req_id":6,"trading_times":{"markets":[{"name":"x","submarkets":[{"name":"x","symbols":[{"name":"x","times":{"close":["21:00:00"],"open":["01:00:00"]},"underlying_symbol":"frxXAUUSD"}]}]}]}}`,
          ),
          accept,
          derivCandlesProfile().symbols,
        );
        expect(result.incidents, echo).toEqual([]);
        expect(result.records, echo).toMatchObject([{ trading_date: '2026-11-24' }]);
        records += 1;
        continue;
      }
      if (page.operation !== 'ticks_history') {
        throw new TypeError('se esperaba ticks_history');
      }
      const echo = JSON.stringify(batchRequestBody(page, 7));
      const candles = [page.start, page.end - 59]
        .map(
          (epoch) => `{"close":2.50,"epoch":${String(epoch)},"high":2.75,"low":2.25,"open":2.40}`,
        )
        .join(',');
      const result = deriveMarketCandles(
        frame(
          `{"candles":[${candles}],"echo_req":${echo},"msg_type":"candles","pip_size":2,"req_id":7}`,
        ),
        accept,
      );
      expect(result.incidents, echo).toEqual([]);
      expect(result.records, echo).toHaveLength(2);
      records += 1;
    }
    for (const request of scheduleRequests(derivSchedulesProfile(), '2026-11-25')) {
      const echo = JSON.stringify(batchRequestBody(request, 1));
      if (request.operation === 'trading_times') {
        const result = deriveTradingSessions(
          frame(
            `{"echo_req":${echo},"msg_type":"trading_times","req_id":1,"trading_times":{"markets":[{"name":"x","submarkets":[{"name":"x","symbols":[{"name":"x","times":{"close":["21:00:00"],"open":["01:00:00"]},"underlying_symbol":"frxXAUUSD"}]}]}]}}`,
          ),
          accept,
          derivSchedulesProfile().symbols,
        );
        expect(result.incidents, echo).toEqual([]);
        expect(result.records, echo).toMatchObject([{ trading_date: request.date }]);
      } else if (request.operation === 'contracts_for') {
        const result = deriveContractOffer(
          frame(
            `{"contracts_for":{"available":[{"contract_category":"multiplier","contract_type":"MULTUP","expiry_type":"no_expiry","underlying_symbol":"${request.symbol}"}]},"echo_req":${echo},"msg_type":"contracts_for","req_id":1}`,
          ),
          accept,
        );
        expect(result.incidents, echo).toEqual([]);
        expect(result.records, echo).toMatchObject([{ symbol: request.symbol }]);
      } else {
        // `active_symbols`, el catálogo de los lotes, no da registro (reglas 4.0.0, «Un log»).
        expect(request).toEqual({ operation: 'active_symbols' });
      }
      records += 1;
    }
    expect(records).toBe(152);
  });

  it('el rechazo de un multiplicador pedido es contract_rejected', () => {
    const request = quoteRequests(derivQuotesProfile())[0];
    if (request === undefined) {
      throw new TypeError('falta la petición');
    }
    const echo = JSON.stringify(batchRequestBody(request, 4));
    const result = deriveContractQuote(
      frame(
        `{"echo_req":${echo},"error":{"code":"ContractBuyValidationError","details":{"field":"multiplier"},"message":"x"},"msg_type":"proposal","req_id":4}`,
      ),
      accept,
    );
    expect(result.records).toEqual([]);
    expect(result.incidents.map((incident) => incident.incident_type)).toEqual([
      'contract_rejected',
    ]);
  });

  it('una página de velas pedida da sus velas, y el horario y los contratos, su día y su símbolo', () => {
    const [, page] = candleRequests(derivCandlesProfile(), '2026-11-24');
    if (page?.operation !== 'ticks_history') {
      throw new TypeError('falta la página');
    }
    const echo = JSON.stringify(batchRequestBody(page, 7));
    const candle = `{"close":2.50,"epoch":${String(page.start)},"high":2.75,"low":2.25,"open":2.40}`;
    const candles = deriveMarketCandles(
      frame(
        `{"candles":[${candle}],"echo_req":${echo},"msg_type":"candles","pip_size":2,"req_id":7}`,
      ),
      accept,
    );
    expect(candles.incidents).toEqual([]);
    expect(candles.records).toHaveLength(1);
    expect(candles.records[0]).toMatchObject({ symbol: 'cryBTCUSD' });

    const times = JSON.stringify(
      batchRequestBody({ date: '2026-11-26', operation: 'trading_times' }, 1),
    );
    const sessions = deriveTradingSessions(
      frame(
        `{"echo_req":${times},"msg_type":"trading_times","req_id":1,"trading_times":{"markets":[{"name":"x","submarkets":[{"name":"x","symbols":[{"name":"x","times":{"close":["21:00:00"],"open":["01:00:00"]},"underlying_symbol":"frxXAUUSD"}]}]}]}}`,
      ),
      accept,
      derivSchedulesProfile().symbols,
    );
    expect(sessions.incidents).toEqual([]);
    expect(sessions.records).toMatchObject([{ symbol: 'frxXAUUSD', trading_date: '2026-11-26' }]);

    const offerEcho = JSON.stringify(
      batchRequestBody({ operation: 'contracts_for', symbol: 'cryETHUSD' }, 2),
    );
    const offer = deriveContractOffer(
      frame(
        `{"contracts_for":{"available":[{"contract_category":"multiplier","contract_type":"MULTUP","expiry_type":"no_expiry","underlying_symbol":"cryETHUSD"}]},"echo_req":${offerEcho},"msg_type":"contracts_for","req_id":2}`,
      ),
      accept,
    );
    expect(offer.incidents).toEqual([]);
    expect(offer.records).toMatchObject([{ symbol: 'cryETHUSD' }]);
  });
});

// La historia del PR 6a de ADR-0021 §9 (§4). El oráculo del primer tick en vivo de cada símbolo es
// el que leyó el agente en la captura el 2026-11-27, escrito aquí a mano como hora UTC, y el de los
// 365 días, el borde que dio `ticks_history` ese día.
describe('la historia de un año (ADR-0021 §4)', () => {
  const schemas = batchSchemas();
  const utc = (iso: string) => Date.parse(iso) / 1000;
  const FIRST_LIVE = { R_100: utc('2026-11-01T00:06:08Z'), frxXAUUSD: utc('2026-11-25T05:09:43Z') };

  it('cada historia termina en el segundo anterior a su primer tick en vivo y empieza en el primer bloque desde 365 días antes', () => {
    expect(derivHistoryProfile('R_100')).toEqual({
      block_seconds: 21_600,
      count: 1000,
      end_epoch: FIRST_LIVE.R_100 - 1,
      // Un tick cada 2 s: uno que falta ya es un tramo (precisión del PR 6b).
      maximum_tick_gap_ms: 2000,
      profile_id: 'deriv_options-lotes-v1-historia-r_100',
      quality_rule_version: '4.1.0',
      source: 'deriv_options',
      // 2025-11-01T00:06:08Z, 365 días antes, va al bloque de 6 horas siguiente.
      start_epoch: utc('2025-11-01T06:00:00Z'),
      symbol: 'R_100',
      tranche_seconds: 1_800,
    });
    expect(derivHistoryProfile('frxXAUUSD')).toEqual({
      block_seconds: 14_400,
      count: 1000,
      end_epoch: FIRST_LIVE.frxXAUUSD - 1,
      // El doble de los 30 s sin ticks de antes del cierre diario (precisión del PR 6b).
      maximum_tick_gap_ms: 60_000,
      profile_id: 'deriv_options-lotes-v1-historia-frxxauusd',
      quality_rule_version: '4.1.0',
      source: 'deriv_options',
      // 2025-11-25T05:09:43Z va al bloque de 4 horas siguiente.
      start_epoch: utc('2025-11-25T08:00:00Z'),
      symbol: 'frxXAUUSD',
      tranche_seconds: 900,
    });
  });

  it('los bloques van del más antiguo al más reciente, con el horario de su día y sus tramos contiguos sin solaparse', () => {
    for (const [symbol, blocks, requests, lastBlock] of [
      ['R_100', 1460, 18_969, 2],
      ['frxXAUUSD', 2190, 37_219, 6],
    ] as const) {
      const profile = derivHistoryProfile(symbol);
      const all = historyBlocks(profile);
      expect(all, symbol).toHaveLength(blocks);
      expect(
        all.flatMap((block) => block.requests),
        symbol,
      ).toHaveLength(requests);
      expect(all.at(-1)?.requests, symbol).toHaveLength(lastBlock);
      let next = profile.start_epoch;
      for (const block of all) {
        expect(block.start).toBe(next);
        const [times, ...tranches] = block.requests;
        expect(times).toEqual({
          date: new Date(block.start * 1000).toISOString().slice(0, 10),
          operation: 'trading_times',
        });
        for (const tranche of tranches) {
          if (tranche.operation !== 'ticks_history' || 'granularity' in tranche) {
            throw new TypeError('se esperaba una página de ticks');
          }
          expect(tranche).toEqual({
            count: 1000,
            end: Math.min(next + profile.tranche_seconds - 1, profile.end_epoch),
            operation: 'ticks_history',
            start: next,
            symbol,
          });
          // Dentro del bloque y de su día.
          expect(tranche.end).toBeLessThan(block.start + profile.block_seconds);
          next = tranche.end + 1;
        }
      }
      // La historia entera, sin huecos, hasta el segundo anterior al primer tick en vivo.
      expect(next, symbol).toBe(FIRST_LIVE[symbol]);
    }
  });

  it('cada petición de la historia cumple su esquema de petición y espera una página history', () => {
    const [block] = historyBlocks(derivHistoryProfile('frxXAUUSD'));
    const [times, page] = block?.requests ?? [];
    if (times === undefined || page === undefined) {
      throw new TypeError('falta el bloque');
    }
    for (const request of [times, page]) {
      const text = encodeBatchRequest(schemas, request, 1);
      expect(text, JSON.stringify(request)).not.toBeNull();
    }
    expect(batchRequestBody(page, 2)).toEqual({
      count: 1000,
      end: String(utc('2025-11-25T08:14:59Z')),
      req_id: 2,
      start: utc('2025-11-25T08:00:00Z'),
      style: 'ticks',
      ticks_history: 'frxXAUUSD',
    });
    expect(expectedBatchMsgType(page)).toBe('history');
    expect(expectedBatchMsgType(times)).toBe('trading_times');
  });

  it('una página de su tramo da sus ticks de la historia, y una con ticks fuera del tramo, ninguno', () => {
    const [block] = historyBlocks(derivHistoryProfile('R_100'));
    const page = block?.requests[1];
    if (page?.operation !== 'ticks_history') {
      throw new TypeError('falta la página');
    }
    const echo = JSON.stringify(batchRequestBody(page, 3));
    const inside = deriveHistoryDownloadTicks(
      frame(
        `{"echo_req":${echo},"history":{"prices":[100.25,100.50],"times":[${String(page.start)},${String(page.end)}]},"msg_type":"history","pip_size":2,"req_id":3}`,
      ),
      accept,
    );
    expect(inside.incidents).toEqual([]);
    expect(inside.records).toMatchObject([
      { origin: 'history_download', schema_version: '1.1.0', symbol: 'R_100' },
      { origin: 'history_download', symbol: 'R_100' },
    ]);
    // Un tramo más antiguo que lo que guarda Deriv trae sus últimos ticks, fuera de lo pedido.
    const latest = deriveHistoryDownloadTicks(
      frame(
        `{"echo_req":${echo},"history":{"prices":[100.25],"times":[${String(FIRST_LIVE.R_100 + 86_400 * 26)}]},"msg_type":"history","pip_size":2,"req_id":3}`,
      ),
      accept,
    );
    expect(latest.records).toEqual([]);
    expect(latest.incidents).toMatchObject([
      { evidence: { reason: 'history_inconsistent' }, incident_type: 'invalid_source_frame' },
    ]);
  });

  it('no pide lo que Deriv ya no guarda: empieza en el primer bloque que queda dentro de sus 365 días con una hora de margen', () => {
    const profile = derivHistoryProfile('R_100');
    const blocks = historyBlocks(profile);
    const requests = blocks.flatMap((block) => block.requests);
    // El 2026-11-27 a las 05:00, el borde es el 2025-11-27 a las 05:00: el primer bloque que
    // empieza una hora después o más es el de las 06:00.
    const from = historyRequestsFrom(blocks, Date.parse('2026-11-27T05:00:00Z'));
    expect(HISTORY_WINDOW_MARGIN_SECONDS).toBe(3_600);
    expect(from).toBe(26 * 4 * 13);
    expect(requests[from]).toEqual({ date: '2025-11-27', operation: 'trading_times' });
    expect(requests[from + 1]).toMatchObject({ start: utc('2025-11-27T06:00:00Z') });
    // Un milisegundo antes, el bloque de las 06:00 sigue valiendo; un segundo después, ya no.
    expect(historyRequestsFrom(blocks, Date.parse('2026-11-27T05:00:00Z') - 1)).toBe(from);
    expect(historyRequestsFrom(blocks, Date.parse('2026-11-27T05:00:01Z'))).toBe(from + 13);
    // Con todo dentro, desde la primera; con todo fuera, ninguna.
    expect(historyRequestsFrom(blocks, Date.parse('2026-11-01T00:00:00Z'))).toBe(0);
    expect(historyRequestsFrom(blocks, Date.parse('2027-11-02T00:00:00Z'))).toBe(requests.length);
  });

  it('rechaza bloques que no parten el día, tramos que no parten el bloque y bloques que pasan del techo', () => {
    const profile = derivHistoryProfile('frxXAUUSD');
    for (const [name, change] of [
      ['bloque que no parte el día', { block_seconds: 25_200, start_epoch: 0 }],
      ['tramo que no parte el bloque', { tranche_seconds: 1_000 }],
      ['tramo de 0 s', { tranche_seconds: 0 }],
      ['sin ticks por página', { count: 0 }],
      // 24 tramos de 900 ticks más el horario: 21 601 elementos.
      ['bloque que pasa del techo', { block_seconds: 21_600, start_epoch: 0 }],
      ['comienzo fuera de bloque', { start_epoch: profile.start_epoch + 900 }],
      ['termina antes de empezar', { end_epoch: profile.start_epoch - 1 }],
      ['sin símbolo', { symbol: '' }],
    ] as const) {
      expect(() => historyBlocks({ ...profile, ...change }), name).toThrow(TypeError);
    }
    // En el borde: 16 tramos de 1000 ticks más el horario pasan del techo; con 999, no.
    const edge = { block_seconds: 21_600, start_epoch: 0, tranche_seconds: 1_350 };
    expect(() => historyBlocks({ ...profile, ...edge, count: 1000 })).toThrow(TypeError);
    expect(() => historyBlocks({ ...profile, ...edge, count: 999 })).not.toThrow();
    // R_100 pide 1000 como mucho por tramo de 1800 s: 12 por bloque, 12 001 elementos.
    expect(() => historyBlocks(derivHistoryProfile('R_100'))).not.toThrow();
    expect(() =>
      historyBlocks({ ...derivHistoryProfile('R_100'), block_seconds: 43_200, start_epoch: 0 }),
    ).toThrow(TypeError);
  });
});

// Precisión del PR 6b de ADR-0021 §9: el perfil de cada historia lleva las reglas 4.1.0 y el umbral
// de su símbolo, y la publicación de un dataset de la historia los aplica a sus tramos sin ticks.
describe('el umbral del tramo sin ticks de cada historia', () => {
  const OPEN = new TextEncoder().encode(
    '{"$schema":"http://json-schema.org/draft-04/schema#","type":"object"}',
  );
  const sourceSchema = batchSourceSchemaBytes(
    Object.fromEntries(
      BATCH_SOURCE_SCHEMA_OPERATIONS.map((operation) => [operation, OPEN]),
    ) as Parameters<typeof batchSourceSchemaBytes>[0],
  );
  /** 2026-11-24T12:00:00Z, un martes: el oro cotiza. */
  const T = 1_795_521_600;
  const schedule = (symbol: string) =>
    `{"echo_req":{"req_id":1,"trading_times":"2026-11-24"},"msg_type":"trading_times","req_id":1,"trading_times":{"markets":[{"name":"x","submarkets":[{"name":"x","symbols":[{"name":"x","times":{"close":["23:59:59"],"open":["00:00:00"]},"underlying_symbol":"${symbol}"}]}]}]}}`;
  const ticks = (symbol: string, start: number, end: number, times: number[]) =>
    `{"echo_req":{"count":1000,"end":"${String(end)}","req_id":2,"start":${String(start)},"style":"ticks","ticks_history":"${symbol}"},"history":{"prices":[${times.map(() => '1').join(',')}],"times":[${times.join(',')}]},"msg_type":"history","pip_size":2,"req_id":2}`;
  const gapsOf = (symbol: 'R_100' | 'frxXAUUSD', times: number[]) =>
    buildBatchDatasetPublication({
      connector_version: DERIV_BATCH_CONNECTOR_VERSION,
      locateManifest: () => 's3://synthetic/manifest',
      locateObject: (_id, { object_bytes_sha256 }) => `s3://synthetic/${object_bytes_sha256}`,
      publication_id: '019b76da-a800-7000-8000-0000000000aa',
      published_at_utc: '2026-11-26T12:10:00.000Z',
      quality_profile_bytes: new TextEncoder().encode(JSON.stringify(derivHistoryProfile(symbol))),
      segments: [[frame(schedule(symbol)), frame(ticks(symbol, T, T + 899, times))]],
      source_schema_bytes: sourceSchema,
      source_schema_release: 'synthetic-v1',
    }).derived.incidents.map((incident) => [incident.incident_type, incident.evidence]);
  const span = (from: number, to: number, step: number) =>
    Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, index) => from + step * index);

  it('R_100: un tick que falta cada 2 s ya es un tramo', () => {
    expect(gapsOf('R_100', span(T, T + 898, 2))).toEqual([]);
    expect(
      gapsOf(
        'R_100',
        span(T, T + 898, 2).filter((time) => time !== T + 100),
      ),
    ).toEqual([
      [
        'tick_gap',
        {
          from_event_time_utc: new Date((T + 99) * 1000).toISOString(),
          maximum_tick_gap_ms: 2000,
          to_event_time_utc: new Date((T + 101) * 1000).toISOString(),
        },
      ],
    ]);
  });

  it('el oro: 59 s sin ticks no son un tramo, y 60 s sí', () => {
    const before = span(T, T + 100, 1);
    const after = span(T + 200, T + 899, 1);
    expect(gapsOf('frxXAUUSD', [...before, ...span(T + 160, T + 899, 1)])).toEqual([]);
    expect(gapsOf('frxXAUUSD', [...before, ...span(T + 161, T + 899, 1)])).toEqual([
      [
        'tick_gap',
        {
          from_event_time_utc: new Date((T + 101) * 1000).toISOString(),
          maximum_tick_gap_ms: 60_000,
          to_event_time_utc: new Date((T + 160) * 1000).toISOString(),
        },
      ],
    ]);
    expect(gapsOf('frxXAUUSD', [...before, ...after])).toHaveLength(1);
  });
});

// La historia de las velas del PR 6d de ADR-0021 §9 (§4). El oráculo del primer día de las velas de
// cada día, el 2026-11-26, es el de la primera vuelta de `lotes_velas` que leyó el agente en
// producción el 2026-11-27, escrito aquí a mano, y el de los 365 días, el borde que dio
// `ticks_history` con velas ese día (precisión del PR 6e).
describe('la historia de las velas (ADR-0021 §4; precisión del PR 6d de su §9)', () => {
  const utc = (iso: string) => Date.parse(iso) / 1000;
  const OPEN = new TextEncoder().encode(
    '{"$schema":"http://json-schema.org/draft-04/schema#","type":"object"}',
  );
  const sourceSchema = batchSourceSchemaBytes(
    Object.fromEntries(
      BATCH_SOURCE_SCHEMA_OPERATIONS.map((operation) => [operation, OPEN]),
    ) as Parameters<typeof batchSourceSchemaBytes>[0],
  );

  it('pide lo de las velas de cada día, un día por bloque, del 2025-11-26 al 2026-11-25, con las reglas 4.0.0', () => {
    expect(derivCandleHistoryProfile()).toEqual({
      block_seconds: 86_400,
      count: 1000,
      end_epoch: utc('2026-11-26T00:00:00Z') - 1,
      granularity_seconds: 60,
      page_seconds: 43_200,
      profile_id: 'deriv_options-lotes-v1-historia-velas',
      quality_rule_version: '4.0.0',
      source: 'deriv_options',
      start_epoch: utc('2025-11-26T00:00:00Z'),
      symbols: REAL_MARKETS,
    });
    const blocks = candleHistoryBlocks(derivCandleHistoryProfile());
    expect(blocks).toHaveLength(365);
    expect(blocks.flatMap((block) => block.requests)).toHaveLength(365 * 15);
    let next = utc('2025-11-26T00:00:00Z');
    for (const block of blocks) {
      expect(block.start).toBe(next);
      const date = new Date(block.start * 1000).toISOString().slice(0, 10);
      expect(block.requests).toEqual(candleRequests(derivCandlesProfile(), date));
      next += 86_400;
    }
    expect(blocks.at(-1)?.requests[0]).toEqual({ date: '2026-11-25', operation: 'trading_times' });
  });

  it('no pide lo que Deriv ya no guarda: empieza en el primer día que queda dentro de sus 365 días con una hora de margen', () => {
    const blocks = candleHistoryBlocks(derivCandleHistoryProfile());
    const requests = blocks.flatMap((block) => block.requests);
    // El 2026-11-28 a las 12:00, el borde es el 2025-11-28 a las 12:00: el primer día que empieza
    // una hora después o más es el 2025-11-29, el cuarto.
    const from = historyRequestsFrom(blocks, Date.parse('2026-11-28T12:00:00Z'));
    expect(from).toBe(3 * 15);
    expect(requests[from]).toEqual({ date: '2025-11-29', operation: 'trading_times' });
    // A las 23:00 del 2026-11-28, el 2025-11-29 todavía vale; un segundo después, ya no.
    expect(historyRequestsFrom(blocks, Date.parse('2026-11-28T23:00:00Z'))).toBe(from);
    expect(historyRequestsFrom(blocks, Date.parse('2026-11-28T23:00:01Z'))).toBe(from + 15);
  });

  it('rechaza una historia que no va de un comienzo de día a un final de día, o con días que pasan del techo', () => {
    const profile = derivCandleHistoryProfile();
    for (const [name, change] of [
      ['bloque que no es un día', { block_seconds: 43_200 }],
      ['comienzo fuera de día', { start_epoch: profile.start_epoch + 3_600 }],
      ['final fuera de día', { end_epoch: profile.end_epoch - 3_600 }],
      ['termina antes de empezar', { end_epoch: profile.start_epoch - 1 }],
      ['sin mercados', { symbols: [] }],
      // 12 mercados: 12 × 1441 = 17 292 elementos por día.
      [
        'día que pasa del techo',
        { symbols: Array.from({ length: 12 }, (_, i) => `m${String(i)}`) },
      ],
      ['velas de 120 s', { granularity_seconds: 120 }],
    ] as const satisfies readonly (readonly [string, Partial<CandleHistoryProfile>])[]) {
      expect(() => candleHistoryBlocks({ ...profile, ...change }), name).toThrow(TypeError);
    }
    // 11 mercados: 15 851 elementos por día, por debajo del techo.
    expect(() =>
      candleHistoryBlocks({
        ...profile,
        symbols: Array.from({ length: 11 }, (_, i) => `m${String(i)}`),
      }),
    ).not.toThrow();
  });

  it('un día se publica con las reglas 4.0.0, como las velas de cada día: sus velas, su horario y las que faltan', () => {
    const [block] = candleHistoryBlocks(derivCandleHistoryProfile());
    const [times, page] = block?.requests ?? [];
    if (times?.operation !== 'trading_times' || page?.operation !== 'ticks_history') {
      throw new TypeError('falta el día');
    }
    const schedule = `{"echo_req":${JSON.stringify(batchRequestBody(times, 1))},"msg_type":"trading_times","req_id":1,"trading_times":{"markets":[{"name":"x","submarkets":[{"name":"x","symbols":[{"name":"x","times":{"close":["23:59:59"],"open":["00:00:00"]},"underlying_symbol":"cryBTCUSD"}]}]}]}}`;
    // Las dos primeras velas de la página, sin la tercera ni las siguientes.
    const candle = (epoch: number) =>
      `{"close":2.50,"epoch":${String(epoch)},"high":2.75,"low":2.25,"open":2.40}`;
    const candles = `{"candles":[${candle(page.start)},${candle(page.start + 60)}],"echo_req":${JSON.stringify(batchRequestBody(page, 2))},"msg_type":"candles","pip_size":2,"req_id":2}`;
    const publication = buildBatchDatasetPublication({
      connector_version: DERIV_BATCH_CONNECTOR_VERSION,
      locateManifest: () => 's3://synthetic/manifest',
      locateObject: (_id, { object_bytes_sha256 }) => `s3://synthetic/${object_bytes_sha256}`,
      publication_id: '019b76da-a800-7000-8000-0000000000ab',
      published_at_utc: '2026-11-28T12:10:00.000Z',
      quality_profile_bytes: batchProfileBytes('history_candles'),
      segments: [[frame(schedule), frame(candles)]],
      source_schema_bytes: sourceSchema,
      source_schema_release: 'synthetic-v1',
    });
    expect(publication.derived.candles).toHaveLength(2);
    expect(publication.derived.sessions).toMatchObject([
      { symbol: 'cryBTCUSD', trading_date: '2025-11-26' },
    ]);
    // El resto de las 12 horas pedidas falta, como en `lotes_velas`; los demás mercados, sin
    // página, no se comprueban.
    expect(
      publication.derived.incidents.map((incident) => [incident.incident_type, incident.symbol]),
    ).toEqual([['candle_missing', 'cryBTCUSD']]);
    expect(publication.derived.ticks).toEqual([]);
  });

  it('una página más antigua que lo que guarda Deriv, con sus últimas velas, es incoherente y no da ninguna', () => {
    const [block] = candleHistoryBlocks(derivCandleHistoryProfile());
    const page = block?.requests[1];
    if (page?.operation !== 'ticks_history') {
      throw new TypeError('falta la página');
    }
    const recent = utc('2026-11-27T19:00:00Z');
    const result = deriveMarketCandles(
      frame(
        `{"candles":[{"close":2.50,"epoch":${String(recent)},"high":2.75,"low":2.25,"open":2.40}],"echo_req":${JSON.stringify(batchRequestBody(page, 7))},"msg_type":"candles","pip_size":2,"req_id":7}`,
      ),
      accept,
    );
    expect(result.records).toEqual([]);
    expect(result.incidents).toMatchObject([
      { evidence: { reason: 'candles_inconsistent' }, incident_type: 'invalid_source_frame' },
    ]);
  });
});

describe('la historia de los horarios (precisión del PR de los horarios que faltan de ADR-0021 §9)', () => {
  it('un trading_times por día del 2026-11-02 al 2026-11-26, con las reglas 4.0.0 y los símbolos de lotes_horarios', () => {
    const profile = derivScheduleHistoryProfile();
    const blocks = scheduleHistoryBlocks(profile);
    expect(blocks.map((block) => block.requests)).toEqual(
      Array.from({ length: 25 }, (_, offset) => [
        {
          date: new Date(Date.UTC(2026, 10, 2 + offset)).toISOString().slice(0, 10),
          operation: 'trading_times',
        },
      ]),
    );
    expect(blocks[0]?.start).toBe(Date.UTC(2026, 10, 2) / 1000);
    expect(batchLogConfigOptions('history_schedules')).toEqual({
      quality_rule_version: BATCH_RULE_SET.quality_rule_version,
      trading_times_symbols: derivSchedulesProfile().symbols,
    });
    expect(derivBatchLogProfileRow('history_schedules').profile_id).toBe(
      'deriv_options-lotes-v1-historia-horarios',
    );
    expect(() => scheduleHistoryBlocks({ ...profile, block_seconds: 43_200 })).toThrow(TypeError);
    expect(() => scheduleHistoryBlocks({ ...profile, end_epoch: profile.end_epoch - 1 })).toThrow(
      TypeError,
    );
    expect(() =>
      scheduleHistoryBlocks({ ...profile, start_epoch: profile.start_epoch + 1 }),
    ).toThrow(TypeError);
    expect(() => scheduleHistoryBlocks({ ...profile, symbols: [] })).toThrow(TypeError);
  });
});
