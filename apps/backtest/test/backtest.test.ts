import { gunzipSync } from 'node:zlib';

import {
  backtestDecisionSchema,
  backtestPositionSchema,
  backtestResultSchema,
  canonicalJson,
  deriveBacktestResultLogicalSha256,
  sha256Hex,
  type BacktestResult,
  type BacktestSpec,
  type JsonValue,
  type StrategyDefinition,
} from '@buoh/contracts';
import { describe, expect, it } from 'vitest';

import {
  MemoryResultStore,
  readDatasetManifest,
  runBacktests,
  type BacktestEnvironment,
} from '../src/index.js';
import { A, at, Log, MemoryReader, publishHistory, publishLive, T0 } from './support/datasets.js';
import { offerFrame, publishRecords, quoteFrame, sessionFrame } from './support/records.js';
import { DAY, definitionWith, must, PROFILE, scenario, specOf, ticks } from './support/scenario.js';

// El backtest de punta a punta (ADR-0024 §1, §4, §7, §10 y §11): datasets sintéticos publicados
// como en producción, una serie de R_100 con sus horarios y sus cotizaciones, y los resultados con
// sus partes. Las decisiones exactas las fijan los vectores de `test-vectors/backtest/v1`; aquí se
// prueba lo que solo se ve con datasets: la lectura, la vista, las comprobaciones de cada backtest
// y la repetición, sola o con otros en el mismo recorrido.

const ENVIRONMENT: BacktestEnvironment = {
  cpu_model: 'synthetic',
  node_version: 'v24.22.0',
  packages: [{ name: '@buoh/backtest', version: '0.0.0' }],
  runner: 'vps',
};
/** Las filas de las partes de una clase, verificadas por sus hashes. */
function rowsOf(
  store: MemoryResultStore,
  result: BacktestResult,
  partClass: 'decisions' | 'positions',
): unknown[] {
  return result.parts
    .filter((part) => part.part_class === partClass)
    .flatMap((part) => {
      const object = store.objects.get(part.object_sha256);
      if (object === undefined) {
        throw new TypeError('Falta una parte.');
      }
      expect(sha256Hex(object)).toBe(part.object_sha256);
      expect(object.byteLength).toBe(part.object_bytes);
      const logical = gunzipSync(object);
      expect(sha256Hex(logical)).toBe(part.logical_sha256);
      expect(logical.byteLength).toBe(part.logical_bytes);
      const lines = logical.toString('utf8').split('\n').slice(0, -1);
      expect(lines).toHaveLength(part.row_count);
      return lines.map((line) => {
        const value = JSON.parse(line) as JsonValue;
        expect(canonicalJson(value)).toBe(line);
        return value;
      });
    });
}

// Publican y leen datasets enteros: en un runner lento de CI pasan de los 5 s por defecto (el
// 2026-12-01, el de los hashes lógicos tardó 5,3 s).
describe('runBacktests (ADR-0024 §1 y §10)', { timeout: 60_000 }, () => {
  it('da un resultado completo con sus partes, sus decisiones y sus posiciones', async () => {
    const { datasets, reader, series } = scenario();
    const definition = definitionWith();
    const store = new MemoryResultStore();
    const spec = specOf(definition, series);
    const [output] = await runBacktests({
      backtests: [{ definition, spec }],
      datasets,
      environment: ENVIRONMENT,
      reader,
      store,
    });
    const result = must(output?.result);
    expect(result.error_code).toBeNull();
    expect(backtestResultSchema.safeParse(result).success).toBe(true);
    expect(Buffer.from(output?.manifest_bytes ?? []).toString('utf8')).toBe(
      canonicalJson(result as unknown as JsonValue),
    );
    const decisions = rowsOf(store, result, 'decisions');
    const positions = rowsOf(store, result, 'positions');
    expect(decisions.every((row) => backtestDecisionSchema.safeParse(row).success)).toBe(true);
    expect(positions.every((row) => backtestPositionSchema.safeParse(row).success)).toBe(true);
    expect(positions.length).toBeGreaterThanOrEqual(5);
    expect(result.metrics?.trade_count).toBe(positions.length);
    // Cada decisión es del log 1 de R_100, con el perfil de su dataset, y los números van seguidos.
    decisions.forEach((row, index) => {
      const decision = row as {
        decision_number: number;
        place: { sequence: string; log_number: number } | null;
        quality_profile_id: string;
      };
      expect(decision.decision_number).toBe(index);
      expect(decision.quality_profile_id).toBe('synthetic-backtest-3.0.0');
      if (decision.place !== null) {
        expect(decision.place).toMatchObject({ log_number: 1, sequence: 'R_100' });
      }
    });
    // Ninguna cotización vieja ni supuesto: la cotización y la oferta llegaron antes.
    expect(result.assumptions).toEqual([]);
    expect(result.metrics?.cost_assumption_positions).toBe(0);
    expect(result.metrics?.dataset_incidents).toEqual([
      { count: 1, incident_type: 'contract_rejected' },
    ]);
  });

  it('una cotización con ceros finales, como la manda Deriv, da posiciones con su importe canónico (precisión del PR de las cotizaciones con ceros finales)', async () => {
    // Deriv manda `"commission":0.40` o `"payout":17.40`, y la cotización guarda ese lexema.
    const { datasets, reader, series } = scenario({ commission: '0.40' });
    const definition = definitionWith();
    const store = new MemoryResultStore();
    const [output] = await runBacktests({
      backtests: [{ definition, spec: specOf(definition, series) }],
      datasets,
      environment: ENVIRONMENT,
      reader,
      store,
    });
    const result = must(output?.result);
    expect(result.error_code).toBeNull();
    const positions = rowsOf(store, result, 'positions') as {
      costs: { quoted: string; applied: string };
    }[];
    expect(positions.length).toBeGreaterThanOrEqual(5);
    expect(positions.every((row) => backtestPositionSchema.safeParse(row).success)).toBe(true);
    expect(new Set(positions.map((row) => row.costs.quoted))).toEqual(new Set(['0.4']));
    expect(new Set(positions.map((row) => row.costs.applied))).toEqual(new Set(['0.4']));
  });

  it('las horas en que podía decidir son las de su ventana, aunque sus indicadores empiecen antes (ADR-0025 §9)', async () => {
    // La base de tiempo de la deriva cuenta solo la ventana del backtest (ADR-0025 §9; PR 7b de
    // ADR-0026 §13), no el arranque de sus indicadores. Con un tick cada segundo, R_100 abierto todo
    // el día y una entrada sin horas ni días, es la ventana entera, sin nada detenido.
    const { datasets, reader, series } = scenario();
    const definition = definitionWith();
    expect(definition.entry).toMatchObject({ hours_utc: null, weekdays_utc: null });
    const starts = [at(0), at(60)];
    const outputs = await runBacktests({
      backtests: starts.map((start) => ({
        definition,
        spec: specOf(definition, series, {
          indicators_from_utc: start,
          window_from_utc: at(250),
          window_to_utc: at(500),
        }),
      })),
      datasets,
      environment: ENVIRONMENT,
      reader,
      store: new MemoryResultStore(),
    });
    expect(outputs).toHaveLength(starts.length);
    for (const [index, output] of outputs.entries()) {
      expect(output.result.status, starts[index]).toBe('completed');
      expect(output.result.metrics?.stopped_ms_by_cause, starts[index]).toEqual([]);
      expect(output.decidable_ms, starts[index]).toBe(250_000);
    }
  });

  it('lee los horarios del perfil v2, con las reglas 6.0.0, como los del v1, sin la incidencia del catálogo con exponente', async () => {
    // Precisión del PR del catálogo de los horarios en ADR-0012 §7: un dataset de los horarios de un
    // log nuevo lleva el perfil v2 y las reglas 6.0.0. Da los mismos horarios y las mismas
    // decisiones; solo pierde la incidencia del catálogo con exponente que marcan las 4.0.0.
    const run = async (profile_version: 'v1' | 'v2') => {
      const { datasets, reader, series } = scenario({
        schedules: { catalog: true, profile_version },
      });
      const definition = definitionWith();
      const store = new MemoryResultStore();
      const [output] = await runBacktests({
        backtests: [{ definition, spec: specOf(definition, series) }],
        datasets,
        environment: ENVIRONMENT,
        reader,
        store,
      });
      const result = must(output?.result);
      return { decisions: rowsOf(store, result, 'decisions'), result };
    };
    const v1 = await run('v1');
    const v2 = await run('v2');
    expect(v1.result.error_code).toBeNull();
    expect(v2.result.error_code).toBeNull();
    expect(v2.decisions.length).toBeGreaterThan(0);
    expect(v2.decisions).toEqual(v1.decisions);
    expect(v1.result.metrics?.dataset_incidents).toEqual([
      { count: 1, incident_type: 'contract_rejected' },
      { count: 1, incident_type: 'invalid_source_frame' },
    ]);
    expect(v2.result.metrics?.dataset_incidents).toEqual([
      { count: 1, incident_type: 'contract_rejected' },
    ]);
  });

  it('el mismo BacktestSpec da los mismos hashes lógicos, solo y con otros en el recorrido', async () => {
    const definition = definitionWith();
    const { datasets, reader, series } = scenario();
    const spec = specOf(definition, series);
    const variants = [
      specOf(definition, series, { execution: { cost_scale: '1.5', latency_ms: 1000 } }),
      specOf(definition, series, { execution: { cost_scale: '2', latency_ms: 1000 } }),
      specOf(definition, series, { execution: { cost_scale: '1', latency_ms: 0 } }),
      specOf(definition, series, { execution: { cost_scale: '1', latency_ms: 2000 } }),
      specOf(definition, series, { window_from_utc: at(30), window_to_utc: at(200) }),
    ];
    const run = async (specs: readonly BacktestSpec[]) =>
      runBacktests({
        backtests: specs.map((item) => ({ definition, spec: item })),
        datasets,
        environment: ENVIRONMENT,
        reader,
        store: new MemoryResultStore(),
      });
    const alone = await run([spec]);
    const again = await run([spec]);
    const together = await run([...variants.slice(0, 2), spec, ...variants.slice(2)]);
    const hash = (output: { result: BacktestResult } | undefined) =>
      deriveBacktestResultLogicalSha256(must(output?.result));
    expect(hash(again[0])).toBe(hash(alone[0]));
    expect(hash(together[2])).toBe(hash(alone[0]));
    for (const [index, variant] of variants.entries()) {
      const [single] = await run([variant]);
      expect(hash(together[index < 2 ? index : index + 1])).toBe(hash(single));
    }
    // Las variantes cambian el resultado: los costos y la latencia cuentan.
    const nets = together.map((output) => output.result.metrics?.net_result_cents);
    expect(new Set(nets.slice(0, 5)).size).toBe(5);
  });

  it('con duplicados y ticks fuera de orden da lo mismo que sin ellos (§2)', async () => {
    const definition = definitionWith();
    const clean = scenario();
    const noisy = scenario({
      mutate: (log) => {
        // Un duplicado exacto y un tick fuera de orden, recibidos al final de la serie.
        log.tick(A, 600, (1000 + 600 / 3 + 0.1).toFixed(3), 400);
        log.tick(A, 450, '1500.000', 3000);
      },
    });
    const stores = [new MemoryResultStore(), new MemoryResultStore()];
    const outputs = await Promise.all(
      [clean, noisy].map(({ datasets, reader, series }, index) =>
        runBacktests({
          backtests: [{ definition, spec: specOf(definition, series) }],
          datasets,
          environment: ENVIRONMENT,
          reader,
          store: must(stores[index]),
        }),
      ),
    );
    const [left, right] = outputs.map((output) => must(output[0]?.result));
    expect(right?.status).toBe('completed');
    // Solo cambian las incidencias de los datasets, que cuentan el duplicado y el fuera de orden.
    expect({ ...right?.metrics, dataset_incidents: [] }).toEqual({
      ...left?.metrics,
      dataset_incidents: [],
    });
    expect(right?.metrics?.dataset_incidents.map((item) => item.incident_type)).toEqual(
      expect.arrayContaining(['duplicate_exact', 'out_of_order']),
    );
    const rows = (index: number, partClass: 'decisions' | 'positions') =>
      rowsOf(must(stores[index]), must(index === 0 ? left : right), partClass);
    expect(rows(1, 'decisions')).toEqual(rows(0, 'decisions'));
    // Las cotizaciones de cada escenario son frames nuevos, con su propio `observation_id`.
    const withoutQuote = (row: unknown) => {
      const position = row as { costs: { quote: Record<string, unknown> } };
      return { ...position, costs: { ...position.costs, quote: null } };
    };
    expect(rows(1, 'positions').map(withoutQuote)).toEqual(rows(0, 'positions').map(withoutQuote));
  });

  it('une la historia descargada con la captura, con su perfil equivalente (§4 y §5)', async () => {
    const reader = new MemoryReader();
    const seconds = Array.from({ length: 300 }, (_, index) => index + 1);
    const history = publishHistory(reader, {
      end: 300,
      endSecond: 300,
      prices: seconds.map((second) =>
        (1000 + second / 4 + (second % 3 === 2 ? -0.1 : 0.1)).toFixed(2),
      ),
      start: 0,
      symbol: 'R_100',
      ticks: seconds,
    });
    const log = new Log('019b76da-a800-7000-8000-0', 'R_100');
    log.opened(A, null, at(300, 500));
    ticks(log, A, 301, 600);
    const live = publishLive(reader, [log.events], { first_segment: 0, log_number: 1 }, PROFILE);
    const schedules = publishRecords(reader, {
      segments: [[sessionFrame(DAY, 'R_100', T0 - 3600), offerFrame('R_100', T0 - 3600)]],
      sequence: 'lotes_horarios',
      symbols: ['R_100'],
    });
    const quotes = publishRecords(reader, {
      segments: [[quoteFrame({ commission: '0.36', receivedSecond: T0 - 1800, symbol: 'R_100' })]],
      sequence: 'lotes_cotizaciones',
    });
    const series: BacktestSpec['series'] = [
      { dataset_ids: [live.dataset_id], sequence: 'R_100' },
      { dataset_ids: [quotes.dataset_id], sequence: 'lotes_cotizaciones' },
      { dataset_ids: [history.dataset_id], sequence: 'lotes_historia_r_100' },
      { dataset_ids: [schedules.dataset_id], sequence: 'lotes_horarios' },
    ];
    const definition = definitionWith();
    const store = new MemoryResultStore();
    const [output] = await runBacktests({
      backtests: [{ definition, spec: specOf(definition, series, { window_from_utc: at(100) }) }],
      datasets: [history, live, quotes, schedules],
      environment: ENVIRONMENT,
      reader,
      store,
    });
    const result = must(output?.result);
    expect(result.error_code).toBeNull();
    const decisions = rowsOf(store, result, 'decisions') as {
      decision: string;
      cause: string;
      place: { sequence: string } | null;
      quality_profile_id: string;
    }[];
    const inHistory = decisions.filter((row) => row.place?.sequence === 'lotes_historia_r_100');
    // En la historia decide, sin salud en vivo, con el perfil de la historia.
    expect(inHistory.some((row) => row.decision === 'entrar')).toBe(true);
    expect(
      inHistory.every((row) => row.quality_profile_id === 'deriv_options-lotes-v1-historia-synth'),
    ).toBe(true);
    expect(
      decisions.some((row) => row.place?.sequence === 'R_100' && row.decision === 'entrar'),
    ).toBe(true);
    const assumption = result.assumptions?.find((item) => item.assumption === 'history_profile');
    expect(assumption?.decisions).toBe(
      decisions.filter((row) => row.quality_profile_id === 'deriv_options-lotes-v1-historia-synth')
        .length,
    );
    // El log en vivo empieza en `starting`: se detiene hasta su primer tick, con el que vuelve.
    expect(decisions.filter((row) => row.decision === 'detener').map((row) => row.cause)).toEqual([
      'health_not_healthy',
    ]);
  });

  it('un perfil que no es el declarado, otro símbolo o velas de Deriv no se soportan (§4)', async () => {
    const { datasets, reader, series } = scenario();
    const cases = [
      definitionWith({ quality_profile_id: 'otro-perfil' }),
      definitionWith({ symbol: 'frxXAUUSD' }),
      definitionWith({ data: 'deriv_candles', symbol: 'frxXAUUSD', timeframe: '1m' }),
    ];
    const outputs = await runBacktests({
      backtests: cases.map((definition) => ({ definition, spec: specOf(definition, series) })),
      datasets,
      environment: ENVIRONMENT,
      reader,
      store: new MemoryResultStore(),
    });
    expect(outputs.map((output) => output.result.error_code)).toEqual([
      'profile_not_supported',
      'profile_not_supported',
      'profile_not_supported',
    ]);
    expect(outputs.every((output) => output.result.parts.length === 0)).toBe(true);
  });

  it('rechaza la ventana fuera de la serie, un día sin horario y un arranque corto (§4 y §7)', async () => {
    const { datasets, reader, series } = scenario();
    const definition = definitionWith();
    const warmup = {
      ...definition,
      indicators: [{ indicator: 'return', n: 50 }],
    } as unknown as StrategyDefinition;
    const outputs = await runBacktests({
      backtests: [
        { definition, spec: specOf(definition, series, { window_from_utc: at(0, 999) }) },
        { definition, spec: specOf(definition, series, { window_to_utc: at(600, 2) }) },
        // El último tick es el de las 600 s: la serie llega hasta 1 ms después.
        { definition, spec: specOf(definition, series, { window_to_utc: at(600, 1) }) },
        {
          definition,
          spec: specOf(definition, series, { indicators_from_utc: at(-86_400) }),
        },
        // 3 × (50 + 1) intervalos de 2 s son 306 s de arranque dentro del horario.
        { definition: warmup, spec: specOf(warmup, series, { window_from_utc: at(305) }) },
        { definition: warmup, spec: specOf(warmup, series, { window_from_utc: at(306) }) },
      ],
      datasets,
      environment: ENVIRONMENT,
      reader,
      store: new MemoryResultStore(),
    });
    expect(outputs.map((output) => output.result.error_code)).toEqual([
      'window_outside_series',
      'window_outside_series',
      null,
      'schedule_missing',
      'warmup_too_short',
      null,
    ]);
  });

  it('el horario de un día pasado de lotes_historia_horarios, guardado después, llena ese día (§4; PR de los horarios que faltan)', async () => {
    const { datasets, reader, series } = scenario();
    const definition = definitionWith();
    // El horario del día anterior, pedido una semana después, como los del 2026-11-02 al 2026-11-26.
    const missing = publishRecords(reader, {
      segments: [[sessionFrame('2025-12-31', 'R_100', T0 + 7 * 86_400)]],
      sequence: 'lotes_historia_horarios',
      symbols: ['R_100'],
    });
    const filled = [
      ...series,
      { dataset_ids: [missing.dataset_id], sequence: 'lotes_historia_horarios' },
    ].sort((left, right) => (left.sequence < right.sequence ? -1 : 1));
    const codes = [];
    for (const spec of [
      specOf(definition, series, { indicators_from_utc: at(-86_400) }),
      specOf(definition, filled, { indicators_from_utc: at(-86_400) }),
    ]) {
      const [output] = await runBacktests({
        backtests: [{ definition, spec }],
        datasets: [...datasets, missing],
        environment: ENVIRONMENT,
        reader,
        store: new MemoryResultStore(),
      });
      codes.push(output?.result.error_code);
    }
    expect(codes).toEqual(['schedule_missing', null]);
  });

  it('una parte alterada o un dataset sin verificar hacen fallar a todos, sin partes (§8)', async () => {
    const definition = definitionWith();
    const altered = scenario();
    // Los source events del segundo dataset de la captura, que se leen después de empezar.
    const manifest = await readDatasetManifest(altered.reader, must(altered.datasets[1]));
    const object = manifest.storage_objects.find((item) => item.role === 'source_events');
    const key = object?.uri.replace(/^s3:\/\/[^/]+\//u, '') ?? '';
    const bytes = Buffer.from(altered.reader.objects.get(key) ?? []);
    bytes.writeUInt8(bytes.readUInt8(bytes.byteLength - 10) ^ 0xff, bytes.byteLength - 10);
    altered.reader.objects.set(key, bytes);
    const unverified = scenario();
    const datasets = unverified.datasets.map((item, index) =>
      index === 1 ? { ...item, verified: false } : item,
    );
    for (const [scenarioDatasets, scenarioReader, series, code] of [
      [altered.datasets, altered.reader, altered.series, 'part_integrity_failed'],
      [datasets, unverified.reader, unverified.series, 'dataset_not_verified'],
    ] as const) {
      const outputs = await runBacktests({
        backtests: [
          { definition, spec: specOf(definition, series) },
          {
            definition,
            spec: specOf(definition, series, { execution: { cost_scale: '2', latency_ms: 0 } }),
          },
        ],
        datasets: scenarioDatasets,
        environment: ENVIRONMENT,
        reader: scenarioReader,
        store: new MemoryResultStore(),
      });
      expect(outputs.map((output) => [output.result.status, output.result.error_code])).toEqual([
        ['failed', code],
        ['failed', code],
      ]);
    }
  });

  it('un fallo al buscar la primera cotización de otro backtest no cambia el resultado de este (§1)', async () => {
    const reader = new MemoryReader();
    const log = new Log('019b76da-a800-7000-8000-0', 'R_100');
    log.opened(A, null, at(0, 500));
    ticks(log, A, 1, 600);
    const live = publishLive(reader, [log.events], { first_segment: 0, log_number: 1 }, PROFILE);
    const schedules = publishRecords(reader, {
      segments: [[sessionFrame(DAY, 'R_100', T0 - 3600), offerFrame('R_100', T0 - 3600)]],
      sequence: 'lotes_horarios',
      symbols: ['R_100'],
    });
    // El primer dataset de cotizaciones llega hasta después de la ventana; el segundo, con la
    // primera cotización de MULTDOWN, está roto.
    const first = publishRecords(reader, {
      segments: [
        [
          quoteFrame({ commission: '0.36', receivedSecond: T0 - 1800, symbol: 'R_100' }),
          quoteFrame({ commission: '0.36', receivedSecond: T0 + 550, symbol: 'R_100' }),
        ],
      ],
      sequence: 'lotes_cotizaciones',
    });
    const second = publishRecords(reader, {
      first_segment: 1,
      segments: [
        [
          quoteFrame({
            commission: '0.36',
            contractType: 'MULTDOWN',
            receivedSecond: T0 + 560,
            symbol: 'R_100',
          }),
        ],
      ],
      sequence: 'lotes_cotizaciones',
    });
    const manifest = await readDatasetManifest(reader, second);
    const object = manifest.storage_objects.find((item) => item.role === 'contract_quotes');
    const key = object?.uri.replace(/^s3:\/\/[^/]+\//u, '') ?? '';
    reader.objects.set(key, Buffer.from('roto'));
    const series: BacktestSpec['series'] = [
      { dataset_ids: [live.dataset_id], sequence: 'R_100' },
      { dataset_ids: [first.dataset_id, second.dataset_id], sequence: 'lotes_cotizaciones' },
      { dataset_ids: [schedules.dataset_id], sequence: 'lotes_horarios' },
    ];
    const up = definitionWith();
    const down = {
      ...up,
      contract: { ...up.contract, contract_type: 'MULTDOWN' },
      side: 'down',
    } as StrategyDefinition;
    const run = (definitions: readonly StrategyDefinition[]) =>
      runBacktests({
        backtests: definitions.map((definition) => ({
          definition,
          spec: specOf(definition, series),
        })),
        datasets: [live, first, second, schedules],
        environment: ENVIRONMENT,
        reader,
        store: new MemoryResultStore(),
      });
    const [alone] = await run([up]);
    const together = await run([up, down]);
    expect(alone?.result.status).toBe('completed');
    expect(together.map((output) => output.result.error_code)).toEqual([
      null,
      'part_integrity_failed',
    ]);
    expect(deriveBacktestResultLogicalSha256(must(together[0]?.result))).toBe(
      deriveBacktestResultLogicalSha256(must(alone?.result)),
    );
  });

  it('una versión de la gramática que no conoce da version_unsupported', async () => {
    const { datasets, reader, series } = scenario();
    const definition = { ...definitionWith(), strategy_schema_version: '9.0.0' };
    const spec = {
      ...specOf(definitionWith(), series),
      strategy_version_id: `sha256:${sha256Hex(canonicalJson(definition))}`,
    };
    const [output] = await runBacktests({
      backtests: [{ definition, spec }],
      datasets,
      environment: ENVIRONMENT,
      reader,
      store: new MemoryResultStore(),
    });
    expect(output?.result.error_code).toBe('version_unsupported');
  });

  it('una versión del BacktestSpec que no conoce da version_unsupported solo a ese (§7)', async () => {
    const { datasets, reader, series } = scenario();
    const definition = definitionWith();
    const good = specOf(definition, series);
    const unknown = {
      ...good,
      versions: { ...good.versions, strategy_host: 'strategy-host-9.0.0' },
    } as unknown as BacktestSpec;
    // Primero, y con otra serie: no decide la de los demás.
    const otherSeries = {
      ...unknown,
      series: [{ dataset_ids: [`sha256:${'0'.repeat(64)}`], sequence: 'R_100' }],
    };
    const schema = { ...good, schema_version: '9.0.0' } as unknown as BacktestSpec;
    const outputs = await runBacktests({
      backtests: [
        { definition, spec: otherSeries },
        { definition, spec: schema },
        { definition, spec: good },
      ],
      datasets,
      environment: ENVIRONMENT,
      reader,
      store: new MemoryResultStore(),
    });
    expect(outputs.map((output) => [output.result.status, output.result.error_code])).toEqual([
      ['failed', 'version_unsupported'],
      ['failed', 'version_unsupported'],
      ['completed', null],
    ]);
  });

  it('rechaza una estrategia que no es la del BacktestSpec y series distintas', async () => {
    const { datasets, reader, series } = scenario();
    const definition = definitionWith();
    const other = definitionWith({ quality_profile_id: 'otro' });
    await expect(
      runBacktests({
        backtests: [{ definition: other, spec: specOf(definition, series) }],
        datasets,
        environment: ENVIRONMENT,
        reader,
        store: new MemoryResultStore(),
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      runBacktests({
        backtests: [
          { definition, spec: specOf(definition, series) },
          { definition, spec: specOf(definition, series.slice(1)) },
        ],
        datasets,
        environment: ENVIRONMENT,
        reader,
        store: new MemoryResultStore(),
      }),
    ).rejects.toThrow(TypeError);
  });
});
