// Medición del encargo de la repetición (ADR-0024 §9; precisión del PR que reparte el encargo en
// hilos). No es un comando del producto: usa las librerías compiladas de `apps/backtest`,
// `packages/domain` y `packages/contracts`, sin red ni servicios, y datos sintéticos, sin ningún
// precio de Deriv.
//
// Uso, desde la raíz del repositorio, con todo compilado (`pnpm run build`) y Node 24.22.0:
//
//   node scripts/evidencia-f2-7/medir-repeticion.mjs --directorio <dir> [--dias 1,4,5]
//     [--finalistas 3] [--vecinas 7] [--hilos 1,3] [--repeticiones 1] [--encargo <encargo.js>]
//     [--paso todo|base|variantes]
//
// Primero publica en `<dir>/cache/objetos/`, como la caché del motor, una serie sintética del oro
// (`frxXAUUSD`) de los días de arranque, entrenamiento y validación de `--dias`, con dos ticks cada
// 3 s, unos 57 600 al día, como los unos 56 500 por día de calendario del oro (ADR-0023 §14,
// precisión de la búsqueda del oro), en datasets de 16 000 ticks; sus cotizaciones, unas 9000 al
// día en datasets de 3 horas; y sus horarios, uno por día. Si `<dir>` ya la tiene, la usa. Después
// arma un encargo 1.1.0 con los filtros: de cada finalista, el entrenamiento, la validación y sus
// cuatro variantes, y `--vecinas` vecinas, cada una la validación con un parámetro cambiado
// (ADR-0025 §4), como el de antes del PR de la repetición (ADR-0023 §14, precisión de ese PR). Con
// `--paso base`, el de la base de ese PR, un 1.0.0 con el entrenamiento y la validación de cada
// finalista, y con `--paso variantes`, el de sus variantes, un 1.1.0 con la validación, sus cuatro
// variantes y sus vecinas, como `plan_jobs` del motor. Las finalistas van con las temporalidades
// `tick`, `15s`, `1m` y `5m` de la gramática del oro, en ese orden. Lo corre con `runJobs`, en un proceso aparte por
// cada valor de `--hilos` y cada repetición, y da de cada corrida su duración, su CPU, el máximo de
// su memoria residente (`process.resourceUsage().maxRSS`) y de su memoria anónima (`RssAnon`, que
// el padre lee cada 100 ms en `/proc/<pid>/status`), y el SHA-256 de lo que dejó en `resultados/`:
// todas las corridas tienen que dejar los mismos archivos, byte a byte. Con `--encargo`, corre el
// `runJobs` de ese archivo, como el `dist/encargo.js` de otra versión. Escribe un JSON en stdout.
// Salida 0 si todas las corridas terminan con los mismos archivos, 1 si no y 2 con argumentos que
// no valen.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';

import {
  BACKTEST_VERSIONS,
  canonicalJson,
  deriveStrategyVersionId,
  sha256Hex,
  validateStrategyDefinition,
} from '../../packages/contracts/dist/index.js';
import {
  BATCH_SOURCE_SCHEMA_OPERATIONS,
  batchSourceSchemaBytes,
  buildBatchDatasetPublication,
  buildDatasetPublication,
  createPipelineProfile,
} from '../../packages/domain/dist/index.js';

const SELF = fileURLToPath(import.meta.url);
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MIB = 1024 * 1024;
const SYMBOL = 'frxXAUUSD';
/** 2026-01-01T00:00:00.000Z en segundos. */
const T0 = 1767225600;
const DAY_S = 86_400;
const TICKS_PER_DATASET = 16_000;
const SEGMENT_EVENTS = 4000;
const BUCKET = 'synthetic';
const VERSION = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const PROFILE_ID = 'synthetic-repeticion-3.0.0';

const { values } = parseArgs({
  options: {
    dias: { type: 'string' },
    directorio: { type: 'string' },
    encargo: { type: 'string' },
    finalistas: { type: 'string' },
    hijo: { type: 'boolean' },
    hilos: { type: 'string' },
    paso: { type: 'string' },
    repeticiones: { type: 'string' },
    vecinas: { type: 'string' },
    corrida: { type: 'string' },
  },
});

// ---------------------------------------------------------------------------------------------
// La serie sintética, en la caché

function put(directory, key, bytes) {
  const path = join(directory, 'cache', 'objetos', key);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, bytes);
}

const encodeObject = ({ logical_bytes, role }) =>
  role === 'quality_profile' || role === 'source_schema'
    ? { bytes: logical_bytes, compression: 'none' }
    : {
        bytes: gzipSync(logical_bytes, { level: 6 }),
        compression: 'gzip',
        writer_name: 'node:zlib',
        writer_version: 'synthetic',
      };
const locations = {
  locateManifest: ({ dataset_id, manifest_document_sha256, publication_id }) =>
    `s3://${BUCKET}/datasets/manifests/${dataset_id}/${publication_id}/${manifest_document_sha256}.json`,
  locateObject: (_id, { object_bytes_sha256 }) =>
    `s3://${BUCKET}/datasets/sha256/${object_bytes_sha256}`,
};
const keyOf = (uri) => uri.slice(`s3://${BUCKET}/`.length);

let ids = 0;
const nextId = () => {
  ids += 1;
  return `019b76da-a800-7000-8000-${ids.toString(16).padStart(12, '0')}`;
};
let publications = 0;
const publicationId = () => {
  publications += 1;
  return `019b76da-a800-7000-9000-${publications.toString(16).padStart(12, '0')}`;
};

function storePublication(directory, publication, place) {
  const objects = new Map(
    publication.manifest.storage_objects.map((item) => [item.artifact_id, item]),
  );
  for (const [artifactId, bytes] of publication.objects) {
    put(directory, keyOf(objects.get(artifactId).uri), bytes);
  }
  const manifestKey = keyOf(publication.record.manifest_object_uri);
  put(directory, manifestKey, publication.manifest_bytes);
  return {
    dataset_id: publication.dataset_id,
    first_segment: place.first_segment,
    last_segment: place.first_segment + place.segments - 1,
    log_number: place.log_number,
    manifest_document_sha256: publication.record.manifest_document_sha256,
    manifest_key: manifestKey,
    manifest_object_bytes_sha256: publication.record.manifest_object_bytes_sha256,
    sequence: place.sequence,
  };
}

const vectorSchema = JSON.parse(
  readFileSync(join(ROOT, 'test-vectors/market-data/v1/source-schema.json'), 'utf8'),
);
vectorSchema.properties.tick.properties.symbol.const = SYMBOL;
const liveProfile = createPipelineProfile({
  connector_version: 'fixture-v1',
  quality_profile_bytes: Buffer.from(
    JSON.stringify({
      allowed_symbols: [SYMBOL],
      gap_detection: 'after_reconnection',
      maximum_delivery_delay_ms: 3000,
      maximum_event_gap_ms: 5000,
      non_tick_msg_types: ['history', 'ping'],
      profile_id: PROFILE_ID,
      quality_rule_version: '3.0.0',
      source: 'synthetic',
    }),
  ),
  source_schema_bytes: Buffer.from(JSON.stringify(vectorSchema)),
  source_schema_release: 'synthetic-v1',
});

const iso = (ms) => new Date(ms).toISOString();

/** Un paseo al azar con semilla (mulberry32), sin `Math.random`. */
function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** Los source events de la captura: dos ticks cada 3 s, alternando 1 y 2 s entre ellos. */
function* liveEvents(days) {
  const random = seeded(days * 7919);
  let quote = 2650;
  const connection = '019b76da-a800-7000-a000-000000000000';
  yield {
    connection_id: connection,
    event_id: nextId(),
    kind: 'connection_opened',
    occurred_at_utc: iso(T0 * 1000 + 500),
    schema_version: '1.0.0',
    source: 'synthetic',
    supersedes_connection_id: null,
  };
  const last = days * DAY_S - 20;
  for (let second = 1, step = 1; second <= last; second += step, step = 3 - step) {
    quote = Math.max(1000, quote + (random() - 0.5) * 0.8);
    const payload = `{"msg_type":"tick","tick":{"epoch":${T0 + second},"pip_size":2,"quote":${quote.toFixed(2)},"symbol":"${SYMBOL}"}}`;
    yield {
      connection_id: connection,
      connector_version: 'fixture-v1',
      kind: 'raw_source_frame',
      observation_id: nextId(),
      payload_utf8: payload,
      raw_payload_sha256: sha256Hex(payload),
      received_at_utc: iso((T0 + second) * 1000 + 80),
      schema_version: '1.0.0',
      source: 'synthetic',
    };
  }
}

function publishLive(directory, days) {
  const datasets = [];
  let segments = [];
  let segment = [];
  let firstSegment = 0;
  let ticks = 0;
  const flushDataset = () => {
    if (segment.length > 0) {
      segments.push(segment);
      segment = [];
    }
    if (segments.length === 0) {
      return;
    }
    const publication = buildDatasetPublication({
      ...locations,
      encodeObject,
      profile: liveProfile,
      publication_id: publicationId(),
      published_at_utc: '2026-03-01T00:00:00.000Z',
      segments,
    });
    datasets.push(
      storePublication(directory, publication, {
        first_segment: firstSegment,
        log_number: 1,
        segments: segments.length,
        sequence: SYMBOL,
      }),
    );
    firstSegment += segments.length;
    segments = [];
    ticks = 0;
  };
  for (const event of liveEvents(days)) {
    segment.push(event);
    if (event.kind === 'raw_source_frame') {
      ticks += 1;
    }
    if (segment.length === SEGMENT_EVENTS) {
      segments.push(segment);
      segment = [];
    }
    if (ticks === TICKS_PER_DATASET) {
      flushDataset();
    }
  }
  flushDataset();
  return datasets;
}

const OPEN_SCHEMA = '{"$schema":"http://json-schema.org/draft-04/schema#","type":"object"}';
const batchSchema = batchSourceSchemaBytes(
  Object.fromEntries(
    BATCH_SOURCE_SCHEMA_OPERATIONS.map((item) => [item, Buffer.from(OPEN_SCHEMA)]),
  ),
);

function batchFrame(text, receivedMs) {
  return {
    connection_id: '019b76da-a800-7000-b000-00000000c000',
    connector_version: 'deriv-options-lotes-1.0.0',
    kind: 'raw_source_frame',
    observation_id: nextId(),
    payload_utf8: text,
    raw_payload_sha256: sha256Hex(text),
    received_at_utc: iso(receivedMs),
    schema_version: '1.0.0',
    source: 'deriv_options',
  };
}

function publishBatch(directory, sequence, logSegments, profile) {
  const out = [];
  let first = 0;
  for (const segments of logSegments) {
    const publication = buildBatchDatasetPublication({
      ...locations,
      connector_version: 'deriv-options-lotes-1.0.0',
      encodeObject,
      publication_id: publicationId(),
      published_at_utc: '2026-03-01T00:00:00.000Z',
      quality_profile_bytes: Buffer.from(canonicalJson(profile)),
      segments,
      source_schema_bytes: batchSchema,
      source_schema_release: 'synthetic-v1',
    });
    out.push(
      storePublication(directory, publication, {
        first_segment: first,
        log_number: 1,
        segments: segments.length,
        sequence,
      }),
    );
    first += segments.length;
  }
  return out;
}

function sessionText(day) {
  return `{"echo_req":{"req_id":1,"trading_times":"${day}"},"msg_type":"trading_times","req_id":1,"trading_times":{"markets":[{"name":"x","submarkets":[{"name":"x","symbols":[{"name":"x","times":{"close":["23:59:59"],"open":["00:00:00"]},"underlying_symbol":"${SYMBOL}"}]}]}]}}`;
}

function offerText() {
  const entry = (type) => ({
    barriers: 0,
    contract_category: 'multiplier',
    contract_type: type,
    expiry_type: 'no_expiry',
    market: 'commodities',
    max_contract_duration: '0',
    min_contract_duration: '0',
    multiplier_range: [50, 100, 250],
    sentiment: type === 'MULTUP' ? 'up' : 'down',
    submarket: 'metals',
    underlying_symbol: SYMBOL,
  });
  const available = [entry('MULTDOWN'), entry('MULTUP')];
  return JSON.stringify({
    contracts_for: { available, hit_count: available.length },
    echo_req: { contracts_for: SYMBOL, req_id: 2 },
    msg_type: 'contracts_for',
    req_id: 2,
  });
}

const MULTIPLIERS = [50, 100, 250];

function quoteText(contractType, multiplier, receivedS) {
  const request = {
    amount: 10,
    basis: 'stake',
    contract_type: contractType,
    currency: 'USD',
    multiplier,
    proposal: 1,
    req_id: 4,
    underlying_symbol: SYMBOL,
  };
  return `{"echo_req":${JSON.stringify(request)},"msg_type":"proposal","proposal":{"ask_price":10.00,"commission":0.12,"date_start":${receivedS},"id":"x","longcode":"x","multiplier":${multiplier},"payout":0,"spot":2650.25,"spot_time":${receivedS}},"req_id":4}`;
}

/** En segmentos de 15 respuestas, como la política 2.0.0 (ADR-0021 §3). */
function chunks(frames) {
  const out = [];
  for (let index = 0; index < frames.length; index += 15) {
    out.push(frames.slice(index, index + 15));
  }
  return out;
}

/** Cada 30 minutos, 188 cotizaciones: unas 9000 al día, en datasets de 3 horas. */
function quoteSegments(days) {
  const datasets = [];
  for (let block = 0; block < days * 8; block += 1) {
    const frames = [];
    for (let run = 0; run < 6; run += 1) {
      const start = T0 - 3 * 3600 + block * 3 * 3600 + run * 1800;
      for (let index = 0; index < 188; index += 1) {
        const type = index % 2 === 0 ? 'MULTUP' : 'MULTDOWN';
        const multiplier = MULTIPLIERS[Math.floor(index / 2) % MULTIPLIERS.length];
        frames.push(batchFrame(quoteText(type, multiplier, start), start * 1000 + index * 10));
      }
    }
    datasets.push(chunks(frames));
  }
  return datasets;
}

function generate(directory, days) {
  const path = join(directory, `serie-${days}.json`);
  if (existsSync(path)) {
    return JSON.parse(readFileSync(path, 'utf8'));
  }
  const started = Date.now();
  const live = publishLive(directory, days);
  const sessions = [];
  for (let day = 0; day <= days; day += 1) {
    const date = new Date((T0 + day * DAY_S) * 1000).toISOString().slice(0, 10);
    sessions.push(batchFrame(sessionText(date), (T0 + (day - 1) * DAY_S + 3600) * 1000));
  }
  sessions.push(batchFrame(offerText(), (T0 - DAY_S + 3600) * 1000 + 1));
  sessions.sort((left, right) => (left.received_at_utc < right.received_at_utc ? -1 : 1));
  const schedules = publishBatch(directory, 'lotes_horarios', [chunks(sessions)], {
    profile_id: 'deriv_options-lotes-v1-horarios',
    quality_rule_version: '4.0.0',
    source: 'deriv_options',
    symbols: [SYMBOL],
  });
  const quotes = publishBatch(directory, 'lotes_cotizaciones', quoteSegments(days), {
    profile_id: 'deriv_options-lotes-v1-cotizaciones',
    quality_rule_version: '4.0.0',
    source: 'deriv_options',
  });
  // En el orden de los nombres de sus secuencias, como el encargo (`researchBacktestJobSeries`).
  const series = {
    datasets: [...live, ...quotes, ...schedules],
    generated_ms: Date.now() - started,
    ticks: live.length * TICKS_PER_DATASET,
  };
  writeFileSync(`${path}.tmp`, JSON.stringify(series));
  renameSync(`${path}.tmp`, path);
  return series;
}

// ---------------------------------------------------------------------------------------------
// Las finalistas, sus vecinas y el encargo

/** Las finalistas, con la gramática de `oro-ticks-multiplicadores-hasta-2026-12-21`. */
const FINALISTS = [
  {
    contract: { contract_type: 'MULTUP', multiplier: 100 },
    entry: [
      [
        { left: 0, operator: 'gt', right: { kind: 'constant', value: '0.0004' } },
        { left: 1, operator: 'lt', right: { kind: 'constant', value: '1.5' } },
      ],
    ],
    exit: [{ left: 1, operator: 'gt', right: { kind: 'constant', value: '2.1' } }],
    indicators: [
      { indicator: 'return', n: 20 },
      { indicator: 'zscore', n: 60 },
    ],
    side: 'up',
    timeframe: 'tick',
  },
  {
    contract: { contract_type: 'MULTDOWN', multiplier: 50 },
    // La media cruza por encima del precio: el precio cae por debajo de la media.
    entry: [[{ left: 0, operator: 'crosses_above', right: { kind: 'indicator', index: 1 } }]],
    exit: [{ left: 0, operator: 'crosses_below', right: { kind: 'indicator', index: 1 } }],
    indicators: [{ indicator: 'ema', n: 40 }, { indicator: 'price' }],
    side: 'down',
    timeframe: '15s',
  },
  {
    contract: { contract_type: 'MULTUP', multiplier: 250 },
    entry: [
      [
        { left: 0, operator: 'gt', right: { kind: 'constant', value: '6' } },
        { left: 1, operator: 'lt', right: { kind: 'constant', value: '30' } },
      ],
    ],
    exit: [{ left: 1, operator: 'gt', right: { kind: 'constant', value: '70' } }],
    indicators: [{ indicator: 'hour_utc' }, { indicator: 'rsi', n: 14 }],
    side: 'up',
    timeframe: '1m',
  },
  {
    contract: { contract_type: 'MULTDOWN', multiplier: 100 },
    entry: [
      [
        { left: 0, operator: 'gt', right: { kind: 'indicator', index: 1 } },
        { left: 2, operator: 'gt', right: { kind: 'constant', value: '1.2' } },
      ],
    ],
    exit: [{ left: 2, operator: 'lt', right: { kind: 'constant', value: '0' } }],
    indicators: [
      { indicator: 'ema', n: 20 },
      { indicator: 'price' },
      { indicator: 'zscore', n: 50 },
    ],
    side: 'down',
    timeframe: '5m',
  },
];

/** El ancho del 5 % del rango de cada constante en la gramática (ADR-0025 §4). */
const CONSTANT_STEP = { hour_utc: 1, return: 0.0002, rsi: 4, zscore: 0.3 };

function definitionOf(finalist, number) {
  return {
    contract: {
      contract_type: finalist.contract.contract_type,
      max_duration_ms: 3_600_000,
      multiplier: finalist.contract.multiplier,
      stop_loss: '5',
      take_profit: '10',
    },
    data_policy: { max_data_age_ms: 60_000 },
    description: 'Finalista sintética de la medición de la repetición.',
    entry: { groups: finalist.entry, hours_utc: null, weekdays_utc: null },
    execution_mode: 'disabled',
    exit: { conditions: finalist.exit },
    indicator_library_version: '1.0.0',
    indicators: finalist.indicators,
    market: {
      data: 'ticks',
      quality_profile_id: PROFILE_ID,
      quality_profile_sha256: liveProfile.quality_profile_sha256,
      source: 'deriv_options',
      symbol: SYMBOL,
      timeframe: finalist.timeframe,
    },
    origin: {
      candidate_number: number,
      kind: 'research_engine',
      search_id: `sha256:${'1f'.repeat(32)}`,
    },
    position: {
      currency: 'USD',
      initial_capital: '1000',
      max_drawdown_percent: '50',
      stake: '10',
    },
    promoted_from: null,
    responsible: '01934f3a-7b2c-7d4e-8f60-0a1b2c3d4e5f',
    semantic_version: '1.0.0',
    side: finalist.side,
    signals: { max_entries_per_day: 50, min_seconds_between_entries: 60, signal_expiry_ms: 10_000 },
    strategy_id: `medicion-repeticion-${number}`,
    strategy_schema_version: '1.0.0',
  };
}

const round = (value) => Math.max(1, Math.floor(value + 0.5));
const decimal = (value) => String(Number(value.toFixed(6)));

/**
 * Las vecinas de una finalista, en el orden de los campos de su definición, como las de ADR-0025 §4:
 * el multiplicador anterior y el siguiente, cada constante un 5 % del ancho de su rango arriba y
 * abajo, y cada `n` un 20 % abajo y arriba. Las primeras `count`.
 */
function neighborsOf(finalist, number, count) {
  const out = [];
  const add = (changed) => {
    const definition = definitionOf(changed, number);
    if (validateStrategyDefinition(definition).ok) {
      out.push(definition);
    }
  };
  const position = MULTIPLIERS.indexOf(finalist.contract.multiplier);
  for (const other of [MULTIPLIERS[position - 1], MULTIPLIERS[position + 1]]) {
    if (other !== undefined) {
      add({ ...finalist, contract: { ...finalist.contract, multiplier: other } });
    }
  }
  const conditions = [
    ...finalist.entry.flatMap((group, g) =>
      group.map((item, c) => ({ c, g, item, kind: 'entry' })),
    ),
    ...finalist.exit.map((item, c) => ({ c, item, kind: 'exit' })),
  ];
  for (const { c, g, item, kind } of conditions) {
    if (item.right.kind !== 'constant') {
      continue;
    }
    const step = CONSTANT_STEP[finalist.indicators[item.left].indicator];
    for (const sign of [1, -1]) {
      const value = decimal(Number(item.right.value) + sign * step);
      const changed = { ...item, right: { kind: 'constant', value } };
      add(
        kind === 'entry'
          ? {
              ...finalist,
              entry: finalist.entry.map((group, index) =>
                index === g ? group.map((cond, at) => (at === c ? changed : cond)) : group,
              ),
            }
          : { ...finalist, exit: finalist.exit.map((cond, at) => (at === c ? changed : cond)) },
      );
    }
  }
  finalist.indicators.forEach((indicator, index) => {
    if (indicator.n === undefined) {
      return;
    }
    for (const n of [round(indicator.n * 0.8), round(indicator.n * 1.2)]) {
      add({
        ...finalist,
        indicators: finalist.indicators.map((item, at) => (at === index ? { ...item, n } : item)),
      });
    }
  });
  return out.slice(0, count);
}

const FAMILY = {
  n: 100,
  statistics: { count: 50, sum_micros: '1000000', sum_squares_micros: '500000000000' },
};

/**
 * El encargo de `step`: con `todo`, cada finalista con sus backtests y sus vecinas, como antes del PR
 * de la repetición; con `base`, su entrenamiento y su validación; y con `variantes`, su validación,
 * sus variantes y sus vecinas, como `plan_jobs` del motor.
 */
function jobOf(series, days, finalists, neighbors, step) {
  const [warmup, train, validation] = days;
  const from = T0 * 1000;
  const trainFrom = from + warmup * DAY_S * 1000;
  const trainTo = trainFrom + train * DAY_S * 1000;
  const validationTo = trainTo + validation * DAY_S * 1000 - 60_000;
  const spec = (definition, window, execution) => ({
    execution,
    indicators_from_utc: iso(from),
    schema_version: '1.0.0',
    strategy_version_id: deriveStrategyVersionId(definition),
    versions: { ...BACKTEST_VERSIONS },
    window_from_utc: iso(window[0]),
    window_to_utc: iso(window[1]),
  });
  const backtests = [];
  const candidates = [];
  for (let number = 0; number < finalists; number += 1) {
    const finalist = FINALISTS[number % FINALISTS.length];
    const definition = definitionOf(finalist, number);
    const checked = validateStrategyDefinition(definition);
    if (!checked.ok) {
      throw new Error(`La finalista ${number} no es válida: ${JSON.stringify(checked.errors)}`);
    }
    const all = [
      [[trainFrom, trainTo], { cost_scale: '1', latency_ms: 1000 }],
      [[trainTo, validationTo], { cost_scale: '1', latency_ms: 1000 }],
      [[trainTo, validationTo], { cost_scale: '1.5', latency_ms: 1000 }],
      [[trainTo, validationTo], { cost_scale: '2', latency_ms: 1000 }],
      [[trainTo, validationTo], { cost_scale: '1', latency_ms: 0 }],
      [[trainTo, validationTo], { cost_scale: '1', latency_ms: 2000 }],
    ];
    const runs = step === 'base' ? all.slice(0, 2) : step === 'variantes' ? all.slice(1) : all;
    const first = backtests.length;
    for (const [window, execution] of runs) {
      backtests.push({ definition, spec: spec(definition, window, execution) });
    }
    const near = (step === 'base' ? [] : neighborsOf(finalist, number, neighbors)).map((other) => {
      backtests.push({
        definition: other,
        spec: spec(other, [trainTo, validationTo], { cost_scale: '1', latency_ms: 1000 }),
      });
      return backtests.length - 1;
    });
    // Sin el entrenamiento, cada backtest va un lugar antes.
    const shift = step === 'variantes' ? -1 : 0;
    candidates.push({
      'cost_scale_1.5': first + 2 + shift,
      latency_2000: first + 5 + shift,
      neighbors: near,
      validation: first + 1 + shift,
    });
  }
  if (backtests.length > 50) {
    throw new Error(`El encargo lleva ${backtests.length} backtests, más de 50.`);
  }
  if (step === 'base') {
    return { backtests, datasets: series.datasets, schema_version: '1.0.0', version: VERSION };
  }
  return {
    backtests,
    datasets: series.datasets,
    filters: { candidates, family: FAMILY },
    schema_version: '1.1.0',
    version: VERSION,
  };
}

// ---------------------------------------------------------------------------------------------
// Las corridas

function filesOf(folder) {
  const out = {};
  for (const name of readdirSync(folder).sort()) {
    out[name] = createHash('sha256')
      .update(readFileSync(join(folder, name)))
      .digest('hex');
  }
  return out;
}

async function child(directory, run) {
  const workers = Number(values.hilos);
  const module =
    values.encargo === undefined
      ? new URL('../../apps/backtest/dist/encargo.js', import.meta.url)
      : pathToFileURL(resolve(values.encargo));
  const { JOB_FOLDERS, runJobs } = await import(module.href);
  const folder = join(directory, `corrida-${run}`);
  rmSync(folder, { force: true, recursive: true });
  for (const name of Object.values(JOB_FOLDERS)) {
    mkdirSync(join(folder, name), { recursive: true });
  }
  const sha256 = readFileSync(join(directory, 'encargo.sha256'), 'utf8');
  copyFileSync(join(directory, 'encargo.json'), join(folder, JOB_FOLDERS.jobs, `${sha256}.json`));
  const cpu = process.cpuUsage();
  const started = performance.now();
  const count = await runJobs({
    cache: join(directory, 'cache'),
    folder,
    version: VERSION,
    workers,
  });
  const durationMs = performance.now() - started;
  const used = process.cpuUsage(cpu);
  const results = join(folder, JOB_FOLDERS.results);
  const result = JSON.parse(readFileSync(join(results, `${sha256}.json`), 'utf8'));
  let failed = 0;
  let trades = 0;
  for (const item of result.backtests) {
    const manifest = JSON.parse(
      readFileSync(join(results, `${item.result_sha256}.resultado.json`), 'utf8'),
    );
    failed += manifest.status === 'completed' ? 0 : 1;
    trades += manifest.metrics?.trade_count ?? 0;
  }
  const files = filesOf(results);
  rmSync(folder, { force: true, recursive: true });
  process.stdout.write(
    JSON.stringify({
      backtests: result.backtests.length,
      cpu_s: Math.round((used.user + used.system) / 10_000) / 100,
      duration_s: Math.round(durationMs / 10) / 100,
      encargos: count,
      failed,
      files: Object.keys(files).length,
      files_sha256: sha256Hex(canonicalJson(files)),
      max_rss_mib: Math.round((process.resourceUsage().maxRSS * 1024 * 100) / MIB) / 100,
      status: result.status,
      error_code: result.error_code,
      trades,
    }),
  );
}

/** `RssAnon` y `VmRSS` de un proceso, en KiB, de `/proc/<pid>/status`. */
function memoryOf(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/status`, 'utf8');
    const field = (name) =>
      Number(new RegExp(`^${name}:\\s+(\\d+) kB$`, 'mu').exec(text)?.[1] ?? 0);
    return { anon: field('RssAnon'), rss: field('VmRSS') };
  } catch {
    return { anon: 0, rss: 0 };
  }
}

function measure(directory, workers, run) {
  return new Promise((done, failed) => {
    const args = [SELF, '--hijo', '--directorio', directory, '--hilos', String(workers)];
    args.push('--corrida', run);
    if (values.encargo !== undefined) {
      args.push('--encargo', values.encargo);
    }
    const proc = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'] });
    let anon = 0;
    let rss = 0;
    const sampler = setInterval(() => {
      const memory = memoryOf(proc.pid);
      anon = Math.max(anon, memory.anon);
      rss = Math.max(rss, memory.rss);
    }, 100);
    let out = '';
    proc.stdout.on('data', (chunk) => {
      out += chunk;
    });
    proc.on('close', (code) => {
      clearInterval(sampler);
      if (code !== 0) {
        failed(new Error(`La corrida con ${workers} hilos salió con ${code}.`));
        return;
      }
      done({
        ...JSON.parse(out),
        hilos: workers,
        max_anon_mib: Math.round((anon * 100) / 1024) / 100,
        max_sampled_rss_mib: Math.round((rss * 100) / 1024) / 100,
      });
    });
  });
}

async function main() {
  const directory = values.directorio;
  const days = (values.dias ?? '1,4,5').split(',').map(Number);
  const finalists = Number(values.finalistas ?? '3');
  const neighbors = Number(values.vecinas ?? '7');
  const repetitions = Number(values.repeticiones ?? '1');
  const workers = (values.hilos ?? '1,3').split(',').map(Number);
  const step = values.paso ?? 'todo';
  const valid = (value) => Number.isSafeInteger(value) && value >= 0;
  if (
    directory === undefined ||
    days.length !== 3 ||
    !days.every(valid) ||
    days[1] < 1 ||
    days[2] < 1 ||
    !valid(finalists) ||
    finalists < 1 ||
    !valid(neighbors) ||
    !valid(repetitions) ||
    repetitions < 1 ||
    !workers.every((item) => valid(item) && item >= 1) ||
    !['todo', 'base', 'variantes'].includes(step)
  ) {
    process.stderr.write(
      'Uso: --directorio <dir> [--dias a,e,v] [--finalistas k] [--hilos 1,3]' +
        ' [--paso todo|base|variantes]\n',
    );
    process.exit(2);
  }
  if (values.hijo === true) {
    await child(directory, values.corrida);
    return;
  }
  mkdirSync(directory, { recursive: true });
  const total = days[0] + days[1] + days[2];
  const series = generate(directory, total);
  const job = jobOf(series, days, finalists, neighbors, step);
  const bytes = Buffer.from(canonicalJson(job), 'utf8');
  const sha256 = sha256Hex(bytes);
  writeFileSync(join(directory, 'encargo.json'), bytes);
  writeFileSync(join(directory, 'encargo.sha256'), sha256);
  const runs = [];
  for (const count of workers) {
    for (let index = 0; index < repetitions; index += 1) {
      runs.push(await measure(directory, count, `${count}-${index}`));
    }
  }
  const same = runs.every((run) => run.files_sha256 === runs[0].files_sha256);
  process.stdout.write(
    `${JSON.stringify(
      {
        backtests: job.backtests.length,
        days,
        encargo_sha256: sha256,
        finalists,
        generated_ms: series.generated_ms,
        node: process.version,
        paso: step,
        runs,
        same_files: same,
        ticks: series.ticks,
      },
      null,
      2,
    )}\n`,
  );
  process.exit(same ? 0 : 1);
}

await main();
