import {
  backtestResultSchema,
  canonicalJson,
  deriveBacktestResultLogicalSha256,
  deriveResearchSearchStatisticsId,
  researchSearchSummarySchema,
  sha256Hex,
  strategyDefinitionSchema,
  type BacktestResult,
  type JsonValue,
  type NotValidatedCode,
  type ResearchSearchSummary,
} from '@buoh/contracts';
import type { Pool } from 'pg';

import { auditObjects } from '../accounts/audit-helpers.js';
import { insertAuditEvent } from '../audit.js';
import { StorageUnavailableError } from '../errors.js';
import { errorName, type ApiLog } from '../log.js';
import { withTransaction } from '../postgres/transaction.js';
import type { ResearchStoredDataset } from '../research/datasets.js';
import {
  driftBasisSchema,
  driftDay,
  driftOutcomeSchema,
  validationJob,
  type DriftBasis,
  type DriftBasisFailure,
  type DriftJob,
  type DriftStatistics,
} from '../research/drift.js';
import { composeEvidenceReport, type OutOfSampleStatistics } from '../research/evidence.js';
import {
  OUT_OF_SAMPLE_PARTS_MAX_BYTES,
  outOfSampleOutcomeSchema,
  type OutOfSampleJob,
} from '../research/oos.js';
import {
  checkOutOfSampleInput,
  evidenceInputOf,
  OUT_OF_SAMPLE_DATA_WAIT_MS,
  prepareOutOfSample,
  type OutOfSampleReady,
} from '../research/oos-plan.js';
import {
  replicaOutcomeSchema,
  type ReplicaBacktestOutput,
  type ReplicaJob,
} from '../research/replica.js';
import type { ReplicaPreparation } from '../research/replica-plan.js';
import { positionCentsOf } from '../research/result-parts.js';
import {
  checkRegistered,
  deriveReplicaId,
  failedReview,
  preReplicaReview,
  reviewOf,
  type ReviewOutcome,
  type ReviewReady,
  type ReviewRepetition,
} from '../research/review.js';
import {
  sameStatistics,
  statisticsJobOf,
  statisticsOutcomeSchema,
  summaryStatistics,
  type ResearchFamilyFailure,
  type SearchStatistics,
  type StatisticsJob,
} from '../research/statistics.js';
import type { DriftSample } from '../signals/reader.js';
import type { ChildOutcome, RunningChild } from './child.js';
import {
  insertDriftAttempt,
  insertDriftBasis,
  insertDriftTest,
  listDriftVersions,
  readOutOfSampleParts,
  readOutOfSampleWindow,
  type DriftVersionRow,
} from './drift-store.js';
import {
  insertSearchStatistics,
  insertStatisticsAttempt,
  listPendingStatistics,
  type PendingStatisticsRow,
  type StatisticsOutcomeColumn,
} from './store.js';
import {
  insertOutOfSample,
  insertOutOfSampleAttempt,
  listPendingOutOfSample,
  listSymbolFreezes,
  readOutOfSampleInput,
  type PendingOutOfSampleRow,
} from './oos-store.js';
import {
  insertReplicaAttempt,
  insertReview,
  listPendingReviews,
  readReviewInput,
  type PendingReviewRow,
} from './review-store.js';

/**
 * La cola del proceso hijo de la API (ADR-0019 §12; ADR-0025 §10): corre de uno en uno, en el
 * hijo, los trabajos registrados en PostgreSQL que no tienen resultado, así que un despliegue no la
 * pierde. Desde el PR 4a de ADR-0025 tiene los estadísticos de cada búsqueda con resumen, por la
 * hora de su resumen; desde el PR 5a, detrás de ellos, la réplica y la revisión técnica de cada
 * versión congelada, por la hora de su congelación; y desde el 5b, detrás de las réplicas, la prueba
 * fuera de muestra de cada versión que pasó su revisión, también por la hora de su congelación,
 * cuando su ventana terminó y los datasets publicados y verificados la cubren, con su informe.
 *
 * Un corte (`interrupted`: un despliegue, un reinicio o una señal), un hijo que termina sin un
 * mensaje válido (`crashed`) o R2 sin responder (`storage_unavailable`) no dejan resultado: el
 * intento queda sin él y el trabajo se repite. Tras tres intentos así, espera 24 horas desde el
 * tercero y lo intenta otras tres; si el sexto tampoco termina, el trabajo falla con
 * `interrupted`. Un fallo que saldría igual cada vez (`out_of_memory`, `timeout` o
 * `part_integrity_failed`) no se repite: deja el trabajo como fallido, con su código, y la cola
 * sigue.
 */

/** Cada cuánto mira la cola si hay trabajo, además de cuando se le avisa. */
export const QUEUE_INTERVAL_MS = 60_000;
/**
 * Cada cuánto mira, como mucho, si los datasets cubren la ventana de una prueba fuera de muestra:
 * leerlos todos cuesta a la base, y el que suele faltar, el de `lotes_horarios`, sale una vez por
 * semana (ADR-0021 §3).
 */
export const OOS_COVERAGE_INTERVAL_MS = 60 * 60 * 1000;
/** Los intentos seguidos antes de esperar, y la espera. */
export const QUEUE_ATTEMPTS_PER_ROUND = 3;
export const QUEUE_ROUNDS = 2;
export const QUEUE_ROUND_WAIT_MS = 24 * 60 * 60 * 1000;

export interface EvaluationQueue {
  /** Empieza a mirar cada `QUEUE_INTERVAL_MS`. */
  start(): void;
  /** Mira ya, si no está corriendo un trabajo: lo llama el registro de un resumen. */
  notify(): void;
  /** Para: corta el hijo en curso, sin guardar su resultado, y espera a que termine. */
  stop(): Promise<void>;
  /** Corre trabajos hasta que no quede ninguno que se pueda correr ahora; para las pruebas. */
  drain(): Promise<void>;
}

export interface EvaluationQueueDeps {
  /** El pool de la API, con `buoh_api`. */
  readonly pool: Pool;
  readonly clock: () => number;
  readonly newId: () => string;
  readonly log: ApiLog;
  /** Si la API tiene sus migraciones (`Readiness.isReady`). */
  readonly isReady: () => boolean;
  /**
   * Arranca el hijo de los estadísticos con un trabajo, o `null` sin el token `api-investigacion`:
   * entonces la cola no los calcula, y esperan.
   */
  readonly startStatistics: ((job: StatisticsJob) => RunningChild) | null;
  /**
   * Lo que usa la réplica, o `null` sin el token `api`, sin `buoh_api_lectura` o sin el token
   * `api-investigacion`: entonces la cola no corre ninguna, y esperan.
   */
  readonly reviews: ReviewQueueDeps | null;
  /**
   * Lo que usa la prueba fuera de muestra, o `null` sin el token `api` o sin `buoh_api_lectura`:
   * entonces la cola no corre ninguna, y esperan.
   */
  readonly outOfSample: OutOfSampleQueueDeps | null;
  /**
   * Lo que usa la prueba diaria de la deriva, o `null` sin `buoh_api_lectura`: entonces la cola no
   * corre ninguna. La base de cada versión usa además la réplica (`reviews`), y sin ella espera.
   */
  readonly drift: DriftQueueDeps | null;
  readonly schedule: (run: () => void, ms: number) => () => void;
}

/** Lo que usa la deriva de cada versión en `shadow` (ADR-0025 §9; ADR-0026 §7; PR 7b de su §13). */
export interface DriftQueueDeps {
  /** Lo que registró el motor de una versión hasta un corte, con `buoh_api_lectura` (`driftSample`). */
  readonly sample: (versionId: string, cutoffUtc: string) => Promise<DriftSample | null>;
  /** Arranca el hijo de la prueba diaria con su trabajo. */
  readonly start: (job: DriftJob) => RunningChild;
}

/** Lo que usa la prueba fuera de muestra de una versión revisada (ADR-0025 §7). */
export interface OutOfSampleQueueDeps {
  /** Los datasets publicados que puede usar el motor (`readResearchDatasets`). */
  readonly datasets: () => Promise<readonly ResearchStoredDataset[]>;
  /** Arranca el hijo de la prueba con su trabajo. */
  readonly start: (job: OutOfSampleJob) => RunningChild;
}

/** Lo que usa la réplica de una versión congelada (ADR-0025 §6). */
export interface ReviewQueueDeps {
  /** Lee lo que necesita el hijo (`prepareReplica`). */
  readonly prepare: (ready: ReviewReady) => Promise<ReplicaPreparation>;
  /** Arranca el hijo de la réplica con su trabajo. */
  readonly start: (job: ReplicaJob) => RunningChild;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** Un trabajo que espera las 24 horas tras sus tres primeros intentos cortados. */
function waiting(
  row: { readonly attempts: number; readonly thirdAttemptAtUtc: string | null },
  now: number,
): boolean {
  return (
    row.attempts >= QUEUE_ATTEMPTS_PER_ROUND &&
    row.attempts < QUEUE_ATTEMPTS_PER_ROUND * QUEUE_ROUNDS &&
    row.thirdAttemptAtUtc !== null &&
    now < Date.parse(row.thirdAttemptAtUtc) + QUEUE_ROUND_WAIT_MS
  );
}

/**
 * Lo que dejó el hijo de una réplica, ya comprobado: de cada backtest de su trabajo, en su orden, un
 * `BacktestResult` de ese backtest, de la API. Un mensaje que no lo cumple es `null`, como un hijo
 * que terminó sin un mensaje válido.
 */
function replicaOutputsOf(
  message: unknown,
  order: readonly string[],
): ReadonlyMap<string, ReplicaBacktestOutput> | 'storage_unavailable' | null {
  const parsed = replicaOutcomeSchema.safeParse(message);
  if (!parsed.success) {
    return null;
  }
  if (parsed.data.kind === 'storage_unavailable') {
    return 'storage_unavailable';
  }
  const { backtests } = parsed.data;
  if (
    backtests.length !== order.length ||
    backtests.some(
      (item, index) =>
        item.result.backtest_id !== order[index] || item.result.environment.runner !== 'api',
    )
  ) {
    return null;
  }
  return new Map(backtests.map((item) => [item.result.backtest_id, item]));
}

type Finished =
  | {
      readonly outcome: Exclude<StatisticsOutcomeColumn, 'failed'>;
      readonly statistics: SearchStatistics;
    }
  | { readonly outcome: 'failed'; readonly code: ResearchFamilyFailure };

/** Lo que deja un hijo: un resultado que se guarda, o un intento que se repite, con su motivo. */
function finishedOf(
  outcome: ChildOutcome,
  summary: ResearchSearchSummary,
): Finished | { readonly retry: 'crashed' | 'interrupted' | 'storage_unavailable' } {
  switch (outcome.kind) {
    case 'out_of_memory':
    case 'timeout':
      return { outcome: 'failed', code: outcome.kind };
    case 'interrupted':
    case 'crashed':
      return { retry: outcome.kind };
    case 'message':
      break;
  }
  const parsed = statisticsOutcomeSchema.safeParse(outcome.message);
  if (!parsed.success) {
    return { retry: 'crashed' };
  }
  const claimed = summaryStatistics(summary);
  switch (parsed.data.kind) {
    case 'storage_unavailable':
      return { retry: 'storage_unavailable' };
    case 'part_integrity_failed':
      return { outcome: 'failed', code: 'part_integrity_failed' };
    case 'lists_missing':
      return { outcome: 'asserted', statistics: claimed };
    case 'computed': {
      const series = parsed.data.series;
      if (
        series.length !== claimed.series.length ||
        series.some((item, index) => {
          const own = claimed.series[index];
          return item.role !== own?.role || item.symbol !== own.symbol;
        })
      ) {
        return { retry: 'crashed' };
      }
      const statistics = { search_id: summary.search_id, series };
      return {
        outcome: sameStatistics(statistics, claimed) ? 'consistent' : 'inconsistent',
        statistics,
      };
    }
  }
}

export function createEvaluationQueue(deps: EvaluationQueueDeps): EvaluationQueue {
  let stopped = false;
  /** Leída después de esperar: `stop()` puede llegar mientras tanto. */
  const isStopped = (): boolean => stopped;
  let started = false;
  let cancelTimer = (): void => undefined;
  let current: RunningChild | null = null;
  let draining: Promise<void> | null = null;
  /** Cuántas veces se pidió mirar: una petición durante una vuelta pide otra. */
  let requests = 0;

  /** Guarda el resultado y, salvo `asserted`, su entrada `research_family_computed`. */
  const store = async (row: PendingStatisticsRow, finished: Finished): Promise<void> => {
    const nowUtc = iso(deps.clock());
    const statisticsJcs = finished.outcome === 'failed' ? null : canonicalJson(finished.statistics);
    const statisticsId =
      finished.outcome === 'failed' ? null : deriveResearchSearchStatisticsId(finished.statistics);
    await withTransaction(deps.pool, async (client) => {
      const inserted = await insertSearchStatistics(client, {
        accountId: row.accountId,
        searchId: row.searchId,
        outcome: finished.outcome,
        code: finished.outcome === 'failed' ? finished.code : null,
        statisticsId,
        statisticsJcs,
        computedAtUtc: nowUtc,
      });
      if (!inserted || finished.outcome === 'asserted') {
        return;
      }
      await insertAuditEvent(client, {
        schema_version: '1.3.0',
        audit_event_id: deps.newId(),
        occurred_at_utc: nowUtc,
        account_id: row.accountId,
        actor: 'system',
        action: 'research_family_computed',
        reason: finished.outcome,
        code: finished.outcome === 'failed' ? finished.code : null,
        objects: auditObjects(
          { kind: 'account', id: row.accountId },
          { kind: 'research_search', id: row.searchId },
          ...(statisticsId === null
            ? []
            : [{ kind: 'research_search_statistics' as const, id: statisticsId }]),
        ),
        request_id: null,
      });
    });
  };

  const runStatistics = async (
    row: PendingStatisticsRow,
    startStatistics: (job: StatisticsJob) => RunningChild,
  ): Promise<void> => {
    const startedAt = deps.clock();
    await insertStatisticsAttempt(deps.pool, {
      attemptId: deps.newId(),
      accountId: row.accountId,
      searchId: row.searchId,
      startedAtUtc: iso(startedAt),
    });
    // Después del intento: un resumen guardado que ya no cumple su contrato cuenta como un corte, y
    // tras sus seis intentos termina como fallido, en lugar de esperar para siempre.
    const summary = researchSearchSummarySchema.parse(JSON.parse(row.summaryJcs));
    // Parada mientras se guardaba el intento: no arranca el hijo, y el intento cuenta como cortado.
    if (isStopped()) {
      return;
    }
    const child = startStatistics(statisticsJobOf(summary));
    current = child;
    let outcome: ChildOutcome;
    try {
      outcome = await child.result;
    } finally {
      current = null;
    }
    const finished = stopped ? { retry: 'interrupted' as const } : finishedOf(outcome, summary);
    const durationMs = deps.clock() - startedAt;
    if ('retry' in finished) {
      deps.log({
        event: 'api_queue_job',
        job: 'statistics',
        outcome: 'retry',
        code: finished.retry,
        duration_ms: durationMs,
      });
      return;
    }
    await store(row, finished);
    deps.log({
      event: 'api_queue_job',
      job: 'statistics',
      outcome: finished.outcome,
      code: finished.outcome === 'failed' ? finished.code : null,
      duration_ms: durationMs,
    });
  };

  /** Guarda la revisión técnica de una versión con su entrada `strategy_reviewed` (ADR-0025 §12). */
  const storeReview = async (row: PendingReviewRow, review: ReviewOutcome): Promise<void> => {
    const nowUtc = iso(deps.clock());
    const replicaId = review.replica === null ? null : deriveReplicaId(review.replica);
    await withTransaction(deps.pool, async (client) => {
      await insertReview(client, {
        accountId: row.accountId,
        versionId: row.versionId,
        outcome: review,
        replicaId,
        replicaJcs:
          review.replica === null ? null : canonicalJson(review.replica as unknown as JsonValue),
        lifecycleEventId: deps.newId(),
        audit: {
          schema_version: '1.3.0',
          audit_event_id: deps.newId(),
          occurred_at_utc: nowUtc,
          account_id: row.accountId,
          actor: 'system',
          action: 'strategy_reviewed',
          reason: review.outcome,
          code: review.code,
          objects: auditObjects(
            { kind: 'account', id: row.accountId },
            { kind: 'strategy_pre_registration', id: row.preRegistrationId },
            ...(replicaId === null ? [] : [{ kind: 'strategy_replica' as const, id: replicaId }]),
            { kind: 'strategy_version', id: row.versionId },
          ),
          request_id: null,
        },
      });
    });
  };

  const logReview = (
    outcome: 'passed' | 'failed' | 'retry',
    code: string | null,
    startedAt: number,
  ): void => {
    deps.log({
      event: 'api_queue_job',
      job: 'review',
      outcome,
      code,
      duration_ms: deps.clock() - startedAt,
    });
  };

  /**
   * Lo registrado de la versión, con lo que se comprueba antes de la réplica: la revisión ya hecha
   * si falla ahí, o la versión lista, con sus repeticiones.
   */
  const reviewInputOf = async (
    row: PendingReviewRow,
  ): Promise<
    | { readonly review: ReviewOutcome }
    | {
        readonly ready: ReviewReady;
        readonly repetitions: ReadonlyMap<string, ReviewRepetition>;
      }
  > => {
    const read = await readReviewInput(deps.pool, row.accountId, row.versionId);
    if (read === null) {
      throw new TypeError('La congelación de la revisión no está.');
    }
    const ready = checkRegistered(read.input);
    if ('failed' in ready) {
      return { review: preReplicaReview(ready.failed) };
    }
    return { ready, repetitions: read.repetitions };
  };

  /**
   * La réplica y la revisión técnica de una versión (ADR-0025 §6): guarda su intento, comprueba lo
   * registrado, prepara el trabajo, corre el hijo y guarda lo que sale. Un corte, un hijo sin un
   * mensaje válido o R2 sin responder no dejan revisión, y se repiten; la memoria y el plazo del
   * hijo, y lo que falta para lanzarlo, la dejan fallida con su código.
   */
  const runReview = async (row: PendingReviewRow, reviews: ReviewQueueDeps): Promise<void> => {
    const startedAt = deps.clock();
    await insertReplicaAttempt(deps.pool, {
      attemptId: deps.newId(),
      accountId: row.accountId,
      versionId: row.versionId,
      startedAtUtc: iso(startedAt),
    });
    if (isStopped()) {
      return;
    }
    const checked = await reviewInputOf(row);
    if ('review' in checked) {
      await storeReview(row, checked.review);
      logReview('failed', checked.review.code, startedAt);
      return;
    }
    const { ready, repetitions } = checked;
    let preparation: ReplicaPreparation;
    try {
      preparation = await reviews.prepare(ready);
    } catch (error) {
      if (error instanceof StorageUnavailableError) {
        logReview('retry', 'storage_unavailable', startedAt);
        return;
      }
      throw error;
    }
    if (preparation.kind === 'failed') {
      const review = failedReview(ready, repetitions, preparation.code);
      await storeReview(row, review);
      logReview('failed', review.code, startedAt);
      return;
    }
    if (isStopped()) {
      return;
    }
    const child = reviews.start(preparation.job);
    current = child;
    let outcome: ChildOutcome;
    try {
      outcome = await child.result;
    } finally {
      current = null;
    }
    if (stopped || outcome.kind === 'interrupted' || outcome.kind === 'crashed') {
      logReview('retry', stopped ? 'interrupted' : outcome.kind, startedAt);
      return;
    }
    if (outcome.kind === 'out_of_memory' || outcome.kind === 'timeout') {
      const review = failedReview(ready, repetitions, outcome.kind);
      await storeReview(row, review);
      logReview('failed', review.code, startedAt);
      return;
    }
    const outputs = replicaOutputsOf(outcome.message, preparation.order);
    if (outputs === null || outputs === 'storage_unavailable') {
      logReview('retry', outputs ?? 'crashed', startedAt);
      return;
    }
    const review = reviewOf(ready, repetitions, outputs);
    await storeReview(row, review);
    logReview(review.outcome, review.code, startedAt);
  };

  /** Tras seis intentos sin terminar, la revisión falla con `interrupted`. */
  const exhaustReview = async (row: PendingReviewRow): Promise<void> => {
    const checked = await reviewInputOf(row);
    const review =
      'review' in checked
        ? checked.review
        : failedReview(checked.ready, checked.repetitions, 'interrupted');
    await storeReview(row, review);
    logReview('failed', review.code, deps.clock());
  };

  const logOutOfSample = (
    outcome: 'passed' | 'failed' | 'not_validated' | 'demonstration' | 'retry',
    code: string | null,
    startedAt: number,
  ): void => {
    deps.log({
      event: 'api_queue_job',
      job: 'oos',
      outcome,
      code,
      duration_ms: deps.clock() - startedAt,
    });
  };

  /** Cuándo vuelve a mirar si los datasets cubren la ventana de cada versión. */
  const coverageChecks = new Map<string, number>();

  /**
   * Guarda la prueba fuera de muestra de una versión, con su informe y su entrada
   * `oos_test_completed` (ADR-0025 §11 y §12): con su resultado, sus partes y lo que calculó el
   * hijo; o sin él, «no validada» con su código.
   */
  const storeOutOfSample = async (
    row: PendingOutOfSampleRow,
    ready: OutOfSampleReady,
    finished:
      | {
          readonly result: BacktestResult;
          readonly resultJcs: string;
          readonly statistics: OutOfSampleStatistics;
          readonly parts: readonly { readonly objectSha256: string; readonly bytes: Uint8Array }[];
          /** Las horas de su ventana en que podía decidir, para la base de la deriva. */
          readonly decidableMs: number;
        }
      | { readonly code: NotValidatedCode },
    startedAt: number,
  ): Promise<void> => {
    const nowUtc = iso(deps.clock());
    const others = await listSymbolFreezes(deps.pool, {
      accountId: row.accountId,
      symbol: ready.preRegistration.universe.symbol,
      versionId: row.versionId,
      data: ready.preRegistration.universe.data,
      validation: ready.preRegistration.windows.validation,
    });
    const { report, jcs, reportId } = composeEvidenceReport(
      evidenceInputOf(
        ready,
        nowUtc,
        'code' in finished
          ? { code: finished.code }
          : { result: finished.result, statistics: finished.statistics },
        others,
      ),
    );
    const resultSha256 = 'code' in finished ? null : sha256Hex(finished.resultJcs);
    await withTransaction(deps.pool, async (client) => {
      await insertOutOfSample(client, {
        accountId: row.accountId,
        versionId: row.versionId,
        outcome: report.outcome,
        code: report.code,
        resultSha256,
        resultJcs: 'code' in finished ? null : finished.resultJcs,
        reportId,
        reportJcs: jcs,
        parts: 'code' in finished ? [] : finished.parts,
        decidableMs: 'code' in finished ? null : finished.decidableMs,
        audit: {
          schema_version: '1.3.0',
          audit_event_id: deps.newId(),
          occurred_at_utc: nowUtc,
          account_id: row.accountId,
          actor: 'system',
          action: 'oos_test_completed',
          reason: report.outcome,
          code: report.code,
          objects: auditObjects(
            { kind: 'account', id: row.accountId },
            ...(resultSha256 === null
              ? []
              : [{ kind: 'strategy_oos_result' as const, id: `sha256:${resultSha256}` }]),
            { kind: 'strategy_version', id: row.versionId },
          ),
          request_id: null,
        },
      });
    });
    logOutOfSample(report.outcome, report.code, startedAt);
  };

  /**
   * Lo que dejó el hijo de la prueba, ya comprobado: el resultado de su backtest, de la API, con sus
   * partes, que son las que cita, y lo que calculó con sus operaciones, una por cada una; o su código
   * si el backtest falló o sus partes pasan de 8 MiB (`result_too_large`). `null` si el mensaje no lo
   * cumple, como un hijo que terminó sin un mensaje válido; `storage_unavailable` si R2 no respondió.
   */
  const outOfSampleOf = (
    message: unknown,
    backtestId: string,
  ): Parameters<typeof storeOutOfSample>[2] | 'storage_unavailable' | null => {
    const parsed = outOfSampleOutcomeSchema.safeParse(message);
    if (!parsed.success) {
      return null;
    }
    if (parsed.data.kind === 'storage_unavailable') {
      return 'storage_unavailable';
    }
    const { result, parts, statistics, decidable_ms: decidableMs } = parsed.data;
    if (result.backtest_id !== backtestId || result.environment.runner !== 'api') {
      return null;
    }
    if (result.status === 'failed') {
      return { code: (result.error_code ?? 'interrupted') as NotValidatedCode };
    }
    if (parsed.data.parts_too_large) {
      return { code: 'result_too_large' };
    }
    const objects = new Map(
      parts.map((part) => [part.object_sha256, Buffer.from(part.base64, 'base64')]),
    );
    const cited = new Set(result.parts.map((part) => part.object_sha256));
    let bytes = 0;
    for (const part of result.parts) {
      const object = objects.get(part.object_sha256);
      if (object?.byteLength !== part.object_bytes || sha256Hex(object) !== part.object_sha256) {
        return null;
      }
      bytes += object.byteLength;
    }
    if (
      statistics === null ||
      decidableMs === null ||
      objects.size !== cited.size ||
      statistics.betting.trades !== result.metrics?.trade_count ||
      bytes > OUT_OF_SAMPLE_PARTS_MAX_BYTES
    ) {
      return null;
    }
    return {
      result,
      resultJcs: canonicalJson(result),
      statistics,
      parts: [...objects].map(([objectSha256, object]) => ({ objectSha256, bytes: object })),
      decidableMs,
    };
  };

  /**
   * La prueba fuera de muestra de una versión revisada cuya ventana terminó (ADR-0025 §7):
   * comprueba lo registrado y, como mucho una vez por hora, si los datasets publicados y
   * verificados cubren la ventana; si no la cubren 7 días después de su fin, termina con
   * `data_unavailable`. Si la cubren, guarda su intento, corre el hijo y guarda lo que sale. Un corte,
   * un hijo sin un mensaje válido o R2 sin responder no dejan resultado, y se repiten; la memoria y el
   * plazo del hijo, un backtest fallido y unas partes de más de 8 MiB la terminan con su código.
   * `false` si todavía no se puede correr.
   */
  const runOutOfSample = async (
    row: PendingOutOfSampleRow,
    oos: OutOfSampleQueueDeps,
    key: string,
  ): Promise<boolean> => {
    const startedAt = deps.clock();
    // La espera de cada hora, antes de leer lo registrado: el fin de la ventana es el de su fila.
    const deadline = Date.parse(row.outOfSampleToUtc) + OUT_OF_SAMPLE_DATA_WAIT_MS;
    if (startedAt < deadline && startedAt < (coverageChecks.get(key) ?? 0)) {
      return false;
    }
    const input = await readOutOfSampleInput(deps.pool, row.accountId, row.versionId);
    if (input === null) {
      throw new TypeError('La revisión de la prueba no está.');
    }
    const ready = checkOutOfSampleInput(input);
    const prepared = prepareOutOfSample(ready, await oos.datasets());
    if (prepared === null) {
      if (startedAt >= deadline) {
        coverageChecks.delete(key);
        await storeOutOfSample(row, ready, { code: 'data_unavailable' }, startedAt);
        return true;
      }
      coverageChecks.set(key, startedAt + OOS_COVERAGE_INTERVAL_MS);
      return false;
    }
    coverageChecks.delete(key);
    await insertOutOfSampleAttempt(deps.pool, {
      attemptId: deps.newId(),
      accountId: row.accountId,
      versionId: row.versionId,
      startedAtUtc: iso(startedAt),
    });
    if (isStopped()) {
      return true;
    }
    const child = oos.start(prepared.job);
    current = child;
    let outcome: ChildOutcome;
    try {
      outcome = await child.result;
    } finally {
      current = null;
    }
    if (stopped || outcome.kind === 'interrupted' || outcome.kind === 'crashed') {
      logOutOfSample('retry', stopped ? 'interrupted' : outcome.kind, startedAt);
      return true;
    }
    if (outcome.kind === 'out_of_memory' || outcome.kind === 'timeout') {
      await storeOutOfSample(row, ready, { code: outcome.kind }, startedAt);
      return true;
    }
    const finished = outOfSampleOf(outcome.message, prepared.backtestId);
    if (finished === null || finished === 'storage_unavailable') {
      logOutOfSample('retry', finished ?? 'crashed', startedAt);
      return true;
    }
    await storeOutOfSample(row, ready, finished, startedAt);
    return true;
  };

  const logDrift = (
    job: 'drift_basis' | 'drift',
    outcome: string,
    code: string | null,
    startedAt: number,
    paused?: boolean,
  ): void => {
    const durationMs = deps.clock() - startedAt;
    if (job === 'drift_basis') {
      deps.log({
        event: 'api_queue_job',
        job,
        outcome: outcome as 'computed' | 'failed' | 'retry',
        code,
        duration_ms: durationMs,
      });
      return;
    }
    deps.log({
      event: 'api_queue_job',
      job,
      outcome: outcome as 'no_drift' | 'drift' | 'failed' | 'retry',
      code,
      ...(paused === undefined ? {} : { paused }),
      duration_ms: durationMs,
    });
  };

  /** Guarda la base de la deriva de una versión: calculada, o fallida con su código. */
  const storeBasis = async (
    row: DriftVersionRow,
    basis: { readonly basis: DriftBasis } | { readonly code: DriftBasisFailure },
    startedAt: number,
  ): Promise<void> => {
    await withTransaction(deps.pool, async (client) => {
      await insertDriftBasis(client, {
        accountId: row.accountId,
        versionId: row.versionId,
        outcome: 'basis' in basis ? 'computed' : 'failed',
        code: 'basis' in basis ? null : basis.code,
        basisJcs: 'basis' in basis ? canonicalJson(basis.basis) : null,
        computedAtUtc: iso(deps.clock()),
      });
    });
    logDrift(
      'drift_basis',
      'basis' in basis ? 'computed' : 'failed',
      'basis' in basis ? null : basis.code,
      startedAt,
    );
  };

  /**
   * La base de la deriva de una versión en `shadow` (precisión del PR 7b de ADR-0026 §13), una vez:
   * de la versión congelada de la que viene, las operaciones y el resultado de cada una de su
   * validación, de su réplica, y de su prueba fuera de muestra, de sus partes, con las horas de esa
   * ventana en que podía decidir, que guardó la prueba; y las de su validación, que da su backtest
   * repetido en el hijo de la réplica, que tiene que salir con el hash lógico de la réplica. Un corte,
   * un hijo sin un mensaje válido o R2 sin responder no dejan base, y se repiten; lo demás la deja
   * fallida con su código.
   */
  const runBasis = async (row: DriftVersionRow, reviews: ReviewQueueDeps): Promise<void> => {
    const startedAt = deps.clock();
    await insertDriftAttempt(deps.pool, {
      attemptId: deps.newId(),
      accountId: row.accountId,
      versionId: row.versionId,
      kind: 'basis',
      testDate: null,
      startedAtUtc: iso(startedAt),
    });
    if (isStopped()) {
      return;
    }
    const input = await readOutOfSampleInput(deps.pool, row.accountId, row.frozenVersionId);
    if (input === null) {
      throw new TypeError('La versión congelada de la versión en shadow no tiene su revisión.');
    }
    const ready = checkOutOfSampleInput(input);
    const window = await readOutOfSampleWindow(deps.pool, row.accountId, row.frozenVersionId);
    if (window?.decidableMs == null) {
      await storeBasis(row, { code: 'out_of_sample_unavailable' }, startedAt);
      return;
    }
    const oosResult = backtestResultSchema.parse(JSON.parse(window.resultJcs));
    const positions = oosResult.parts
      .filter((part) => part.part_class === 'positions')
      .map((part) => part.object_sha256);
    const oosCents = positionCentsOf(
      oosResult,
      await readOutOfSampleParts(deps.pool, row.accountId, row.frozenVersionId, positions),
    );
    let preparation: ReplicaPreparation;
    try {
      preparation = await reviews.prepare(ready);
    } catch (error) {
      if (error instanceof StorageUnavailableError) {
        logDrift('drift_basis', 'retry', 'storage_unavailable', startedAt);
        return;
      }
      throw error;
    }
    if (preparation.kind === 'failed') {
      await storeBasis(row, { code: preparation.code }, startedAt);
      return;
    }
    const job = validationJob(preparation.job, ready.validation.backtestId);
    if (job === null) {
      throw new TypeError('La réplica de la versión congelada no tiene su validación.');
    }
    if (isStopped()) {
      return;
    }
    const child = reviews.start(job);
    current = child;
    let outcome: ChildOutcome;
    try {
      outcome = await child.result;
    } finally {
      current = null;
    }
    if (stopped || outcome.kind === 'interrupted' || outcome.kind === 'crashed') {
      logDrift('drift_basis', 'retry', stopped ? 'interrupted' : outcome.kind, startedAt);
      return;
    }
    if (outcome.kind === 'out_of_memory' || outcome.kind === 'timeout') {
      await storeBasis(row, { code: outcome.kind }, startedAt);
      return;
    }
    const outputs = replicaOutputsOf(outcome.message, [ready.validation.backtestId]);
    if (outputs === null || outputs === 'storage_unavailable') {
      logDrift('drift_basis', 'retry', outputs ?? 'crashed', startedAt);
      return;
    }
    const output = outputs.get(ready.validation.backtestId);
    if (
      output?.result.status !== 'completed' ||
      output.decidable_ms === null ||
      deriveBacktestResultLogicalSha256(output.result) !== ready.validation.logicalSha256
    ) {
      await storeBasis(row, { code: 'basis_mismatch' }, startedAt);
      return;
    }
    await storeBasis(
      row,
      {
        basis: {
          schema_version: '1.0.0',
          version_id: row.versionId,
          frozen_version_id: row.frozenVersionId,
          validation: {
            backtest_id: ready.validation.backtestId,
            logical_sha256: ready.validation.logicalSha256,
            trades: ready.validationTradeCents.length,
            decidable_ms: output.decidable_ms,
          },
          out_of_sample: {
            backtest_id: oosResult.backtest_id,
            logical_sha256: deriveBacktestResultLogicalSha256(oosResult),
            trades: oosCents.length,
            decidable_ms: window.decidableMs,
          },
          trade_cents: [...ready.validationTradeCents, ...oosCents],
        },
      },
      startedAt,
    );
  };

  /** Guarda la prueba de un día de una versión y, con una deriva, la pausa. */
  const storeDriftTest = async (
    row: DriftVersionRow,
    testDate: string,
    finished:
      | { readonly statistics: DriftStatistics }
      | { readonly code: 'interrupted' | 'out_of_memory' | 'timeout' },
    startedAt: number,
  ): Promise<void> => {
    const nowUtc = iso(deps.clock());
    const reason = 'statistics' in finished ? finished.statistics.drift : null;
    const outcome = 'code' in finished ? 'failed' : reason === null ? 'no_drift' : 'drift';
    const stored = await withTransaction(deps.pool, (client) =>
      insertDriftTest(client, {
        accountId: row.accountId,
        versionId: row.versionId,
        testDate,
        outcome,
        reason,
        code: 'code' in finished ? finished.code : null,
        statisticsJcs:
          'statistics' in finished
            ? canonicalJson(finished.statistics as unknown as JsonValue)
            : null,
        completedAtUtc: nowUtc,
        pause:
          reason === null
            ? null
            : {
                lifecycleEventId: deps.newId(),
                audit: {
                  schema_version: '1.5.0',
                  audit_event_id: deps.newId(),
                  occurred_at_utc: nowUtc,
                  account_id: row.accountId,
                  actor: 'system',
                  action: 'strategy_drift_detected',
                  reason,
                  objects: auditObjects(
                    { kind: 'account', id: row.accountId },
                    { kind: 'strategy_version', id: row.versionId },
                  ),
                  request_id: null,
                },
              },
      }),
    );
    logDrift(
      'drift',
      outcome,
      'code' in finished ? finished.code : reason,
      startedAt,
      outcome === 'drift' ? stored.paused : undefined,
    );
  };

  /**
   * La prueba de un día de una versión en `shadow` (ADR-0025 §9; ADR-0026 §7; precisión del PR 7b
   * de su §13), con lo que registró el motor hasta las 00:00 UTC: solo cuando su cadena ya pasó ese
   * instante (`driftSample`), y entonces guarda su intento, corre el hijo y guarda lo que sale. Un
   * corte o un hijo sin un mensaje válido no dejan prueba, y se repiten, tres veces como mucho ese
   * día; la memoria y el plazo del hijo la dejan fallida con su código. `false` si todavía no se puede
   * correr.
   */
  const runDriftTest = async (
    row: DriftVersionRow,
    drift: DriftQueueDeps,
    day: { readonly testDate: string; readonly cutoffMs: number },
  ): Promise<boolean> => {
    const sample = await drift.sample(row.versionId, iso(day.cutoffMs));
    if (sample === null) {
      return false;
    }
    const startedAt = deps.clock();
    await insertDriftAttempt(deps.pool, {
      attemptId: deps.newId(),
      accountId: row.accountId,
      versionId: row.versionId,
      kind: 'test',
      testDate: day.testDate,
      startedAtUtc: iso(startedAt),
    });
    if (isStopped()) {
      return true;
    }
    const basis = driftBasisSchema.parse(JSON.parse(row.basisJcs ?? 'null'));
    const definition = strategyDefinitionSchema.parse(JSON.parse(row.definitionJcs));
    const child = drift.start({
      version_id: row.versionId,
      test_date: day.testDate,
      cutoff_ms: day.cutoffMs,
      activation_ms: sample.activationMs,
      resumed_ms: row.driftResumedAtUtc === null ? null : Date.parse(row.driftResumedAtUtc),
      entry: {
        hours_utc: definition.entry.hours_utc,
        weekdays_utc: definition.entry.weekdays_utc,
      },
      reference: {
        trades: basis.validation.trades + basis.out_of_sample.trades,
        decidable_ms: basis.validation.decidable_ms + basis.out_of_sample.decidable_ms,
        trade_cents: basis.trade_cents,
      },
      rows: [...sample.rows],
      trades: [...sample.trades],
    });
    current = child;
    let outcome: ChildOutcome;
    try {
      outcome = await child.result;
    } finally {
      current = null;
    }
    if (stopped || outcome.kind === 'interrupted' || outcome.kind === 'crashed') {
      logDrift('drift', 'retry', stopped ? 'interrupted' : outcome.kind, startedAt);
      return true;
    }
    if (outcome.kind === 'out_of_memory' || outcome.kind === 'timeout') {
      await storeDriftTest(row, day.testDate, { code: outcome.kind }, startedAt);
      return true;
    }
    const parsed = driftOutcomeSchema.safeParse(outcome.message);
    if (
      !parsed.success ||
      parsed.data.statistics.version_id !== row.versionId ||
      parsed.data.statistics.test_date !== day.testDate
    ) {
      logDrift('drift', 'retry', 'crashed', startedAt);
      return true;
    }
    await storeDriftTest(row, day.testDate, { statistics: parsed.data.statistics }, startedAt);
    return true;
  };

  /**
   * La siguiente base o prueba diaria de la deriva que se puede correr ahora, por la hora de la
   * aprobación de su versión; `false` si no hay ninguna. Una versión pide su base una vez, también en
   * pausa; y su prueba de cada día desde el siguiente al de su aprobación, mientras está `active`, con
   * su base calculada. Tras seis intentos cortados, la base falla con `interrupted`; tras tres el
   * mismo día, la prueba de ese día.
   */
  const runNextDrift = async (skipped: Set<string>): Promise<boolean> => {
    const drift = deps.drift;
    if (drift === null) {
      return false;
    }
    const now = deps.clock();
    const day = driftDay(now);
    for (const row of await listDriftVersions(deps.pool, day.testDate)) {
      const key = `drift ${row.accountId} ${row.versionId}`;
      if (skipped.has(key)) {
        continue;
      }
      try {
        if (row.basisOutcome === null) {
          const reviews = deps.reviews;
          if (
            reviews === null ||
            waiting(
              { attempts: row.basisAttempts, thirdAttemptAtUtc: row.basisThirdAttemptAtUtc },
              now,
            )
          ) {
            continue;
          }
          if (row.basisAttempts >= QUEUE_ATTEMPTS_PER_ROUND * QUEUE_ROUNDS) {
            await storeBasis(row, { code: 'interrupted' }, now);
          } else {
            await runBasis(row, reviews);
          }
          return true;
        }
        if (
          row.basisOutcome !== 'computed' ||
          row.state !== 'active' ||
          row.tested ||
          Date.parse(row.activatedAtUtc) >= day.cutoffMs
        ) {
          continue;
        }
        if (row.testAttempts >= QUEUE_ATTEMPTS_PER_ROUND) {
          await storeDriftTest(row, day.testDate, { code: 'interrupted' }, now);
          return true;
        }
        if (await runDriftTest(row, drift, day)) {
          return true;
        }
      } catch (error) {
        skipped.add(key);
        deps.log({ event: 'api_queue_failed', error: errorName(error) });
        return true;
      }
    }
    return false;
  };

  /**
   * El siguiente trabajo que se puede correr ahora; `false` si no hay ninguno. Primero los
   * estadísticos, después la deriva, que puede pausar una versión que ya está en `shadow` (precisión
   * de ADR-0026 §7 en ADR-0025 §10), después las réplicas y después las pruebas fuera de muestra
   * (ADR-0025 §10). Un trabajo que no se puede leer o guardar queda en `skipped` hasta la vuelta
   * siguiente, para que no detenga la cola.
   */
  const runNext = async (skipped: Set<string>): Promise<boolean> =>
    (await runNextStatistics(skipped)) ||
    (await runNextDrift(skipped)) ||
    (await runNextReview(skipped)) ||
    (await runNextOutOfSample(skipped));

  const runNextOutOfSample = async (skipped: Set<string>): Promise<boolean> => {
    const oos = deps.outOfSample;
    if (oos === null) {
      return false;
    }
    const now = deps.clock();
    for (const row of await listPendingOutOfSample(deps.pool)) {
      const key = `oos ${row.accountId} ${row.versionId}`;
      if (skipped.has(key) || waiting(row, now) || now < Date.parse(row.outOfSampleToUtc)) {
        continue;
      }
      try {
        if (row.attempts >= QUEUE_ATTEMPTS_PER_ROUND * QUEUE_ROUNDS) {
          const input = await readOutOfSampleInput(deps.pool, row.accountId, row.versionId);
          if (input === null) {
            throw new TypeError('La revisión de la prueba no está.');
          }
          await storeOutOfSample(row, checkOutOfSampleInput(input), { code: 'interrupted' }, now);
          return true;
        }
        if (await runOutOfSample(row, oos, key)) {
          return true;
        }
      } catch (error) {
        skipped.add(key);
        deps.log({ event: 'api_queue_failed', error: errorName(error) });
        return true;
      }
    }
    return false;
  };

  const runNextStatistics = async (skipped: Set<string>): Promise<boolean> => {
    const startStatistics = deps.startStatistics;
    if (startStatistics === null) {
      return false;
    }
    const now = deps.clock();
    for (const row of await listPendingStatistics(deps.pool)) {
      const key = `statistics ${row.accountId} ${row.searchId}`;
      if (skipped.has(key) || waiting(row, now)) {
        continue;
      }
      try {
        if (row.attempts >= QUEUE_ATTEMPTS_PER_ROUND * QUEUE_ROUNDS) {
          await store(row, { outcome: 'failed', code: 'interrupted' });
          deps.log({
            event: 'api_queue_job',
            job: 'statistics',
            outcome: 'failed',
            code: 'interrupted',
            duration_ms: 0,
          });
        } else {
          await runStatistics(row, startStatistics);
        }
      } catch (error) {
        skipped.add(key);
        deps.log({ event: 'api_queue_failed', error: errorName(error) });
      }
      return true;
    }
    return false;
  };

  const runNextReview = async (skipped: Set<string>): Promise<boolean> => {
    const reviews = deps.reviews;
    if (reviews === null) {
      return false;
    }
    const now = deps.clock();
    for (const row of await listPendingReviews(deps.pool)) {
      const key = `review ${row.accountId} ${row.versionId}`;
      if (skipped.has(key) || waiting(row, now)) {
        continue;
      }
      try {
        if (row.attempts >= QUEUE_ATTEMPTS_PER_ROUND * QUEUE_ROUNDS) {
          await exhaustReview(row);
        } else {
          await runReview(row, reviews);
        }
      } catch (error) {
        skipped.add(key);
        deps.log({ event: 'api_queue_failed', error: errorName(error) });
      }
      return true;
    }
    return false;
  };

  const drain = (): Promise<void> => {
    requests += 1;
    if (draining !== null) {
      return draining;
    }
    draining = (async () => {
      // Cede antes de mirar. Sin este `await`, una vuelta que no llega a ningún otro, como la del
      // arranque, con la API todavía sin sus migraciones comprobadas, correría entera dentro de la
      // llamada, y su `finally` quitaría `draining` antes de que la asignación lo pusiera: la
      // promesa ya resuelta se quedaría en `draining`, y cada vuelta siguiente la devolvería sin
      // mirar la cola.
      await Promise.resolve();
      try {
        const skipped = new Set<string>();
        let seen: number;
        do {
          seen = requests;
          while (!stopped && deps.isReady() && (await runNext(skipped))) {
            // Sigue con el siguiente: de uno en uno.
          }
        } while (requests !== seen && !stopped);
      } catch (error) {
        deps.log({ event: 'api_queue_failed', error: errorName(error) });
      } finally {
        draining = null;
      }
    })();
    return draining;
  };

  const tick = (): void => {
    if (stopped) {
      return;
    }
    void drain();
    cancelTimer = deps.schedule(tick, QUEUE_INTERVAL_MS);
  };

  return {
    start() {
      if (started || stopped) {
        return;
      }
      started = true;
      tick();
    },
    notify() {
      if (!stopped) {
        void drain();
      }
    },
    async stop() {
      stopped = true;
      cancelTimer();
      current?.stop();
      await draining;
    },
    drain,
  };
}
