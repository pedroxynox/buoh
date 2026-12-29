import {
  backtestEnvironment,
  MemoryResultStore,
  runBacktests,
  type ObjectReader,
} from '@buoh/backtest/ejecutar';

import { outOfSampleStatistics } from './evidence.js';
import {
  OUT_OF_SAMPLE_PARTS_MAX_BYTES,
  type OutOfSampleJob,
  type OutOfSampleOutcome,
} from './oos.js';
import { fromReader, guarded } from './replica-run.js';
import { outOfSampleTrades } from './result-parts.js';

/**
 * Lo que corre el hijo de la prueba fuera de muestra (ADR-0025 §7; PR 5b de su §15), con el mismo
 * código que la réplica, por la ruta `@buoh/backtest/ejecutar`, y la biblioteca de su §8. Solo lo
 * cargan el hijo (`cli/fuera-de-muestra.ts`) y sus pruebas.
 */

/**
 * Corre la prueba: un recorrido de su serie con el entorno de la API, con las partes en memoria. Un
 * fallo de los datos queda en el `BacktestResult`, con su código; un fallo del lector que no es de
 * los datos sale como `storage_unavailable`, que se repite; y cualquier otro error sale tal cual, y
 * el hijo termina sin mensaje (`crashed`). Si terminó, lee sus operaciones de sus partes y calcula
 * la prueba por apuestas, el contexto y la línea base (`outOfSampleStatistics`), y da las horas de
 * su ventana en que la estrategia podía decidir, la base de tiempo de la deriva (PR 7b de ADR-0026
 * §13); con partes de más de 8 MiB en gzip, no las devuelve (`parts_too_large`).
 */
export async function runOutOfSample(
  job: OutOfSampleJob,
  source: ObjectReader,
  /** El techo de las partes; otro solo en las pruebas. */
  partsMaxBytes = OUT_OF_SAMPLE_PARTS_MAX_BYTES,
): Promise<OutOfSampleOutcome> {
  const store = new MemoryResultStore();
  let outputs;
  try {
    outputs = await runBacktests({
      backtests: [{ spec: job.spec, definition: job.definition }],
      datasets: job.datasets,
      environment: backtestEnvironment('api'),
      reader: guarded(source),
      store,
    });
  } catch (error) {
    if (fromReader(error)) {
      return { kind: 'storage_unavailable' };
    }
    throw error;
  }
  const [output] = outputs;
  if (output === undefined) {
    throw new TypeError('La prueba no dio su resultado.');
  }
  const { result, daily } = output;
  if (result.status !== 'completed' || daily === null) {
    return {
      kind: 'completed',
      result,
      parts: [],
      parts_too_large: false,
      statistics: null,
      decidable_ms: null,
    };
  }
  const bytes = result.parts.reduce((sum, part) => sum + part.object_bytes, 0);
  if (bytes > partsMaxBytes) {
    return {
      kind: 'completed',
      result,
      parts: [],
      parts_too_large: true,
      statistics: null,
      decidable_ms: null,
    };
  }
  const statistics = outOfSampleStatistics({
    versionId: job.spec.strategy_version_id,
    trades: outOfSampleTrades(result, store.objects),
    dailyCents: daily.daily_cents,
    validationTradeCents: job.validation_trade_cents,
  });
  const parts = [...new Set(result.parts.map((part) => part.object_sha256))].map((sha256) => {
    const object = store.objects.get(sha256);
    if (object === undefined) {
      throw new TypeError('Falta una parte de la prueba.');
    }
    return { object_sha256: sha256, base64: Buffer.from(object).toString('base64') };
  });
  return {
    kind: 'completed',
    result,
    parts,
    parts_too_large: false,
    statistics,
    decidable_ms: output.decidable_ms,
  };
}
