import {
  backtestResultSchema,
  canonicalJson,
  deriveBacktestId,
  deriveBacktestResultLogicalSha256,
  researchConfirmationSpecSchema,
  researchSearchSpecSchema,
  sha256Hex,
  type BacktestResult,
  type BacktestSpec,
  type NotValidatedCode,
  type ResearchCandidateFilters,
} from '@buoh/contracts';

import { selectOutOfSampleDatasets, type ResearchStoredDataset } from './datasets.js';
import {
  dailySharpeOf,
  type EvidenceInput,
  type FrozenVersionInput,
  type OutOfSampleStatistics,
  type WindowInput,
} from './evidence.js';
import type { OutOfSampleJob } from './oos.js';
import {
  checkRegistered,
  type ReplicaBacktestRecord,
  type ReplicaSeries,
  type ReviewInput,
  type ReviewReady,
} from './review.js';

/**
 * Lo que el padre prepara para la prueba fuera de muestra de una versión (ADR-0025 §7 y §11; PR 5b
 * de su §15), sin PostgreSQL, R2 ni el hijo: comprueba lo registrado de una versión que pasó su
 * revisión técnica, arma el `BacktestSpec` de su ventana con los datasets que la cubren y reúne lo
 * que entra en su informe.
 */

const DAY_MS = 86_400_000;
/** Lo que espera la prueba a los datasets de su ventana: 7 días después de su fin (ADR-0025 §7). */
export const OUT_OF_SAMPLE_DATA_WAIT_MS = 7 * DAY_MS;

/** Lo registrado de una versión para su prueba, leído al empezarla. */
export interface OutOfSampleInput extends ReviewInput {
  /** La especificación de su búsqueda, en JCS (`research_searches`). */
  readonly searchSpecJcs: string;
  /**
   * La confirmación de su búsqueda en velas, en JCS (`research_confirmations`), o `null` si no
   * tiene (ADR-0033 §3; PR 3c2 de su §9): su identidad y su especificación.
   */
  readonly confirmation: { readonly confirmationId: string; readonly specJcs: string } | null;
  /** Su réplica, en JCS (`strategy_reviews`), de una revisión `passed`. */
  readonly replicaJcs: string;
  /** Los `BacktestResult` de su réplica, en JCS (`strategy_replica_results`). */
  readonly replicaResults: readonly string[];
}

/** Una ventana de la réplica, con sus centavos de cada día. */
type ReplicaWindow = WindowInput & { readonly dailyCents: readonly number[] };

/** Una versión lista para su prueba, con lo que usa de su réplica. */
export interface OutOfSampleReady extends ReviewReady {
  /**
   * Las secuencias de la serie del mercado de su búsqueda o, en una confirmada, las de la serie de
   * ticks de su confirmación (ADR-0033 §6; PR 3c2 de su §9).
   */
  readonly marketSequences: readonly string[];
  readonly train: ReplicaWindow;
  readonly validation: ReplicaWindow;
  readonly validationTradeCents: readonly number[];
  readonly variants: EvidenceInput['variants'];
  readonly subwindows: EvidenceInput['subwindows'];
}

/** Las métricas de un backtest terminado, que su contrato garantiza. */
function metricsOf(result: BacktestResult): NonNullable<BacktestResult['metrics']> {
  if (result.status !== 'completed' || result.metrics === null) {
    throw new TypeError('Un backtest terminado tiene sus métricas.');
  }
  return result.metrics;
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

/** La réplica de una revisión `passed`: desde la 1.1.0, con sus series (`review.ts`). */
interface StoredReplica {
  readonly version_id: string;
  readonly freeze_id: string;
  readonly backtests: readonly ReplicaBacktestRecord[];
  readonly filters: ResearchCandidateFilters | null;
  readonly series?: ReplicaSeries | null;
}

/**
 * Comprueba lo registrado de una versión que pasó su revisión técnica y lo reúne: la congelación, la
 * definición y el registro previo, como la revisión (`checkRegistered`); la especificación de su
 * búsqueda, con la serie del mercado o, en una confirmada, la de ticks de su confirmación (ADR-0033
 * §6; PR 3c2 de su §9); y su réplica, con cada backtest terminado, su
 * `BacktestResult` de la API, sus filtros con sus tramos y sus series. Lanza un `TypeError` si algo
 * no está: una revisión `passed` lo tiene siempre, salvo una del PR 5a, cuya réplica 1.0.0 no guarda
 * las series.
 */
export function checkOutOfSampleInput(input: OutOfSampleInput): OutOfSampleReady {
  const ready = checkRegistered(input);
  if ('failed' in ready) {
    throw new TypeError('Una revisión que pasó tiene su congelación y su registro previo.');
  }
  const spec = researchSearchSpecSchema.safeParse(parseJson(input.searchSpecJcs));
  // En una confirmada, la prueba es en ticks, con la serie de su confirmación (ADR-0033 §6).
  const confirmationId = ready.freeze.confirmation_id;
  const confirmation =
    confirmationId === undefined || input.confirmation?.confirmationId !== confirmationId
      ? null
      : researchConfirmationSpecSchema.safeParse(parseJson(input.confirmation.specJcs));
  if (confirmationId !== undefined && confirmation?.success !== true) {
    throw new TypeError('Una versión confirmada tiene su confirmación registrada.');
  }
  const market =
    confirmation?.success === true
      ? confirmation.data.series
      : spec.success
        ? spec.data.series[0]
        : undefined;
  const replica = parseJson(input.replicaJcs) as StoredReplica | undefined;
  const series = replica?.series ?? null;
  if (
    market === undefined ||
    replica?.version_id !== ready.versionId ||
    replica.freeze_id !== ready.freezeId ||
    replica.filters?.subwindows == null ||
    series === null
  ) {
    throw new TypeError('La réplica de la versión no guarda lo que usa su prueba.');
  }
  const results = new Map<string, BacktestResult>();
  for (const text of input.replicaResults) {
    const result = backtestResultSchema.parse(JSON.parse(text));
    results.set(sha256Hex(text), result);
  }
  const resultOf = (
    key: ReplicaBacktestRecord['key'],
  ): ReplicaBacktestRecord & {
    readonly logical_sha256: string;
    readonly result: BacktestResult;
  } => {
    const record = replica.backtests.find((item) => item.key === key);
    const result = record?.result_sha256 == null ? undefined : results.get(record.result_sha256);
    if (record === undefined || result?.status !== 'completed' || record.logical_sha256 === null) {
      throw new TypeError('Falta un backtest de la réplica.');
    }
    return { ...record, logical_sha256: record.logical_sha256, result };
  };
  const windowOf = (key: 'train' | 'validation', dailyCents: readonly number[]): ReplicaWindow => {
    const { result, logical_sha256: logical } = resultOf(key);
    return {
      backtestId: result.backtest_id,
      logicalSha256: logical,
      metrics: metricsOf(result),
      assumptions: result.assumptions ?? [],
      dailySharpe: dailySharpeOf(dailyCents),
      dailyCents,
    };
  };
  const net = (key: ReplicaBacktestRecord['key']): number =>
    metricsOf(resultOf(key).result).net_result_cents;
  return {
    ...ready,
    marketSequences: market.sequences,
    train: windowOf('train', series.train_daily_cents),
    validation: windowOf('validation', series.validation_daily_cents),
    validationTradeCents: series.validation_trade_cents,
    variants: {
      'cost_scale_1.5': net('cost_scale_1.5'),
      cost_scale_2: net('cost_scale_2'),
      latency_0: net('latency_0'),
      latency_2000: net('latency_2000'),
    },
    subwindows: replica.filters.subwindows,
  };
}

/**
 * El `BacktestSpec` de la prueba fuera de muestra (ADR-0025 §5 y §7): la versión congelada, sobre la
 * serie que cubre la ventana, con los indicadores desde su arranque, la ventana del registro previo y
 * la ejecución y las versiones de su búsqueda.
 */
export function outOfSampleSpec(
  ready: Pick<OutOfSampleReady, 'preRegistration' | 'versionId'>,
  series: readonly { readonly sequence: string; readonly dataset_ids: readonly string[] }[],
): BacktestSpec {
  const { windows, execution, backtest_versions: versions } = ready.preRegistration;
  return {
    schema_version: '1.0.0',
    strategy_version_id: ready.versionId,
    series: series.map((item) => ({ sequence: item.sequence, dataset_ids: [...item.dataset_ids] })),
    indicators_from_utc: windows.out_of_sample_indicators_from_utc,
    window_from_utc: windows.out_of_sample.from_utc,
    window_to_utc: windows.out_of_sample.to_utc,
    execution: { latency_ms: execution.latency_ms, cost_scale: execution.cost_scale },
    versions: { ...versions },
  };
}

/**
 * El trabajo del hijo, con la identidad de su backtest, o `null` si los datasets publicados y
 * verificados todavía no cubren la ventana, del arranque de sus indicadores a su fin
 * (`selectOutOfSampleDatasets`).
 */
export function prepareOutOfSample(
  ready: OutOfSampleReady,
  datasets: readonly ResearchStoredDataset[],
): { readonly job: OutOfSampleJob; readonly backtestId: string } | null {
  const { windows } = ready.preRegistration;
  const selection = selectOutOfSampleDatasets(
    ready.marketSequences,
    ready.definition.market.data === 'ticks' ? 'ticks' : 'candles',
    datasets,
    { from_utc: windows.out_of_sample_indicators_from_utc, to_utc: windows.out_of_sample.to_utc },
  );
  if (selection === null) {
    return null;
  }
  const spec = outOfSampleSpec(ready, selection.series);
  return {
    backtestId: deriveBacktestId(spec),
    job: {
      spec,
      definition: JSON.parse(canonicalJson(ready.definition)) as unknown,
      datasets: selection.datasets.map((dataset) => ({
        dataset_id: dataset.dataset_id,
        sequence: dataset.sequence,
        log_number: dataset.log,
        first_segment: dataset.first_segment,
        last_segment: dataset.last_segment,
        verified: dataset.verified,
        manifest: {
          manifest_key: dataset.manifest.manifest_key,
          manifest_document_sha256: dataset.manifest.manifest_document_sha256,
          manifest_object_bytes_sha256: dataset.manifest.manifest_object_bytes_sha256,
        },
      })),
      validation_trade_cents: [...ready.validationTradeCents],
    },
  };
}

/** Lo que entra en el informe, de lo registrado y de cómo terminó la prueba. */
export function evidenceInputOf(
  ready: OutOfSampleReady,
  composedAtUtc: string,
  outOfSample:
    | {
        readonly result: BacktestResult;
        readonly statistics: OutOfSampleStatistics;
      }
    | { readonly code: NotValidatedCode },
  others: readonly FrozenVersionInput[],
): EvidenceInput {
  return {
    composedAtUtc,
    preRegistration: ready.preRegistration,
    freeze: ready.freeze,
    train: ready.train,
    validation: ready.validation,
    variants: ready.variants,
    subwindows: ready.subwindows,
    outOfSample:
      'code' in outOfSample
        ? { code: outOfSample.code }
        : {
            window: {
              backtestId: outOfSample.result.backtest_id,
              logicalSha256: deriveBacktestResultLogicalSha256(outOfSample.result),
              metrics: metricsOf(outOfSample.result),
              assumptions: outOfSample.result.assumptions ?? [],
              dailySharpe: outOfSample.statistics.daily_sharpe,
            },
            statistics: outOfSample.statistics,
          },
    others,
  };
}

/** Si dos ventanas de validación se solapan: la familia de ADR-0025 §3. */
export function validationOverlaps(
  left: { readonly from_utc: string; readonly to_utc: string },
  right: { readonly from_utc: string; readonly to_utc: string },
): boolean {
  return left.from_utc < right.to_utc && right.from_utc < left.to_utc;
}
