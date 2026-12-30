import { backtestResultSchema, backtestSpecSchema, sha256HexSchema } from '@buoh/contracts';
import { z } from 'zod';

import { safeCents, safeMs, seriesDatasetSchema, TRADES_MAX } from './replica.js';

/**
 * La prueba fuera de muestra de una versión en el proceso hijo de la API (ADR-0025 §7 y §10;
 * ADR-0019 §12; PR 5b de ADR-0025 §15): lo que recibe el hijo por IPC y lo que devuelve. Lo corre
 * `oos-run.ts`, solo en el hijo, como la réplica. El padre le da el `BacktestSpec` de la ventana, la
 * definición, los datasets de su serie, que lee con `buoh_api_lectura`, y el resultado de cada
 * operación de la validación de la réplica, que remuestrea la comparación; el hijo recibe solo el
 * token `api`, con el que lee `buoh-captura`.
 */

/** Las partes de la prueba que guarda la API, en gzip: 8 MiB como mucho (ADR-0025 §10). */
export const OUT_OF_SAMPLE_PARTS_MAX_BYTES = 8 * 1024 * 1024;
/** Como mucho, los datasets de la serie (ADR-0023 §5). */
const DATASETS_MAX = 10_000;

/** El trabajo del hijo: un backtest, con su definición, su serie y las operaciones de la validación. */
export const outOfSampleJobSchema = z.strictObject({
  spec: backtestSpecSchema,
  definition: z.unknown(),
  datasets: z.array(seriesDatasetSchema).min(1).max(DATASETS_MAX),
  validation_trade_cents: z.array(safeCents).max(TRADES_MAX),
});

export type OutOfSampleJob = z.infer<typeof outOfSampleJobSchema>;

const fixed6 = z.string().regex(/^(?:0|[1-9][0-9]{0,308})\.[0-9]{6}$/u);
const signedFixed6 = z.string().regex(/^-?(?:0|[1-9][0-9]{0,14})\.[0-9]{6}$/u);
const unitFraction = z.string().regex(/^(?:0\.[0-9]{6}|1\.000000)$/u);

/** Lo que calcula el hijo con las operaciones (`OutOfSampleStatistics`). */
export const outOfSampleStatisticsSchema = z.strictObject({
  betting: z.strictObject({
    trades: z.number().int().min(0).max(TRADES_MAX),
    wealth: fixed6,
    invalid: z.enum(['loss_beyond_stake', 'overlapping_trades']).nullable(),
  }),
  context: z.strictObject({
    probabilistic_sharpe: unitFraction.nullable(),
    validation_comparison: unitFraction,
  }),
  baseline: z.strictObject({ no_edge_cents: safeCents, tie_fraction: unitFraction.nullable() }),
  daily_sharpe: z.strictObject({
    days: z.number().int().min(0).max(100_000),
    sharpe: signedFixed6.nullable(),
    skewness: signedFixed6.nullable(),
    kurtosis: fixed6.nullable(),
  }),
});

/**
 * Lo que devuelve el hijo: su `BacktestResult` y, si terminó, sus partes en gzip, en base64, por su
 * SHA-256, lo que calcula con sus operaciones y las horas de su ventana en que la estrategia podía
 * decidir, en milisegundos (`decidable_ms`, PR 7b de ADR-0026 §13); si terminó con partes de más de
 * 8 MiB, sin ellas y con `parts_too_large`; o `storage_unavailable` si R2 no respondió, que se
 * repite.
 */
export const outOfSampleOutcomeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('completed'),
    result: backtestResultSchema,
    parts: z.array(z.strictObject({ object_sha256: sha256HexSchema, base64: z.string() })).max(40),
    parts_too_large: z.boolean(),
    statistics: outOfSampleStatisticsSchema.nullable(),
    decidable_ms: safeMs.nullable(),
  }),
  z.strictObject({ kind: z.literal('storage_unavailable') }),
]);

export type OutOfSampleOutcome = z.infer<typeof outOfSampleOutcomeSchema>;
