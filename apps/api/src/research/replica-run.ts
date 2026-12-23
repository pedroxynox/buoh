import {
  backtestEnvironment,
  BacktestError,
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

/**
 * Corre la réplica: cada grupo en un recorrido de sus datos (ADR-0024 §1), uno detrás de otro, en
 * el orden del trabajo, con el entorno de la API. Un fallo de los datos queda en el `BacktestResult`
 * de cada backtest, con su código; un error del lector que no es de los datos, como R2 sin
 * responder, sale como `storage_unavailable`.
 */
export async function runReplica(job: ReplicaJob, reader: ObjectReader): Promise<ReplicaOutcome> {
  const environment = backtestEnvironment('api');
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
      if (error instanceof BacktestError || error instanceof TypeError) {
        throw error;
      }
      return { kind: 'storage_unavailable' };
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
