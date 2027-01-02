import {
  BACKTEST_RESULT_MAX_BYTES,
  backtestResultSchema,
  backtestSpecSchema,
  canonicalJson,
  deriveBacktestResultLogicalSha256,
  RESEARCH_DOCUMENT_MAX_BYTES,
  sha256Hex,
  type BacktestResult,
  type BacktestSpec,
  type JsonValue,
  type ResearchBacktest,
  type ResearchBacktestRejection,
  type ResearchBacktestVariant,
  type ResearchConfirmationSpec,
  type ResearchConfirmationSummary,
  type ResearchDatasetSet,
  type ResearchSearch,
  type ResearchSearchSummary,
} from '@buoh/contracts';
import { failureReason, ObjectReadError } from '@buoh/market-data-worker/lectura';
import type { ZodType } from 'zod';

import { StorageUnavailableError } from '../errors.js';
import { researchListKey, type ResearchObjects } from './summaries.js';

/** La API no registra una repetición, por su motivo (`RESEARCH_BACKTEST_REJECTIONS`). */
export class ResearchBacktestRejectedError extends Error {
  readonly reason: ResearchBacktestRejection;

  constructor(reason: ResearchBacktestRejection) {
    super(`La repetición se rechaza: ${reason}.`);
    this.name = 'ResearchBacktestRejectedError';
    this.reason = reason;
  }
}

/** Lo que la API guarda de una repetición, además de lo que trae su cuerpo. */
export interface CheckedBacktest {
  readonly strategyVersionId: string;
  readonly window: 'train' | 'validation';
  readonly variant: ResearchBacktestVariant | null;
  readonly status: 'completed' | 'failed';
  readonly errorCode: string | null;
  readonly resultLogicalSha256: string;
}

/** Sin quitar un BOM: los bytes tienen que ser el JCS, y un BOM delante no lo es. */
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Un documento de `permanente/`, por su nombre, el SHA-256 de su JCS: ausente es `missing`; más
 * grande que su techo, con otro SHA-256, que no es JSON en UTF-8, que no cumple su contrato o que no
 * es su JCS, `invalid`; y otro error de R2, `StorageUnavailableError`.
 */
export async function readDocument<T>(
  objects: ResearchObjects,
  sha256: string,
  maxBytes: number,
  schema: ZodType<T>,
  missing: ResearchBacktestRejection,
  invalid: ResearchBacktestRejection,
): Promise<T> {
  let bytes: Uint8Array;
  try {
    bytes = await objects.get(researchListKey('permanente', sha256), maxBytes);
  } catch (error) {
    if (error instanceof ObjectReadError) {
      throw new ResearchBacktestRejectedError(error.reason === 'not_found' ? missing : invalid);
    }
    throw new StorageUnavailableError(failureReason(error), { cause: error });
  }
  if (sha256Hex(bytes) !== sha256) {
    throw new ResearchBacktestRejectedError(invalid);
  }
  let text: string;
  let parsed: unknown;
  try {
    text = UTF8.decode(bytes);
    parsed = JSON.parse(text);
  } catch {
    throw new ResearchBacktestRejectedError(invalid);
  }
  const document = schema.safeParse(parsed);
  if (!document.success || canonicalJson(document.data as JsonValue) !== text) {
    throw new ResearchBacktestRejectedError(invalid);
  }
  return document.data;
}

/** Si `ids` son datasets de `set`, en su orden, aunque no todos. */
function inOrder(ids: readonly string[], set: readonly string[]): boolean {
  let next = 0;
  for (const id of ids) {
    next = set.indexOf(id, next);
    if (next === -1) {
      return false;
    }
    next += 1;
  }
  return true;
}

/**
 * Lo que cita una repetición y con lo que la API la compara (ADR-0024 §10): el conjunto de datasets,
 * el período, las ventanas y la latencia de su búsqueda y las versiones de sus finalistas; o, la de
 * una versión en ticks (ADR-0033 §4), los de su confirmación, que son los de su búsqueda en velas con
 * la serie de ticks del oro, y las versiones en ticks de las filas de su resumen.
 */
export interface BacktestScope {
  readonly datasetSet: ResearchDatasetSet;
  readonly periodFromUtc: string;
  readonly windows: ResearchSearch['spec']['windows'];
  readonly latencyMs: number;
  readonly strategyVersionIds: ReadonlySet<string>;
}

/** Lo que cita la repetición de una finalista de una búsqueda con su resumen. */
export function searchScope(search: ResearchSearch, summary: ResearchSearchSummary): BacktestScope {
  return {
    datasetSet: search.dataset_set,
    periodFromUtc: search.spec.period.from_utc,
    windows: search.spec.windows,
    latencyMs: search.spec.execution.latency_ms,
    strategyVersionIds: new Set(summary.finalists.map((item) => item.strategy_version_id)),
  };
}

/**
 * Lo que cita la repetición de la versión en ticks de una finalista (ADR-0033 §4): el conjunto de
 * datasets de la confirmación, su período, sus ventanas y su latencia, y las versiones en ticks de
 * las filas de su resumen. La API comprobó al registrarlo que cada una es la versión en ticks de la
 * finalista de su número (`checkConfirmationVersions`), así que una que no está ahí no es la versión
 * en ticks de ninguna finalista de la búsqueda en velas.
 */
export function confirmationScope(
  spec: ResearchConfirmationSpec,
  datasetSet: ResearchDatasetSet,
  summary: ResearchConfirmationSummary,
): BacktestScope {
  return {
    datasetSet,
    periodFromUtc: spec.period.from_utc,
    windows: spec.windows,
    latencyMs: spec.execution.latency_ms,
    strategyVersionIds: new Set(summary.finalists.map((item) => item.strategy_version_id)),
  };
}

/** Cada secuencia de la serie, del conjunto de lo que cita, con sus datasets en su orden. */
function seriesOfSet(spec: BacktestSpec, scope: BacktestScope): boolean {
  const set = new Map(scope.datasetSet.series.map((item) => [item.sequence, item.dataset_ids]));
  return spec.series.every((item) => {
    const ids = set.get(item.sequence);
    return ids !== undefined && inOrder(item.dataset_ids, ids);
  });
}

/** La ventana de lo que cita que contiene la del backtest, con sus indicadores dentro de la serie. */
function windowOf(spec: BacktestSpec, scope: BacktestScope): 'train' | 'validation' | null {
  if (spec.indicators_from_utc < scope.periodFromUtc) {
    return null;
  }
  for (const name of ['train', 'validation'] as const) {
    const window = scope.windows[name];
    if (spec.window_from_utc >= window.from_utc && spec.window_to_utc <= window.to_utc) {
      return name;
    }
  }
  return null;
}

/**
 * La variante de los supuestos de ejecución (ADR-0024 §6): `null` con los de la búsqueda; una de las
 * cuatro, con `cost_scale` de 1,5 o de 2 y su latencia, o con una latencia de 0 o de 2000 ms y
 * `cost_scale` de 1; y `undefined` con otros. Con una búsqueda de 0 o de 2000 ms, esa variante es el
 * mismo `BacktestSpec` que la validación sin variante, y es `null`: se registra una vez, con su
 * paridad, y vale para las dos (precisión del PR 5a de ADR-0024 §12).
 */
function variantOf(
  spec: BacktestSpec,
  scope: BacktestScope,
): ResearchBacktestVariant | null | undefined {
  const { latency_ms: latency, cost_scale: costScale } = spec.execution;
  if (latency === scope.latencyMs) {
    return costScale === '1' ? null : costScale === '1.5' ? 'cost_scale_1.5' : 'cost_scale_2';
  }
  if (costScale !== '1') {
    return undefined;
  }
  return latency === 0 ? 'latency_0' : latency === 2000 ? 'latency_2000' : undefined;
}

/**
 * Comprueba la repetición de una finalista (ADR-0024 §10; PR 5a de su §12), en este orden, y rechaza
 * con `ResearchBacktestRejectedError` en lo primero que no cumple:
 * 1. su `BacktestSpec` está en `permanente/`, con su techo de 1 MiB y el SHA-256 de su JCS, que es
 *    su identidad, como nombre (`spec_missing` o `spec_invalid`);
 * 2. su versión de la estrategia es una finalista del resumen o, con una confirmación, la versión
 *    en ticks de una fila del resumen de la confirmación (`not_a_finalist`);
 * 3. cada secuencia de su serie es del conjunto de datasets de lo que cita, con datasets de esa
 *    secuencia en su orden (`series_mismatch`);
 * 4. su ventana está dentro de la de entrenamiento o de la de validación, y sus indicadores, dentro
 *    de la serie de lo que cita (`window_mismatch`);
 * 5. sus supuestos de ejecución son los de lo que cita o, en la validación, los de una variante
 *    (`execution_mismatch`);
 * 6. su `BacktestResult` está en `permanente/`, con su techo de 1 MiB, su SHA-256 como nombre y su
 *    contrato en JCS (`result_missing` o `result_invalid`), y es de ese backtest y del VPS
 *    (`result_mismatch`);
 * 7. la paridad es `match` o `mismatch` en uno terminado sin variante, y `not_compared` en los demás
 *    (`parity_invalid`);
 * 8. cada parte del resultado está en `permanente/`, con el tamaño de su manifiesto, leyendo solo su
 *    cabecera (`part_missing`).
 *
 * Lanza `StorageUnavailableError` si R2 no responde. No lee las filas: la réplica de F2.8 repite el
 * backtest.
 */
export async function checkResearchBacktest(
  body: ResearchBacktest,
  scope: BacktestScope,
  objects: ResearchObjects,
): Promise<CheckedBacktest> {
  const reject = (reason: ResearchBacktestRejection): never => {
    throw new ResearchBacktestRejectedError(reason);
  };
  const spec = await readDocument<BacktestSpec>(
    objects,
    body.backtest_id.slice('sha256:'.length),
    RESEARCH_DOCUMENT_MAX_BYTES,
    backtestSpecSchema,
    'spec_missing',
    'spec_invalid',
  );
  if (!scope.strategyVersionIds.has(spec.strategy_version_id)) {
    reject('not_a_finalist');
  }
  if (!seriesOfSet(spec, scope)) {
    reject('series_mismatch');
  }
  const window = windowOf(spec, scope) ?? reject('window_mismatch');
  const variant = variantOf(spec, scope);
  if (variant === undefined || (variant !== null && window !== 'validation')) {
    reject('execution_mismatch');
  }
  const result = await readDocument<BacktestResult>(
    objects,
    body.result_sha256,
    BACKTEST_RESULT_MAX_BYTES,
    backtestResultSchema,
    'result_missing',
    'result_invalid',
  );
  if (result.backtest_id !== body.backtest_id || result.environment.runner !== 'vps') {
    reject('result_mismatch');
  }
  const compared = result.status === 'completed' && variant === null;
  if (compared ? body.parity === 'not_compared' : body.parity !== 'not_compared') {
    reject('parity_invalid');
  }
  for (const part of result.parts) {
    let bytes: number | null;
    try {
      bytes = await objects.head(researchListKey('permanente', part.object_sha256));
    } catch (error) {
      throw new StorageUnavailableError(failureReason(error), { cause: error });
    }
    if (bytes !== part.object_bytes) {
      reject('part_missing');
    }
  }
  return {
    strategyVersionId: spec.strategy_version_id,
    window,
    variant: variant ?? null,
    status: result.status,
    errorCode: result.error_code,
    resultLogicalSha256: deriveBacktestResultLogicalSha256(result),
  };
}
