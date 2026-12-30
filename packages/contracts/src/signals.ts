/**
 * Los mensajes de las rutas de las señales de la API (ADR-0026 §4 y §6; PR 5 de su §13; contratos
 * de dominio, «Mensajes de la API»): el estado del motor de señales, las señales, el registro del
 * motor de una versión y sus eventos para la Auditoría, que la API lee de `buoh_senales` con
 * `buoh_api_lectura`, y las acciones del propietario sobre una versión en `shadow` (pausar, reanudar
 * y retirar), que la API escribe en el registro de estrategias con su entrada de auditoría. Nada de
 * esto es una orden: el modo es siempre `shadow` (ADR-0002).
 */
import { z } from 'zod';

import { strategyLifecycleEventSchema } from './api.js';
import { backtestMetricsSchema, percentOfCapital } from './backtest.js';
import { dailySharpeSchema, ownerTextSchema } from './evaluation.js';
import {
  compareUtc,
  isSortedUnique,
  nonNegativeIntegerSchema,
  sha256HexSchema,
  utcTimestampMsSchema,
  uuidV7Schema,
} from './scalars.js';
import {
  SHADOW_CLOSE_CAUSES,
  SHADOW_ENGINE_VERSION,
  SHADOW_INTEGRITY_CHECKS,
  SHADOW_OMIT_CAUSES,
  SHADOW_STOP_CAUSES,
  shadowEngineStatusSchema,
  signalEventSchema,
} from './shadow.js';

/** El tope de señales de `GET /api/v1/senales`. */
export const SIGNALS_MAX = 100;
/** El tope de filas de `GET /api/v1/estrategias/{id}/registro`. */
export const STRATEGY_ENGINE_LOG_MAX = 200;
/** El tope de eventos de `GET /api/v1/senales/eventos`. */
export const SIGNALS_ENGINE_EVENTS_MAX = 200;
/**
 * Lo más viejo que puede ser el último estado del motor, por su `recorded_at_utc`, para que la API
 * lo dé por vigente al reanudar una versión, y la web, por al día: el motor guarda el de cada minuto
 * cuando termina (ADR-0026 §6), así que el último tiene, en marcha, entre unos segundos y un minuto.
 */
export const SIGNALS_ENGINE_STATUS_FRESH_MS = 180_000;

/**
 * Las causas de una detención que vuelven solo a mano, con la reanudación del propietario (ADR-0026
 * §4; las de `EVALUATOR_MANUAL_STOP_CAUSES` de `packages/strategy-sdk`), en orden alfabético: la
 * deriva, un incidente de integridad, un log que no se deriva, la caída máxima, la pausa del
 * propietario, un perfil distinto y un esquema distinto. Las demás de `SHADOW_STOP_CAUSES` son de
 * datos degradados y vuelven solas.
 */
export const SHADOW_MANUAL_STOP_CAUSES = [
  'drift',
  'integrity_incident',
  'log_not_derivable',
  'max_drawdown',
  'owner_pause',
  'profile_mismatch',
  'schema_incompatible',
] as const satisfies readonly (typeof SHADOW_STOP_CAUSES)[number][];

const prefixedSha256Schema = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const countSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const centsSchema = z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);

type Issue = (message: string, path: (number | string)[]) => void;

function issuer(context: z.core.$RefinementCtx): Issue {
  return (message, path) => {
    context.addIssue({ code: 'custom', message, path });
  };
}

/** Las reglas entre campos corren solo sin otros errores: sin la forma, las comparaciones lanzan. */
const WHEN_VALID = { when: (payload: z.core.ParsePayload) => payload.issues.length === 0 };

/**
 * La respuesta de `GET /api/v1/senales/motor` (`F2-SHADOW-001`): el último estado del motor de
 * señales que guardó en `engine_status`, con solo las versiones de la cuenta de la sesión, o `null`
 * si todavía no guardó ninguno; y la hora de la lectura en la API, con la que la web dice hace
 * cuánto lo guardó.
 */
export const signalsEngineSchema = z
  .strictObject({
    read_at_utc: utcTimestampMsSchema,
    status: shadowEngineStatusSchema.nullable(),
  })
  .meta({ id: 'SignalsEngine', title: 'SignalsEngine' });

/** El orden de las listas de las señales y de los eventos: del más nuevo al más viejo. */
function newestFirst(
  left: { readonly instant: string; readonly version: string; readonly chain: number },
  right: { readonly instant: string; readonly version: string; readonly chain: number },
): number {
  const byInstant = compareUtc(right.instant, left.instant);
  if (byInstant !== 0) {
    return byInstant;
  }
  if (left.version !== right.version) {
    return left.version < right.version ? -1 : 1;
  }
  return right.chain - left.chain;
}

/**
 * La respuesta de `GET /api/v1/senales` (`F2-SIGNAL-001`): las señales de las versiones de la cuenta,
 * emitidas y omitidas, de la más nueva a la más vieja por `instant_utc`, a igual instante por la
 * versión y, en una versión, por su número en la cadena, de mayor a menor; `truncated` si quedaron
 * fuera otras más viejas, solo con la lista llena; y la hora de la lectura. Con ese orden, la
 * omisión de una señal pendiente, que va después de su `entrar` en la cadena y no antes en el
 * tiempo, está en la lista si lo está la señal que cita: la web sabe así si una señal emitida dejó de
 * estar vigente antes de su vencimiento.
 */
export const signalsSchema = z
  .strictObject({
    read_at_utc: utcTimestampMsSchema,
    signals: z.array(signalEventSchema).max(SIGNALS_MAX),
    truncated: z.boolean(),
  })
  .superRefine((value, context) => {
    const issue = issuer(context);
    const keys = value.signals.map((signal) => ({
      instant: signal.instant_utc,
      version: signal.strategy.version_id,
      chain: signal.decision.chain_number,
    }));
    for (let index = 1; index < keys.length; index += 1) {
      const newer = keys[index - 1];
      const older = keys[index];
      if (newer !== undefined && older !== undefined && newestFirst(newer, older) >= 0) {
        issue('Las señales van de la más nueva a la más vieja, sin repetir.', ['signals', index]);
      }
    }
    if (value.truncated && value.signals.length < SIGNALS_MAX) {
      issue('Solo una lista llena está cortada.', ['truncated']);
    }
  }, WHEN_VALID)
  .meta({ id: 'Signals', title: 'Signals' });

const registryCommon = {
  /** La versión en `shadow`. */
  strategy_version_id: prefixedSha256Schema,
  chain_number: nonNegativeIntegerSchema,
  row_sha256: sha256HexSchema,
  instant_utc: utcTimestampMsSchema,
};

const apiActionFields = {
  /** El `event_id` del `StrategyLifecycleEvent` que la causó. */
  lifecycle_event_id: uuidV7Schema,
};

/**
 * Una fila del registro del motor de una versión, sin todo su detalle (ADR-0026 §6): su número y su
 * hash en la cadena, su instante y lo que dice. `kind` es el `input` de un `ShadowInput` o la
 * `decision` de un `ShadowDecision`. Las entradas del paso del tiempo y los registros de los lotes no
 * salen: son la mayoría de las filas y no dicen nada al propietario.
 */
export const shadowRegistryEntrySchema = z
  .discriminatedUnion('kind', [
    z.strictObject({
      ...registryCommon,
      kind: z.literal('activation'),
      ...apiActionFields,
      indicators_from_utc: utcTimestampMsSchema,
    }),
    z.strictObject({
      ...registryCommon,
      kind: z.literal('pause'),
      ...apiActionFields,
      cause: z.enum(['drift', 'owner_pause']),
    }),
    z.strictObject({ ...registryCommon, kind: z.literal('resume'), ...apiActionFields }),
    z.strictObject({ ...registryCommon, kind: z.literal('retirement'), ...apiActionFields }),
    z.strictObject({
      ...registryCommon,
      kind: z.literal('integrity'),
      cause: z.enum(['integrity_incident', 'log_not_derivable']),
      failed_check: z.enum(SHADOW_INTEGRITY_CHECKS).nullable(),
    }),
    z.strictObject({
      ...registryCommon,
      kind: z.literal('engine_unavailable'),
      unavailable_from_utc: utcTimestampMsSchema,
      unavailable_until_utc: utcTimestampMsSchema,
    }),
    z.strictObject({
      ...registryCommon,
      kind: z.literal('entrar'),
      purchase_utc: utcTimestampMsSchema,
      signal_expires_utc: utcTimestampMsSchema,
    }),
    z.strictObject({
      ...registryCommon,
      kind: z.literal('salir'),
      position_number: nonNegativeIntegerSchema,
    }),
    z.strictObject({
      ...registryCommon,
      kind: z.literal('liquidar'),
      cause: z.enum(SHADOW_CLOSE_CAUSES),
      position_number: nonNegativeIntegerSchema,
      result_cents: centsSchema,
    }),
    z.strictObject({
      ...registryCommon,
      kind: z.literal('omitir'),
      cause: z.enum(SHADOW_OMIT_CAUSES),
      omitted: z.enum(['entrar', 'salir']),
      count: countSchema,
      last_instant_utc: utcTimestampMsSchema,
    }),
    z.strictObject({
      ...registryCommon,
      kind: z.literal('detener'),
      cause: z.enum(SHADOW_STOP_CAUSES),
    }),
    z.strictObject({
      ...registryCommon,
      kind: z.literal('reanudar'),
      cause: z.enum(['data_policy_met', 'owner_resume']),
    }),
  ])
  .meta({ id: 'ShadowRegistryEntry', title: 'ShadowRegistryEntry' });

export type ShadowRegistryEntry = z.infer<typeof shadowRegistryEntrySchema>;
export type ShadowRegistryKind = ShadowRegistryEntry['kind'];

/** Las clases de fila del registro que salen en la Auditoría (`F2-AUDIT-001`). */
export const SIGNALS_ENGINE_EVENT_KINDS = [
  'activation',
  'detener',
  'engine_unavailable',
  'integrity',
  'reanudar',
  'retirement',
] as const satisfies readonly ShadowRegistryKind[];

/** Las reglas de una fila: la activación es la 0 y solo ella, y las de cada clase. */
function checkEntry(entry: ShadowRegistryEntry, path: (number | string)[], issue: Issue): void {
  if ((entry.kind === 'activation') !== (entry.chain_number === 0)) {
    issue('La activación es la fila 0, y solo ella.', [...path, 'chain_number']);
  }
  if (entry.kind === 'activation' && !(entry.indicators_from_utc < entry.instant_utc)) {
    issue('Los indicadores arrancan antes de la activación.', [...path, 'indicators_from_utc']);
  }
  if (
    entry.kind === 'integrity' &&
    (entry.cause === 'log_not_derivable') !== (entry.failed_check === null)
  ) {
    issue('Solo un incidente de integridad nombra la comprobación que falló.', [
      ...path,
      'failed_check',
    ]);
  }
  if (
    entry.kind === 'engine_unavailable' &&
    !(entry.unavailable_from_utc < entry.unavailable_until_utc)
  ) {
    issue('La falta del motor no está vacía.', [...path, 'unavailable_until_utc']);
  }
  if (entry.kind === 'entrar' && !(entry.signal_expires_utc > entry.purchase_utc)) {
    issue('La señal vence después de la compra.', [...path, 'signal_expires_utc']);
  }
  if (
    entry.kind === 'omitir' &&
    (entry.count === 1
      ? entry.last_instant_utc !== entry.instant_utc
      : !(entry.last_instant_utc >= entry.instant_utc))
  ) {
    issue('last_instant_utc es instant_utc con una omisión, y no anterior con varias.', [
      ...path,
      'last_instant_utc',
    ]);
  }
}

/**
 * La respuesta de `GET /api/v1/estrategias/{id}/registro` (ADR-0026 §4): el registro del motor de una
 * versión en `shadow` de la cuenta, sin las entradas del paso del tiempo ni los registros de los
 * lotes, de la fila más nueva a la más vieja por su número; `truncated` si quedaron fuera otras más
 * viejas, solo con la lista llena; y la hora de la lectura. Vacío si el motor todavía no la sigue.
 */
export const strategyEngineLogSchema = z
  .strictObject({
    version_id: prefixedSha256Schema,
    read_at_utc: utcTimestampMsSchema,
    rows: z.array(shadowRegistryEntrySchema).max(STRATEGY_ENGINE_LOG_MAX),
    truncated: z.boolean(),
  })
  .superRefine((value, context) => {
    const issue = issuer(context);
    value.rows.forEach((row, index) => {
      checkEntry(row, ['rows', index], issue);
      if (row.strategy_version_id !== value.version_id) {
        issue('Cada fila es de la versión.', ['rows', index, 'strategy_version_id']);
      }
      const newer = value.rows[index - 1];
      if (newer !== undefined && !(newer.chain_number > row.chain_number)) {
        issue('Las filas van de la más nueva a la más vieja, sin repetir.', ['rows', index]);
      }
    });
    if (value.truncated && value.rows.length < STRATEGY_ENGINE_LOG_MAX) {
      issue('Solo una lista llena está cortada.', ['truncated']);
    }
  }, WHEN_VALID)
  .meta({ id: 'StrategyEngineLog', title: 'StrategyEngineLog' });

/**
 * La respuesta de `GET /api/v1/senales/eventos` (`F2-AUDIT-001`): las activaciones, las detenciones,
 * las vueltas, los incidentes de integridad, las faltas del motor y las retiradas que registró el
 * motor de señales para las versiones de la cuenta (`SIGNALS_ENGINE_EVENT_KINDS`), del más nuevo al
 * más viejo por su instante, a igual instante por la versión y, en una versión, por su número en la
 * cadena, de mayor a menor; y `truncated` si quedaron fuera otros más viejos, solo con la lista llena.
 */
export const signalsEngineEventsSchema = z
  .strictObject({
    events: z.array(shadowRegistryEntrySchema).max(SIGNALS_ENGINE_EVENTS_MAX),
    truncated: z.boolean(),
  })
  .superRefine((value, context) => {
    const issue = issuer(context);
    const kinds: ReadonlySet<string> = new Set(SIGNALS_ENGINE_EVENT_KINDS);
    value.events.forEach((event, index) => {
      checkEntry(event, ['events', index], issue);
      if (!kinds.has(event.kind)) {
        issue('Solo salen las clases de la Auditoría.', ['events', index, 'kind']);
      }
      const newer = value.events[index - 1];
      if (
        newer !== undefined &&
        newestFirst(
          {
            instant: newer.instant_utc,
            version: newer.strategy_version_id,
            chain: newer.chain_number,
          },
          {
            instant: event.instant_utc,
            version: event.strategy_version_id,
            chain: event.chain_number,
          },
        ) >= 0
      ) {
        issue('Los eventos van del más nuevo al más viejo, sin repetir.', ['events', index]);
      }
    });
    if (value.truncated && value.events.length < SIGNALS_ENGINE_EVENTS_MAX) {
      issue('Solo una lista llena está cortada.', ['truncated']);
    }
  }, WHEN_VALID)
  .meta({ id: 'SignalsEngineEvents', title: 'SignalsEngineEvents' });

/** Las acciones del propietario sobre una versión en `shadow` (ADR-0026 §4; ADR-0022 §10). */
export const STRATEGY_ACTIONS = ['pause', 'resume', 'retire'] as const;

/** El estado al que pasa la versión con cada acción, y su motivo en el registro. */
export const STRATEGY_ACTION_EVENTS = {
  pause: { state: 'paused', reason: 'paused' },
  resume: { state: 'active', reason: 'resumed' },
  retire: { state: 'retired', reason: 'retired' },
} as const satisfies Record<
  (typeof STRATEGY_ACTIONS)[number],
  { readonly state: string; readonly reason: string }
>;

/**
 * El cuerpo de `POST /api/v1/estrategias/{id}/accion` (ADR-0026 §4): pausar, reanudar o retirar una
 * versión en `shadow`, desde la sección Laboratorio, tras su confirmación explícita. Reanudar lleva
 * el análisis escrito del propietario, y retirar, su motivo; pausar, su texto si lo escribe.
 */
export const strategyActionRequestSchema = z
  .strictObject({
    action: z.enum(STRATEGY_ACTIONS),
    text: ownerTextSchema.nullable(),
  })
  .superRefine((value, context) => {
    if (value.action !== 'pause' && value.text === null) {
      context.addIssue({
        code: 'custom',
        message: 'Reanudar lleva el análisis del propietario, y retirar, su motivo.',
        path: ['text'],
      });
    }
  });

/**
 * La respuesta de esa ruta: la versión, la acción y el evento de su ciclo de vida que registró la
 * API, de la cuenta, con el estado y el motivo de la acción y su entrada de auditoría.
 */
export const strategyActionSchema = z
  .strictObject({
    version_id: prefixedSha256Schema,
    action: z.enum(STRATEGY_ACTIONS),
    event: strategyLifecycleEventSchema,
  })
  .superRefine((value, context) => {
    const expected = STRATEGY_ACTION_EVENTS[value.action];
    if (
      value.event.actor !== 'account' ||
      value.event.state !== expected.state ||
      value.event.reason !== expected.reason
    ) {
      context.addIssue({
        code: 'custom',
        message: 'El evento es el de la acción, de la cuenta.',
        path: ['event'],
      });
    }
  }, WHEN_VALID)
  .meta({ id: 'StrategyAction', title: 'StrategyAction' });

// --- Lo que liquidó una versión en shadow y su deriva (PR 7c de ADR-0026 §13) ---

const DAY_MS = 86_400_000;
const metricsShape = backtestMetricsSchema.shape;
/** El texto decimal más corto de un binario64, sin exponente, como lo guarda la deriva. */
const decimalSchema = z.string().regex(/^(?:0|[1-9][0-9]*)(?:\.[0-9]*[1-9])?$/u);
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);

/**
 * Por qué falla la base de la deriva de una versión (`code` de `strategy_drift_bases`; ADR-0025 §9,
 * precisión del PR 7b de ADR-0026 §13): la validación repetida no sale como la de la réplica, un
 * dataset ya no está publicado, un `BacktestSpec` no está en `permanente/` como dice su nombre, la
 * prueba fuera de muestra no tiene resultado o sus horas, la memoria, el plazo, o seis cortes.
 */
export const SHADOW_DRIFT_BASIS_FAILURES = [
  'basis_mismatch',
  'data_unavailable',
  'interrupted',
  'out_of_memory',
  'out_of_sample_unavailable',
  'part_integrity_failed',
  'timeout',
] as const;

/**
 * Lo que liquidó una versión en `shadow` en su período (PR 7c de ADR-0026 §13): de su activación, la
 * fila 0 de su cadena, a las 00:00 UTC del día de su última fila, sin incluirlas, el corte de la
 * prueba diaria de la deriva. Son las métricas de `BacktestMetrics` que salen de lo que guarda el
 * motor, calculadas con el acumulador del backtest, más su Sharpe diario, las faltas del motor y la
 * latencia de su arranque. La peor caída es la del resultado liquidado, tomado en cada liquidación;
 * una fila de omisiones cuenta entera, con su primera.
 */
export const shadowResultsSchema = z.strictObject({
  from_utc: utcTimestampMsSchema,
  to_utc: utcTimestampMsSchema,
  /** Con lo que decide: lo de la réplica de validación de su congelada, sin variantes (ADR-0026 §2). */
  execution: z.strictObject({
    latency_ms: z.number().int().min(0).max(5000),
    cost_scale: z.literal('1'),
  }),
  trade_count: metricsShape.trade_count,
  /** En orden de `cause`, solo las que se dieron, como las demás listas. */
  trades_by_close_cause: z.array(
    z.strictObject({ cause: z.enum(SHADOW_CLOSE_CAUSES), count: countSchema }),
  ),
  net_result_cents: metricsShape.net_result_cents,
  net_result_percent: metricsShape.net_result_percent,
  commissions_paid_cents: metricsShape.commissions_paid_cents,
  mean_quoted_payout_cents: metricsShape.mean_quoted_payout_cents,
  /** La del resultado liquidado acumulado, tomado en cada liquidación desde 0 en la activación. */
  max_drawdown: metricsShape.max_drawdown,
  wins: metricsShape.wins,
  losses: metricsShape.losses,
  hit_rate_percent: metricsShape.hit_rate_percent,
  /** Con los días de su período con horario en la cadena o con alguna liquidada. */
  daily_sharpe: dailySharpeSchema,
  omitted_by_cause: z.array(
    z.strictObject({ cause: z.enum(SHADOW_OMIT_CAUSES), count: countSchema }),
  ),
  stopped_ms_by_cause: z.array(
    z.strictObject({ cause: z.enum(SHADOW_STOP_CAUSES), ms: countSchema }),
  ),
  /** El tiempo de las faltas del motor dentro del período (ADR-0026 §5). */
  engine_unavailable_ms: nonNegativeIntegerSchema,
  estimated_positions: metricsShape.estimated_positions,
  stale_quote_positions: metricsShape.stale_quote_positions,
  cost_assumption_positions: metricsShape.cost_assumption_positions,
  offer_assumption_positions: metricsShape.offer_assumption_positions,
});

const driftCountsSchema = z.strictObject({
  trades: nonNegativeIntegerSchema,
  decidable_ms: nonNegativeIntegerSchema,
});

/**
 * La deriva de una versión en `shadow` (ADR-0025 §9; PR 7b de ADR-0026 §13), como la guardó la cola
 * de la API: su base, con lo que espera de la validación y de la prueba fuera de muestra de su
 * congelada, o `null` sin calcular; su última prueba diaria, con lo que comparó, o `null` sin
 * ninguna; cuántas pruebas tiene, y cuántas veces la pausó. Con dos pausas o más, el informe le
 * propone retirarla (ADR-0025 §9).
 */
export const shadowDriftSchema = z.strictObject({
  basis: z
    .strictObject({
      outcome: z.enum(['computed', 'failed']),
      code: z.enum(SHADOW_DRIFT_BASIS_FAILURES).nullable(),
      computed_at_utc: utcTimestampMsSchema,
      /** Sus operaciones, sus horas en que podía decidir y su suma; `null` si falló. */
      reference: z
        .strictObject({ ...driftCountsSchema.shape, net_result_cents: centsSchema })
        .nullable(),
    })
    .nullable(),
  latest_test: z
    .strictObject({
      test_date: dateSchema,
      outcome: z.enum(['no_drift', 'drift', 'failed']),
      reason: z.enum(['frequency', 'result']).nullable(),
      code: z.enum(['interrupted', 'out_of_memory', 'timeout']).nullable(),
      completed_at_utc: utcTimestampMsSchema,
      /** Lo que comparó: `null` en una prueba fallida. */
      statistics: z
        .strictObject({
          /** El principio de lo que mira de `shadow`, y su corte, las 00:00 UTC de su día. */
          sample_from_utc: utcTimestampMsSchema,
          cutoff_utc: utcTimestampMsSchema,
          reference: driftCountsSchema,
          shadow: z.strictObject({ ...driftCountsSchema.shape, net_result_cents: centsSchema }),
          /** `null` sin las 72 horas mínimas. */
          frequency: z.strictObject({ p_value: decimalSchema, drift: z.boolean() }).nullable(),
          /** `null` sin las 10 operaciones mínimas. */
          result: z
            .strictObject({
              permutations: countSchema,
              at_or_below: nonNegativeIntegerSchema,
              drift: z.boolean(),
            })
            .nullable(),
          levels: z.strictObject({ frequency: decimalSchema, result: decimalSchema }),
        })
        .nullable(),
    })
    .nullable(),
  tests: nonNegativeIntegerSchema,
  drift_pauses: nonNegativeIntegerSchema,
});

/** Las reglas de lo liquidado, las mismas que las de las métricas de `BacktestResult`. */
function checkResults(results: ShadowResults, issue: Issue): void {
  const from = Date.parse(results.from_utc);
  const to = Date.parse(results.to_utc);
  if (!(to > from)) {
    issue('El período termina después de su principio.', ['results', 'to_utc']);
  }
  for (const name of [
    'trades_by_close_cause',
    'omitted_by_cause',
    'stopped_ms_by_cause',
  ] as const) {
    if (!isSortedUnique(results[name].map((item) => item.cause))) {
      issue(`${name} va en orden, sin repetir.`, ['results', name]);
    }
  }
  const byCause = results.trades_by_close_cause.reduce((sum, item) => sum + item.count, 0);
  if (byCause !== results.trade_count) {
    issue('trades_by_close_cause suma trade_count.', ['results', 'trades_by_close_cause']);
  }
  if (results.net_result_cents !== results.wins.sum_cents + results.losses.sum_cents) {
    issue('El resultado neto es la suma de ganancias y pérdidas.', ['results', 'net_result_cents']);
  }
  if (results.net_result_percent !== percentOfCapital(results.net_result_cents)) {
    issue('net_result_percent es net_result_cents en % de 1000 USD.', [
      'results',
      'net_result_percent',
    ]);
  }
  if (results.wins.count + results.losses.count > results.trade_count) {
    issue('Las ganancias y las pérdidas no pasan de trade_count.', ['results', 'wins']);
  }
  for (const [name, sign] of [
    ['wins', 1],
    ['losses', -1],
  ] as const) {
    const outcome = results[name];
    const values = [outcome.mean_cents, outcome.median_cents, outcome.largest_cents];
    const ok =
      outcome.count === 0
        ? outcome.sum_cents === 0 && values.every((item) => item === null)
        : outcome.sum_cents * sign > 0 && values.every((item) => item !== null && item * sign > 0);
    if (!ok) {
      issue(`${name}: sin operaciones, sin cifras; con ellas, del signo que les toca.`, [
        'results',
        name,
      ]);
    }
  }
  if (
    results.trade_count === 0 &&
    (results.commissions_paid_cents !== 0 || results.mean_quoted_payout_cents !== null)
  ) {
    issue('Sin operaciones no hay comisiones ni pago medio.', ['results', 'trade_count']);
  }
  if ((results.hit_rate_percent === null) !== (results.trade_count === 0)) {
    issue('hit_rate_percent es null solo sin operaciones.', ['results', 'hit_rate_percent']);
  }
  if (results.hit_rate_percent !== null && Number(results.hit_rate_percent) > 100) {
    issue('hit_rate_percent no pasa de 100.', ['results', 'hit_rate_percent']);
  }
  for (const name of [
    'estimated_positions',
    'stale_quote_positions',
    'cost_assumption_positions',
    'offer_assumption_positions',
  ] as const) {
    if (results[name] > results.trade_count) {
      issue(`${name} no pasa de trade_count.`, ['results', name]);
    }
  }
  const drawdown = results.max_drawdown;
  if (
    drawdown.percent === '0.000000'
      ? drawdown.peak_utc !== null || drawdown.trough_utc !== null || drawdown.recovery_ms !== null
      : drawdown.peak_utc === null ||
        drawdown.trough_utc === null ||
        drawdown.peak_utc > drawdown.trough_utc
  ) {
    issue('Una caída tiene su máximo antes de su valle; sin caída, ninguno.', [
      'results',
      'max_drawdown',
    ]);
  }
  const stopped = results.stopped_ms_by_cause.reduce((sum, item) => sum + item.ms, 0);
  if (stopped > to - from || results.engine_unavailable_ms > to - from) {
    issue('El tiempo detenida y las faltas del motor caben en el período.', ['results']);
  }
  const sharpe = results.daily_sharpe;
  if (
    sharpe.days < 2 &&
    (sharpe.sharpe !== null || sharpe.skewness !== null || sharpe.kurtosis !== null)
  ) {
    issue('El Sharpe diario no está definido con menos de 2 días.', ['results', 'daily_sharpe']);
  }
}

/** Las reglas de la deriva: cada código, motivo y estadístico con el resultado que le toca. */
function checkDrift(drift: z.infer<typeof shadowDriftSchema>, issue: Issue): void {
  const { basis, latest_test: test } = drift;
  if (
    basis !== null &&
    ((basis.outcome === 'computed') !== (basis.code === null) ||
      (basis.outcome === 'computed') !== (basis.reference !== null))
  ) {
    issue('Una base calculada trae lo que espera, y una fallida, su código.', ['drift', 'basis']);
  }
  if ((test === null) !== (drift.tests === 0)) {
    issue('Sin pruebas no hay última prueba.', ['drift', 'tests']);
  }
  if (drift.drift_pauses > drift.tests) {
    // La cola guarda cada pausa por deriva con su prueba `drift`, en la misma transacción.
    issue('Cada pausa por deriva viene de una prueba diaria.', ['drift', 'drift_pauses']);
  }
  if (test === null) {
    return;
  }
  if (
    (test.outcome === 'failed') !== (test.code !== null) ||
    (test.outcome === 'failed') !== (test.statistics === null)
  ) {
    issue('Solo una prueba fallida lleva código, y va sin estadísticos.', ['drift', 'latest_test']);
  }
  const statistics = test.statistics;
  if (statistics !== null) {
    const expected =
      statistics.frequency?.drift === true
        ? 'frequency'
        : statistics.result?.drift === true
          ? 'result'
          : null;
    if (test.reason !== expected || (test.outcome === 'drift') !== (expected !== null)) {
      issue('El motivo es la prueba que dio deriva, primero la frecuencia.', [
        'drift',
        'latest_test',
        'reason',
      ]);
    }
    if (
      statistics.cutoff_utc !== `${test.test_date}T00:00:00.000Z` ||
      statistics.sample_from_utc > statistics.cutoff_utc
    ) {
      issue('La muestra termina a las 00:00 UTC del día de la prueba.', [
        'drift',
        'latest_test',
        'statistics',
      ]);
    }
  } else if (test.reason !== null) {
    issue('Una prueba fallida no tiene motivo.', ['drift', 'latest_test', 'reason']);
  }
}

/**
 * La respuesta de `GET /api/v1/estrategias/{id}/shadow` (`F2-POSITION-001`; PR 7c de ADR-0026 §13):
 * de una versión en `shadow` de la cuenta, el instante de la última fila de su cadena, o `null` si el
 * motor todavía no la sigue; lo que liquidó en su período, o `null` mientras el motor no pasa las
 * primeras 00:00 UTC desde su activación; su deriva; la versión del motor y la hora de la lectura.
 */
export const strategyShadowReportSchema = z
  .strictObject({
    version_id: prefixedSha256Schema,
    read_at_utc: utcTimestampMsSchema,
    engine_version: z.literal(SHADOW_ENGINE_VERSION),
    last_row_utc: utcTimestampMsSchema.nullable(),
    results: shadowResultsSchema.nullable(),
    drift: shadowDriftSchema,
  })
  .superRefine((value, context) => {
    const issue = issuer(context);
    const { results } = value;
    if (results !== null) {
      if (
        value.last_row_utc === null ||
        Date.parse(results.to_utc) !== Math.floor(Date.parse(value.last_row_utc) / DAY_MS) * DAY_MS
      ) {
        issue('El período corta a las 00:00 UTC del día de la última fila.', ['results', 'to_utc']);
      }
      checkResults(results, issue);
    }
    checkDrift(value.drift, issue);
  }, WHEN_VALID)
  .meta({ id: 'StrategyShadowReport', title: 'StrategyShadowReport' });

export type ShadowResults = z.infer<typeof shadowResultsSchema>;
export type ShadowDrift = z.infer<typeof shadowDriftSchema>;
export type StrategyShadowReport = z.infer<typeof strategyShadowReportSchema>;
export type SignalsEngine = z.infer<typeof signalsEngineSchema>;
export type Signals = z.infer<typeof signalsSchema>;
export type StrategyEngineLog = z.infer<typeof strategyEngineLogSchema>;
export type SignalsEngineEvents = z.infer<typeof signalsEngineEventsSchema>;
export type StrategyAction = z.infer<typeof strategyActionSchema>;
export type StrategyActionRequest = z.infer<typeof strategyActionRequestSchema>;
export type StrategyActionName = (typeof STRATEGY_ACTIONS)[number];
export type ShadowManualStopCause = (typeof SHADOW_MANUAL_STOP_CAUSES)[number];
