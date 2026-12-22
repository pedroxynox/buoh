/**
 * Lo que se muestra y lo que va en una lista, en millonésimas (ADR-0025 §2 y §8): el binario64
 * exacto, redondeado a 6 decimales, con los empates al par, como `micros` de
 * `research/python/buoh_research/statistics.py`.
 */

const view = new DataView(new ArrayBuffer(8));
const MILLION = 1_000_000n;

/** Un binario64 finito en millonésimas, exacto y redondeado al par. */
export function micros(value: number): bigint {
  if (!Number.isFinite(value)) throw new RangeError(`${String(value)} no es un número finito.`);
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  const negative = bits >> 63n === 1n;
  const biased = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & 0xfffffffffffffn;
  // valor = mantisa · 2^exponente, con la mantisa entera.
  const mantissa = biased === 0 ? fraction : fraction | (1n << 52n);
  const exponent = (biased === 0 ? 1 : biased) - 1075;
  let result: bigint;
  if (exponent >= 0) {
    result = mantissa * MILLION * (1n << BigInt(exponent));
  } else {
    const numerator = mantissa * MILLION;
    const denominator = 1n << BigInt(-exponent);
    const quotient = numerator / denominator;
    const twice = 2n * (numerator % denominator);
    result =
      twice > denominator || (twice === denominator && quotient % 2n === 1n)
        ? quotient + 1n
        : quotient;
  }
  return negative ? -result : result;
}

/** Unas millonésimas como texto con 6 decimales, como `-0.123456`. */
export function fixed6(value: number): string {
  const amount = micros(value);
  const magnitude = amount < 0n ? -amount : amount;
  const units = magnitude / MILLION;
  const decimals = (magnitude % MILLION).toString().padStart(6, '0');
  return `${amount < 0n ? '-' : ''}${String(units)}.${decimals}`;
}
