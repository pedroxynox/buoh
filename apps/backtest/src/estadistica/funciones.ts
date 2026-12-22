/**
 * Las funciones elementales de la estadística de la evidencia (ADR-0025 §8): la exponencial, el
 * logaritmo, la función de distribución de la normal y su inversa, con funciones propias, solo con
 * las operaciones básicas y la raíz cuadrada de binario64, en un orden fijo. Las cuatro operaciones
 * y `Math.sqrt` están correctamente redondeadas en IEEE 754, así que estas funciones dan los mismos
 * bits en cualquier máquina y en cualquier versión de Node, al contrario que `Math.exp` y
 * `Math.log`, que la especificación de ECMAScript no fija bit a bit.
 *
 * - La exponencial y el logaritmo son los de fdlibm (`e_exp.c` y `e_log.c`, de Sun), con menos de
 *   1 ulp de error. Leen y escriben el exponente de un binario64 por sus bits, que es exacto.
 * - La distribución de la normal es el algoritmo de Cody con sus aproximaciones racionales de la
 *   función de error (ANORM, Cody 1993, ACM TOMS 715), como `pnorm` de R, con la exponencial de
 *   aquí.
 * - Su inversa es el algoritmo AS 241 de Wichura (PPND16, 1988), con el logaritmo de aquí.
 */

/* eslint-disable no-loss-of-precision -- los coeficientes van con todas las cifras con que se
   publicaron, para poder compararlos con su fuente; cada literal se lee como el binario64 más
   cercano, como en C. */

const view = new DataView(new ArrayBuffer(8));

function highWord(x: number): number {
  view.setFloat64(0, x);
  return view.getInt32(0);
}

function withHighWord(x: number, high: number): number {
  view.setFloat64(0, x);
  view.setInt32(0, high);
  return view.getFloat64(0);
}

function lowWord(x: number): number {
  view.setFloat64(0, x);
  return view.getUint32(4);
}

/** `2^k`, exacto, para un `k` entero de −1022 a 1023. */
function powerOfTwo(k: number): number {
  view.setUint32(0, (k + 1023) << 20);
  view.setUint32(4, 0);
  return view.getFloat64(0);
}

const LN2_HI = 6.9314718036912381649e-1;
const LN2_LO = 1.90821492927058770002e-10;
const INV_LN2 = 1.442695040888963387;
const EXP_OVERFLOW = 7.09782712893383973096e2;
const EXP_UNDERFLOW = -7.4513321910194110842e2;
const P1 = 1.66666666666666019037e-1;
const P2 = -2.77777777770155933842e-3;
const P3 = 6.61375632143793436117e-5;
const P4 = -1.6533902205465251539e-6;
const P5 = 4.13813679705723846039e-8;

/** `e^x`, como `__ieee754_exp` de fdlibm. */
export function exp(x: number): number {
  if (Number.isNaN(x)) return x;
  if (x > EXP_OVERFLOW) return Infinity;
  if (x < EXP_UNDERFLOW) return 0;
  const negative = x < 0;
  // Como fdlibm, los tramos se eligen por la palabra alta de |x|.
  const hx = highWord(x) & 0x7fffffff;
  let hi = 0;
  let lo = 0;
  let k = 0;
  if (hx > 0x3fd62e42) {
    // |x| > 0,5·ln 2.
    if (hx < 0x3ff0a2b2) {
      // |x| < 1,5·ln 2.
      k = negative ? -1 : 1;
    } else {
      k = Math.trunc(INV_LN2 * x + (negative ? -0.5 : 0.5));
    }
    hi = x - k * LN2_HI;
    lo = k * LN2_LO;
    x = hi - lo;
  } else if (hx < 0x3e300000) {
    // |x| < 2^-28.
    return 1 + x;
  }
  const t = x * x;
  const c = x - t * (P1 + t * (P2 + t * (P3 + t * (P4 + t * P5))));
  if (k === 0) return 1 - ((x * c) / (c - 2) - x);
  const y = 1 - (lo - (x * c) / (2 - c) - hi);
  if (k >= -1021) {
    return k === 1024 ? y * 2 * powerOfTwo(1023) : y * powerOfTwo(k);
  }
  return y * powerOfTwo(k + 1000) * powerOfTwo(-1000);
}

const TWO54 = 1.8014398509481984e16;
const LG1 = 6.66666666666673513e-1;
const LG2 = 3.999999999940941908e-1;
const LG3 = 2.857142874366239149e-1;
const LG4 = 2.222219843214978396e-1;
const LG5 = 1.818357216161805012e-1;
const LG6 = 1.531383769920937332e-1;
const LG7 = 1.479819860511658591e-1;

/** `ln x`, como `__ieee754_log` de fdlibm. */
export function log(x: number): number {
  let hx = highWord(x);
  const lx = lowWord(x);
  let k = 0;
  if (hx < 0x00100000) {
    if (((hx & 0x7fffffff) | lx) === 0) return -Infinity;
    if (hx < 0) return NaN;
    k -= 54;
    x *= TWO54;
    hx = highWord(x);
  }
  if (hx >= 0x7ff00000) return x + x;
  k += (hx >> 20) - 1023;
  hx &= 0x000fffff;
  let i = (hx + 0x95f64) & 0x100000;
  x = withHighWord(x, hx | (i ^ 0x3ff00000));
  k += i >> 20;
  const f = x - 1;
  if ((0x000fffff & (2 + hx)) < 3) {
    if (f === 0) {
      if (k === 0) return 0;
      return k * LN2_HI + k * LN2_LO;
    }
    const r = f * f * (0.5 - 0.33333333333333333 * f);
    if (k === 0) return f - r;
    return k * LN2_HI - (r - k * LN2_LO - f);
  }
  const s = f / (2 + f);
  const z = s * s;
  i = hx - 0x6147a;
  const w = z * z;
  const j = 0x6b851 - hx;
  const t1 = w * (LG2 + w * (LG4 + w * LG6));
  const t2 = z * (LG1 + w * (LG3 + w * (LG5 + w * LG7)));
  i |= j;
  const r = t2 + t1;
  if (i > 0) {
    const hfsq = 0.5 * f * f;
    if (k === 0) return f - (hfsq - s * (hfsq + r));
    return k * LN2_HI - (hfsq - (s * (hfsq + r) + k * LN2_LO) - f);
  }
  if (k === 0) return f - s * (f - r);
  return k * LN2_HI - (s * (f - r) - k * LN2_LO - f);
}

const A = [
  2.2352520354606839287, 161.02823106855587881, 1067.6894854603709582, 18154.981253343561249,
  0.065682337918207449113,
] as const;
const B = [
  47.20258190468824187, 976.09855173777669322, 10260.932208618978205, 45507.789335026729956,
] as const;
const C = [
  0.39894151208813466764, 8.8831497943883759412, 93.506656132177855979, 597.27027639480026226,
  2494.5375852903726711, 6848.1904505362823326, 11602.651437647350124, 9842.7148383839780218,
  1.0765576773720192317e-8,
] as const;
const D = [
  22.266688044328115691, 235.38790178262499861, 1519.377599407554805, 6485.558298266760755,
  18615.571640885098091, 34900.952721145977266, 38912.003286093271411, 19685.429676859990727,
] as const;
const P = [
  0.21589853405795699, 0.1274011611602473639, 0.022235277870649807, 0.001421619193227893466,
  2.9112874951168792e-5, 0.02307344176494017303,
] as const;
const Q = [
  1.28426009614491121, 0.468238212480865118, 0.0659881378689285515, 0.00378239633202758244,
  7.29751555083966205e-5,
] as const;
const SQRT_32 = 5.656854249492380195206754896838;
const ONE_OVER_SQRT_2PI = 0.398942280401432677939946059934;
const HALF_EPSILON = Number.EPSILON * 0.5;

/** Los `count` primeros pares de coeficientes, en orden. */
function pairs(
  first: readonly number[],
  second: readonly number[],
  count: number,
): [number, number][] {
  return first.slice(0, count).map((value, index) => [value, second[index] ?? NaN]);
}

/** `e^(−x²/2)` partido en dos, como `do_del` de R: `x²` no se redondea en la parte grande. */
function gaussianTail(x: number, ratio: number): number {
  const square = Math.trunc(x * 16) / 16;
  const rest = (x - square) * (x + square);
  return exp(-square * square * 0.5) * exp(-rest * 0.5) * ratio;
}

/** `Φ(x)`, la función de distribución de la normal estándar, como `pnorm` de R (Cody). */
export function normalCdf(x: number): number {
  if (Number.isNaN(x)) return x;
  const y = Math.abs(x);
  if (y <= 0.67448975) {
    let numerator = 0;
    let denominator = 0;
    if (y > HALF_EPSILON) {
      const square = x * x;
      numerator = A[4] * square;
      denominator = square;
      for (const [a, b] of pairs(A, B, 3)) {
        numerator = (numerator + a) * square;
        denominator = (denominator + b) * square;
      }
    }
    return 0.5 + (x * (numerator + A[3])) / (denominator + B[3]);
  }
  let lower: number;
  if (y <= SQRT_32) {
    let numerator = C[8] * y;
    let denominator = y;
    for (const [c, d] of pairs(C, D, 7)) {
      numerator = (numerator + c) * y;
      denominator = (denominator + d) * y;
    }
    lower = gaussianTail(y, (numerator + C[7]) / (denominator + D[7]));
  } else if (-37.5193 < x && x < 8.2924) {
    const inverse = 1 / (x * x);
    let numerator = P[5] * inverse;
    let denominator = inverse;
    for (const [p, q] of pairs(P, Q, 4)) {
      numerator = (numerator + p) * inverse;
      denominator = (denominator + q) * inverse;
    }
    const ratio = (inverse * (numerator + P[4])) / (denominator + Q[4]);
    lower = gaussianTail(x, (ONE_OVER_SQRT_2PI - ratio) / y);
  } else {
    return x > 0 ? 1 : 0;
  }
  // `lower` es la cola de la izquierda de −|x|.
  return x > 0 ? 1 - lower : lower;
}

/**
 * `Φ⁻¹(p)`, la inversa de la normal estándar, con AS 241 (PPND16): de `p` en (0, 1); −∞ en 0 y +∞
 * en 1. Fuera de [0, 1] es un error.
 */
export function normalQuantile(p: number): number {
  if (!(p >= 0 && p <= 1)) throw new RangeError(`La probabilidad ${String(p)} no está en [0, 1].`);
  if (p === 0) return -Infinity;
  if (p === 1) return Infinity;
  const q = p - 0.5;
  if (Math.abs(q) <= 0.425) {
    const r = 0.180625 - q * q;
    return (
      (q *
        (((((((2.5090809287301226727e3 * r + 3.3430575583588128105e4) * r +
          6.7265770927008700853e4) *
          r +
          4.5921953931549871457e4) *
          r +
          1.3731693765509461125e4) *
          r +
          1.9715909503065514427e3) *
          r +
          1.3314166789178437745e2) *
          r +
          3.387132872796366608)) /
      (((((((5.226495278852854561e3 * r + 2.8729085735721942674e4) * r + 3.930789580009271061e4) *
        r +
        2.1213794301586595867e4) *
        r +
        5.3941960214247511077e3) *
        r +
        6.871870074920579083e2) *
        r +
        4.2313330701600911252e1) *
        r +
        1)
    );
  }
  let r = q < 0 ? p : 1 - p;
  r = Math.sqrt(-log(r));
  let value: number;
  if (r <= 5) {
    r -= 1.6;
    value =
      (((((((7.7454501427834140764e-4 * r + 2.27238449892691845833e-2) * r +
        2.4178072517745061177e-1) *
        r +
        1.27045825245236838258) *
        r +
        3.64784832476320460504) *
        r +
        5.7694972214606914055) *
        r +
        4.6303378461565452959) *
        r +
        1.42343711074968357734) /
      (((((((1.05075007164441684324e-9 * r + 5.475938084995344946e-4) * r +
        1.51986665636164571966e-2) *
        r +
        1.4810397642748007459e-1) *
        r +
        6.8976733498510000455e-1) *
        r +
        1.6763848301838038494) *
        r +
        2.05319162663775882187) *
        r +
        1);
  } else {
    r -= 5;
    value =
      (((((((2.01033439929228813265e-7 * r + 2.71155556874348757815e-5) * r +
        1.2426609473880784386e-3) *
        r +
        2.6532189526576123093e-2) *
        r +
        2.9656057182850489123e-1) *
        r +
        1.7848265399172913358) *
        r +
        5.4637849111641143699) *
        r +
        6.6579046435011037772) /
      (((((((2.04426310338993978564e-15 * r + 1.4215117583164458887e-7) * r +
        1.8463183175100546818e-5) *
        r +
        7.868691311456132591e-4) *
        r +
        1.4875361290850614852e-2) *
        r +
        1.3692988092273580531e-1) *
        r +
        5.9983220655588793769e-1) *
        r +
        1);
  }
  return q < 0 ? -value : value;
}
