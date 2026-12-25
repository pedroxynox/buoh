// Evidencia de memoria del núcleo del motor de señales `shadow` (ADR-0026 §10 y §12; precisión del
// PR 3a de su §13). No es un comando del producto: usa las librerías compiladas de
// `apps/signal-engine`, `packages/strategy-sdk`, `packages/domain` y `packages/contracts`, sin red,
// base ni almacenamiento, con datos sintéticos y ningún precio de Deriv. Desde el PR 3b1, los dos
// procesos cargan también la ruta del servicio (`@buoh/signal-engine/servicio`), con los clientes de
// PostgreSQL y de R2, y arman el estado como lo guarda `PostgresSignalStore` (`snapshotJcs`), sin
// abrir ninguna conexión.
//
// Uso, desde la raíz del repositorio, con todo compilado (`pnpm run build`) y Node 24.22.0:
//
//   node scripts/evidencia-f2-9/medir-memoria-senales.mjs [--horas 6]
//
// Mide en un proceso aparte, con los tamaños de V8 con que correrá `buoh-senales`
// (`WORKER_NODE_FLAGS` de `apps/market-data-worker`, ADR-0026 §10: semiespacios de 1 MiB y 256 MiB
// para la generación vieja), más `--expose-gc`.
//
// Arma el caso del criterio de §10: 10 versiones activas, 5 de R_100 y 5 del oro (`frxXAUUSD`), y
// las dos vistas en el techo de lo retenido (ADR-0024 §2). Cada secuencia recibe `--horas` de
// ticks, uno por segundo, en segmentos de 300 eventos con su hash lógico, y después un cierre no
// pedido, la reconexión pasados 10 s y 15 999 ticks sin el resultado de su historia, que la vista
// retiene: el 16 000 vaciaría la retención. Cada evento pasa por el motor como en vivo, con los
// bytes de su objeto. Al final arma el estado que se guarda, en JCS, y toma el máximo de memoria
// residente del proceso hasta ahí (`process.resourceUsage().maxRSS`), el montón de V8 después de
// una recolección y el tamaño del estado. Después mide, en otro proceso con los mismos tamaños, lo
// que hace el servicio al arrancar: abrir ese estado y volver a armarlo en JCS, que tiene que dar el
// mismo. Comprueba el criterio en los dos: no más de 256 MB. Escribe un JSON en stdout. Salida 0 si
// se cumple, 1 si no y 2 con argumentos que no valen.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { getHeapStatistics } from 'node:v8';

import {
  canonicalJson,
  sha256Hex,
  validateStrategyDefinition,
} from '../../packages/contracts/dist/index.js';
import { createPipelineProfile } from '../../packages/domain/dist/index.js';
import { batchHostInput, ShadowEngine } from '../../apps/signal-engine/dist/index.js';
import { snapshotJcs } from '../../apps/signal-engine/dist/servicio.js';
import { mergeHostInputs, prepareHost } from '../../packages/strategy-sdk/dist/index.js';

const SELF = fileURLToPath(import.meta.url);
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
/** Los de `WORKER_NODE_FLAGS` (`apps/market-data-worker/src/node-flags.ts`). */
const NODE_FLAGS = ['--max-semi-space-size=1', '--max-old-space-size=256'];

if (!process.execArgv.includes(NODE_FLAGS[0])) {
  const child = spawnSync(
    process.execPath,
    [...NODE_FLAGS, '--expose-gc', SELF, ...process.argv.slice(2)],
    { stdio: 'inherit' },
  );
  process.exit(child.status ?? 1);
}
const MB = 1000 * 1000;
const LIMIT_MB = 256;
/** 2026-01-01T00:00:00.000Z en segundos. */
const T0 = 1767225600;
const SEGMENT_EVENTS = 300;
const RETENTION = 16_000;

let values;
try {
  ({ values } = parseArgs({
    options: { horas: { type: 'string' }, reabrir: { type: 'string' } },
  }));
} catch (error) {
  process.stderr.write(`${String(error)}\n`);
  process.exit(2);
}
const hours = Number(values.horas ?? '6');
if (!Number.isInteger(hours) || hours < 0 || hours > 48) {
  process.stderr.write('--horas es un entero de 0 a 48.\n');
  process.exit(2);
}

/** El arranque, en su propio proceso: abre el estado guardado y lo vuelve a armar en JCS. */
function reopen(file) {
  const json = readFileSync(file, 'utf8');
  const restored = ShadowEngine.restore(
    JSON.parse(json),
    new Map(['R_100', 'frxXAUUSD'].map((symbol) => [symbol, profileOf(symbol)])),
  );
  const same = snapshotJcs(restored.snapshot()) === json;
  const rssMb = (process.resourceUsage().maxRSS * 1024) / MB;
  process.stdout.write(JSON.stringify({ max_rss_mb: Math.round(rssMb * 10) / 10, same }));
  process.exit(0);
}

const at = (seconds) => new Date(Math.round((T0 + seconds) * 1000)).toISOString();

const vectorSchema = readFileSync(
  join(ROOT, 'test-vectors/market-data/v1/source-schema.json'),
  'utf8',
);

function profileOf(symbol) {
  const schema = JSON.parse(vectorSchema);
  schema.properties.tick.properties.symbol.const = symbol;
  return createPipelineProfile({
    connector_version: 'fixture-v1',
    quality_profile_bytes: Buffer.from(
      JSON.stringify({
        allowed_symbols: [symbol],
        gap_detection: 'after_reconnection',
        maximum_delivery_delay_ms: 3000,
        maximum_event_gap_ms: 2000,
        non_tick_msg_types: ['history', 'ping'],
        profile_id: `synthetic-senales-3.0.0-${symbol}`,
        quality_rule_version: '3.0.0',
        source: 'synthetic',
      }),
    ),
    source_schema_bytes: Buffer.from(JSON.stringify(schema)),
    source_schema_release: 'synthetic-v1',
  });
}

if (values.reabrir !== undefined) {
  reopen(values.reabrir);
}

const base = JSON.parse(
  readFileSync(join(ROOT, 'test-vectors/strategy-evaluator/v1/evaluator.json'), 'utf8'),
)[0].definition;

function definitionOf(symbol, profile, index) {
  const definition = {
    ...base,
    indicators: [{ indicator: 'return', n: index + 1 }],
    market: {
      ...base.market,
      quality_profile_id: profile.quality_profile.profile_id,
      quality_profile_sha256: profile.quality_profile_sha256,
      symbol,
    },
    strategy_id: `memoria-${symbol.toLowerCase().replace('_', '-')}-${String(index)}`,
  };
  const checked = validateStrategyDefinition(definition);
  if (!checked.ok) {
    throw new TypeError(`Definición sintética inválida: ${JSON.stringify(checked.errors)}`);
  }
  return checked.definition;
}

const PROVENANCE = {
  connector_version: 'fixture-v1',
  raw_payload_sha256: 'a'.repeat(64),
  schema_version: '1.0.0',
  source: 'deriv_options',
};

function recordsOf(symbol, n) {
  const received = at(-3600);
  const id = (k) => `019b76da-a800-7000-8000-0000000b${String(n * 10 + k).padStart(4, '0')}`;
  return [
    {
      log_number: 1,
      record: {
        ...PROVENANCE,
        intervals: [{ closes_at_utc: at(86_400), opens_at_utc: at(0) }],
        observation_id: id(1),
        received_at_utc: received,
        symbol,
        trading_date: at(0).slice(0, 10),
      },
      record_class: 'trading_session',
      sequence: 'lotes_horarios',
    },
    {
      log_number: 1,
      record: {
        ...PROVENANCE,
        observation_id: id(2),
        offers: [
          { contract_category: 'multiplier', contract_type: 'MULTUP', expiry_type: 'no_expiry' },
        ],
        received_at_utc: received,
        symbol,
      },
      record_class: 'contract_offer',
      sequence: 'lotes_horarios',
    },
    {
      log_number: 1,
      record: {
        ...PROVENANCE,
        ask_price_decimal: '10',
        commission_decimal: '0.36',
        contract_category: 'multiplier',
        contract_type: 'MULTUP',
        currency: 'USD',
        multiplier_decimal: '100',
        observation_id: id(3),
        quoted_at_utc: received,
        received_at_utc: received,
        stake_decimal: '10',
        symbol,
      },
      record_class: 'contract_quote',
      sequence: 'lotes_cotizaciones',
    },
  ];
}

/** Los eventos sintéticos de una secuencia, de uno en uno, sin guardarlos. */
function* eventsOf(symbol, perSecond, prefix) {
  let count = 0;
  const id = () => {
    count += 1;
    return `019b76da-a800-7000-8${prefix}-${count.toString().padStart(12, '0')}`;
  };
  const frame = (conn, second, quote) => {
    const payload = `{"msg_type":"tick","tick":{"epoch":${String(T0 + Math.floor(second))},"pip_size":3,"quote":${quote},"symbol":"${symbol}"}}`;
    return {
      connection_id: conn,
      connector_version: 'fixture-v1',
      kind: 'raw_source_frame',
      observation_id: id(),
      payload_utf8: payload,
      raw_payload_sha256: sha256Hex(payload),
      received_at_utc: at(second + 0.1),
      schema_version: '1.0.0',
      source: 'synthetic',
    };
  };
  const A = '019b76da-a800-7000-8000-00000000a000';
  const B = '019b76da-a800-7000-8000-00000000b000';
  yield {
    connection_id: A,
    event_id: id(),
    kind: 'connection_opened',
    occurred_at_utc: at(0.5),
    schema_version: '1.0.0',
    source: 'synthetic',
    supersedes_connection_id: null,
  };
  const price = (k) => (1000 + (k % 2 === 1 ? 0.5 : 0) + (k % 7) / 100).toFixed(3);
  const total = hours * 3600 * perSecond;
  let k = 0;
  for (; k < total; k += 1) {
    yield frame(A, 1 + k / perSecond, price(k));
  }
  const last = 1 + k / perSecond;
  yield {
    affected_symbols: [symbol],
    closure_type: 'timeout',
    connection_id: A,
    event_id: id(),
    kind: 'connection_closed',
    occurred_at_utc: at(last + 0.5),
    reason: 'ping_timeout',
    schema_version: '1.0.0',
    source: 'synthetic',
  };
  yield {
    connection_id: B,
    event_id: id(),
    kind: 'connection_opened',
    occurred_at_utc: at(last + 10),
    schema_version: '1.0.0',
    source: 'synthetic',
    supersedes_connection_id: A,
  };
  for (let j = 0; j < RETENTION - 1; j += 1) {
    yield frame(B, last + 11 + j / perSecond, price(k + j));
  }
}

class Feeder {
  constructor(engine, sequence, profile) {
    this.engine = engine;
    this.sequence = sequence;
    this.profile = profile;
    this.segment = 0;
    this.position = 0;
    this.lines = [];
    this.events = 0;
  }

  one(event) {
    if (this.position === SEGMENT_EVENTS) {
      this.engine.closeSegment(
        this.sequence,
        {
          checkpoint: null,
          event_count: this.lines.length,
          log_number: 1,
          logical_content_sha256: sha256Hex(this.lines.map((line) => `${line}\n`).join('')),
          segment_index: this.segment,
        },
        Date.now(),
      );
      this.segment += 1;
      this.position = 0;
      this.lines = [];
    }
    const line = canonicalJson(event);
    const bytes = Buffer.from(line, 'utf8');
    const nowMs =
      Date.parse(
        event.kind === 'raw_source_frame' ? event.received_at_utc : event.occurred_at_utc,
      ) + 50;
    const result = this.engine.applyEvent(
      this.sequence,
      {
        byte_length: bytes.byteLength,
        bytes,
        event_id: event.kind === 'raw_source_frame' ? event.observation_id : event.event_id,
        log_number: 1,
        object_sha256: sha256Hex(bytes),
        position: this.position,
        segment_index: this.segment,
      },
      this.profile,
      nowMs,
    );
    if (result !== 'applied') {
      throw new TypeError('Un evento sintético no se aplicó.');
    }
    this.lines.push(line);
    this.position += 1;
    this.events += 1;
    const out = this.engine.takeOutput();
    rows += out.rows.length;
    signals += out.signals.length;
    this.engine.takeSaveDue();
  }
}

const started = Date.now();
const engine = new ShadowEngine();
const sequences = [
  { perSecond: 1, prefix: '001', symbol: 'R_100' },
  { perSecond: 1, prefix: '002', symbol: 'frxXAUUSD' },
];
const feeders = [];
let rows = 0;
let signals = 0;
for (const [n, item] of sequences.entries()) {
  const profile = profileOf(item.symbol);
  engine.follow(item.symbol);
  const feeder = new Feeder(engine, item.symbol, profile);
  const events = eventsOf(item.symbol, item.perSecond, item.prefix);
  feeder.one(events.next().value);
  const records = recordsOf(item.symbol, n);
  for (let index = 0; index < 5; index += 1) {
    const definition = definitionOf(item.symbol, profile, index);
    engine.activate(
      {
        api_recorded_at_utc: at(0.6),
        context: {
          definition,
          evidence: {
            approval_audit_event_id: '019b76da-a800-7000-8000-0000000e0001',
            report_id: `sha256:${'e'.repeat(64)}`,
          },
          source_schema_sha256: profile.source_schema_sha256,
        },
        lifecycle_event_id: `019b76da-a800-7000-8000-0000000a${String(n * 10 + index).padStart(4, '0')}`,
        prelude: prepareHost(definition, records.map(batchHostInput)),
        start: {
          execution: { cost_scale: '1', latency_ms: 1000 },
          indicators_from_utc: at(0.6 - 7 * 86_400),
        },
      },
      [...mergeHostInputs([records.map(batchHostInput)])],
      Date.parse(at(0.7)),
    );
  }
  feeders.push({ events, feeder });
}
for (const { events, feeder } of feeders) {
  for (const event of events) {
    feeder.one(event);
  }
}
const out = engine.takeOutput();
rows += out.rows.length;
signals += out.signals.length;
// Lo que hace el servicio al guardar su estado: la foto y su JCS (`PostgresSignalStore`).
const snapshot = engine.snapshot();
const json = snapshotJcs(snapshot);
globalThis.gc?.();
const heap = getHeapStatistics();
const serviceRssMb = (process.resourceUsage().maxRSS * 1024) / MB;
const retained = snapshot.sequences.map((item) => ({
  retained:
    item.view?.symbols.reduce((sum, symbol) => sum + (symbol.retention?.retained.length ?? 0), 0) ??
    0,
  sequence: item.sequence,
}));
// El arranque, en otro proceso con los mismos tamaños de V8.
const directory = mkdtempSync(join(tmpdir(), 'buoh-senales-'));
const file = join(directory, 'estado.json');
writeFileSync(file, json);
const child = spawnSync(
  process.execPath,
  [...NODE_FLAGS, '--expose-gc', SELF, '--horas', String(hours), '--reabrir', file],
  { encoding: 'utf8', maxBuffer: 1024 * 1024 },
);
rmSync(directory, { force: true, recursive: true });
if (child.status !== 0) {
  process.stderr.write(child.stderr);
  process.exit(1);
}
const restart = JSON.parse(child.stdout);
const reopened = restart.same === true;
const report = {
  criterion_mb: LIMIT_MB,
  duration_s: Math.round((Date.now() - started) / 100) / 10,
  events: feeders.map(({ feeder }) => ({ events: feeder.events, sequence: feeder.sequence })),
  heap_used_after_gc_mb: Math.round((heap.used_heap_size / MB) * 10) / 10,
  hours,
  max_rss_mb: Math.round(serviceRssMb * 10) / 10,
  max_rss_restart_mb: restart.max_rss_mb,
  node_flags: process.execArgv,
  node_version: process.version,
  passes:
    serviceRssMb <= LIMIT_MB &&
    restart.max_rss_mb <= LIMIT_MB &&
    reopened &&
    retained.every((item) => item.retained === RETENTION - 1),
  reopened,
  retained,
  rows,
  signals,
  snapshot_jcs_mb: Math.round((Buffer.byteLength(json) / MB) * 100) / 100,
  // La causa con la que termina cada versión, o `null` si sigue en marcha.
  stop_causes: snapshot.versions.map((item) => item.host.evaluator.stopCause),
  versions: snapshot.versions.length,
};
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
process.exit(report.passes ? 0 : 1);
