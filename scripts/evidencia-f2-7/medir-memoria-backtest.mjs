// Evidencia de memoria y de duración del backtest (ADR-0024 §8 y §9, PR 4c). No es un comando del
// producto: usa las librerías compiladas de `apps/backtest`, `packages/domain` y
// `packages/contracts`, sin red ni servicios, y datos sintéticos, sin ningún precio de Deriv.
//
// Uso, desde la raíz del repositorio, con todo compilado (`pnpm run build`) y Node 24.22.0:
//
//   node scripts/evidencia-f2-7/medir-memoria-backtest.mjs --directorio <dir> [--repeticiones 3]
//     [--casos 1x1,30x1,1x6,30x6,30x50]
//
// Primero publica en `<dir>`, como objetos en archivos, dos series sintéticas de R_100: una de 1 día
// y otra de 30, cada una en un log con un tick cada 2 s, en datasets de 16 000 ticks, y al final
// una continuidad pendiente que llega al techo de lo retenido (un cierre no pedido, la reconexión y
// 16 001 ticks más) y un resultado `unavailable`; con sus horarios, uno por día recibido el día
// anterior, y sus cotizaciones, unas 9000 al día en datasets de 3 horas, como el paso de los lotes
// (ADR-0021 §3). Si `<dir>` ya las tiene, las usa. Después corre, en procesos aparte, el backtest de
// una estrategia sobre cada serie: con 1 `BacktestSpec`, con los 6 de la réplica de una candidata
// (ADR-0025 §6) y, sobre la de 30 días, con los 50 de un encargo (§9). Los de la réplica corren con
// los tamaños de V8 del proceso hijo de la API (`REPLICA_CHILD_LIMITS.nodeFlags`), y los del
// encargo, sin ellos, como `buoh-backtest`. De cada proceso toma el máximo de memoria residente
// (`process.resourceUsage().maxRSS`), el mayor de las repeticiones, los tamaños de V8 y la duración,
// y comprueba los criterios de §8 y §9: con 30 días, no más de 256 MB, ni de un 10 % más que con 1
// día, ni de 180 MiB en la réplica; y con 50, no más de 512 MiB. Con `--casos`, solo esos (días x
// backtests), y solo los criterios que dependen de ellos. Escribe un JSON en stdout. Salida 0 si se
// cumplen, 1 si no y 2 con argumentos que no valen.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { getHeapStatistics } from 'node:v8';
import { gzipSync } from 'node:zlib';

import {
  backtestEnvironment,
  REPLICA_CHILD_LIMITS,
  runBacktests,
} from '../../apps/backtest/dist/index.js';
import {
  BACKTEST_VERSIONS,
  canonicalJson,
  deriveStrategyVersionId,
  sha256Hex,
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
const SYMBOL = 'R_100';
/** 2026-01-01T00:00:00.000Z en segundos. */
const T0 = 1767225600;
const DAY_S = 86_400;
const TICKS_PER_DATASET = 16_000;
const SEGMENT_EVENTS = 4000;
const RETENTION = 16_000;
const BUCKET = 'synthetic';

const { values } = parseArgs({
  options: {
    caso: { type: 'string' },
    casos: { type: 'string' },
    directorio: { type: 'string' },
    hijo: { type: 'boolean' },
    repeticiones: { type: 'string' },
  },
});

// ---------------------------------------------------------------------------------------------
// Los objetos en archivos

class FileReader {
  constructor(directory) {
    this.directory = directory;
  }

  async get(key, maxBytes) {
    const path = join(this.directory, 'objetos', key);
    if (!existsSync(path)) {
      throw Object.assign(new Error('not_found'), { reason: 'not_found' });
    }
    if (statSync(path).size > maxBytes) {
      throw Object.assign(new Error('too_large'), { reason: 'too_large' });
    }
    return readFileSync(path);
  }
}

function put(directory, key, bytes) {
  const path = join(directory, 'objetos', key);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, bytes);
}

// ---------------------------------------------------------------------------------------------
// La generación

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
    manifest: {
      manifest_document_sha256: publication.record.manifest_document_sha256,
      manifest_key: manifestKey,
      manifest_object_bytes_sha256: publication.record.manifest_object_bytes_sha256,
    },
    sequence: place.sequence,
    verified: true,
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
      maximum_event_gap_ms: 2000,
      non_tick_msg_types: ['history', 'ping'],
      profile_id: 'synthetic-backtest-3.0.0',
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

/** Los source events de la captura, de uno en uno: ticks cada 2 s y la continuidad del final. */
function* liveEvents(days) {
  const random = seeded(days);
  let quote = 5000;
  const conn = (index) => `019b76da-a800-7000-a000-${index.toString(16).padStart(12, '0')}`;
  const tick = (connection, second) => {
    quote = Math.max(1000, quote + (random() - 0.5) * 2);
    const payload = `{"msg_type":"tick","tick":{"epoch":${T0 + second},"pip_size":2,"quote":${quote.toFixed(2)},"symbol":"${SYMBOL}"}}`;
    return {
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
  };
  yield {
    connection_id: conn(0),
    event_id: nextId(),
    kind: 'connection_opened',
    occurred_at_utc: iso(T0 * 1000 + 500),
    schema_version: '1.0.0',
    source: 'synthetic',
    supersedes_connection_id: null,
  };
  const last = days * DAY_S - (RETENTION + 1) * 2 - 20;
  let second = 1;
  for (; second <= last; second += 2) {
    yield tick(conn(0), second);
  }
  // Un cierre no pedido, la reconexión y más ticks que el techo de lo retenido, sin resultado.
  const closedAt = second;
  yield {
    affected_symbols: [SYMBOL],
    closure_type: 'timeout',
    connection_id: conn(0),
    event_id: nextId(),
    kind: 'connection_closed',
    occurred_at_utc: iso((T0 + closedAt) * 1000),
    reason: 'ping_timeout',
    schema_version: '1.0.0',
    source: 'synthetic',
  };
  second += 10;
  yield {
    connection_id: conn(1),
    event_id: nextId(),
    kind: 'connection_opened',
    occurred_at_utc: iso((T0 + second) * 1000),
    schema_version: '1.0.0',
    source: 'synthetic',
    supersedes_connection_id: conn(0),
  };
  for (let count = 0; count <= RETENTION; count += 1) {
    second += 2;
    yield tick(conn(1), second);
  }
  yield {
    connection_id: conn(1),
    event_id: nextId(),
    // El hueco va del último tick antes del cierre al primero después de la reconexión.
    from_event_time_utc: iso((T0 + closedAt - 2) * 1000 + 1),
    kind: 'history_recovery_result',
    occurred_at_utc: iso((T0 + second) * 1000 + 500),
    reason: 'synthetic',
    schema_version: '1.0.0',
    source: 'synthetic',
    status: 'unavailable',
    symbol: SYMBOL,
    to_event_time_utc: iso((T0 + closedAt + 12) * 1000 - 1),
  };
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
  const entry = (type, category, expiry, min, max) => ({
    barrier: expiry === 'no_expiry' ? undefined : '+0.00',
    barriers: expiry === 'no_expiry' ? 0 : 1,
    contract_category: category,
    contract_type: type,
    expiry_type: expiry,
    market: 'synthetic_index',
    max_contract_duration: max,
    min_contract_duration: min,
    sentiment: 'up',
    submarket: 'random_index',
    underlying_symbol: SYMBOL,
    ...(category === 'multiplier' ? { multiplier_range: [40, 400] } : {}),
  });
  const available = [
    entry('CALL', 'callput', 'intraday', '15s', '1d'),
    entry('MULTDOWN', 'multiplier', 'no_expiry', '0', '0'),
    entry('MULTUP', 'multiplier', 'no_expiry', '0', '0'),
    entry('PUT', 'callput', 'intraday', '15s', '1d'),
  ];
  return JSON.stringify({
    contracts_for: { available, hit_count: available.length },
    echo_req: { contracts_for: SYMBOL, req_id: 2 },
    msg_type: 'contracts_for',
    req_id: 2,
  });
}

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
  return `{"echo_req":${JSON.stringify(request)},"msg_type":"proposal","proposal":{"ask_price":10.00,"commission":0.36,"date_start":${receivedS},"id":"x","longcode":"x","multiplier":${multiplier},"payout":0,"spot":100.25,"spot_time":${receivedS}},"req_id":4}`;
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
        const multiplier = [40, 50, 100, 200, 300, 400][Math.floor(index / 2) % 6];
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
  const series = {
    datasets: [...live, ...quotes, ...schedules],
    generated_ms: Date.now() - started,
    series: [
      { dataset_ids: live.map((item) => item.dataset_id), sequence: SYMBOL },
      { dataset_ids: quotes.map((item) => item.dataset_id), sequence: 'lotes_cotizaciones' },
      { dataset_ids: schedules.map((item) => item.dataset_id), sequence: 'lotes_horarios' },
    ],
  };
  writeFileSync(`${path}.tmp`, JSON.stringify(series));
  renameSync(`${path}.tmp`, path);
  return series;
}

// ---------------------------------------------------------------------------------------------
// La estrategia y los backtests

const definition = {
  contract: {
    contract_type: 'MULTUP',
    max_duration_ms: 600_000,
    multiplier: 100,
    stop_loss: null,
    take_profit: null,
  },
  data_policy: { max_data_age_ms: 10_000 },
  description: 'Estrategia sintética de la medición de memoria del backtest.',
  entry: {
    groups: [[{ left: 0, operator: 'gt', right: { kind: 'constant', value: '0.002' } }]],
    hours_utc: null,
    weekdays_utc: null,
  },
  execution_mode: 'disabled',
  exit: { conditions: [{ left: 0, operator: 'lt', right: { kind: 'constant', value: '0' } }] },
  indicator_library_version: '1.0.0',
  indicators: [{ indicator: 'return', n: 150 }],
  market: {
    data: 'ticks',
    quality_profile_id: 'synthetic-backtest-3.0.0',
    quality_profile_sha256: liveProfile.quality_profile_sha256,
    source: 'deriv_options',
    symbol: SYMBOL,
    timeframe: 'tick',
  },
  origin: {
    candidate_number: 0,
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
  side: 'up',
  signals: { max_entries_per_day: 500, min_seconds_between_entries: 60, signal_expiry_ms: 5000 },
  strategy_id: 'medicion-memoria',
  strategy_schema_version: '1.0.0',
};

const EXECUTIONS = [
  { cost_scale: '1', latency_ms: 1000 },
  { cost_scale: '1.5', latency_ms: 1000 },
  { cost_scale: '2', latency_ms: 1000 },
  { cost_scale: '1', latency_ms: 0 },
  { cost_scale: '1', latency_ms: 2000 },
];

function specs(series, days, count) {
  const start = (T0 + 1) * 1000;
  const end = (T0 + days * DAY_S) * 1000;
  const all = [];
  for (let index = 0; all.length < count; index += 1) {
    const execution = EXECUTIONS[index % EXECUTIONS.length];
    const window = Math.floor(index / EXECUTIONS.length);
    // El entrenamiento y la validación de la réplica: la primera ventana y la segunda mitad.
    const from = window === 0 ? start + 3_600_000 : start + Math.floor((end - start) / 2) + window;
    all.push({
      execution,
      indicators_from_utc: iso(start),
      schema_version: '1.0.0',
      series: series.series,
      strategy_version_id: deriveStrategyVersionId(definition),
      versions: { ...BACKTEST_VERSIONS },
      window_from_utc: iso(from),
      window_to_utc: iso(end - 30_000),
    });
  }
  return all;
}

/** Guarda las partes en archivos, como `buoh-backtest`, y suelta sus bytes. */
class FileStore {
  constructor(directory) {
    this.directory = directory;
    mkdirSync(directory, { recursive: true });
  }

  openPart(partClass, partIndex) {
    const temporary = join(this.directory, `${partClass}-${partIndex}-${nextId()}.tmp`);
    writeFileSync(temporary, '');
    return {
      abort: () => undefined,
      close: (sha) => renameSync(temporary, join(this.directory, `${sha}.ndjson.gz`)),
      write: (chunk) => writeFileSync(temporary, chunk, { flag: 'a' }),
    };
  }
}

async function child(directory, caso) {
  const [days, count] = caso.split('x').map(Number);
  const series = JSON.parse(readFileSync(join(directory, `serie-${days}.json`), 'utf8'));
  const started = performance.now();
  const outputs = await runBacktests({
    backtests: specs(series, days, count).map((spec) => ({ definition, spec })),
    datasets: series.datasets,
    environment: backtestEnvironment('vps'),
    reader: new FileReader(directory),
    store: new FileStore(join(directory, `resultados-${caso}`)),
  });
  const durationMs = Math.round(performance.now() - started);
  const heap = getHeapStatistics();
  // Con `--expose-gc`, lo que sigue vivo al terminar: no crece con los días si la memoria está
  // acotada, aunque la residente llegue hasta el techo de V8 antes de recoger.
  globalThis.gc?.();
  const live = getHeapStatistics().used_heap_size;
  const first = outputs[0]?.result;
  process.stdout.write(
    JSON.stringify({
      duration_ms: durationMs,
      events: first?.metrics?.sample.event_count ?? null,
      failed: outputs.filter((output) => output.result.status !== 'completed').length,
      first_status: first?.status,
      first_error: first?.error_code,
      heap_limit_mib: Math.round(heap.heap_size_limit / MIB),
      live_heap_mib: Math.round((live * 100) / MIB) / 100,
      max_rss_mib: Math.round((process.resourceUsage().maxRSS * 1024 * 100) / MIB) / 100,
      peak_malloced_mib: Math.round(heap.peak_malloced_memory / MIB),
      rows: outputs.reduce(
        (sum, output) =>
          sum + output.result.parts.reduce((total, part) => total + part.row_count, 0),
        0,
      ),
      trades: first?.metrics?.trade_count ?? null,
    }),
  );
}

function measure(directory, caso, flags) {
  return new Promise((done, failed) => {
    const run = spawn(
      process.execPath,
      [...flags, '--expose-gc', SELF, '--hijo', '--caso', caso, '--directorio', directory],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    let out = '';
    run.stdout.on('data', (chunk) => {
      out += chunk;
    });
    run.on('close', (code) =>
      code === 0 ? done(JSON.parse(out)) : failed(new Error(`El caso ${caso} salió con ${code}.`)),
    );
  });
}

async function main() {
  const directory = values.directorio;
  const repetitions = Number(values.repeticiones ?? '3');
  if (directory === undefined || !Number.isSafeInteger(repetitions) || repetitions < 1) {
    process.stderr.write('Uso: --directorio <dir> [--repeticiones n]\n');
    process.exit(2);
  }
  if (values.hijo === true) {
    await child(directory, values.caso);
    return;
  }
  mkdirSync(directory, { recursive: true });
  const generated = {
    1: generate(directory, 1).generated_ms,
    30: generate(directory, 30).generated_ms,
  };
  const replica = [...REPLICA_CHILD_LIMITS.nodeFlags];
  const wanted = (values.casos ?? '1x1,30x1,1x6,30x6,30x50').split(',');
  const cases = [
    ['1x1', replica],
    ['30x1', replica],
    ['1x6', replica],
    ['30x6', replica],
    ['30x50', []],
  ].filter(([caso]) => wanted.includes(caso));
  const results = {};
  for (const [caso, flags] of cases) {
    const runs = [];
    for (let index = 0; index < repetitions; index += 1) {
      runs.push(await measure(directory, caso, flags));
    }
    results[caso] = {
      ...runs.reduce((worst, run) => (run.max_rss_mib > worst.max_rss_mib ? run : worst)),
      duration_ms: runs.map((run) => run.duration_ms),
      flags,
    };
  }
  const rss = (caso) => results[caso]?.max_rss_mib;
  const has = (...names) => names.every((name) => results[name] !== undefined);
  const criteria = {
    ...(has('30x1', '30x6')
      ? { replica_30_days_le_180_mib: rss('30x1') <= 180 && rss('30x6') <= 180 }
      : {}),
    ...(has('30x1') ? { thirty_days_le_256_mb: (rss('30x1') * MIB) / 1e6 <= 256 } : {}),
    ...(has('1x1', '30x1')
      ? { thirty_days_le_110_percent_of_one: rss('30x1') <= 1.1 * rss('1x1') }
      : {}),
    ...(has('30x50') ? { job_50_le_512_mib: rss('30x50') <= 512 } : {}),
    all_completed: Object.values(results).every((item) => item.failed === 0),
  };
  process.stdout.write(
    `${JSON.stringify({ criteria, generated_ms: generated, node: process.version, results }, null, 2)}\n`,
  );
  process.exit(Object.values(criteria).every(Boolean) ? 0 : 1);
}

await main();
