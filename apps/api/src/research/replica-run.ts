import { backtestEnvironment, runBacktests, type ObjectReader } from '@buoh/backtest/ejecutar';

import type { ReplicaBacktestOutput, ReplicaJob, ReplicaOutcome } from './replica.js';
import { TradeCentsStore } from './result-parts.js';

/**
 * Lo que corre el hijo de la réplica (ADR-0025 §6; ADR-0024 §9), con el mismo código que la
 * repetición del VPS, por la ruta `@buoh/backtest/ejecutar`. Solo lo carga el hijo
 * (`cli/replica.ts`) y sus pruebas.
 */

/** El lector no respondió: R2 caído o fuera de plazo, no un objeto que falta o que pasa del tope. */
class ReaderUnavailableError extends Error {}

/** Un objeto que no está o pasa del tope, con el `reason` de `ObjectReadError` (ADR-0024 §8). */
function isMissingOrTooLarge(error: unknown): boolean {
  const reason = (error as { reason?: unknown } | null)?.reason;
  return reason === 'not_found' || reason === 'too_large';
}

/** El lector, con sus fallos que no son de los datos marcados como `ReaderUnavailableError`. */
export function guarded(reader: ObjectReader): ObjectReader {
  return {
    get: async (key, maxBytes) => {
      try {
        return await reader.get(key, maxBytes);
      } catch (error) {
        if (isMissingOrTooLarge(error)) {
          throw error;
        }
        throw new ReaderUnavailableError('El almacenamiento de objetos no respondió.', {
          cause: error,
        });
      }
    },
  };
}

/** Si el error, o uno de sus `cause`, es del lector. */
export function fromReader(error: unknown): boolean {
  for (let current = error, depth = 0; current instanceof Error && depth < 8; depth += 1) {
    if (current instanceof ReaderUnavailableError) {
      return true;
    }
    current = current.cause;
  }
  return false;
}

/**
 * Corre la réplica: cada grupo en un recorrido de sus datos (ADR-0024 §1), uno detrás de otro, en
 * el orden del trabajo, con el entorno de la API. Un fallo de los datos queda en el `BacktestResult`
 * de cada backtest, con su código; un fallo del lector que no es de los datos, como R2 sin
 * responder, sale como `storage_unavailable`, que se repite; y cualquier otro error sale tal cual, y
 * el hijo termina sin mensaje (`crashed`). De los backtests que lo piden (`trades`), devuelve el
 * resultado de cada operación (PR 5b de ADR-0025), y de cada uno que terminó, las horas en que podía
 * decidir, que usa la base de la deriva (PR 7b de ADR-0026 §13).
 */
export async function runReplica(job: ReplicaJob, source: ObjectReader): Promise<ReplicaOutcome> {
  const environment = backtestEnvironment('api');
  const reader = guarded(source);
  const backtests: ReplicaBacktestOutput[] = [];
  for (const group of job.groups) {
    const store = new TradeCentsStore();
    let outputs;
    try {
      outputs = await runBacktests({
        backtests: group.backtests.map(({ definition, spec }) => ({ definition, spec })),
        datasets: group.datasets,
        environment,
        reader,
        store,
      });
    } catch (error) {
      if (fromReader(error)) {
        return { kind: 'storage_unavailable' };
      }
      throw error;
    }
    for (const [index, output] of outputs.entries()) {
      const daily = output.daily;
      backtests.push({
        result: output.result,
        decidable_ms: output.decidable_ms,
        trade_cents:
          group.backtests[index]?.trades === true ? store.tradeCents(output.result) : null,
        daily:
          daily === null
            ? null
            : {
                daily_cents: [...daily.daily_cents],
                schedule_days: daily.schedule_days,
                trades: daily.trades,
                subwindows:
                  daily.subwindows === null ? null : daily.subwindows.map((item) => ({ ...item })),
              },
      });
    }
  }
  return { kind: 'completed', backtests };
}
