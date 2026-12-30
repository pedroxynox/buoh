// Evidencia de las falsas alarmas de la deriva (ADR-0025 §9; ADR-0026 §7; precisión del PR 7b de su
// §13). No es un comando del producto: usa la biblioteca compilada de `apps/backtest`
// (`@buoh/backtest/estadistica`), sin red, base ni almacenamiento, con datos sintéticos y ningún
// precio de Deriv.
//
// Uso, desde la raíz del repositorio, con `apps/backtest` compilado y Node 24.22.0:
//
//   node scripts/evidencia-f2-10/medir-falsas-alarmas.mjs [--caminos 4000] [--dias 56]
//     [--mercado r100|oro] [--ritmo 1|4|20] [--procedimiento libro|adr|adr-bajado] [--semilla 1]
//     [--nivel-frecuencia <p>] [--nivel-resultado <fracción>]
//
// Mide, en vectores sin deriva, cuántas veces una versión se pausaría por azar en `--dias` días de
// pruebas diarias (ADR-0026 §7). Cada camino es una versión con su validación, de 30 días en R_100 y
// de 46 en el oro, como las búsquedas de `research/python/agenda.json`; su prueba fuera de muestra,
// de `D` días, con `D` el número de días que tardaría en hacer 60 operaciones al ritmo de su
// validación, entre 14 y 56 (ADR-0025 §7); una semana de revisión; y `--dias` días en `shadow`, con
// una prueba al final de cada uno. En R_100 cada día tiene 24 horas en que la estrategia podía
// decidir; en el oro, 23 de lunes a viernes y ninguna el sábado ni el domingo. Las operaciones
// llegan con el mismo ritmo en los tres períodos: como una Poisson, o en rachas, en grupos que
// llegan como una Poisson y tienen 1 operación con probabilidad 2/3, 2 con 2/9, y así (geométrica),
// así que su varianza es el doble de su media a cualquier escala. Sus resultados salen de una de tres
// distribuciones de dos valores, todas de media 0 (sin ventaja), independientes: un sube/baja con
// pago de 1,95 (+950 o −1000 centavos), un multiplicador con take profit y stop loss (+50 el 90 % y
// −450) y uno que casi siempre gana poco y a veces pierde la apuesta (+20 el 98 % y −980).
//
// Con `--procedimiento libro`, las pruebas del PR 7b, con los niveles de `DRIFT_LEVELS`: la de la
// frecuencia es `driftFrequencyTest` de la biblioteca, exacta; la del resultado, con dos valores, solo
// depende de cuántas ganan, así que la fracción de las permutaciones que suman lo mismo o menos que
// `shadow` estima la hipergeométrica de sus ganadas, y cuántas de las 10 000 caen así es una binomial
// de esa probabilidad: el camino suma la probabilidad de que alguna prueba pause, sin sortear las
// permutaciones. Con `--procedimiento adr`, las de ADR-0025 §9 antes de esa precisión, al 1 %: la de
// Poisson de una muestra (`poissonTest`) frente a lo que espera el ritmo de referencia, y el
// remuestreo con reemplazo de las operaciones de referencia, que con dos valores es la binomial de
// sus ganadas con la proporción de la referencia. Con `--procedimiento adr-bajado`, las mismas, con
// niveles más bajos: la frecuencia con p < 10⁻⁸ y el resultado con ninguno de los 10 000
// remuestreos por debajo, que es lo menos que puede pedir el resultado; la frecuencia admite
// cualquier nivel. `--nivel-frecuencia` y
// `--nivel-resultado` cambian los niveles del procedimiento, para comparar otros: la fracción del
// resultado es la de las permutaciones o los remuestreos, y tiene que dar un número entero de ellos.
// Con 0, esa prueba no pausa nunca, para medir la otra sola.
//
// Escribe un JSON en stdout, con la proporción de caminos que se pausan en cada escenario y la peor.
// Salida 0 si ninguna pasa del 5 %, 1 si alguna pasa y 2 con argumentos que no valen.
import { parseArgs } from 'node:util';

import {
  DRIFT_LEVELS,
  DRIFT_MINIMUMS,
  DRIFT_PERMUTATIONS,
  driftFrequencyTest,
  poissonTest,
} from '../../apps/backtest/dist/estadistica/index.js';

const HOUR = 3_600_000;
const LIMIT = 0.05;

function usage(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

let options;
try {
  options = parseArgs({
    options: {
      caminos: { type: 'string', default: '4000' },
      dias: { type: 'string', default: '56' },
      mercado: { type: 'string' },
      ritmo: { type: 'string' },
      procedimiento: { type: 'string', default: 'libro' },
      semilla: { type: 'string', default: '1' },
      'nivel-frecuencia': { type: 'string' },
      'nivel-resultado': { type: 'string' },
    },
    strict: true,
  }).values;
} catch (error) {
  usage(error.message);
}
const paths = Number(options.caminos);
const days = Number(options.dias);
const seed = Number(options.semilla);
if (!Number.isSafeInteger(paths) || paths < 1 || !Number.isSafeInteger(days) || days < 1) {
  usage('--caminos y --dias son enteros positivos.');
}
if (!Number.isSafeInteger(seed) || seed < 0) {
  usage('--semilla es un entero no negativo.');
}
if (!['libro', 'adr', 'adr-bajado'].includes(options.procedimiento)) {
  usage('--procedimiento es libro, adr o adr-bajado.');
}
const markets = options.mercado === undefined ? ['r100', 'oro'] : [options.mercado];
const rates = options.ritmo === undefined ? [1, 4, 20] : [Number(options.ritmo)];
if (markets.some((market) => !['r100', 'oro'].includes(market))) {
  usage('--mercado es r100 u oro.');
}
if (rates.some((rate) => !(rate > 0))) {
  usage('--ritmo es un número de operaciones por día mayor que 0.');
}

// El azar de la simulación, aparte del de la prueba: mulberry32, con su semilla.
let state = seed >>> 0;
function random() {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function poisson(mean) {
  let count = 0;
  let left = mean;
  while (left > 0) {
    const step = Math.min(left, 30);
    const limit = Math.exp(-step);
    let product = random();
    while (product > limit) {
      count += 1;
      product *= random();
    }
    left -= step;
  }
  return count;
}

function streaky(mean) {
  const groups = poisson(mean / 1.5);
  let count = 0;
  for (let group = 0; group < groups; group += 1) {
    count += 1;
    while (random() >= 2 / 3) count += 1;
  }
  return count;
}

function wins(count, probability) {
  let total = 0;
  for (let i = 0; i < count; i += 1) if (random() < probability) total += 1;
  return total;
}

const logFactorials = [0];
function logFactorial(n) {
  for (let i = logFactorials.length; i <= n; i += 1)
    logFactorials.push(logFactorials[i - 1] + Math.log(i));
  return logFactorials[n];
}
const logChoose = (n, k) => logFactorial(n) - logFactorial(k) - logFactorial(n - k);

/** `P(X ≤ k)` con `P(X = j)` en `mass(j)`, de `k` hacia abajo hasta que un término no cuenta. */
function lowerTail(k, lowest, mass) {
  let total = 0;
  for (let j = k; j >= lowest; j -= 1) {
    const term = mass(j);
    total += term;
    if (term < total * 1e-17) break;
  }
  return Math.min(1, total);
}

/** `P(H ≤ w)` de una hipergeométrica: `n` sacadas sin reemplazo de `N` con `K` ganadas. */
function hypergeometricCdf(w, N, K, n) {
  const lowest = Math.max(0, n - (N - K));
  if (w < lowest) return 0;
  if (w >= Math.min(n, K)) return 1;
  const denominator = logChoose(N, n);
  return lowerTail(w, lowest, (j) =>
    Math.exp(logChoose(K, j) + logChoose(N - K, n - j) - denominator),
  );
}

/** `P(B ≤ w)` de una binomial de `n` con `p`. */
function binomialCdf(w, n, p) {
  if (w >= n || p <= 0) return 1;
  if (p >= 1) return 0;
  const lp = Math.log(p);
  const lq = Math.log1p(-p);
  return lowerTail(w, 0, (j) => Math.exp(logChoose(n, j) + j * lp + (n - j) * lq));
}

/** `P(Bin(R, q) < k)`, con `R` las permutaciones o los remuestreos: Poisson de `Rq` con `q` pequeño. */
function fewerThan(k, q) {
  const mean = DRIFT_PERMUTATIONS * q;
  if (mean > 1000) return 0;
  let term = Math.exp(-mean);
  let total = 0;
  for (let j = 0; j < k; j += 1) {
    total += term;
    term = (term * mean) / (j + 1);
  }
  return Math.min(1, total);
}

const RESULTS = {
  'sube-baja': { win: 950, loss: -1000, p: 1000 / 1950 },
  'multiplicador-tp-sl': { win: 50, loss: -450, p: 0.9 },
  'multiplicador-con-perdida-de-la-apuesta': { win: 20, loss: -980, p: 0.98 },
};
const ARRIVALS = { poisson, rachas: streaky };

/** Las horas en que podía decidir de un día del calendario, con el lunes en 0. */
const hoursOf = (market, weekday) => (market === 'r100' ? 24 : weekday % 7 < 5 ? 23 : 0);

const procedure = options.procedimiento;
// El nivel de la frecuencia y la fracción del resultado, como número de permutaciones por debajo.
const LEVELS = {
  libro: { frequency: DRIFT_LEVELS.frequency, result: 1 / DRIFT_LEVELS.result_denominator },
  adr: { frequency: 0.01, result: 0.01 },
  'adr-bajado': { frequency: 1e-8, result: 1 / DRIFT_PERMUTATIONS },
};
const levels = {
  frequency:
    options['nivel-frecuencia'] === undefined
      ? LEVELS[procedure].frequency
      : Number(options['nivel-frecuencia']),
  result:
    options['nivel-resultado'] === undefined
      ? LEVELS[procedure].result
      : Number(options['nivel-resultado']),
};
if (!(levels.frequency >= 0 && levels.frequency <= 1)) {
  usage('--nivel-frecuencia es un número de 0 a 1.');
}
const frequencyLevel = levels.frequency;
const resultBelow = Math.round(DRIFT_PERMUTATIONS * levels.result);
if (
  !(levels.result >= 0 && levels.result <= 1) ||
  Math.abs(resultBelow - DRIFT_PERMUTATIONS * levels.result) > 1e-9
) {
  usage(`--nivel-resultado es una fracción de las ${String(DRIFT_PERMUTATIONS)} que da un entero.`);
}

/** La probabilidad de que un camino se pause en sus días de `shadow`. */
function pathPause({ market, rate, arrival, result }) {
  const average = market === 'r100' ? 24 : (23 * 5) / 7;
  const perHour = rate / average;
  const draw = ARRIVALS[arrival];
  const first = Math.floor(random() * 7);
  const validationDays = market === 'r100' ? 30 : 46;
  let referenceTrades = 0;
  let referenceHours = 0;
  let day = first;
  for (let i = 0; i < validationDays; i += 1, day += 1) {
    const hours = hoursOf(market, day);
    referenceHours += hours;
    referenceTrades += draw(perHour * hours);
  }
  const outOfSampleDays = Math.min(
    56,
    Math.max(14, Math.ceil(60 / Math.max(referenceTrades / validationDays, 1e-9))),
  );
  for (let i = 0; i < outOfSampleDays; i += 1, day += 1) {
    const hours = hoursOf(market, day);
    referenceHours += hours;
    referenceTrades += draw(perHour * hours);
  }
  day += 7;
  const referenceWins = wins(referenceTrades, result.p);
  let shadowTrades = 0;
  let shadowWins = 0;
  let shadowHours = 0;
  let noPause = 1;
  for (let i = 0; i < days; i += 1, day += 1) {
    const hours = hoursOf(market, day);
    const count = draw(perHour * hours);
    shadowTrades += count;
    shadowWins += wins(count, result.p);
    shadowHours += hours;
    if (shadowHours * HOUR >= DRIFT_MINIMUMS.frequency_ms) {
      const p =
        procedure === 'libro'
          ? driftFrequencyTest({
              reference_trades: referenceTrades,
              reference_ms: referenceHours * HOUR,
              shadow_trades: shadowTrades,
              shadow_ms: shadowHours * HOUR,
            }).p_value
          : poissonTest(shadowTrades, (referenceTrades / referenceHours) * shadowHours).p_value;
      if (p < frequencyLevel) return 1;
    }
    if (shadowTrades >= DRIFT_MINIMUMS.result_trades) {
      // Con sus ganadas en su media o por encima, la probabilidad pasa de la mitad, y ninguna de
      // las 10 000 pausaría: no hace falta sumarla.
      const share =
        procedure === 'libro'
          ? (referenceWins + shadowWins) / (referenceTrades + shadowTrades)
          : referenceTrades === 0
            ? 1
            : referenceWins / referenceTrades;
      if (shadowWins < shadowTrades * share) {
        const q =
          procedure === 'libro'
            ? hypergeometricCdf(
                shadowWins,
                referenceTrades + shadowTrades,
                referenceWins + shadowWins,
                shadowTrades,
              )
            : binomialCdf(shadowWins, shadowTrades, share);
        noPause *= 1 - fewerThan(resultBelow, q);
      }
    }
  }
  return 1 - noPause;
}

const scenarios = [];
for (const market of markets) {
  for (const arrival of Object.keys(ARRIVALS)) {
    for (const [name, result] of Object.entries(RESULTS)) {
      for (const rate of rates) {
        let total = 0;
        for (let i = 0; i < paths; i += 1) total += pathPause({ market, rate, arrival, result });
        scenarios.push({
          market,
          arrival,
          result: name,
          trades_per_day: rate,
          pause_fraction: Number((total / paths).toFixed(4)),
        });
      }
    }
  }
}
const worst = scenarios.reduce((left, right) =>
  right.pause_fraction > left.pause_fraction ? right : left,
);
process.stdout.write(
  `${JSON.stringify(
    {
      procedure,
      levels,
      paths,
      days,
      seed,
      scenarios,
      worst,
    },
    null,
    2,
  )}\n`,
);
process.exit(worst.pause_fraction > LIMIT ? 1 : 0);
