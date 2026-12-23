import {
  backtestEnvironment,
  runBacktests,
  type ObjectReader,
  type ResultStore,
} from '@buoh/backtest/ejecutar';

import type { ReplicaBacktestOutput, ReplicaJob, ReplicaOutcome } from './replica.js';

/**
 * Lo que corre el hijo de la réplica (ADR-0025 §6; ADR-0024 §9), con el mismo código que la
 * repetición del VPS, por la ruta `@buoh/backtest/ejecutar`. Solo lo carga el hijo
 * (`cli/replica.ts`) y sus pruebas.
 */

/**
 * El almacén de las partes de la réplica: no las guarda. La réplica solo compara el hash lógico de
 * su resultado, que cita el SHA-256 de cada parte (ADR-0024 §7), con el de la repetición del VPS,
 * cuyas partes ya están en `permanente/` (precisión de ADR-0024 §9).
 */
export const DISCARDING_RESULT_STORE: ResultStore = {
  openPart: () => ({
    write: () => undefined,
    close: () => undefined,
    abort: () => undefined,
  }),
};

/** El lector no respondió: R2 caído o fuera de plazo, no un objeto que falta o que pasa del tope. */
class ReaderUnavailableError extends Error {}

/** Un objeto que no está o pasa del tope, con el `reason` de `ObjectReadError` (ADR-0024 §8). */
function isMissingOrTooLarge(error: unknown): boolean {
  const reason = (error as { reason?: unknown } | null)?.reason;
  return reason === 'not_found' || reason === 'too_large';
}

/** El lector, con sus fallos que no son de los datos marcados como `ReaderUnavailableError`. */
function guarded(reader: ObjectReader): ObjectReader {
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
function fromReader(error: unknown): boolean {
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
 * el hijo termina sin mensaje (`crashed`).
 */
export async function runReplica(job: ReplicaJob, source: ObjectReader): Promise<ReplicaOutcome> {
  const environment = backtestEnvironment('api');
  const reader = guarded(source);
  const backtests: ReplicaBacktestOutput[] = [];
  for (const group of job.groups) {
    let outputs;
    try {
      outputs = await runBacktests({
        backtests: group.backtests,
        datasets: group.datasets,
        environment,
        reader,
        store: DISCARDING_RESULT_STORE,
      });
    } catch (error) {
      if (fromReader(error)) {
        return { kind: 'storage_unavailable' };
      }
      throw error;
    }
    for (const output of outputs) {
      const daily = output.daily;
      backtests.push({
        result: output.result,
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
