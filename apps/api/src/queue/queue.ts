import {
  canonicalJson,
  deriveResearchSearchStatisticsId,
  researchSearchSummarySchema,
  type JsonValue,
  type ResearchSearchSummary,
} from '@buoh/contracts';
import type { Pool } from 'pg';

import { auditObjects } from '../accounts/audit-helpers.js';
import { insertAuditEvent } from '../audit.js';
import { StorageUnavailableError } from '../errors.js';
import { errorName, type ApiLog } from '../log.js';
import { withTransaction } from '../postgres/transaction.js';
import {
  replicaOutcomeSchema,
  type ReplicaBacktestOutput,
  type ReplicaJob,
} from '../research/replica.js';
import type { ReplicaPreparation } from '../research/replica-plan.js';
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
import type { ChildOutcome, RunningChild } from './child.js';
import {
  insertSearchStatistics,
  insertStatisticsAttempt,
  listPendingStatistics,
  type PendingStatisticsRow,
  type StatisticsOutcomeColumn,
} from './store.js';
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
 * hora de su resumen, y desde el PR 5a, detrás de ellos, la réplica y la revisión técnica de cada
 * versión congelada, por la hora de su congelación; las pruebas fuera de muestra llegan con el 5b.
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
  readonly schedule: (run: () => void, ms: number) => () => void;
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

  /**
   * El siguiente trabajo que se puede correr ahora; `false` si no hay ninguno. Primero los
   * estadísticos y después las réplicas (ADR-0025 §10). Un trabajo que no se puede leer o guardar
   * queda en `skipped` hasta la vuelta siguiente, para que no detenga la cola.
   */
  const runNext = async (skipped: Set<string>): Promise<boolean> =>
    (await runNextStatistics(skipped)) || (await runNextReview(skipped));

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
