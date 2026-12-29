import {
  backtestResultSchema,
  backtestSpecSchema,
  canonicalJson,
  sha256HexSchema,
  type BacktestResult,
} from '@buoh/contracts';
import { z } from 'zod';

/**
 * La réplica de una versión congelada en el proceso hijo de la API (ADR-0025 §6 y §10; ADR-0024 §9;
 * PR 5a de ADR-0025 §15): lo que recibe el hijo por IPC y lo que devuelve. Lo corre
 * `replica-run.ts`, solo en el hijo, así que este módulo no carga `@buoh/backtest/ejecutar` en el
 * proceso de la API. El padre le da los datasets de la serie, que lee con `buoh_api_lectura`, y los
 * `BacktestSpec`, que lee de `permanente/`; el hijo, el lector de `buoh-captura`, con el token `api`.
 */

/** Las variables del entorno del hijo de la réplica: el token `api` y dónde está `buoh-captura`. */
export const REPLICA_CHILD_VARIABLES = {
  endpoint: 'BUOH_HIJO_S3_ENDPOINT',
  region: 'BUOH_HIJO_S3_REGION',
  bucket: 'BUOH_HIJO_S3_BUCKET',
  accessKeyId: 'BUOH_HIJO_S3_ACCESS_KEY_ID',
  secretAccessKey: 'BUOH_HIJO_S3_SECRET_ACCESS_KEY',
} as const;

/** Como mucho, los backtests de una réplica: el entrenamiento, la validación y sus 4 variantes. */
export const REPLICA_BACKTESTS_MAX = 6;
/** Como mucho, los datasets de un grupo: los del conjunto de una búsqueda (ADR-0023 §5). */
const REPLICA_DATASETS_MAX = 10_000;

/** Un dataset de la serie, con su lugar en `dataset_log_ranges` y su manifiesto. */
export const seriesDatasetSchema = z.strictObject({
  dataset_id: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
  sequence: z.string().min(1).max(64),
  log_number: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  first_segment: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  last_segment: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  verified: z.boolean(),
  manifest: z.strictObject({
    manifest_key: z.string().min(1).max(512),
    manifest_document_sha256: sha256HexSchema,
    manifest_object_bytes_sha256: sha256HexSchema,
  }),
});

/**
 * El trabajo del hijo: los backtests de la réplica, en grupos de la misma serie, cada uno con los
 * datasets de su serie y, de cada backtest, su `BacktestSpec`, la definición que nombra y si
 * devuelve el resultado de cada operación (`trades`, solo en la validación; PR 5b de ADR-0025).
 */
export const replicaJobSchema = z.strictObject({
  groups: z
    .array(
      z.strictObject({
        datasets: z.array(seriesDatasetSchema).min(1).max(REPLICA_DATASETS_MAX),
        backtests: z
          .array(
            z.strictObject({
              spec: backtestSpecSchema,
              definition: z.unknown(),
              trades: z.boolean(),
            }),
          )
          .min(1)
          .max(REPLICA_BACKTESTS_MAX),
      }),
    )
    .min(1)
    .max(REPLICA_BACKTESTS_MAX),
});

export type ReplicaJob = z.infer<typeof replicaJobSchema>;

export const safeCents = z
  .number()
  .int()
  .min(-Number.MAX_SAFE_INTEGER)
  .max(Number.MAX_SAFE_INTEGER);
export const safeMs = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** Los resultados diarios y por tramo de una ventana (`DailyResults`), para los filtros. */
export const dailySchema = z.strictObject({
  daily_cents: z.array(safeCents).max(100_000),
  schedule_days: z.number().int().min(0).max(100_000),
  trades: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  subwindows: z
    .array(z.strictObject({ from_ms: safeMs, to_ms: safeMs, net_result_cents: safeCents }))
    .length(3)
    .nullable(),
});

/** Como mucho, las operaciones de un backtest (`BACKTEST_MAX_ROWS`). */
export const TRADES_MAX = 1_000_000;

/**
 * Lo que devuelve el hijo: de cada backtest, en el orden del trabajo, su `BacktestResult`, sus
 * resultados diarios y las horas en que la estrategia podía decidir, en milisegundos
 * (`decidable_ms`, PR 7b de ADR-0026 §13), si terminó, y, si el trabajo los pidió y terminó, el
 * resultado en centavos de cada operación, en su orden; o `storage_unavailable` si R2 no respondió,
 * que se repite.
 */
export const replicaOutcomeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('completed'),
    backtests: z
      .array(
        z.strictObject({
          result: backtestResultSchema,
          daily: dailySchema.nullable(),
          decidable_ms: safeMs.nullable(),
          trade_cents: z.array(safeCents).max(TRADES_MAX).nullable(),
        }),
      )
      .min(1)
      .max(REPLICA_BACKTESTS_MAX),
  }),
  z.strictObject({ kind: z.literal('storage_unavailable') }),
]);

export type ReplicaOutcome = z.infer<typeof replicaOutcomeSchema>;
export type ReplicaBacktestOutput = Extract<
  ReplicaOutcome,
  { kind: 'completed' }
>['backtests'][number];

/** El JCS de un `BacktestResult`, como lo escribe `apps/backtest` (`resultManifestBytes`). */
export function resultJcs(result: BacktestResult): string {
  return canonicalJson(result);
}
