// Evidencia de la memoria y de la duración del hijo de la deriva (ADR-0019 §12; ADR-0025 §9;
// ADR-0026 §7; precisión del PR 7b de su §13). No es un comando del producto: arranca el hijo
// compilado de la API (`apps/api/dist/cli/deriva.js`) como la cola, con `child_process.fork`, un
// entorno vacío, los tamaños de V8 de `DRIFT_CHILD_LIMITS` y su trabajo por IPC, con datos
// sintéticos, sin red, base ni ningún precio de Deriv.
//
// Uso, desde la raíz del repositorio, con `apps/api` compilado y Node 24.22.0:
//
//   node scripts/evidencia-f2-10/medir-memoria-deriva.mjs
//     [--casos 7300:1720:1100,40000:20000:10000,200000:1000:100000]
//
// Cada caso es `operaciones:referencia:filas`: las operaciones liquidadas en `shadow`, repartidas
// por un año de R_100; las de la validación y la prueba fuera de muestra, juntas; y las filas de la
// cadena que mira la prueba, con un horario de 24 horas cada día y, en las que sobran, pares de
// `detener` y `reanudar` y faltas del motor. El tiempo de las 10 000 permutaciones crece con el menor
// de los dos números de operaciones, y la memoria, con el trabajo. De cada caso toma el máximo de
// memoria residente del hijo (`VmHWM` de `/proc/<pid>/status`, leído al llegar su mensaje, antes de
// que salga) y la duración, y los compara con el techo y el plazo de `DRIFT_CHILD_LIMITS`. Escribe un
// JSON en stdout. Salida 0 si todos caben, 1 si alguno no y 2 con argumentos que no valen.
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { DRIFT_CHILD_LIMITS } from '../../apps/api/dist/queue/child.js';

const CHILD = fileURLToPath(new URL('../../apps/api/dist/cli/deriva.js', import.meta.url));
const MIB = 1024 * 1024;
const DAY = 86_400_000;
const HOUR = 3_600_000;
/** 2027-01-01T00:00:00.000Z: la activación; el corte, un año después. */
const START = Date.UTC(2027, 0, 1);
const DAYS = 365;

function usage(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

let options;
try {
  options = parseArgs({
    options: {
      casos: { type: 'string', default: '7300:1720:1100,40000:20000:10000,200000:1000:100000' },
    },
    strict: true,
  }).values;
} catch (error) {
  usage(error.message);
}
const cases = options.casos.split(',').map((text) => {
  const parts = text.split(':').map(Number);
  if (parts.length !== 3 || parts.some((value) => !Number.isSafeInteger(value) || value < 0)) {
    usage(`${text}: cada caso es operaciones:referencia:filas, enteros no negativos.`);
  }
  const [trades, reference, rows] = parts;
  if (trades < 1 || rows < DAYS) {
    usage(`${text}: hacen falta al menos 1 operación y ${String(DAYS)} filas, una por día.`);
  }
  return { trades, reference, rows };
});

// Resultados de dos valores, +950 o −1000 centavos, con un generador lineal congruente de semilla fija.
let state = 1;
function cents() {
  state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
  return state % 2 === 0 ? 950 : -1000;
}

function jobOf({ trades, reference, rows }) {
  const chain = [];
  for (let day = 0; day < DAYS; day += 1) {
    const from = START + day * DAY;
    chain.push({
      kind: 'schedule',
      instant_ms: from + 60_000,
      date: new Date(from).toISOString().slice(0, 10),
      intervals: [[from, from + DAY]],
    });
  }
  // Las filas que sobran, repartidas por el año, en el orden de sus instantes.
  const extra = rows - DAYS;
  const extraRows = [];
  for (let i = 0; i < extra; i += 1) {
    const at =
      START + 2 * 60_000 + Math.floor((i * (DAYS * DAY - 4 * 60_000)) / Math.max(extra, 1));
    extraRows.push(
      i % 3 === 0
        ? { kind: 'stop', instant_ms: at }
        : i % 3 === 1
          ? { kind: 'resume', instant_ms: at }
          : { kind: 'unavailable', from_ms: at, to_ms: at + 1000 },
    );
  }
  const instantOf = (row) => (row.kind === 'unavailable' ? row.from_ms : row.instant_ms);
  const all = [...chain, ...extraRows].sort((left, right) => instantOf(left) - instantOf(right));
  return {
    version_id: `sha256:${createHash('sha256').update('medir-memoria-deriva').digest('hex')}`,
    test_date: new Date(START + DAYS * DAY).toISOString().slice(0, 10),
    cutoff_ms: START + DAYS * DAY,
    activation_ms: START,
    resumed_ms: null,
    entry: { hours_utc: null, weekdays_utc: null },
    reference: {
      trades: reference,
      decidable_ms: 86 * 24 * HOUR,
      trade_cents: Array.from({ length: reference }, cents),
    },
    rows: all,
    trades: Array.from({ length: trades }, (_, index) => ({
      settled_ms: START + 2 * 60_000 + Math.floor((index * (DAYS * DAY - 4 * 60_000)) / trades),
      cents: cents(),
    })),
  };
}

function highWaterBytes(pid) {
  try {
    const match = /^VmHWM:\s+(\d+) kB$/mu.exec(readFileSync(`/proc/${String(pid)}/status`, 'utf8'));
    return match === null ? null : Number(match[1]) * 1024;
  } catch {
    return null;
  }
}

function run(job) {
  return new Promise((resolve) => {
    const started = performance.now();
    const child = fork(CHILD, [], {
      env: {},
      execArgv: [...DRIFT_CHILD_LIMITS.nodeFlags],
      serialization: 'json',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    let peak = 0;
    let message = null;
    const sample = () => {
      const bytes = highWaterBytes(child.pid);
      if (bytes !== null) peak = Math.max(peak, bytes);
    };
    const timer = setInterval(sample, DRIFT_CHILD_LIMITS.sampleIntervalMs);
    child.on('message', (received) => {
      sample();
      message = { received, ms: performance.now() - started };
    });
    child.on('exit', (code, signal) => {
      clearInterval(timer);
      resolve({ code, signal, peak, message, ms: performance.now() - started });
    });
    child.send(job);
  });
}

const results = [];
for (const item of cases) {
  const job = jobOf(item);
  const outcome = await run(job);
  const statistics = outcome.message?.received?.statistics ?? null;
  results.push({
    shadow_trades: item.trades,
    reference_trades: item.reference,
    rows: item.rows,
    job_bytes: Buffer.byteLength(JSON.stringify(job)),
    exit_code: outcome.code,
    signal: outcome.signal,
    tested: statistics !== null,
    vm_hwm_mib: Number((outcome.peak / MIB).toFixed(1)),
    duration_s: Number(((outcome.message?.ms ?? outcome.ms) / 1000).toFixed(2)),
    drift: statistics?.drift ?? null,
    fits:
      statistics !== null &&
      outcome.code === 0 &&
      outcome.peak <= DRIFT_CHILD_LIMITS.maxResidentBytes &&
      (outcome.message?.ms ?? Infinity) <= DRIFT_CHILD_LIMITS.timeoutMs,
  });
}
process.stdout.write(
  `${JSON.stringify(
    {
      node: process.version,
      limits: {
        max_resident_mib: DRIFT_CHILD_LIMITS.maxResidentBytes / MIB,
        node_flags: DRIFT_CHILD_LIMITS.nodeFlags,
        timeout_s: DRIFT_CHILD_LIMITS.timeoutMs / 1000,
      },
      cases: results,
    },
    null,
    2,
  )}\n`,
);
process.exit(results.every((item) => item.fits) ? 0 : 1);
