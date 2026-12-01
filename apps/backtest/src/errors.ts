import type { BACKTEST_ERROR_CODES } from '@buoh/contracts';

/** El código de un backtest fallido (ADR-0024 §7; `BACKTEST_ERROR_CODES`). */
export type BacktestErrorCode = (typeof BACKTEST_ERROR_CODES)[number];

/**
 * Un fallo del backtest con su código de la lista cerrada de ADR-0024 §7. Un backtest que falla así
 * no tiene resultado: nada de lo leído hasta entonces entra en uno (§8).
 */
export class BacktestError extends Error {
  readonly code: BacktestErrorCode;
  readonly details: Readonly<Record<string, string | number>>;

  constructor(
    code: BacktestErrorCode,
    message: string,
    details: Readonly<Record<string, string | number>> = {},
    options?: { readonly cause?: unknown },
  ) {
    super(message, options);
    this.name = 'BacktestError';
    this.code = code;
    this.details = details;
  }
}

export function fail(
  code: BacktestErrorCode,
  message: string,
  details: Readonly<Record<string, string | number>> = {},
  cause?: unknown,
): never {
  throw new BacktestError(code, message, details, cause === undefined ? undefined : { cause });
}
