/**
 * La prueba por apuestas de la ventana fuera de muestra (ADR-0025 §7; Waudby-Smith y Ramdas,
 * «Estimating means of bounded random variables by betting», 2023).
 *
 * `X_i` es el resultado de cada operación en unidades de su apuesta, sus centavos entre los de la
 * apuesta, en binario64, en el orden de su liquidación. La riqueza empieza en 1 y, con cada
 * operación, se multiplica por `1 + λ_i · X_i`. `λ_i` sale solo de las anteriores: la media de sus
 * `X` entre la media de sus `X²`, con las sumas de izquierda a derecha, acotada entre 0 y 0,5; es 0
 * en la primera y cuando todas las anteriores dieron 0. Pasa si la riqueza final llega a 200: sin
 * ventaja, la riqueza es una supermartingala no negativa, y por la desigualdad de Ville eso pasa
 * como mucho 1 de cada 200 veces.
 *
 * La cota vale si ninguna operación pierde más que su apuesta y si cada una empieza después de
 * liquidarse la anterior. Si una de las dos falla, la prueba no vale (`invalid`), y la versión queda
 * «no validada».
 */

export const WEALTH_THRESHOLD = 200;
const MAX_FRACTION = 0.5;

export interface BettingTrade {
  /** Cuando empieza la operación, en milisegundos UTC. */
  readonly start_utc_ms: number;
  /** Cuando se liquida, en milisegundos UTC. */
  readonly settled_utc_ms: number;
  /** Su resultado, en centavos. */
  readonly result_cents: number;
  /** Su apuesta, en centavos. */
  readonly stake_cents: number;
}

export type BettingTestResult =
  | {
      readonly status: 'valid';
      readonly trades: number;
      /** La riqueza final. */
      readonly wealth: number;
      /** Si la riqueza final llega a 200. */
      readonly passed: boolean;
    }
  | {
      readonly status: 'invalid';
      /** El número de la operación, desde 0, que invalida la prueba. */
      readonly trade_index: number;
      readonly reason: 'loss_exceeds_stake' | 'overlapping_trades';
    };

function checkTrade(trade: BettingTrade, index: number): void {
  const { start_utc_ms: start, settled_utc_ms: settled, result_cents, stake_cents } = trade;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(settled) || start > settled) {
    throw new RangeError(
      `La operación ${String(index)} no tiene un inicio y una liquidación en orden.`,
    );
  }
  if (!Number.isSafeInteger(result_cents) || !Number.isSafeInteger(stake_cents)) {
    throw new RangeError(`La operación ${String(index)} no tiene centavos enteros.`);
  }
  if (stake_cents <= 0) throw new RangeError(`La operación ${String(index)} no tiene apuesta.`);
}

/** La prueba por apuestas sobre las operaciones fuera de muestra, en el orden de su liquidación. */
export function bettingTest(trades: readonly BettingTrade[]): BettingTestResult {
  let wealth = 1;
  let sum = 0;
  let sumSquares = 0;
  let previousSettled = -Infinity;
  for (const [index, trade] of trades.entries()) {
    checkTrade(trade, index);
    if (trade.start_utc_ms < previousSettled) {
      return { status: 'invalid', trade_index: index, reason: 'overlapping_trades' };
    }
    const x = trade.result_cents / trade.stake_cents;
    if (x < -1) return { status: 'invalid', trade_index: index, reason: 'loss_exceeds_stake' };
    let fraction = 0;
    if (index > 0 && sumSquares > 0) {
      fraction = sum / index / (sumSquares / index);
      fraction = Math.min(MAX_FRACTION, Math.max(0, fraction));
    }
    wealth *= 1 + fraction * x;
    sum += x;
    sumSquares += x * x;
    previousSettled = trade.settled_utc_ms;
  }
  return {
    status: 'valid',
    trades: trades.length,
    wealth,
    passed: wealth >= WEALTH_THRESHOLD,
  };
}
