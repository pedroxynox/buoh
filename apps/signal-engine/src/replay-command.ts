import { utcTimestampMsSchema } from '@buoh/contracts';

import { loadSignalsConfig, SignalsConfigError, type SignalsConfig } from './config.js';
import { replayDecisions, type ReplayDeps } from './replay.js';

/**
 * `pnpm run decisions:replay -- --from <UTC> --to <UTC> --json` (ADR-0026 §9; plan de Fase 2, §9,
 * «Comandos»): la línea JSON del informe y el código de salida. Sale con 0 si todas las filas
 * comparadas coinciden, también con las que esperan su dataset; con 1 si alguna no, si una versión
 * no se puede armar o si un almacén falla (`UNEXPECTED`, con solo el nombre del error, nunca su
 * mensaje); y con 2 por un error de uso o de configuración, sin abrir nada. La línea lleva la
 * memoria máxima del proceso (`max_rss_bytes`).
 */

export class ReplayUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReplayUsageError';
  }
}

export interface ReplayRequest {
  readonly fromUtc: string;
  readonly toUtc: string;
}

export function parseReplayArgs(argv: readonly string[]): ReplayRequest {
  let fromUtc: string | null = null;
  let toUtc: string | null = null;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--json') {
      continue;
    }
    if (argument === '--from' || argument === '--to') {
      const value = argv[index + 1];
      index += 1;
      if (value === undefined || !utcTimestampMsSchema.safeParse(value).success) {
        throw new ReplayUsageError(`${argument} es un instante UTC con milisegundos y Z.`);
      }
      if (argument === '--from') {
        fromUtc = value;
      } else {
        toUtc = value;
      }
      continue;
    }
    throw new ReplayUsageError('Uso: decisions:replay -- --from <UTC> --to <UTC> --json');
  }
  if (fromUtc === null || toUtc === null) {
    throw new ReplayUsageError('Faltan --from y --to.');
  }
  if (Date.parse(fromUtc) > Date.parse(toUtc)) {
    throw new ReplayUsageError('--from va antes que --to.');
  }
  return { fromUtc, toUtc };
}

export interface ReplayCommandDeps {
  readonly maxRssBytes: () => number;
  /** Abre lo que lee la réplica con la configuración; `close` lo cierra. */
  readonly open: (config: SignalsConfig) => ReplayDeps & { close(): Promise<void> };
}

export async function decisionsReplayCommand(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  deps: ReplayCommandDeps,
): Promise<{ readonly exitCode: 0 | 1 | 2; readonly line: string }> {
  let request: ReplayRequest;
  let config: SignalsConfig;
  try {
    request = parseReplayArgs(argv);
    config = loadSignalsConfig(env);
  } catch (error) {
    if (error instanceof ReplayUsageError || error instanceof SignalsConfigError) {
      return {
        exitCode: 2,
        line: JSON.stringify({ code: error.name, message: error.message, status: 'failed' }),
      };
    }
    throw error;
  }
  let opened: (ReplayDeps & { close(): Promise<void> }) | null = null;
  try {
    opened = deps.open(config);
    const report = await replayDecisions(request, opened);
    return {
      exitCode: report.status === 'matched' ? 0 : 1,
      line: JSON.stringify({ ...report, max_rss_bytes: deps.maxRssBytes() }),
    };
  } catch (error) {
    return {
      exitCode: 1,
      line: JSON.stringify({
        code: 'UNEXPECTED',
        from_utc: request.fromUtc,
        max_rss_bytes: deps.maxRssBytes(),
        message: error instanceof Error ? error.name : 'Error',
        status: 'failed',
        to_utc: request.toUtc,
      }),
    };
  } finally {
    await opened?.close().catch(() => undefined);
  }
}
